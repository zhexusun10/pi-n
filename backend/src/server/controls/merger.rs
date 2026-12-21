//! Merger continuation retains its own process reservation and workspace checks.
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
        {
            return Err(ApiError::conflict(
                "Target node no longer needs merge repair from this attempt",
            ));
        }
        Ok(target.revision)
    }

    fn select(service: &Arc<Service>, request: &ControlRequest) -> ApiResult<Self> {
        let ControlRequest {
            node,
            run_id,
            execution_id,
            ..
        } = request;
        let execution_id = execution_id
            .as_deref()
            .ok_or("Missing merger execution identity")?;
        let runtime = service.runtime.lock()?;
        if service.planning.load(Ordering::SeqCst) {
            return Err(ApiError::conflict("Wait for planning to finish"));
        }
        if runtime.result_writer_active() {
            return Err(ApiError::conflict(
                "Wait for the published result to finish before messaging the merger",
            ));
        }
        if run_id.as_deref() != Some(runtime.state.run_id.as_str()) {
            return Err(ApiError::conflict("Run changed while messaging the merger"));
        }
        let target_node = node.as_deref().unwrap_or("merger");
        let previous = runtime
            .state
            .mergers
            .iter()
            .find(|m| m.id == execution_id && (m.node == target_node || target_node == "merger"))
            .cloned()
            .ok_or_else(|| ApiError::missing("Merger execution not found in this Run"))?;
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
        Self::repair_revision(&runtime.state, &previous)?;
        // The publication writer/materializer owns the source directory
        // while its phase is active; never start a second writer there.
        if previous.node == "merger"
            && matches!(runtime.state.phase.as_str(), "publishing" | "merging")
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
            && runtime.state.phase != "publication_failed"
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
            previous,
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
        run_id: &str,
        execution: &mut Execution,
    ) -> ApiResult<(String, crate::process_control::OperationControl)> {
        let Self {
            previous,
            source_direct,
            target_worktree,
            ..
        } = self;
        let mut runtime = service.runtime.lock()?;
        if service.planning.load(Ordering::SeqCst) {
            return Err(ApiError::conflict("Wait for planning to finish"));
        }
        if runtime.result_writer_active() {
            return Err(ApiError::conflict(
                "Wait for the published result to finish before messaging the merger",
            ));
        }
        if runtime.state.run_id != run_id {
            return Err(ApiError::conflict("Run changed while messaging the merger"));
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
            && matches!(runtime.state.phase.as_str(), "publishing" | "merging")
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
            && runtime.state.phase != "publication_failed"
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
        Ok(reserve_merger_continuation(&mut runtime, execution)?)
    }
}

impl ControlRequest {
    pub(super) fn continue_merger(self, service: &Arc<Service>) -> ApiResult<Snapshot> {
        let instruction = self
            .instruction
            .as_deref()
            .ok_or("Enter a message for the merger")?;
        if !crate::model::has_message_content(instruction, self.images.as_deref()) {
            return Err("Enter a message for the merger".into());
        }
        if service.planning.load(Ordering::SeqCst) {
            return Err(ApiError::conflict("Wait for planning to finish"));
        }
        let target = MergerTarget::select(service, &self)?;
        let mut execution = target.execution()?;
        let run_id = self.run_id.ok_or("Missing run identity")?;
        let (merger_owner, reservation) = target.reserve(service, &run_id, &mut execution)?;
        let id = execution.id.clone();
        let MergerTarget {
            previous,
            config,
            exclusions,
            session_dir,
            ..
        } = target;
        let images = self.images;
        // Reservation precedes delivery, but every failure after reservation
        // needs a terminal event, including errors before a worker is spawned.
        let prepared = (|| -> ApiResult<Snapshot> {
            let mut runtime = service.runtime.lock()?;
            if runtime.state.run_id != run_id {
                return Err(ApiError::conflict("Run changed while messaging the merger"));
            }
            runtime.emit(EventKind::Steered {
                execution_id: id.clone(),
                node: previous.node.clone(),
                instruction: instruction.trim().into(),
                request_id: None,
                images: images.clone(),
            })?;
            Ok(runtime.state.clone())
        })();
        let snapshot = match prepared {
            Ok(snapshot) => snapshot,
            Err(error) => {
                if let Ok(mut runtime) = service.runtime.lock() {
                    if runtime.state.run_id == run_id {
                        let _ = runtime.emit(EventKind::MergerFailed {
                            execution_id: id,
                            error: ExecutionFailure::new(FailureKind::Persistence, error.message.clone()),
                            output_bytes: 0,
                            metrics: None,
                        });
                    }
                }
                return Err(error);
            }
        };
        let worker_service = service.clone();
        let worker_execution = execution;
        let worker_previous = previous;
        let worker_config = config;
        let worker_instruction = instruction.trim().to_owned();
        let literal_slash = self.literal_slash.unwrap_or_default();
        let worker_images = images;
        let spawned =
            thread::Builder::new()
                .name("pi-n-merger".into())
                .spawn(move || {
                    crate::process_control::with_owner(&merger_owner, || {
                        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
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
                                |event| worker_service.commit_worker(|runtime| {
                                    if runtime.state.run_id != run_id {
                                        return Err("Run changed during merger continuation".into());
                                    }
                                    runtime.emit(event)
                                }),
                            )
                        }))
                        .unwrap_or_else(|_| Err("Merger continuation worker panicked".into()));
                        if let Err(error) = result {
                            eprintln!("[Pi^n] [Merger] Continuation worker failed: {error}");
                            // An early filesystem error or panic may return before the model
                            // turn recorded its terminal event; never leave a running
                            // merger behind without a native process.
                            if let Ok(mut runtime) = worker_service.runtime.lock() {
                                if runtime.state.run_id == run_id
                                    && runtime.state.mergers.iter().any(|m| {
                                        m.id == worker_execution.id && m.status == "running"
                                    })
                                {
                                    let _ = runtime.emit(EventKind::MergerFailed {
                                        execution_id: worker_execution.id.clone(),
                                        error,
                                        output_bytes: 0,
                                        metrics: None,
                                    });
                                }
                            }
                        }
                    });
                    // Wake the scheduler: the workspace reservation is released.
                    drive(worker_service.clone());
                });
        if let Err(error) = spawned {
            let mut runtime = service.runtime.lock()?;
            runtime.emit(EventKind::MergerFailed {
                execution_id: id,
                error: ExecutionFailure::new(FailureKind::SessionStart, format!("Cannot start merger worker: {error}")),
                output_bytes: 0,
                metrics: None,
            })?;
            return Err(ApiError::internal(format!(
                "Cannot start merger worker: {error}"
            )));
        }
        Ok(snapshot)
    }
}
