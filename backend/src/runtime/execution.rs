//! Runtime execution operations.
use super::plan::{EnvironmentPlan, InputPlan, SessionPlan, WorkspacePlan};
use super::*;
use crate::scheduler::batch::{self, DispatchTarget, Placement};
use crate::scheduler::{DirectStep, DispatchMode, ExecutionStrategy};

mod admission;
mod dag;
mod dag_workspace;
mod direct;
mod recovery;
mod retry;
use admission::{Admission, Location, Request, Workspace, WorkspaceInput};
use recovery::Recovery;

/// Started transactions in a pass are independent. A failure closes
/// admission, but never turns the already committed prefix into an error.
#[derive(Default)]
pub(crate) struct DispatchPass {
    pub(crate) jobs: Vec<Job>,
    pub(crate) baselines: crate::file_changes::DeferredBaselines,
    pub(crate) next: DispatchNext,
}

#[derive(Default)]
pub(crate) enum DispatchNext {
    #[default]
    Wait,
    Refill,
    Halt(String),
}

/// Frozen inputs for one admission pass. Per-node choices still observe slots
/// reserved by the preceding Started transactions in this batch.
struct DispatchBatch {
    ready: Vec<Node>,
    slots: usize,
    dependencies: BTreeMap<String, Vec<String>>,
    resolved_repository: PathBuf,
    placement: Placement,
    budget: Option<disk::Budget>,
}

impl Runtime {
    pub fn jobs(&mut self) -> Result<Vec<Job>, String> {
        self.jobs_with_publication(true)
    }

    /// Keep only undelivered inputs from this write-back. Re-merging a
    /// published head can fail once its internal objects have been reclaimed.
    pub(super) fn undelivered_heads(published: &[String], heads: &[String]) -> Vec<String> {
        heads
            .iter()
            .filter(|head| !published.contains(head))
            .cloned()
            .collect()
    }

    /// Synchronous callers can defer publication and settlement independently
    /// of the driver's narrower live-Planner dispatch policy.
    pub fn jobs_with_publication(&mut self, allow_publication: bool) -> Result<Vec<Job>, String> {
        self.jobs_with_pending_feedback(allow_publication, &[])
    }

    pub(crate) fn jobs_with_pending_feedback(
        &mut self,
        allow_publication: bool,
        pending_sources: &[&str],
    ) -> Result<Vec<Job>, String> {
        let mut jobs = Vec::new();
        let mode = if allow_publication && pending_sources.is_empty() {
            DispatchMode::Normal
        } else {
            DispatchMode::DeferPublication
        };
        if let Err(error) = self.collect_jobs(mode, pending_sources, &mut jobs) {
            if jobs.is_empty() {
                return Err(error);
            }
            // Synchronous callers must service the committed prefix first.
            // Unadmitted nodes remain ready for a subsequent scheduling pass.
            eprintln!("Partial dispatch; remaining nodes not admitted: {error}");
        }
        Ok(jobs)
    }

    /// Capture the Planner's scheduling hold and the committed jobs under
    /// the same Run lock. A Planner edit owns the write side and may itself
    /// need Runtime; never wait here for that edit to finish.
    pub(crate) fn driver_pass(&mut self, planning: bool, preflight: &mut BatchPreflight) -> DispatchPass {
        let mut pass = DispatchPass::default();
        // Only Compile can own a Planner scheduling hold.
        let planning = planning && !self.state.is_direct();
        let gate = planning.then(|| self.planner_batch_gate.upgrade()).flatten();
        let mode = if planning { DispatchMode::PublicationOnly } else { DispatchMode::Normal };
        let _read = if planning {
            let Some(guard) = gate.as_ref().and_then(|gate| gate.try_read().ok()) else {
                return pass;
            };
            Some(guard)
        } else {
            None
        };
        let result = self.collect_dispatch(
            mode, &[], &mut pass.jobs, Some(&mut pass.baselines), Some(preflight),
        );
        pass.next = match result {
            Err(error) => DispatchNext::Halt(error),
            // A private launch can release other eligible work. Rerank
            // once, not on every pass through a busy physical slot.
            Ok(rerank) if rerank || pass.jobs.iter().any(|job| !job.in_source()) => DispatchNext::Refill,
            Ok(_) => DispatchNext::Wait,
        };
        pass
    }

