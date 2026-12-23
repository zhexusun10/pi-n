//! Dependency-driven dispatch for graphs with explicit workspace choices.
//! A scheduling pass reserves worker slots, never a layer or a delivery group.
//! Sealed results remain usable by private consumers until a source reader
//! actually needs them. Publication is a separate, source-exclusive writer.
use super::*;

enum DagPass {
    Wait,
    Refill,
    RetrySealed,
    Ready(DispatchBatch),
}

#[derive(Default)]
struct SourceEpoch {
    // Shared results completed after the last snapshot are not in its tree.
    changed: BTreeSet<String>,
    revised: bool,
}

impl SourceEpoch {
    fn since_snapshot(state: &Snapshot) -> Self {
        let mut finished = BTreeSet::new();
        let mut revised = false;
        for event in state.events.iter().rev() {
            match &event.kind {
                EventKind::SourceSnapshotted { .. } | EventKind::PublicationCompleted { .. } => {
                    break
                }
                EventKind::Finished {
                    execution_id, head, ..
                } if head.is_empty() => {
                    finished.insert(execution_id);
                }
                EventKind::GraphRevised { .. } | EventKind::ManualGraphRevised { .. } => {
                    revised = true;
                }
                _ => {}
            }
        }
        let changed = state
            .executions
            .iter()
            .filter(|execution| finished.contains(&execution.id))
            .map(|execution| execution.node.clone())
            .collect();
        Self { changed, revised }
    }
}

impl Runtime {
    fn preview_affected(&self, mode: DispatchMode) -> BTreeSet<String> {
        self.state
            .preview_graph
            .as_ref()
            .filter(|_| mode == DispatchMode::CurrentPrivateBatch)
            .map(|draft| self.revision_affected(draft))
            .unwrap_or_default()
    }

    /// Select only the commits needed by ready source consumers. Include their
    /// ancestors in the receipt so later consumers don't re-publish old inputs.
    /// Feedback invalidates the sender before repair: its sealed result is an
    /// additional input even though there is no forward edge to the target.
    fn publication_demand(
        &self,
        decision: &scheduler::Decision,
        private: &BTreeSet<String>,
        repository: &Path,
        mode: DispatchMode,
    ) -> (Vec<String>, Vec<String>) {
        let mut consumers = Vec::new();
        let mut needed = BTreeSet::new();
        let mut senders = BTreeSet::new();
        // During a live edit, a removed reader or a change to its placement
        // or inputs cancels that reader's demand. Keep unaffected requests.
        let editing = self.preview_affected(mode);
        // An input outside the ranked slot window must not make an unrelated
        // consumer wait for its merge (or its conflict resolution).
        for node in decision.ready.iter().take(decision.slots) {
            if private.contains(&node.id) || editing.contains(&node.id) {
                continue;
            }
            // Multiple readers can request the same head. Track each reader
            // independently of whether it adds a new commit to the receipt.
            let mut requested = false;
            // Only a ready shared repair needs the sender written back.
            // A private repair composes those same inputs at admission.
            for (id, head) in &self.state.nodes[&node.id].feedback_inputs {
                if self.state.needs_writeback(head) {
                    senders.insert(id);
                    requested = true;
                }
            }
            if let Some(parents) = decision.parents.get(&node.id) {
                for parent in parents {
                    if self.state.nodes[parent]
                        .head
                        .as_ref()
                        .is_some_and(|head| self.state.needs_writeback(head))
                    {
                        needed.insert(parent.as_str());
                        requested = true;
                    }
                }
            }
            if requested {
                consumers.push(node.id.clone());
            }
        }
        if !senders.is_empty() {
            for execution in &self.state.executions {
                if senders.contains(&execution.id)
                    && !self.state.superseded_execution_ids.contains(&execution.id)
                {
                    needed.insert(execution.node.as_str());
                }
            }
        }
        let mut heads = if needed.is_empty() {
            BTreeSet::new()
        } else {
            let scope = DependencyIndex::parents(&self.state.graph).reachable(needed);
            self.state
                .undelivered_private_heads(Some(&scope), Some(repository))
        };
        self.include_pending_result(&mut heads);
        (heads.into_iter().collect(), consumers)
    }

