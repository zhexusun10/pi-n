//! Dependency-driven dispatch for graphs with explicit workspace choices.
//! A scheduling pass reserves worker slots, never a layer or a delivery group.
//! Sealed results remain usable by private consumers until a source reader
//! actually needs them. Publication is a separate, source-exclusive writer.
use super::*;
use crate::scheduler::dag::{self as plan, Action, Delivery, ProbeResult, Selection, Terminals};
use crate::scheduler::{batch, DispatchMode};

enum DagPass {
    Wait,
    Refill,
    RetrySealed,
    Ready(DispatchBatch),
}

impl Runtime {
    pub(in crate::runtime) fn dependency_ancestors_in(graph: &Graph, node: &str) -> BTreeSet<String> {
        crate::compiler::DependencyIndex::parents(graph).reachable([node])
    }

    pub(super) fn dag_feedback_edge(&self, node: &str) -> Option<&Edge> {
        self.state.graph.edges.iter().find(|edge| edge.feedback && edge.from == node)
    }

    fn scheduling_decision(
        &mut self,
        pending_sources: &[&str],
    ) -> Result<plan::Decision, String> {
        let decision_start = std::time::Instant::now();
        let mut decision = plan::decide_pending(
            &self.state,
            pending_sources,
            self.state
                .config
                .as_ref()
                .ok_or("Missing config")?
                .max_parallel,
        );
        if trace_enabled() {
            eprintln!(
                "[Pi^n] [Scheduler] decision_us={} ready={} slots={available}",
                decision_start.elapsed().as_micros(),
                decision.ready.len(),
                available = decision.slots
            );
        }
        self.emit_outputs(
            decision
                .blocked
                .drain(..)
                .map(|node| EventKind::Blocked {
                    node,
                    error: ExecutionFailure::upstream_blocked(),
                })
                .collect(),
        )?;
        Ok(decision)
    }

