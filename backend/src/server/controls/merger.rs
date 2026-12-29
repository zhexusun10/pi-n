//! Merger continuation retains its own process reservation and workspace checks.
use super::*;
use crate::model::RunPhase;

#[cfg(test)]
mod tests;
mod worker;
use std::path::Path;
use worker::MergerWorker;

#[derive(Debug, PartialEq, Eq)]
enum Destination {
    NodeRepair,
    PublicationRepair(Option<i64>),
    DeliveredSource(Option<i64>),
}

struct MergerReservation {
    previous: Execution,
    destination: Destination,
    worktree: String,
    prior_input: Option<(Uuid, u64)>,
    directory: PathBuf,
}

impl MergerReservation {
    fn check_node_repair(state: &Snapshot, previous: &Execution) -> ApiResult<()> {
        if previous.is_publication_merger() {
            return Ok(());
        }
        let name = previous.merger_node()
            .filter(|name| !name.is_empty())
            .ok_or("Invalid Merger target")?;
        let target = state
            .nodes
            .get(name)
            .ok_or_else(|| ApiError::conflict("Target node no longer exists in this graph"))?;
        // A retry can fail again at the same revision without invoking another
        // Merger. Check dispatch order for both the node and the physical slot.
        let owns_slot = state
            .events
            .iter()
            .rev()
            .find_map(|event| match &event.kind {
                EventKind::MergerStarted { execution } if execution.id == previous.id => Some(true),
                EventKind::Started { execution, .. }
                    if execution.node == name
                        || crate::path_identity::same_path(
                            Path::new(&execution.worktree),
                            Path::new(&previous.worktree),
                        ) =>
                {
                    Some(false)
                }
                _ => None,
            });
        if target.revision != previous.revision
            || owns_slot != Some(true)
            || !state.owns_merger_conflict(name, previous)
            // A removed and re-created target can be blocked at revision
            // one without a newer Started. Its old conflict is retired.
            || state.execution_branch().position(&previous.id).is_none()
        {
            return Err(ApiError::conflict(
                "Target node no longer needs merge repair from this attempt",
            ));
        }
        Ok(())
    }