    /// Seal exactly this publication's inputs. Other private nodes can finish
    /// while the worker runs; they must never be added to this receipt.
    fn start_dag_publication(
        &mut self,
        repository: &Path,
        heads: &[String],
        consumers: Vec<String>,
        mode: DispatchMode,
    ) -> Result<bool, String> {
        if heads.is_empty() || mode == DispatchMode::DeferPublication || self.state.stop_requested {
            return Ok(false);
        }
        if mode == DispatchMode::CurrentPrivateBatch
            && self.state.preview_graph.as_ref().is_some_and(|draft| {
                let affected = self.revision_affected(draft);
                self.removes_delivery_inputs(draft, heads)
                    || self.state.executions.iter().any(|e| {
                        affected.contains(&e.node)
                            && e.after.as_ref().is_some_and(|h| heads.contains(h))
                    })
            })
        {
            return Ok(false);
        }
        if self.publication_blocker(repository, heads).is_some() {
            return Ok(false);
        }
        self.emit_outputs(vec![
            EventKind::BatchHandoffRequested {
                recovery_execution_ids: vec![],
                consumers: Some(consumers),
            },
            EventKind::PublicationStarted {
                repository: repository.to_string_lossy().into_owned(),
                heads: heads.to_vec(),
            },
        ])?;
        Ok(true)
    }

    /// At quiescence deliver successful terminal branches even if a different
    /// branch is blocked. Do not expose intermediate work on a failed path.
    fn finish_dag_pass(&mut self, repository: &Path, mode: DispatchMode) -> Result<(), String> {
        if self.active()
            || self.state.executions.iter().any(|e| e.status == "running")
            || self.state.paused
            || self.state.stop_requested
            || !self.state.pending_feedback.is_empty()
            || mode == DispatchMode::DeferPublication
        {
            return Ok(());
        }
        // Build the receipt from unaffected terminals, not all completed
        // producers minus the edit. An unchanged parent may belong solely
        // to a discarded branch and must stay private until it has a reader.
        let editing = self.preview_affected(mode);
        let complete = self
            .state
            .nodes
            .values()
            .all(|node| node.status == "completed");
        let mut heads = if complete && editing.is_empty() {
            self.state.undelivered_private_heads(None, Some(repository))
        } else {
            // A follow-up may leave old downstream states marked completed
            // until its verdict is known. Never deliver those provisional files
            // if the upstream turn was paused, failed or is waiting for repair.
            let unavailable = DependencyIndex::children(&self.state.graph).reachable(
                self.state
                    .nodes
                    .iter()
                    .filter(|(id, node)| node.status != "completed" || editing.contains(*id))
                    .map(|(id, _)| id.as_str()),
            );
            let terminals = self
                .state
                .plan
                .iter()
                .flat_map(|plan| &plan.terminals)
                .filter(|id| !unavailable.contains(*id))
                .map(String::as_str);
            let scope = DependencyIndex::parents(&self.state.graph).reachable(terminals);
            self.state
                .undelivered_private_heads_matching(Some(repository), |execution| {
                    scope.contains(&execution.node)
                        || (self.state.is_standalone(execution)
                            && !editing.contains(&execution.node))
                })
        };
        self.include_pending_result(&mut heads);
        if !heads.is_empty() {
            let heads: Vec<_> = heads.into_iter().collect();
            self.start_dag_publication(repository, &heads, vec![], mode)?;
        } else if mode == DispatchMode::Normal && self.state.phase != "needs_attention" {
            self.emit(EventKind::Settled)?;
        }
        Ok(())
    }