    fn preview_affected(&self, mode: DispatchMode) -> BTreeSet<String> {
        self.state
            .preview_graph
            .as_ref()
            .filter(|_| mode == DispatchMode::PublicationOnly)
            .map(|draft| self.revision_affected(draft))
            .unwrap_or_default()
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
        if mode == DispatchMode::PublicationOnly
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
                consumers,
            },
            EventKind::PublicationStarted {
                repository: repository.to_string_lossy().into_owned(),
                heads: heads.to_vec(),
            },
        ])?;
        Ok(true)
    }

    /// Materialize only the selected scope. Path aliases and physical input
    /// ownership have to be checked here, immediately before publication.
    fn finish_dag_pass(&mut self, repository: &Path, mode: DispatchMode) -> Result<(), String> {
        let editing = self.preview_affected(mode);
        let mut heads = match plan::terminals(&self.state, mode, self.active(), &editing) {
            Terminals::Wait => return Ok(()),
            Terminals::All => self.state.undelivered_private_heads(None, Some(repository)),
            Terminals::Unaffected(scope) => {
                self.state
                    .undelivered_private_heads_matching(Some(repository), |execution| {
                        scope.contains(&execution.node)
                            || (self.state.is_standalone(execution)
                                && !editing.contains(&execution.node))
                    })
            }
        };
        self.include_pending_result(&mut heads);
        match plan::delivery(&self.state, mode, !heads.is_empty(), true, false) {
            Delivery::Publish => {
                let heads: Vec<_> = heads.into_iter().collect();
                self.start_dag_publication(repository, &heads, vec![], mode)?;
            }
            Delivery::Settle => self.emit(EventKind::Settled)?,
            Delivery::Wait => {}
        }
        Ok(())
    }

    fn dag_workspace_facts(
        &self,
        repository: &Path,
        private: &BTreeSet<String>,
        demands: &[String],
    ) -> plan::WorkspaceFacts {
        let publishing = batch::publishing(&self.state);
        let mut retained = BTreeSet::new();
        let mut retry_clear = BTreeSet::new();
        for id in private {
            if self.retained_private_continuation(id).is_some() {
                retained.insert(id.clone());
            }
            let clear = if publishing {
                self.private_continuation_during_publication(id)
            } else {
                !demands.is_empty() && self.private_continuation_clear_of(id, demands)
            };
            if clear {
                retry_clear.insert(id.clone());
            }
        }
        plan::WorkspaceFacts {
            source_running: self.path_is_running(repository),
            missing_base: self.latest_source_head().is_empty(),
            retained,
            retry_clear,
        }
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
            let config = self.state.effective_execution_config().ok_or("Missing execution config")?;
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
        decision: plan::Decision,
        mode: DispatchMode,
        slot: &mut BatchPreflight,
        retry_sealed: bool,
    ) -> Result<DagPass, String> {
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
        let probes = slot.dag_probes(&self.state, self.epoch, mode, &decision.ready);
        let ranked = plan::rank(&self.state, decision, private, probes);
        let demand = ranked.demand(&self.state, &self.preview_affected(mode));
        let mut heads = if demand.scope.is_empty() {
            BTreeSet::new()
        } else {
            self.state
                .undelivered_private_heads(Some(&demand.scope), Some(&repository))
        };
        self.include_pending_result(&mut heads);
        let heads: Vec<_> = heads.into_iter().collect();
        if plan::delivery(
            &self.state,
            mode,
            !heads.is_empty(),
            false,
            slot.capturing(),
        ) == Delivery::Publish
            && self.start_dag_publication(&repository, &heads, demand.consumers, mode)?
        {
            return Ok(DagPass::Wait);
        }
        let facts = self.dag_workspace_facts(&repository, ranked.private(), &heads);
        let batch = match ranked.select(&self.state, mode, &heads, facts, retry_sealed) {
            Selection::Wait => return Ok(DagPass::Wait),
            Selection::CheckTerminals => {
                self.finish_dag_pass(&repository, mode)?;
                return Ok(DagPass::Wait);
            }
            Selection::Batch(batch) => batch,
        };
        let mut admission = None;
        let outcome = if batch.has_private() {
            if !self.private_recovery_available(&batch.window.ready)? {
                return Ok(DagPass::Wait);
            }
            match self.private_environment_events(
                &repository,
                mode,
                batch.capture,
                &batch.window.ready,
                &batch.window.alternatives,
                &batch,
                slot,
            ) {
                Ok(preflight::Availability::Ready(prepared)) => {
                    let limited = prepared.budget.limited;
                    admission = Some(prepared);
                    ProbeResult::Ready { limited }
                }
                Ok(preflight::Availability::Fallback(fallback)) => ProbeResult::Fallback(fallback),
                Ok(preflight::Availability::Pending) => slot.pending_dag(),
                Err(_) if self.active() || slot.busy() => return Ok(DagPass::Wait),
                Err(error) => return Err(error),
            }
        } else {
            ProbeResult::Ready { limited: false }
        };
        let batch = match batch.resolve(&self.state, outcome) {
            Action::Wait => return Ok(DagPass::Wait),
            Action::Refill => return Ok(DagPass::Refill),
            Action::RetrySealed => return Ok(DagPass::RetrySealed),
            Action::Admit(batch) => batch,
        };
        let has_private = batch.has_private();
        let ready = batch.window.ready;
        // Bind rechecks only after disk admission chooses the actual candidates.
        match self.prepare_feedback_continuations(&ready) {
            Err(_) if self.active() => return Ok(DagPass::Wait),
            result => result?,
        };
        let (mut events, budget, pinned_source) = match admission {
            Some(quote) => (quote.events, Some(quote.budget), quote.pinned_source),
            None => (Vec::new(), None, None),
        };
        if !batch::publishing(&self.state) {
            events.push(EventKind::ExecutionBatchStarted {
                nodes: ready.iter().map(|n| n.id.clone()).collect(),
                isolated: has_private
                    || self
                        .state
                        .executions
                        .iter()
                        .any(|e| e.status == "running" && !self.state.execution_in_source(e)),
                resumed: !batch.capture,
            });
        }
        if let Some(source) = pinned_source {
            self.remember_source(&self.state.run_id, &repository)?;
            self.record_source_snapshot(&mut events, source)?;
        }
        self.emit_outputs(events)?;
        slot.confirm_baseline(&self.state);
        Ok(DagPass::Ready(DispatchBatch {
            ready,
            slots: batch.window.slots,
            dependencies: batch.window.parents,
            resolved_repository: repository,
            placement: Placement::Dag {
                private: batch.private,
                isolated_workspaces_enabled: self.state.config.as_ref().ok_or("Missing graph config")?
                    .isolated_workspaces_enabled,
            },
            budget,
        }))
    }
}

#[cfg(test)]
#[test]
fn single_source_task_keeps_compile_approval_and_isolation_policy() {
    for enabled in [true, false] {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        fs::create_dir(&source).unwrap();
        let mut runtime = Runtime::open(&temp.path().join("data")).unwrap();
        let config = serde_json::from_value(serde_json::json!({
            "repository": source, "model": "test/default", "isolatedWorkspacesEnabled": enabled,
            "roleModels": { "nodeAgent": { "model": "test/node" }, "planner": { "model": "test/planner" } }
        })).unwrap();
        let graph = Graph {
            nodes: vec![Node {
                id: "task".into(), task: "one task".into(), isolated_workspace: Some(false),
            }],
            edges: Vec::new(),
        };
        runtime.create(graph, config).unwrap();
        let proposal = runtime.state.event_cursor();
        assert!(runtime.jobs().unwrap().is_empty());
        assert_eq!(runtime.state.event_cursor(), proposal);
        runtime.approve().unwrap();
        let job = runtime.jobs().unwrap().remove(0);
        assert!(job.in_source() && job.config.environment.is_none());
        assert_eq!(job.isolated_workspaces_enabled, Some(enabled));
        assert_eq!(job.config.node_agent_settings().model, "test/node");
        assert!(!job.config.role_models.contains_key("planner"));
        assert!(runtime.state.approved() && runtime.state.plan.is_some());
    }
}