    /// Selection and reservation run the same decision. Git inspection in
    /// between grants no rights to the workspace or the publication.
    fn route<'a>(
        service: &Service,
        runtime: &'a Runtime,
        previous: &'a Execution,
    ) -> ApiResult<(Destination, &'a str)> {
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
        if !previous.is_publication_merger() && previous.status != "failed" {
            return Err("Only failed node mergers can be re-run with a follow-up message".into());
        }
        if runtime
            .state
            .mode.compile_view().mergers
            .iter()
            .rev()
            .find(|m| m.merger_target == previous.merger_target)
            .is_some_and(|latest| latest.id != previous.id)
        {
            return Err(ApiError::conflict(
                "A newer merger attempt already exists for this node",
            ));
        }
        Self::check_node_repair(&runtime.state, previous)?;
        // The publication writer/materializer owns the source directory
        // while its phase is active; never start a second writer there.
        if previous.is_publication_merger() && runtime.state.phase.publishing() {
            return Err(ApiError::conflict(
                "Wait for publication to finish before messaging the merger",
            ));
        }
        let destination = if !previous.is_publication_merger() {
            Destination::NodeRepair
        } else {
            let boundary = runtime.publication_transition().map(|event| event.sequence);
            if runtime
                .state
                .mode.compile_view().publication
                .as_ref()
                .is_some_and(|p| p.status == "completed")
            {
                Destination::DeliveredSource(boundary)
            } else if previous.status == "completed"
                && runtime.state.phase != RunPhase::PublicationFailed
            {
                return Err(ApiError::conflict(
                    "This publication merger has already settled and can no longer be continued",
                ));
            } else {
                Destination::PublicationRepair(boundary)
            }
        };
        let worktree = match destination {
            Destination::DeliveredSource(_) => {
                &runtime
                    .state
                    .mode.compile_view().config
                    .as_ref()
                    .ok_or("Missing config")?
                    .repository
            }
            _ => &previous.worktree,
        };
        let path = Path::new(worktree);
        if !path.is_dir() {
            return Err("Merger workspace is no longer available".into());
        }
        if runtime.path_is_running(path) {
            return Err(ApiError::conflict(
                "This workspace is currently in use; wait for it to finish",
            ));
        }
        Ok((destination, worktree))
    }

    fn select(service: &Service, runtime: &Runtime, previous: &Execution) -> ApiResult<Self> {
        let (destination, worktree) = Self::route(service, runtime, previous)?;
        // An execution can contain several validation repairs. Only its final
        // committed input can identify the context for an explicit follow-up.
        let prior_input = runtime.state.events.iter().rev().find_map(|event| match &event.kind {
            EventKind::MergerInputBound { execution_id, turn_id, session_bytes } if execution_id == &previous.id =>
                Some((*turn_id, *session_bytes)),
            _ => None,
        });
        Ok(Self {
            prior_input,
            directory: runtime.root.join("mergers").join(&previous.session_id),
            previous: previous.clone_without_output(),
            destination,
            worktree: worktree.to_owned(),
        })
    }

    fn execution(&self) -> ApiResult<Execution> {
        let previous = &self.previous;
        let before = match self.destination {
            Destination::DeliveredSource(_) => String::new(),
            _ => {
                let path = Path::new(&self.worktree);
                crate::workspace::check_private_slot(path)?;
                merger_continuation_before(path)?
            }
        };
        Ok(Execution {
            id: Uuid::new_v4().to_string(),
            node: previous.node.clone(),
            merger_target: previous.merger_target.clone(),
            revision: previous.revision,
            attempt: previous.attempt + 1,
            session_id: previous.session_id.clone(),
            worktree: self.worktree.clone(),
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
        self,
        service: &Arc<Service>,
        input: Input,
    ) -> ApiResult<(MergerWorker, CapturedSnapshot)> {
        let execution = self.execution()?;
        // Read outside the Run lock, then revalidate the selected execution.
        // An explicit repair supplies a new input; it cannot silently start
        // over a lost or contradictory writer.
        if let Some((turn, cursor)) = self.prior_input {
            #[cfg(not(feature = "fixture"))]
            crate::session_branch::verify_merger_input(
                &self.directory, &self.previous.session_id, &turn.to_string(), cursor,
            ).map_err(ApiError::conflict)?;
            #[cfg(feature = "fixture")]
            let _ = (turn, cursor);
        }
        let mut runtime = input.runtime(service)?;
        let previous = &self.previous;
        let live = runtime
            .state
            .mode.compile_view().mergers
            .iter()
            .find(|m| m.id == previous.id && m.merger_target == previous.merger_target)
            .ok_or_else(|| ApiError::conflict("Merger execution no longer belongs to this Run"))?;
        let (destination, worktree) = Self::route(service, &runtime, live)?;
        if destination != self.destination
            || worktree != self.worktree
            || live.session_id != previous.session_id
            || live.revision != previous.revision
            || live.attempt != previous.attempt
            || live.status != previous.status
            || live.worktree != previous.worktree
        {
            return Err(ApiError::conflict(
                "Merger target changed while preparing the continuation",
            ));
        }
        let config = runtime.state.effective_execution_config().ok_or("Missing config")?;
        let exclusions = runtime.exclusions()?;
        let session_dir = self.directory;
        let (owner, reservation) = reserve_merger_continuation(&input.run_id, &execution.id)?;
        // Persist the opening in the same transaction as the new writer.
        // A failed append must leave neither a ghost attempt nor a receipt.
        runtime.emit_outputs(vec![
            EventKind::MergerStarted {
                execution: execution.clone(),
            },
            EventKind::MergerContinued {
                execution_id: execution.id.clone(),
                identity: input.identity.clone(),
                previous_execution_id: previous.id.clone(),
                node: previous.node.clone(),
                instruction: input.instruction.clone(),
                request_id: input.request_id.clone(),
                images: input.images.clone(),
            },
        ])?;
        let worker = MergerWorker {
            owner,
            reservation,
            previous: self.previous,
            execution,
            input,
            config,
            session_dir,
            exclusions,
        };
        Ok((worker, runtime.capture_snapshot()))
    }
}

impl Input {
    pub(super) fn continue_merger(
        self,
        service: &Arc<Service>,
        node: String,
        previous_id: String,
    ) -> ApiResult<CapturedSnapshot> {
        let target = {
            let runtime = self.runtime(service)?;
            let previous = runtime
                .state
                .mode.compile_view().mergers
                .iter()
                .find(|m| m.id == previous_id && m.node == node)
                .ok_or_else(|| ApiError::missing("Merger execution not found in this Run"))?;
            // A retry remains valid after the new writer has already settled.
            if self.recorded(&runtime.state, &node)? {
                return Ok(runtime.capture_snapshot());
            }
            MergerReservation::select(service, &runtime, previous)?
        };
        let (worker, snapshot) = target.reserve(service, self)?;
        worker.launch(service)?;
        Ok(snapshot)
    }
}