    /// Remove only nodes whose input is not yet safe to use. Once a source
    /// boundary is needed, avoid refilling the source indefinitely ahead of it.
    fn filter_dag_inputs(
        &self,
        decision: &mut scheduler::Decision,
        private: &BTreeSet<String>,
        repository: &Path,
        publishing: bool,
        demands: &[String],
        slot: &BatchPreflight,
    ) -> BTreeSet<String> {
        let standalone = self
            .state
            .mergers
            .iter()
            .any(|e| e.node == "merger" && e.status == "running");
        let capturing = slot.capturing();
        let source_busy = capturing || publishing || standalone || self.path_is_running(repository);
        let epoch = if private.is_empty() {
            SourceEpoch::default()
        } else {
            SourceEpoch::since_snapshot(&self.state)
        };
        let missing_base = self.latest_source_head().is_empty();
        let mut refresh = BTreeSet::new();
        for id in private {
            if self.retained_private_continuation(id).is_some() {
                continue;
            }
            // Only a shared sender needs a live source boundary. Private
            // verdicts and rechecks have sealed inputs just like forward edges.
            let node = &self.state.nodes[id];
            let live_turn = node.human_instruction
                && node.feedback_continuation.is_none()
                && (node.feedback_inputs.is_empty()
                    || node.feedback_inputs.values().any(String::is_empty));
            if missing_base
                || epoch.revised
                || decision
                    .parents
                    .get(id)
                    .is_some_and(|parents| parents.iter().any(|p| epoch.changed.contains(p)))
                || ((live_turn || node.edit_execution_id.is_some())
                    && !slot.uses_sealed_input(id, &self.state))
            {
                refresh.insert(id.clone());
            }
        }

        // Drain writers for a snapshot only when its consumer has a slot.
        // A lower-ranked private sibling cannot delay a shared critical path.
        let drain_for_capture = source_busy
            && decision
                .ready
                .iter()
                .take(decision.slots)
                .any(|node| refresh.contains(&node.id));
        let allow_source =
            !capturing && !publishing && !standalone && demands.is_empty() && !drain_for_capture;
        let protected = self
            .state
            .publication
            .as_ref()
            .filter(|_| publishing)
            .map_or(demands, |publication| publication.heads.as_slice());
        let missing_inputs = |id: &str| {
            decision
                .parents
                .get(id)
                .into_iter()
                .flatten()
                .filter_map(|parent| self.state.nodes[parent].head.as_ref())
                .chain(self.state.nodes[id].feedback_inputs.values())
                .filter(|head| self.state.needs_writeback(head))
        };
        // Reserve only ranked work already being prepared. Count it before
        // filtering: a capture makes its own consumer temporarily ineligible,
        // and disk backfill must not spend that consumer's slot either.
        if publishing || slot.busy() {
            let reserved = decision
                .ready
                .iter()
                .take(decision.slots)
                .filter(|node| {
                    if private.contains(&node.id) {
                        return slot.preparing(&node.id);
                    }
                    if !publishing {
                        return false;
                    }
                    let mut missing = missing_inputs(&node.id).peekable();
                    missing.peek().is_some() && missing.all(|head| protected.contains(head))
                })
                .count();
            decision.slots -= reserved;
        }
        decision.ready.retain(|node| {
            if !private.contains(&node.id) {
                // Disk backfill can look beyond the ranked window. Never
                // promote a shared job that still needs its own publication.
                return allow_source && missing_inputs(&node.id).next().is_none();
            }
            if slot.preparing(&node.id) || (source_busy && refresh.contains(&node.id)) {
                return false;
            }
            if !publishing && protected.is_empty() {
                return true;
            }
            // A pending publication may integrate a conflict resolution.
            // Consumers of those inputs must wait for that exact result.
            let state = &self.state.nodes[&node.id];
            if missing_inputs(&node.id)
                .chain(state.head.iter())
                .any(|head| protected.contains(head))
            {
                return false;
            }
            // A fresh repair or recheck receives sealed files, not a failed
            // writer's directory. Retried turns still need the ownership gate.
            let sealed_feedback = !refresh.contains(&node.id)
                && (!state.feedback_inputs.is_empty() || state.feedback_continuation.is_some());
            if state.continuation
                || state.edit_execution_id.is_some()
                || (state.human_instruction && !sealed_feedback)
                || self.retained_private_continuation(&node.id).is_some()
            {
                return if publishing {
                    self.private_continuation_during_publication(&node.id)
                } else {
                    self.private_continuation_clear_of(&node.id, protected)
                };
            }
            true
        });
        refresh
    }

