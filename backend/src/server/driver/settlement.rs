//! Settlement is available only after the last worker, preflight and
//! publication have drained. Review may make the same driver runnable again.
use super::*;

impl Driver<'_> {
    /// Return true to re-observe the Run rather than retiring this driver.
    pub(super) fn settle(&self, observed: u64) -> Result<bool, String> {
        debug_assert!(self.flights.idle() && self.halt.is_none());
        let prune = {
            let runtime = self.service.runtime.lock().map_err(|e| e.to_string())?;
            if runtime.state.run_id != self.owner { return Ok(false); }
            // A control may have committed after the empty pass. Do not
            // clean up or reserve a review on the basis of that stale pass.
            if *self.service.drive_signal.0.lock().map_err(|e| e.to_string())? != observed
            {
                return Ok(true);
            }
            // Direct settles with its writer. It owns no private workspace,
            // source publication or post-delivery Planner review.
            if runtime.state.is_direct() {
                return Ok(false);
            }
            if self.service.planning.load(Ordering::SeqCst)
                || runtime.state.phase == RunPhase::Publishing
            {
                return Ok(true);
            }
            if runtime.batch_workspaces() && runtime.state.phase == RunPhase::Completed {
                if let Err(error) = runtime.defer_cleanup_worktrees() {
                    eprintln!("Cannot retire completed batch workspaces: {error}");
                }
                runtime.plan_stale_environment_snapshot_prune()
            } else {
                None
            }
        };
        RunLifecycle::prune_snapshots(prune);
        if planning_turn::review_after_delivery(self.service, self.owner)? {
            return Ok(true);
        }
        // Retry cleanup if publication's first pass was interrupted.
        let repository = {
            let runtime = self.service.runtime.lock().map_err(|e| e.to_string())?;
            if runtime.state.run_id == self.owner && runtime.state.phase == RunPhase::Completed
                && !runtime.is_serial()
            {
                runtime.source_repository()?
            } else {
                None
            }
        };
        if let Some(repository) = repository {
            reclaim_source_snapshot(self.service, &repository);
        }
        Ok(false)
    }
}

/// The output writer has joined. A failed infrastructure event must not
/// cause the next driver to start work on a projection we could not pause.
pub(super) fn finish(
    service: &Arc<Service>, owner: &str, result: Result<(), Halt>, writer_ok: bool,
) {
    let mut restart = writer_ok;
    if let Ok(mut runtime) = service.runtime.lock() {
        if runtime.state.run_id == owner {
            // The live transaction fence is authoritative even if a different
            // failure reached the coordinator before the worker's receipt.
            let result = match runtime.publication_verification() {
                Some(reason) => Err(Halt::VerifyPublication(reason.to_owned())),
                None => result,
            };
            let status = match &result {
                Ok(()) => "settled",
                Err(Halt::Fault(_)) => "halted",
                Err(Halt::VerifyPublication(_)) => "awaits publication verification",
            };
            if let Some(m) = &runtime.state.run_metrics {
                eprintln!(
                    "[Pi^n] [RunSummary] Run '{}' {} (phase: {}, wall-clock: {:.2}s, total tokens: {}, tools: {}, errors: {})",
                    runtime.state.run_id,
                    status,
                    runtime.state.phase,
                    m.total_duration_seconds,
                    m.total_usage.total_tokens,
                    m.tools,
                    m.tool_errors
                );
            }
            match result {
                Ok(()) => {}
                Err(Halt::VerifyPublication(error)) => {
                    eprintln!("Runtime awaits publication verification: {error}");
                    restart = false;
                }
                Err(Halt::Fault(error)) => {
                    eprintln!("Runtime halted safely: {error}");
                    let event = if runtime.state.phase.publishing() {
                        EventKind::PublicationFailed { error }
                    } else {
                        EventKind::DispatchPaused { error }
                    };
                    if let Err(error) = runtime.emit(event) {
                        eprintln!("Cannot persist driver halt: {error}");
                        restart = false;
                    }
                }
            }
        }
    }
    RunLifecycle::driver_finished(service, owner, restart);
}
