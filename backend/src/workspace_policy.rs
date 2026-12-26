//! Planner-directed workspace selection and legacy batch isolation.
use super::*;

// Unannotated graphs predate per-node selection. Keep their original dispatch
// contract, including the replenishment bound, when replaying or resuming.
const SHARED_SOURCE_BATCH_LIMIT: usize = 3;

impl Config {
    pub(crate) fn strict_isolation_enabled(&self) -> bool {
        self.isolate_parallel_nodes && self.strict_workspace_isolation
    }

    pub(super) fn isolates_batch(&self, count: usize) -> bool {
        self.isolate_parallel_nodes
            && count > 0
            && (self.strict_workspace_isolation || count > SHARED_SOURCE_BATCH_LIMIT)
    }

    /// Size the ready group against the full worker limit. Occupied slots
    /// must not make a large group look small just before the last writer exits.
    pub(super) fn shared_refill_limit(&self, ready: usize, limit: usize) -> usize {
        if !self.isolate_parallel_nodes {
            limit
        } else if self.isolates_batch(ready.min(limit)) {
            0
        } else {
            limit.min(SHARED_SOURCE_BATCH_LIMIT)
        }
    }
}

impl Runtime {
    pub(crate) fn batch_workspaces(&self) -> bool {
        !self.is_serial()
    }

    pub(crate) fn shared_source_workspace(&self) -> bool {
        self.batch_workspaces() && self.state.isolated_workspaces == Some(false)
    }

    /// A migrated node keeps its unpublished work even if a later edit
    /// spells the implicit shared default as false. A real placement change
    /// invalidates the old head; otherwise only delivery releases it.
    pub(super) fn dag_private_workspace(&self, node: &Node) -> bool {
        node.isolated_workspace == Some(true)
            || self.state.nodes[&node.id]
                .head
                .as_ref()
                .is_some_and(|head| self.state.needs_writeback(head))
            || self.retained_private_continuation(&node.id).is_some()
    }

    /// One decision for both ready-group filtering and actual dispatch.
    pub(super) fn starts_private_batch(&self, count: usize) -> bool {
        !self.active()
            && self
                .state
                .config
                .as_ref()
                .is_some_and(|config| config.isolates_batch(count))
    }

    /// Recycling a slot and visiting it with Planner are different rights.
    /// Retain failed partial work against allocation without hiding it from repair.
    pub(super) fn allocation_workspace_reserved(&self, path: &Path, owner: Option<&str>) -> bool {
        let feedback_senders = self.state.resolved_feedback_sender_ids();
        let dag = self.state.planner_workspaces();
        (self.batch_workspaces()
            && self.state.executions.iter().any(|execution| {
                // A manual resolution belongs to the pending retry. Protect
                // its directory from sibling handoffs until that node resumes.
                if dag && execution.status == "resolved"
                    && !self.state.superseded_execution_ids.contains(&execution.id)
                {
                    return Some(execution.node.as_str()) != owner
                        && Self::same_workspace_path(Path::new(&execution.worktree), path)
                        && self
                            .state
                            .workspace_owner(execution)
                            .is_some_and(|e| e.id == execution.id)
                        && self
                            .retained_private_continuation(&execution.node)
                            .is_some_and(|e| e.id == execution.id);
                }
                // Superseding an unfinished attempt does not restore the seal
                // of the previous owner, even when it was the same node.
                if dag
                    && matches!(execution.status.as_str(), "failed" | "resolved")
                    && self.state.superseded_execution_ids.contains(&execution.id)
                    && Self::same_workspace_path(Path::new(&execution.worktree), path)
                    && self
                        .state.workspace_owner(execution)
                        .is_some_and(|e| e.id == execution.id)
                {
                    return true;
                }
                let is_latest_completed = execution.status == "completed"
                    && self
                        .state
                        .executions
                        .iter()
                        .rev()
                        .find(|candidate| {
                            candidate.node == execution.node
                                && candidate.status == "completed"
                                && !self.state.superseded_execution_ids.contains(&candidate.id)
                        })
                        .is_some_and(|latest| latest.id == execution.id);
                let unpublished_active = is_latest_completed
                    && execution.after.as_ref().is_some_and(|head| {
                        !head.is_empty()
                            && !self.state.published_heads.contains(head)
                            && (self.state.nodes.get(&execution.node).is_some_and(|node| {
                                node.status == "completed"
                                    || node.head.as_deref() == Some(head.as_str())
                            }) || feedback_senders.contains(execution.id.as_str()))
                    });
                (execution.status == "failed" || unpublished_active)
                    && Some(execution.node.as_str()) != owner
                    && !self.state.superseded_execution_ids.contains(&execution.id)
                    && self.state.nodes.get(&execution.node).is_some_and(|node| {
                        node.status != "completed" || execution.status == "completed"
                    })
                    && Self::same_workspace_path(Path::new(&execution.worktree), path)
            }))
            || self.workspace_reserved(path, owner)
    }

