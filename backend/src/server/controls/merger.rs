//! Merger continuation retains its own process reservation and workspace checks.
use crate::model::RunPhase;
use super::*;

struct MergerTarget {
    previous: Execution,
    config: Config,
    exclusions: Vec<String>,
    session_dir: PathBuf,
    target_worktree: String,
    source_direct: bool,
}

impl MergerTarget {
    fn repair_revision(state: &Snapshot, previous: &Execution) -> ApiResult<usize> {
        let Some(name) = previous.node.strip_prefix("merge:") else {
            return Ok(previous.revision);
        };
        let target = state
            .nodes
            .get(name)
            .ok_or_else(|| ApiError::conflict("Target node no longer exists in this graph"))?;
        // A retry can fail again at the same revision without invoking another
        // Merger. Check dispatch order for both the node and the physical slot.
        let owns_conflict = state.events.iter().rev().find_map(|event| match &event.kind {
            EventKind::MergerStarted { execution } if execution.id == previous.id => Some(true),
            EventKind::Started { execution, .. }
                if execution.node == name
                    || crate::path_identity::same_path(
                        std::path::Path::new(&execution.worktree),
                        std::path::Path::new(&previous.worktree),
                    ) =>
            {
                Some(false)
            }
            _ => None,
        });
        if !matches!(target.status.as_str(), "failed" | "blocked")
            || target.revision != previous.revision.max(1)
            || owns_conflict != Some(true)
            // A removed and re-created target can be blocked at revision
            // one without a newer Started. Its old conflict is retired.
            || state.execution_branch().position(&previous.id).is_none()
        {
            return Err(ApiError::conflict(
                "Target node no longer needs merge repair from this attempt",
            ));
        }
        Ok(target.revision)
    }

    fn select(service: &Service, runtime: &Runtime, previous: &Execution) -> ApiResult<Self> {
        if service.planning.load(Ordering::SeqCst) {
            return Err(ApiError::conflict("Wait for planning to finish"));
        }
        if runtime.result_writer_active() {
            return Err(ApiError::conflict(
                "Wait for the published result to finish before messaging the merger",
            ));
        }
        if previous.status == "running" {
            return Err(ApiError::conflict("Steer the running merger instead"));
        }
        if previous.node != "merger" && previous.status != "failed" {
            return Err("Only failed node mergers can be re-run with a follow-up message".into());
        }
        if runtime
            .state
            .mergers
            .iter()
            .rev()
            .find(|m| m.node == previous.node)
            .is_some_and(|latest| latest.id != previous.id)
        {
            return Err(ApiError::conflict(
                "A newer merger attempt already exists for this node",
            ));
        }
        Self::repair_revision(&runtime.state, previous)?;
        // The publication writer/materializer owns the source directory
        // while its phase is active; never start a second writer there.
        if previous.node == "merger"
            && runtime.state.phase.publishing()
        {
            return Err(ApiError::conflict(
                "Wait for publication to finish before messaging the merger",
            ));
        }
        let config = runtime.state.effective_config().ok_or("Missing config")?;
        let source_direct = previous.node == "merger"
            && runtime
                .state
                .publication
                .as_ref()
                .is_some_and(|publication| publication.status == "completed");
        // A completed intermediate batch-handoff Merger (or one superseded by
        // a later revision that cleared `publication`) must not re-open its
        // stale private publication checkout.
        if previous.node == "merger"
            && previous.status == "completed"
            && !source_direct
            && runtime.state.phase != RunPhase::PublicationFailed
        {
            return Err(ApiError::conflict(
                "This publication merger has already settled and can no longer be continued",
            ));
        }
        let target_worktree = if source_direct {
            config.repository.clone()
        } else {
            previous.worktree.clone()
        };
        if !std::path::Path::new(&target_worktree).is_dir() {
            return Err("Merger workspace is no longer available".into());
        }
        if runtime.path_is_running(std::path::Path::new(&target_worktree)) {
            return Err(ApiError::conflict(
                "This workspace is currently in use; wait for it to finish",
            ));
        }
        // Retain Pi history; a delivered publication returns to source,
        // whereas failed repair stays private. The new native execution
        // identity keeps the continued conversation steerable.
        let session_dir = if runtime
            .root
            .join("mergers")
            .join(&previous.session_id)
            .is_dir()
        {
            runtime.root.join("mergers").join(&previous.session_id)
        } else {
            runtime.root.join("mergers").join(&previous.id)
        };
        let exclusions = runtime.exclusions()?;
        Ok(Self {
            previous: previous.clone(),
            config,
            exclusions,
            session_dir,
            target_worktree,
            source_direct,
        })
    }