    /// A job is handed to the caller as soon as its Started transaction commits.
    /// A later admission error must never drop reservations that already exist.
    pub(crate) fn collect_jobs(
        &mut self,
        mode: DispatchMode,
        pending_sources: &[&str],
        jobs: &mut Vec<Job>,
    ) -> Result<(), String> {
        self.collect_dispatch(mode, pending_sources, jobs, None, None)
            .map(|_| ())
    }

    /// True asks the driver to rerank after launching jobs or a new capture
    /// with independent, already sealed peers.
    pub(crate) fn collect_dispatch(
        &mut self,
        mode: DispatchMode,
        pending_sources: &[&str],
        jobs: &mut Vec<Job>,
        baselines: Option<&mut crate::file_changes::DeferredBaselines>,
        preflight: Option<&mut BatchPreflight>,
    ) -> Result<bool, String> {
        if !self.state.is_direct() {
            if let Some(reason) = self.publication_verification() {
                return Err(reason.to_owned());
            }
        }
        match ExecutionStrategy::select(&self.state, mode) {
            ExecutionStrategy::Wait => Ok(false),
            ExecutionStrategy::Direct(step) => {
                self.dispatch_direct(step, jobs, baselines)?;
                Ok(false)
            }
            ExecutionStrategy::Dag => {
                self.drain_feedback()?;
                self.dispatch_dag(mode, pending_sources, jobs, baselines, preflight)
            }
        }
    }

    /// Returns whether admission durably blocked a candidate. Busy workspaces
    /// and temporary disk limits are not progress and must not trigger a spin.
    fn bind_dispatch_batch(
        &mut self,
        batch: DispatchBatch,
        config: &ExecutionConfig,
        jobs: &mut Vec<Job>,
        mut baselines: Option<&mut crate::file_changes::DeferredBaselines>,
        other_preflight: bool,
    ) -> Result<bool, String> {
        let mut blocked = false;
        let DispatchBatch {
            ready,
            mut slots,
            mut dependencies,
            resolved_repository,
            placement,
            mut budget,
        } = batch;
        let mut deferred: Option<disk::Shortage> = None;
        // Keep the private environment in Run history, not in source jobs.
        let mut source_config = config.clone();
        source_config.environment = None;
        for node in ready {
            if slots == 0 {
                break;
            }
            let target = placement.target(&node.id);
            let private = target == DispatchTarget::Private;
            let parents = dependencies.remove(&node.id).unwrap_or_default();
            let pipelined = private && self.has_private_input(&parents);
            let request = Request {
                node: &node,
                pipelined,
                config: if private { config } else { &source_config },
                isolated_workspaces_enabled: placement.isolated_workspaces_enabled(),
                target,
                budget: budget.as_ref().filter(|_| private),
                repository: &resolved_repository,
                parents,
            };
            // Observing a dead child can consume a launch pin. Finish
            // that maintenance before borrowing the Run for admission.
            #[cfg(not(feature = "fixture"))]
            self.check_launch_exit(&node.id);
            match self.plan_admission(request)? {
                Admission::Busy => continue,
                Admission::Blocked(error) => {
                    self.emit(EventKind::Blocked {
                        node: node.id,
                        error: ExecutionFailure::new(FailureKind::Admission, error.into_message()),
                    })?;
                    blocked = true;
                }
                Admission::Ready {
                    events,
                    mut job,
                } => {
                    let permit = if let Some(budget) = budget.as_mut().filter(|_| private) {
                        match budget.claim(&job) {
                            Ok(permit) => permit,
                            Err(shortage) => {
                                // A smaller copy or an in-place recovery can
                                // still fit. Report the least space needed.
                                if deferred
                                    .as_ref()
                                    .is_none_or(|old| shortage.required < old.required)
                                {
                                    deferred = Some(shortage);
                                }
                                continue;
                            }
                        }
                    } else {
                        None
                    };
                    self.commit_batch(events, baselines.as_deref_mut())?;
                    if let Some(permit) = permit {
                        job.checkout_ticket = Some(permit.ticket());
                        self.disk_permits.insert(job.execution.id.clone(), permit);
                    }
                    jobs.push(*job);
                    slots -= 1;
                }
            }
        }
        if let Some(shortage) = deferred {
            if jobs.is_empty() && !self.active() && !other_preflight {
                self.emit(shortage.event())?;
            }
        }
        Ok(blocked)
    }