    /// A failed private preparation whose conflict was subsequently resolved by
    /// a `merge:<node>` continuation. Returns the completed Merger execution so
    /// the node stays in that private workspace and starts from its resolved
    /// merge commit instead of re-checking out `base` and hitting the conflict again.
    pub(super) fn repaired_node_merger(&self, node: &str) -> Option<&Execution> {
        let state = self.state.nodes.get(node)?;
        if state.status != "dirty"
            || state.edit_execution_id.is_some()
            || state
                .feedback_continuation
                .as_ref()
                .is_some_and(|input| !input.dispatched)
            || state.feedback_workspace.is_some()
        {
            return None;
        }
        let previous = self.state.latest_attempt(node)?;
        if previous.status != "failed" {
            return None;
        }
        let repository = resolve_repository(&self.root, self.state.config.as_ref()?).ok()?;
        if Self::same_workspace_path(Path::new(&previous.worktree), &repository) {
            return None;
        }
        let merger_node = format!("merge:{node}");
        for event in self.state.events.iter().rev() {
            match &event.kind {
                EventKind::MergerFinished {
                    execution_id, head, ..
                } if !head.is_empty() => {
                    if let Some(merger) = self.state.mergers.iter().find(|item| {
                        item.id == *execution_id
                            && item.node == merger_node
                            && item.status == "completed"
                            && item.after.as_deref() == Some(head.as_str())
                            && Self::same_workspace_path(
                                Path::new(&item.worktree),
                                Path::new(&previous.worktree),
                            )
                    }) {
                        return Some(merger);
                    }
                }
                EventKind::Started { execution, .. } if execution.node == node => return None,
                EventKind::Failed { node: n, .. } if n == node => return None,
                EventKind::Finished { execution_id, .. }
                    if self
                        .state
                        .executions
                        .iter()
                        .any(|e| e.id == *execution_id && e.node == node) =>
                {
                    return None;
                }
                EventKind::WorkspaceResolved { nodes, .. }
                | EventKind::Invalidated { nodes, .. }
                | EventKind::ConversationEdited { nodes, .. }
                    if nodes.iter().any(|n| n == node) =>
                {
                    return None;
                }
                EventKind::GraphRevised { invalidated, .. }
                | EventKind::ManualGraphRevised { invalidated, .. }
                    if invalidated.iter().any(|n| n == node) =>
                {
                    return None;
                }
                EventKind::PlannerWorkspaceSnapshotted {
                    invalidated,
                    detached: false,
                    ..
                } if invalidated.iter().any(|n| n == node) => return None,
                _ => {}
            }
        }
        None
    }

    /// Every unfinished private member holds the batch's delivery barrier.
    /// Failure, interruption and manual input resolution are not task results.
    fn unfinished_private_execution(&self, node: &str) -> Option<&Execution> {
        if !self.batch_workspaces() {
            return None;
        }
        let state = self.state.nodes.get(node)?;
        if state
            .feedback_continuation
            .as_ref()
            .is_some_and(|input| !input.dispatched)
        {
            return None; // old partial files were invalidated, only history survives
        }
        let previous = self.state.latest_attempt(node)?;
        let queued =
            state.continuation || (state.human_instruction && !state.pending_messages.is_empty());
        let repaired_merger = self.repaired_node_merger(node).is_some();
        let failed = previous.status == "failed"
            && (queued
                || repaired_merger
                || state.status == "failed"
                || (state.status == "blocked" && self.state.node_has_own_blocked_failure(node)));
        let resolved = previous.status == "resolved"
            && self
                .state
                .events
                .iter()
                .rev()
                .find_map(|event| match &event.kind {
                    EventKind::WorkspaceResolved {
                        execution_id, head, ..
                    } if execution_id == &previous.id => Some(head),
                    _ => None,
                })
                .is_some_and(|head| {
                    state.head.as_ref() == Some(head) && !self.state.published_heads.contains(head)
                });
        // Ordinary completed/running source nodes have no private recovery to
        // validate. Reject them before touching the source binding or paths.
        if state.edit_execution_id.is_some() || !(failed || resolved) {
            return None;
        }
        let repository = resolve_repository(&self.root, self.state.config.as_ref()?).ok()?;
        (!Self::same_workspace_path(Path::new(&previous.worktree), &repository)).then_some(previous)
    }