    fn execution(&self) -> ApiResult<Execution> {
        let Self {
            previous,
            target_worktree,
            source_direct,
            ..
        } = self;
        let id = Uuid::new_v4().to_string();
        // A successful publication may reclaim the temporary snapshot at any
        // moment, so a plain folder whose snapshot vanished resolves to no
        // `before` commit instead of failing the continuation request.
        let before = if *source_direct {
            String::new()
        } else {
            merger_continuation_before(std::path::Path::new(target_worktree))?
        };
        Ok(Execution {
            id,
            node: previous.node.clone(),
            revision: previous.revision,
            attempt: previous.attempt + 1,
            session_id: previous.session_id.clone(),
            worktree: target_worktree.clone(),
            before,
            workspace_lineage: previous.workspace_lineage.clone(),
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
        })
    }

    fn reserve(
        &self,
        service: &Arc<Service>,
        input: &Input,
        execution: &mut Execution,
    ) -> ApiResult<(String, crate::process_control::OperationControl, Snapshot)> {
        let Self {
            previous,
            source_direct,
            target_worktree,
            ..
        } = self;
        let mut runtime = input.runtime(service)?;
        if service.planning.load(Ordering::SeqCst) {
            return Err(ApiError::conflict("Wait for planning to finish"));
        }
        if runtime.result_writer_active() {
            return Err(ApiError::conflict(
                "Wait for the published result to finish before messaging the merger",
            ));
        }
        if runtime
            .state
            .mergers
            .iter()
            .rev()
            .find(|m| m.node == previous.node)
            .is_some_and(|latest| latest.id != previous.id)
        {
            return Err(ApiError::conflict(
                "A newer merger attempt already exists for this node",
            ));
        }
        // Re-check under the Run lock: publication may have started and a
        // scheduled execution may have claimed the workspace meanwhile.
        if previous.node == "merger"
            && runtime.state.phase.publishing()
        {
            return Err(ApiError::conflict(
                "Wait for publication to finish before messaging the merger",
            ));
        }
        let now_source_direct = previous.node == "merger"
            && runtime
                .state
                .publication
                .as_ref()
                .is_some_and(|publication| publication.status == "completed");
        if now_source_direct != *source_direct {
            return Err(ApiError::conflict(
                "Publication state changed while messaging the merger",
            ));
        }
        if previous.node == "merger"
            && previous.status == "completed"
            && !now_source_direct
            && runtime.state.phase != RunPhase::PublicationFailed
        {
            return Err(ApiError::conflict(
                "This publication merger has already settled and can no longer be continued",
            ));
        }
        if runtime.path_is_running(std::path::Path::new(target_worktree)) {
            return Err(ApiError::conflict(
                "This workspace is currently in use; wait for it to finish",
            ));
        }
        // The node or its directory may have been retried since selection.
        execution.revision = Self::repair_revision(&runtime.state, previous)?;
        let (owner, reservation) = reserve_merger_continuation(&input.run_id, &execution.id)?;
        // Persist the opening in the same transaction as the new writer.
        // A failed append must leave neither a ghost attempt nor a receipt.
        runtime.emit_outputs(vec![
            EventKind::MergerStarted { execution: execution.clone() },
            EventKind::MergerContinued {
                execution_id: execution.id.clone(),
                previous_execution_id: previous.id.clone(),
                node: previous.node.clone(),
                instruction: input.instruction.clone(),
                request_id: input.request_id.clone(),
                images: input.images.clone(),
            },
        ])?;
        Ok((owner, reservation, runtime.state.clone()))
    }
}