    pub(super) fn dispatch_dag(
        &mut self,
        mode: DispatchMode,
        pending_sources: &[&str],
        jobs: &mut Vec<Job>,
        mut baselines: Option<&mut crate::file_changes::DeferredBaselines>,
        mut preflight: Option<&mut BatchPreflight>,
    ) -> Result<bool, String> {
        let mut retry_sealed = false;
        loop {
            let decision = self.scheduling_decision(pending_sources)?;
            let mut inline = BatchPreflight::inline();
            let slot = preflight.as_deref_mut().unwrap_or(&mut inline);
            let batch = match self.prepare_dag_batch(decision, mode, slot, retry_sealed)? {
                DagPass::Wait => return Ok(false),
                DagPass::Refill => return Ok(true),
                DagPass::RetrySealed => {
                    retry_sealed = true;
                    continue;
                }
                DagPass::Ready(batch) => batch,
            };
            let config = self.state.effective_config().ok_or("Missing config")?;
            let repository = batch.resolved_repository.clone();
            let blocked = self.bind_dispatch_batch(
                batch,
                &config,
                jobs,
                baselines.as_deref_mut(),
                slot.busy(),
            )?;
            if !blocked || self.state.paused {
                if jobs.is_empty() && !slot.busy() {
                    self.finish_dag_pass(&repository, mode)?;
                }
                return Ok(false);
            }
            // A durable block frees a slot. The driver must launch the committed
            // prefix before another asynchronous preflight; inline callers can
            // rerank now. A busy path alone never requests a refill.
            if !jobs.is_empty() && preflight.is_some() {
                return Ok(true);
            }
        }
    }