    /// Recovery and new human turns stay private, even with only one member
    /// left. A resolved input also needs its node task to finish before delivery.
    pub(super) fn retained_private_continuation(&self, node: &str) -> Option<&Execution> {
        let previous = self.unfinished_private_execution(node)?;
        let state = self.state.nodes.get(node)?;
        (state.continuation
            || (state.human_instruction && !state.pending_messages.is_empty())
            || previous.status == "resolved"
            || self.repaired_node_merger(node).is_some())
            .then_some(previous)
    }

    /// A retained unfinished writer may run beside an already-started handoff
    /// only when neither its directory nor its execution is a publication input.
    /// Completed inputs, recovery capture, history edits and source writers stay
    /// behind the publication barrier. No isolation decision is made here.
    pub(super) fn private_continuation_during_publication(&self, node: &str) -> bool {
        self.unfinished_private_execution(node)
            .is_some_and(|previous| self.state.retry_during_publication(previous))
    }

    pub(super) fn private_continuation_clear_of(&self, node: &str, heads: &[String]) -> bool {
        self.unfinished_private_execution(node)
            .is_some_and(|previous| self.state.prepared_retry_clear_of(previous, heads, &[]))
    }

    /// Use the same complete topology layers as the overview, not the worker
    /// cap's subset. Legacy groups spanning layers also retain the intervening
    /// layers, so an unstarted dependency cannot be excluded from their scope.
    pub(super) fn topology_batch(&self, nodes: &[String]) -> Vec<String> {
        let Some(plan) = &self.state.plan else {
            return nodes.to_vec();
        };
        let members: BTreeSet<_> = nodes.iter().collect();
        let mut layers = plan.execution_batches.iter().enumerate()
            .filter(|(_, layer)| layer.iter().any(|name| members.contains(name)))
            .map(|(index, _)| index);
        let Some(first) = layers.next() else {
            return nodes.to_vec();
        };
        let last = layers.next_back().unwrap_or(first);
        plan.execution_batches[first..=last]
            .iter()
            .flatten()
            .cloned()
            .collect()
    }

    /// Scheduler readiness excludes failed dependencies and live writers.
    /// A single node stop holds delivery, but only a Run stop holds all branches.
    pub(super) fn can_pipeline_private(&self, mode: DispatchMode) -> bool {
        mode == DispatchMode::Normal
            && self.state.phase == "running"
            && self.state.isolated_workspaces == Some(true)
            && !self.state.stop_requested
            && !self.latest_source_head().is_empty()
    }

    pub(super) fn has_private_input(&self, parents: &[String]) -> bool {
        let dag = self.state.planner_workspaces();
        parents.iter().any(|parent| {
            (dag || self.state.private_batch.contains(parent))
                && self.state.nodes[parent].head.as_ref().is_some_and(|head| {
                    self.state.needs_writeback(head)
                })
        })
    }

    /// Dependency readiness and feedback gates have already been checked.
    /// Only start ordinary new work from a concrete private input. In particular,
    /// a feedback sender must not invalidate an as-yet unpublished target.
    pub(super) fn private_pipeline_candidate(&self, id: &str, parents: &[String]) -> bool {
        let node = &self.state.nodes[id];
        node.status == "waiting"
            && !node.continuation
            && !node.human_instruction
            && node.feedback_continuation.is_none()
            && node.edit_execution_id.is_none()
            && self.has_private_input(parents)
            && !self.state.graph.edges.iter().any(|edge| edge.feedback && edge.from == id)
    }

    /// Keep unfinished prerequisite layers schedulable: a whole layer can
    /// contain blocked peers whose parents are outside the original dispatch.
    fn private_batch_scope(&self, nodes: &[String]) -> Vec<String> {
        let mut scope: Vec<_> = nodes
            .iter()
            .filter(|name| self.state.nodes.contains_key(*name))
            .cloned()
            .collect();
        let parents = crate::compiler::DependencyIndex::parents(&self.state.graph);
        loop {
            // Visit shared prerequisites once, even for a very wide layer.
            let mut required = parents.reachable(scope.iter().map(String::as_str));
            required.retain(|parent| self.state.nodes.get(parent)
                .is_some_and(|node| node.status != "completed"));
            required.extend(scope.iter().cloned());
            let next = self.topology_batch(&required.into_iter().collect::<Vec<_>>());
            if next == scope {
                return scope;
            }
            scope = next;
        }
    }