impl ControlRequest {
    pub(super) fn continue_merger(mut self, service: &Arc<Service>) -> ApiResult<Snapshot> {
        if self.planning_id.is_some() {
            return Err(ApiError::invalid("Inconsistent merger input owner"));
        }
        let previous_id = self.execution_id.take().ok_or("Missing merger execution identity")?;
        let node = self.node.take();
        let input = Input::normalize(self)?;
        let gate = input_gate(&input.run_id, false, &input.request_id)?;
        let _guard = gate.lock()?;
        let target = {
            let runtime = input.runtime(service)?;
            let previous = runtime.state.mergers.iter()
                .find(|m| m.id == previous_id && node.as_ref().is_none_or(|n| n == &m.node))
                .ok_or_else(|| ApiError::missing("Merger execution not found in this Run"))?;
            // A retry remains valid after the new writer has already settled.
            if input.node_recorded(&runtime.state, &previous.node, Some(&previous_id))? {
                return Ok(runtime.state.clone());
            }
            MergerTarget::select(service, &runtime, previous)?
        };
        let mut execution = target.execution()?;
        let (merger_owner, reservation, snapshot) = target.reserve(service, &input, &mut execution)?;
        let id = execution.id.clone();
        let MergerTarget { previous, config, exclusions, session_dir, .. } = target;
        let Input { run_id, instruction: worker_instruction, images: worker_images, literal_slash, .. } = input;
        let worker_service = service.clone();
        let worker_execution = execution;
        let worker_previous = previous;
        let worker_config = config;
        let spawned =
            thread::Builder::new()
                .name("pi-n-merger".into())
                .spawn(move || {
                    let mut terminal = None;
                    let result = crate::process_control::with_owner(&merger_owner, || {
                        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            crate::graph_merge::continue_merger_for_node_scoped(
                                &reservation,
                                &worker_previous,
                                &worker_execution,
                                crate::engine::PiPrompt { text: &worker_instruction, literal_slash },
                                worker_images.as_deref(),
                                &worker_config,
                                &session_dir,
                                Some(&run_id),
                                &exclusions,
                                |event| {
                                    // Output commits synchronously. The terminal event
                                    // also releases the workspace to the next job, so
                                    // hold it until the private Git view has closed.
                                    if matches!(event, EventKind::MergerFinished { .. } | EventKind::MergerFailed { .. }) {
                                        terminal = Some(event);
                                        return Ok(());
                                    }
                                    worker_service.commit_worker(|runtime| {
                                        if runtime.state.run_id != run_id {
                                            return Err("Run changed during merger continuation".into());
                                        }
                                        runtime.emit(event)
                                    })
                                },
                            )
                        }))
                        .unwrap_or_else(|_| Err("Merger continuation worker panicked".into()))
                    });
                    drop(reservation);
                    finish_merger(&worker_service, &run_id, &worker_execution.id, terminal, result);
                });
        if let Err(error) = spawned {
            let message = format!("Cannot start merger worker: {error}");
            finish_merger(service, &snapshot.run_id, &id, None,
                Err(ExecutionFailure::new(FailureKind::SessionStart, message.clone())));
            return Err(ApiError::internal(message));
        }
        Ok(snapshot)
    }
}

/// The terminal event may unblock a repaired node. Reserve its driver before
/// a concurrent reload can recover the queued work as interrupted.
fn finish_merger(
    service: &Arc<Service>,
    run: &str,
    id: &str,
    terminal: Option<EventKind>,
    result: Result<(), ExecutionFailure>,
) {
    let Ok(mut runtime) = service.runtime.lock() else { return };
    if runtime.state.run_id != run
        || !runtime.state.mergers.iter().any(|m| m.id == id && m.status == "running")
    {
        return;
    }
    let failed = |error| EventKind::MergerFailed {
        execution_id: id.to_owned(),
        error,
        output_bytes: 0,
        metrics: None,
    };
    // Filesystem setup errors and panics can precede the terminal callback.
    let event = match (result, terminal) {
        (Err(_), Some(event @ EventKind::MergerFailed { .. })) => event,
        (Err(error), _) => failed(error),
        (Ok(()), Some(event)) => event,
        (Ok(()), None) => failed("Merger returned without a terminal event".into()),
    };
    let (committed, save) = runtime.defer_sidecar(|runtime| {
        runtime.emit(event).or_else(|error| {
            runtime.emit(failed(ExecutionFailure::new(FailureKind::Persistence, error)))
        })
    });
    if let Err(error) = committed {
        eprintln!("[Pi^n] [Merger] Cannot persist continuation result: {error}");
        drop(runtime);
    } else {
        drive_locked(service, runtime);
    }
    if let Err(error) = save.flush() {
        eprintln!("[Pi^n] Cannot persist file-change summary: {error}");
    }
}