    fn prepare_dag_batch(
        &mut self,
        mut decision: scheduler::Decision,
        mode: DispatchMode,
        slot: &mut BatchPreflight,
        retry_sealed: bool,
    ) -> Result<DagPass, String> {
        let publishing = matches!(self.state.phase.as_str(), "publishing" | "merging");
        if self.state.stop_requested
            || ((self.active() || slot.busy()) && decision.ready.is_empty())
        {
            return Ok(DagPass::Wait);
        }
        let repository = match resolve_repository(
            &self.root,
            self.state.config.as_ref().ok_or("Missing config")?,
        ) {
            Err(_) if self.active() => return Ok(DagPass::Wait),
            value => value?,
        };
        let private: BTreeSet<_> = decision
            .ready
            .iter()
            .filter(|node| self.dag_private_workspace(node))
            .map(|node| node.id.clone())
            .collect();
        // All private nodes need the first native baseline. Keep the ones
        // already in preflight in the ranking, but don't let new waiters
        // displace shared work that can use a free slot immediately.
        if slot.initializing_environment() {
            decision
                .ready
                .retain(|node| !private.contains(&node.id) || slot.preparing(&node.id));
        }
        // Rank before selecting publication inputs. Resource filtering below
        // preserves this order, including for lower-ranked backfill candidates.
        scheduler::prioritize(&self.state, &mut decision.ready, decision.slots);
        if decision.slots > 0 && decision.ready.len() > decision.slots {
            slot.prioritize_reserved(&self.state, &mut decision.ready);
        }
        let (demands, consumers) = self.publication_demand(&decision, &private, &repository, mode);
        if !slot.capturing()
            && !publishing
            && self.start_dag_publication(&repository, &demands, consumers, mode)?
        {
            return Ok(DagPass::Wait);
        }
        if mode == DispatchMode::CurrentPrivateBatch {
            // A live Planner can observe safe deliveries, not start new work.
            if !slot.busy() {
                self.finish_dag_pass(&repository, mode)?;
            }
            return Ok(DagPass::Wait);
        }
        if decision.slots == 0 {
            return Ok(DagPass::Wait);
        }
        let refresh = self.filter_dag_inputs(
            &mut decision,
            &private,
            &repository,
            publishing,
            &demands,
            slot,
        );
        if decision.slots == 0 {
            return Ok(DagPass::Wait);
        }
        if decision.ready.is_empty() {
            if !slot.busy() {
                self.finish_dag_pass(&repository, mode)?;
            }
            return Ok(DagPass::Wait);
        }
        // A failed snapshot may leave even a single slot usable by a lower
        // ranked branch with sealed inputs. Rebuild the window before applying
        // the slot limit, including when the separate disk probe returns.
        let has_sealed_peers = decision
            .ready
            .iter()
            .any(|node| private.contains(&node.id) && !refresh.contains(&node.id));
        let sealed_fallback =
            has_sealed_peers && (retry_sealed || slot.sealed_fallback(&self.state));
        if sealed_fallback {
            decision.ready.retain(|node| !refresh.contains(&node.id));
        }
        let mut alternatives = decision
            .ready
            .split_off(decision.slots.min(decision.ready.len()));
        let mut ready = decision.ready;
        slot.filter_private(&mut ready, &mut alternatives, &private);
        if ready.is_empty() {
            return Ok(DagPass::Wait);
        }
        let mut has_private = ready.iter().any(|node| private.contains(&node.id));
        let mut capture = ready.iter().any(|node| refresh.contains(&node.id));
        // A branch with sealed inputs may use the old snapshot during a
        // sibling's refresh, even if both became ready on the same pass.
        // Request one refill after the capture starts, never while idling.
        let split_capture = capture
            && slot.can_overlap_capture()
            && ready
                .iter()
                .any(|node| private.contains(&node.id) && !refresh.contains(&node.id));
        if split_capture {
            ready.retain(|node| !private.contains(&node.id) || refresh.contains(&node.id));
        }
        let alternatives: Vec<_> = alternatives
            .into_iter()
            .filter(|node| {
                // Shared alternatives already passed the input gate and need
                // no private preparation, even after a revision or retry.
                if !private.contains(&node.id) {
                    return true;
                }
                let state = &self.state.nodes[&node.id];
                state.status == "waiting"
                    && !state.human_instruction
                    && !state.continuation
                    && state.feedback_continuation.is_none()
                    && state.edit_execution_id.is_none()
                    && (capture || !refresh.contains(&node.id))
            })
            .collect();
        let mut events = Vec::new();
        if has_private {
            if !self.private_recovery_available(&ready)? {
                return Ok(DagPass::Wait);
            }
            let prepared = self.private_environment_events(
                &repository,
                mode,
                capture,
                &ready,
                &alternatives,
                Some(preflight::DagInputs {
                    private: &private,
                    has_sealed_peers,
                    sealed_fallback,
                }),
                slot,
            );
            match prepared {
                Ok(preflight::Availability::Ready(prepared_events)) => {
                    events = prepared_events;
                    if slot.budget.as_ref().is_some_and(|budget| budget.limited) {
                        if alternatives.is_empty() {
                            scheduler::prioritize(&self.state, &mut ready, 1);
                        } else {
                            ready.extend(alternatives);
                        }
                    }
                }
                Ok(preflight::Availability::RetrySealed) => return Ok(DagPass::RetrySealed),
                Ok(preflight::Availability::SharedOnly) => {
                    // Only already eligible source jobs may bypass checkout.
                    // Private nodes stay waiting with their original binding.
                    ready.extend(alternatives);
                    ready.retain(|node| !private.contains(&node.id));
                    ready.truncate(decision.slots);
                    has_private = false;
                    capture = false;
                }
                Ok(preflight::Availability::Pending) if slot.can_dispatch_shared() => {
                    // The private probe owns no worker. Dispatch eligible
                    // peers from this ranked window against the live source.
                    ready.retain(|node| !private.contains(&node.id));
                    if ready.is_empty() {
                        return Ok(DagPass::Wait);
                    }
                    has_private = false;
                    capture = false;
                }
                Ok(preflight::Availability::Pending)
                    if split_capture && slot.capture_requested() =>
                {
                    return Ok(DagPass::Refill);
                }
                Ok(preflight::Availability::Pending) => return Ok(DagPass::Wait),
                Err(_) if self.active() || slot.busy() => return Ok(DagPass::Wait),
                Err(error) => return Err(error),
            }
        }
        // Bind rechecks only after disk admission chooses the actual candidates.
        let feedback = match self.prepare_feedback_continuations(&ready) {
            Err(_) if self.active() => return Ok(DagPass::Wait),
            result => result?,
        };
        if !publishing {
            events.push(EventKind::ExecutionBatchStarted {
                nodes: ready.iter().map(|n| n.id.clone()).collect(),
                isolated: has_private
                    || self
                        .state
                        .executions
                        .iter()
                        .any(|e| e.status == "running" && !self.state.execution_in_source(e)),
                resumed: !capture,
            });
        }
        if let Some(source) = slot.pinned_source.take() {
            self.remember_source(&self.state.run_id, &repository)?;
            self.record_source_snapshot(&mut events, source)?;
        }
        self.emit_outputs(events)?;
        slot.confirm_baseline(&self.state);
        Ok(DagPass::Ready(DispatchBatch {
            ready,
            slots: decision.slots,
            dependencies: decision.parents,
            undelivered_feedback_turns: feedback,
            resolved_repository: repository,
            target: DispatchTarget::Private,
            planned_private: Some(private),
            budget: slot.budget.take(),
        }))
    }
}