    /// A prerequisite already executing in source must recover there, not fork
    /// into a private slot just because its consumers have a held batch. Prove
    /// its mode from the dispatch event; a matching path alone grants nothing.
    pub(super) fn source_batch_recovery(&self, node: &str) -> bool {
        if !self.state.private_batch.iter().any(|name| name == node) {
            return false;
        }
        let Some(state) = self.state.nodes.get(node) else {
            return false;
        };
        if !state.continuation && !(state.human_instruction && !state.pending_messages.is_empty()) {
            return false;
        }
        if state.edit_execution_id.is_some()
            || state.feedback_workspace.is_some()
            || state
                .feedback_continuation
                .as_ref()
                .is_some_and(|input| !input.dispatched)
        {
            return false;
        }
        let Some(previous) = self.state.latest_attempt(node) else {
            return false;
        };
        if previous.status != "failed" {
            return false;
        }
        let Some(config) = &self.state.config else {
            return false;
        };
        let Ok(repository) = resolve_repository(&self.root, config) else {
            return false;
        };
        if !Self::same_workspace_path(Path::new(&previous.worktree), &repository) {
            return false;
        }
        let Some(start) = self.state.events.iter().position(|event| {
            matches!(&event.kind,
            EventKind::Started { execution, .. } if execution.id == previous.id)
        }) else {
            return false;
        };
        self.state.events[..start]
            .iter()
            .rev()
            .find_map(|event| match &event.kind {
                EventKind::ExecutionBatchStarted {
                    nodes, isolated, ..
                } => Some(!isolated && nodes.iter().any(|name| name == node)),
                _ => None,
            })
            .unwrap_or(false)
    }

    pub(super) fn restore_private_batch(&mut self) -> Result<(), String> {
        if !self.batch_workspaces()
            || matches!(
                self.state.phase.as_str(),
                "publishing" | "merging" | "publication_failed"
            )
        {
            return Ok(());
        }
        if !self.state.private_batch.is_empty() {
            // Only the original cohort selects whole layers. A later join is
            // not permission to pull its peers (especially feedback senders)
            // into this delivery group when the graph is edited or reopened.
            let (mut exact, seeds): (Vec<_>, Vec<_>) = self
                .state
                .private_batch
                .iter()
                .filter(|id| self.state.nodes.contains_key(*id))
                .cloned()
                .partition(|id| self.state.private_pipeline.contains(id));
            let mut layers = self.private_batch_scope(&seeds);
            if !exact.is_empty() {
                layers.retain(|id| !self.state.private_pipeline.contains(id));
                // A revision may give an admitted node a new prerequisite.
                // Include only the missing inputs, never their unrelated peers.
                let parents = crate::compiler::DependencyIndex::parents(&self.state.graph);
                let required = parents.reachable(exact.iter().map(String::as_str));
                let members: BTreeSet<_> = layers.iter().chain(&exact).cloned().collect();
                exact.extend(required.into_iter().filter(|id| {
                    !members.contains(id) && self.state.nodes[id].status != "completed"
                }));
            }
            if !layers.iter().chain(&exact).eq(&self.state.private_batch) {
                let mut events = vec![EventKind::PrivateBatchSelected { nodes: layers }];
                if !exact.is_empty() {
                    events.push(EventKind::PrivateBatchExtended { nodes: exact });
                }
                self.emit_outputs(events)?;
            }
            if self.state.private_batch.is_empty() {
                return Ok(());
            }
            // Unchanged/no-op results can already be delivered. Do not strand
            // subsequent work behind a batch with no publication left to do.
            if self.state.private_batch.iter().all(|name| {
                self.state.nodes.get(name).is_none_or(|node| {
                    node.status == "completed"
                        && node.head.as_ref().is_none_or(|head| {
                            head.is_empty() || self.state.published_heads.contains(head)
                        })
                })
            }) {
                self.emit(EventKind::PrivateBatchSelected { nodes: vec![] })?;
            }
            return Ok(());
        }
        Ok(())
    }