    fn bind_execution(
        &self,
        request: &Request<'_>,
        recovery: &Recovery<'_>,
        location: Location,
    ) -> (Execution, SessionPlan, ExecutionConfig) {
        let node = request.node;
        let Location {
            worktree,
            before,
            lineage: workspace_lineage,
        } = location;
        // Borrow the reserved identities during scheduling. The host stays
        // with the Run through worker creation, Stop and preparation.
        #[cfg(not(feature = "fixture"))]
        let home = if request.target == DispatchTarget::Direct && self.state.executions.is_empty() {
            self.direct_opening().and_then(|first| first.first_execution()).map(str::to_owned)
        } else {
            None
        };
        #[cfg(feature = "fixture")]
        let home: Option<String> = None;
        let (session, session_id) = recovery.bind_session(
            &self.state, Path::new(&worktree), home.as_ref().map(|_| self.state.run_id.as_str()),
        );
        let mut execution = Execution {
            merger_target: None,
            id: home.unwrap_or_else(|| Uuid::new_v4().to_string()),
            node: node.id.clone(),
            revision: self.state.nodes[&node.id].revision,
            attempt: recovery.continued_attempt.unwrap_or_else(|| {
                self.state
                    .executions
                    .iter()
                    .filter(|execution| execution.node == node.id)
                    .map(|execution| execution.attempt)
                    .max()
                    .unwrap_or(0)
                    + 1
            }),
            session_id,
            worktree,
            before,
            workspace_lineage,
            after: None,
            input: None,
            result: None,
            status: "running".into(),
            output: String::new(),
            output_bytes: 0,
            pid: None,
            started_at: now(),
            completed_at: None,
            metrics: None,
        };
        // Record the selected Node Agent model before launch so session
        // details can show what this attempt will actually use. Completion
        // replaces this placeholder with parsed live metrics.
        // Explicit per-node selections survive conversation profile saves.
        // Dispatched jobs keep immutable config and metrics.
        let node_state = &self.state.nodes[&node.id];
        let settings = node_state.model_config.as_ref()
            .filter(|_| node_state.model_override)
            .cloned()
            .unwrap_or_else(|| request.config.node_agent_settings());
        execution.metrics = Some(ExecutionMetrics {
            model: Some(settings.model.clone()),
            thinking_level: settings.thinking_level.clone(),
            ..Default::default()
        });
        let mut node_config = request.config.clone();
        node_config.role_models.insert("nodeAgent".into(), settings);
        (execution, session, node_config)
    }

    #[cfg(not(feature = "fixture"))]
    pub fn warm_completed_serial_node(&self) {
        #[cfg(not(test))]
        {
            if !self.state.is_direct()
                || self.state.paused
                || self.state.stop_requested
                || self
                    .state
                    .nodes
                    .get("task")
                    .is_none_or(|node| node.status != crate::model::NodePhase::Completed || node.turn.edit_execution_id().is_some())
            {
                return;
            }
            let Some(execution) = self.state.node_edit_writer("task").filter(|e| e.status == "completed")
            else {
                return;
            };
            let Ok(directory) = self.node_session_directory(execution) else {
                return;
            };
            if let Some(config) = self.state.effective_execution_config() {
                engine::warm_node(
                    config,
                    PathBuf::from(&execution.worktree),
                    directory,
                    execution.session_id.clone(),
                );
            }
        }
    }

    pub(super) fn latest_node_execution(&self, node: &str) -> Option<&Execution> {
        self.state.executions.iter().rev().find(|execution| {
            execution.node == node
                && execution.status == "completed"
                && execution.completed_at.is_some()
                && !self.state.superseded_execution_ids.contains(&execution.id)
        })
    }

    pub fn finish(
        &mut self,
        execution: &Execution,
        result: NodeResult,
    ) -> Result<Option<(String, String)>, String> {
        let (outcome, reclaim) = self.finish_deferring_slot_reclaim(execution, result)?;
        if let Some(plan) = reclaim {
            if let Err(error) = plan.execute() {
                eprintln!("Cannot reclaim retired node workspaces: {error}");
            }
        }
        Ok(outcome)
    }