    pub(super) fn private_recovery_available(&self, ready: &[Node]) -> Result<bool, String> {
        for node in ready {
            if let Some(previous) = self.retained_private_continuation(&node.id) {
                if self
                    .state.workspace_owner(previous)
                    .is_none_or(|owner| owner.id != previous.id)
                {
                    return Err("Retained unfinished workspace was reassigned; refusing to resume another execution's files".into());
                }
                if self.path_is_running(Path::new(&previous.worktree)) {
                    return Ok(false);
                }
            }
        }
        Ok(true)
    }

    pub(super) fn include_pending_result(&self, heads: &mut BTreeSet<String>) {
        // A business entry is a separate writer: its accepted result advances
        // current code without rewriting any node execution's historical `after`.
        if let Some(result) = self
            .state
            .result_execution
            .as_ref()
            .filter(|execution| execution.status == "completed")
            .and_then(|execution| execution.result.as_ref())
        {
            let head = &result.code_ref;
            if !head.is_empty()
                && self.state.published_head.as_ref() != Some(head)
                && !self.state.published_heads.contains(head)
            {
                heads.insert(head.clone());
            }
        }
    }

    /// Shared source workers may refill free slots without draining siblings.
    /// Private writers must all succeed before delivery or workspace switching.
    /// Explicit retries preserve unfinished work privately, never publish it.
    /// Return the admitted binding for this scheduling pass only; each worker
    /// still revalidates it immediately before performing filesystem work.
    pub(super) fn prepare_execution_batch(
        &mut self,
        ready: &[Node],
        alternatives: &[Node],
        mode: DispatchMode,
        preflight: &mut BatchPreflight,
    ) -> Result<Option<PathBuf>, String> {
        if matches!(self.state.phase.as_str(), "publishing" | "merging") {
            if ready.is_empty()
                || !ready
                    .iter()
                    .all(|node| self.private_continuation_during_publication(&node.id))
            {
                return Ok(None);
            }
            return resolve_repository(
                &self.root,
                self.state.config.as_ref().ok_or("Missing config")?,
            )
            .map(Some);
        }
        let active = self.active();
        let source_recovery = !ready.is_empty()
            && ready
                .iter()
                .all(|node| self.source_batch_recovery(&node.id));
        if source_recovery {
            if active
                && (!self.shared_source_workspace()
                    || self
                        .state
                        .result_execution
                        .as_ref()
                        .is_some_and(|e| e.status == "running")
                    || self.state.mergers.iter().any(|e| e.status == "running"))
            {
                return Ok(None);
            }
            let repository = resolve_repository(
                &self.root,
                self.state.config.as_ref().ok_or("Missing config")?,
            )?;
            if self.state.executions.iter().any(|e| {
                e.status == "running"
                    && !Self::same_workspace_path(Path::new(&e.worktree), &repository)
            }) {
                return Ok(None);
            }
            // Keep the pending private delivery group. `resumed` on a source
            // dispatch records this temporary recovery, not a new shared batch.
            self.emit(EventKind::ExecutionBatchStarted {
                nodes: ready.iter().map(|node| node.id.clone()).collect(),
                isolated: false,
                resumed: true,
            })?;
            return Ok(Some(repository));
        }
        let retained = !ready.is_empty()
            && ready
                .iter()
                .all(|node| self.retained_private_continuation(&node.id).is_some());
        let private_dispatch =
            retained || (!self.state.private_batch.is_empty() && !ready.is_empty());
        if active
            && (ready.is_empty()
                || (!private_dispatch && !self.shared_source_workspace())
                || (private_dispatch && self.shared_source_workspace())
                || (!private_dispatch && self.state.mergers.iter().any(|e| e.status == "running"))
                || self.state.phase == "launching_result"
                || self
                    .state
                    .result_execution
                    .as_ref()
                    .is_some_and(|e| e.status == "running"))
        {
            return Ok(None);
        }
        let config = self.state.config.as_ref().ok_or("Missing config")?;
        let repository = match resolve_repository(&self.root, config) {
            // An invalid source cannot admit replenishment. Let existing workers
            // drain before surfacing the admission error, otherwise the driver's
            // error path would discard their completion channel and log writer.
            Err(_) if active => return Ok(None),
            result => result?,
        };
        if active
            && (private_dispatch && self.path_is_running(&repository)
                || !private_dispatch
                    && self.state.executions.iter().any(|execution| {
                        execution.status == "running"
                            && !Self::same_workspace_path(
                                Path::new(&execution.worktree),
                                &repository,
                            )
                    }))
        {
            return Ok(None);
        }
        // Private siblings may refill slots and retry independently.
        // Delivery still waits for every member and all live writers.
        if private_dispatch {
            if !self.private_recovery_available(ready)? {
                return Ok(None);
            }
            let recovered_source = self.shared_source_workspace()
                && self
                    .state
                    .events
                    .iter()
                    .rev()
                    .find_map(|event| match &event.kind {
                        EventKind::ExecutionBatchStarted {
                            isolated, resumed, ..
                        } => Some(!isolated && *resumed),
                        _ => None,
                    })
                    .unwrap_or(false);
            // Restarting after a source prerequisite resets the source head
            // below, so budget a new snapshot, not the old pinned baseline.
            let preflight::Availability::Ready(mut events) = self.private_environment_events(
                &repository, mode, recovered_source, ready, alternatives, None, preflight,
            )? else {
                return Ok(None);
            };
            let mut nodes: Vec<_> = ready.iter().map(|node| node.id.clone()).collect();
            if preflight.budget.as_ref().is_some_and(|budget| budget.limited) {
                nodes.extend(alternatives.iter().map(|node| node.id.clone()));
            }
            if self.state.private_batch.is_empty() {
                events.push(EventKind::PrivateBatchSelected {
                    nodes: self.private_batch_scope(&nodes),
                });
            }
            events.push(EventKind::ExecutionBatchStarted {
                nodes,
                isolated: true,
                // Unstarted consumers must see a prerequisite's completed
                // source edits. Prepared retries still pin their own inputs.
                resumed: !recovered_source,
            });
            // Recovery has the same durable boundary as a fresh private batch.
            self.emit_outputs(events)?;
            return Ok(Some(repository));
        }
        // Unstarted/blocked peers left behind by the worker cap also belong to
        // this batch. An idle subset is never permission for partial delivery.
        if self.state.private_batch.iter().any(|name| {
            self.state
                .nodes
                .get(name)
                .is_some_and(|node| node.status != "completed")
        }) || self
            .state
            .nodes
            .keys()
            .any(|node| self.unfinished_private_execution(node).is_some())
        {
            if !active && mode == DispatchMode::Normal && self.state.phase != "needs_attention" {
                self.emit(EventKind::Settled)?;
            }
            return Ok(None);
        }
        let scope = (!self.state.private_batch.is_empty())
            .then(|| self.state.private_batch.iter().cloned().collect());
        let mut heads = self.state.undelivered_private_heads(scope.as_ref(), Some(&repository));
        self.include_pending_result(&mut heads);
        // Never create new recovery-capture handoffs. The worker can still
        // replay an old durable handoff, but new delivery contains results only.
        if !heads.is_empty() {
            // Even source-native replenishment cannot publish over live writers.
            if mode != DispatchMode::DeferPublication && !active {
                let heads = heads.into_iter().collect::<Vec<_>>();
                // A first publication also protects earlier direct-source work.
                // Don't retroactively make an accepted draft deletion illegal.
                if mode == DispatchMode::CurrentPrivateBatch
                    && self.state.preview_graph.as_ref().is_some_and(|draft| {
                        self.removes_delivery_inputs(draft, &heads)
                    })
                {
                    return Ok(None);
                }
                self.emit_outputs(vec![
                    EventKind::BatchHandoffRequested {
                        recovery_execution_ids: vec![],
                        consumers: None,
                    },
                    EventKind::PublicationStarted {
                        repository: repository.to_string_lossy().into_owned(),
                        heads,
                    },
                ])?;
            }
            return Ok(None);
        }
        if ready.is_empty() {
            return Ok(Some(repository));
        }

        let isolated = self.starts_private_batch(ready.len());
        let nodes: Vec<_> = ready.iter().map(|node| node.id.clone()).collect();
        let mut events = if isolated {
            let preflight::Availability::Ready(mut prepared) = self.private_environment_events(
                &repository, mode, true, ready, &[], None, preflight,
            )? else {
                return Ok(None);
            };
            prepared.push(EventKind::PrivateBatchSelected {
                nodes: self.private_batch_scope(&nodes),
            });
            prepared
        } else {
            Vec::new()
        };
        events.push(EventKind::ExecutionBatchStarted {
            nodes,
            isolated,
            resumed: false,
        });
        self.emit_outputs(events)?;
        Ok(Some(repository))
    }
}