    pub(crate) fn finish_deferring_slot_reclaim(
        &mut self,
        execution: &Execution,
        result: NodeResult,
    ) -> Result<(Option<(String, String)>, Option<SlotReclaimPlan>), String> {
        // A late completion can arrive after recovery has already sealed
        // this ID. Never let it overwrite a successor's node or terminal.
        let index = self.state.executions.iter().position(|live| {
            live.id == execution.id && live.node == execution.node && live.session_id == execution.session_id
        }).ok_or("Execution no longer belongs to this Run")?;
        if self.state.executions[index].status != "running" {
            return Ok((None, None));
        }
        // The return identifies a writer; only Started/Prepared own its
        // revision, checkout, lineage, input evidence and transcript cursor.
        self.commit_node_terminal(index, result)
            .inspect_err(|_| self.mark_unconfirmed_writer(&execution.id))
    }

    fn commit_node_terminal(
        &mut self,
        index: usize,
        result: NodeResult,
    ) -> Result<(Option<(String, String)>, Option<SlotReclaimPlan>), String> {
        let execution = &self.state.executions[index];
        crate::process_control::clear_owner_stop(&crate::process_control::execution_owner(
            &self.state.run_id,
            &execution.node,
            &execution.id,
        ));
        // Pause fences publication and feedback, not the worker's native
        // exit. A discarded successful response is a scheduling hold, never
        // evidence of a killed process. Keep independent typed failures.
        let requested = self.state.execution_stop_requests.contains(&execution.id);
        let result = match result {
            Ok(_) if requested => Err(ExecutionFailure::unpublished_completion()),
            Err(error) if requested && !self.state.stop_requested && error.user_interrupted() => {
                Err(ExecutionFailure::new(
                    FailureKind::UserPaused,
                    "用户已暂停本次执行；点击继续可恢复未完成的会话。",
                ))
            }
            other => other,
        };
        // The reducer retains obsolete attempts for history only. Don't let
        // their verdicts or workspace errors affect a newer revision either.
        let stale = self.state.stale_node_attempt(execution);
        match result {
            Ok((head, output)) => {
                let mut composite = None;
                let direct = self.state.is_direct();
                let node_environment = if direct || stale || self.state.execution_in_source(execution) {
                    None
                } else {
                    self.environments()?
                };
                if let Some(store) = node_environment {
                    let evidence = (|| -> Result<_, ExecutionFailure> {
                        let input = store.load_record_metadata(&execution.id, "before")?;
                        let result = store.load_record_metadata(&execution.id, "after")?;
                        if input.domain != result.domain
                            || self
                                .state
                                .mode.compile_view().environment_baseline
                                .as_ref()
                                .is_none_or(|baseline| baseline.domain != result.domain)
                        {
                            return Err("Completion composite evidence differs from the frozen native domain".into());
                        }
                        if input.code_ref != execution.before || result.code_ref != head
                        {
                            return Err(
                                "Composite evidence does not match actual execution code".into()
                            );
                        }
                        Ok((input, result))
                    })();
                    match evidence {
                        Ok(records) => composite = Some(records),
                        Err(error) => {
                            return self.commit_node_terminal(index, Err(error))
                        }
                    }
                }
                // An earlier DAG turn can finish after a pause or revision.
                // Only its own committed intent can authorize a verdict.
                let feedback_edge = if direct || stale || self.state.is_standalone(execution) {
                    None
                } else {
                    self.dag_feedback_edge(&execution.node)
                };
                let verdict = match feedback_edge {
                    Some(edge) => match engine::feedback(&output) {
                        Ok(rejected) => Some((edge, !rejected)),
                        Err(error) => return self.commit_node_terminal(
                            index, Err(ExecutionFailure::new(FailureKind::Protocol, error)),
                        ),
                    },
                    None => None,
                };
                let feedback_source = verdict.is_some();
                let mut terminal = if direct || stale {
                    Vec::new()
                } else {
                    match self.followup_receipts(&execution.node, &head) {
                        Ok(receipts) => receipts,
                        Err(error) => {
                            return self.commit_node_terminal(
                                index,
                                Err(ExecutionFailure::new(FailureKind::Protocol, error)),
                            );
                        }
                    }
                };
                // The driver has already awaited the writer's Flush. Commit
                // the tail with completion and feedback under this runtime lock,
                // without another writer ACK or a separate output transaction.
                let prefix = format!("\n{}\n", crate::transcript::FINAL_RESPONSE_MARKER);
                let tail = format!("{prefix}{output}\n");
                let previous_bytes = execution.output_bytes.max(execution.output.len());
                let output_offset = previous_bytes + prefix.len();
                let output_bytes = previous_bytes + tail.len();
                let metrics = Some(self.store.terminal_metrics(
                    &self.state.run_id,
                    execution,
                    previous_bytes,
                    &tail,
                )?);
                terminal.push(EventKind::Output {
                    execution_id: execution.id.clone(),
                    text: tail,
                });
                if let Some((input, result)) = composite {
                    if execution.input.is_none() {
                        terminal.push(EventKind::ExecutionInputRecorded {
                            execution_id: execution.id.clone(),
                            input,
                        });
                    }
                    terminal.push(EventKind::ExecutionResultRecorded {
                        execution_id: execution.id.clone(),
                        result,
                    });
                }
                terminal.push(EventKind::Finished {
                    execution_id: execution.id.clone(),
                    head: head.clone(),
                    output: String::new(),
                    output_bytes,
                    metrics,
                });
                if let Some((edge, accepted)) = verdict {
                    let target = &self.state.nodes[&edge.to];
                    terminal.push(EventKind::FeedbackQueued {
                        feedback: PendingFeedback {
                            execution_id: execution.id.clone(),
                            from: edge.from.clone(),
                            to: edge.to.clone(),
                            source_head: head.clone(),
                            target_head: if execution.workspace_lineage.contains(&edge.to) {
                                Some(head.clone())
                            } else {
                                target.head.clone()
                            },
                            target_revision: target.revision,
                            target_execution_id: self
                                .reviewed_execution(&execution.id, &edge.to)
                                .map(|target| target.id.clone()),
                            accepted,
                            output_offset,
                            output_bytes: output.len(),
                        },
                    });
                }
                // Tail bytes, completion and the pending verdict either all
                // commit or all roll back, including their projection/cursors.
                self.emit_outputs(terminal)?;
                let execution = &self.state.executions[index];
                let reclaim = if direct {
                    None
                } else {
                    self.plan_reclaim_workspace_slots(execution).unwrap_or_else(|error| {
                        eprintln!("Cannot reclaim retired node workspaces: {error}");
                        None
                    })
                };
                #[cfg(not(feature = "fixture"))]
                self.warm_completed_serial_node();
                if let Some(m) = &execution.metrics {
                    eprintln!(
                        "[Pi^n] [Execution] Node '{}' finished in {:.2}s (head: {}, tokens: in={}, out={}, tools: {}, errors: {})",
                        execution.node, m.duration_seconds, head, m.usage.input, m.usage.output, m.tools, m.tool_errors
                    );
                } else {
                    eprintln!(
                        "[Pi^n] [Execution] Node '{}' finished (head: {})",
                        execution.node, head
                    );
                }
                Ok((
                    if feedback_source {
                        Some((execution.node.clone(), output))
                    } else {
                        None
                    },
                    reclaim,
                ))
            }
            Err(error) => {
                // A Run flag is not a termination cause. In particular,
                // persistence and provider failures can race a late Stop.
                let failure = if self.state.stop_requested && !requested && error.kind() == FailureKind::Unknown {
                    ExecutionFailure::new(FailureKind::Unknown, "已请求停止；无法确认本次执行的退出原因。")
                } else if !requested && !stale && self.disk_permits.get(&execution.id)
                    .and_then(disk::Permit::shortage).is_some()
                {
                    ExecutionFailure::new(FailureKind::WorkspaceDisk, error.into_message())
                } else {
                    error
                };
                eprintln!(
                    "[Pi^n] [Execution] Node '{}' failed: {failure}",
                    execution.node
                );
                let node = execution.node.clone();
                let block = !stale && failure.kind() == FailureKind::WorkspaceConflict;
                let mut terminal = EventKind::Failed {
                    node: node.clone(),
                    execution_id: Some(execution.id.clone()),
                    error: failure.clone(),
                    output_bytes: 0,
                    metrics: None,
                };
                if block {
                    // Recovery derives conflict ownership from the adjacent
                    // Failed/Blocked pair. No checkpoint may see only half.
                    self.fill_terminal(&mut terminal, "")?;
                    self.emit_outputs(vec![
                        terminal,
                        EventKind::Blocked { node: node.clone(), error: failure },
                    ])?;
                } else {
                    self.emit(terminal)?;
                }
                if !stale {
                    self.sync_failed_node_models(Some(std::slice::from_ref(&node)))?;
                }
                Ok((None, None))
            }
        }
    }
}
