//! The last owner either resumes scheduling or seals the terminal evidence.
//! Check identity and seal under the same lock as teardown: a new turn can
//! replace provisional evidence as soon as its first event is committed.
use crate::model::RunPhase;
use super::*;
use std::sync::MutexGuard;
use std::time::{Duration, Instant};

#[cfg(not(feature = "fixture"))]
pub(super) mod compile;
#[cfg(test)]
mod tests;

impl Service {
    /// The driver can briefly outlive the publication it just completed.
    /// Only wait for teardown, never for execution, planning or a new Run.
    /// Return the checked guard so the caller can reserve the result atomically.
    pub(super) fn result_launch_runtime(&self, owner: &str) -> ApiResult<MutexGuard<'_, Runtime>> {
        let busy = || ApiError::conflict(
            "Wait for the Run driver/Planner before launching its published result",
        );
        let deadline = Instant::now() + Duration::from_secs(2);
        if self.planning.load(Ordering::Acquire) {
            return Err(busy());
        }
        loop {
            let runtime = self.runtime.lock()?;
            if runtime.state.run_id != owner {
                return Err(ApiError::conflict("Run changed before launching its result"));
            }
            if self.planning.load(Ordering::Acquire) {
                return Err(busy());
            }
            if !self.driving.load(Ordering::Acquire) {
                return Ok(runtime);
            }
            if runtime.state.phase != RunPhase::Completed || runtime.active() || Instant::now() >= deadline {
                return Err(busy());
            }
            let observed = runtime.changes.observe();
            drop(runtime);
            if !observed.wait_until(deadline) {
                return Err(busy());
            }
        }
    }

    /// Complete the event transaction under the Run mutex. Keep expensive
    /// sidecar merges synchronous with the worker, not with Stop and polling.
    /// Flush even if a later operation failed after committing a prefix.
    pub(super) fn commit_worker<T>(
        &self,
        commit: impl FnOnce(&mut Runtime) -> Result<T, String>,
    ) -> Result<T, String> {
        let waiting = crate::trace_enabled().then(std::time::Instant::now);
        let mut runtime = self.runtime.lock().map_err(|e| e.to_string())?;
        let acquired = waiting.map(|_| std::time::Instant::now());
        let (result, save) = runtime.defer_sidecar(commit);
        drop(runtime);
        let unlocked = acquired.map(|_| std::time::Instant::now());
        if let Err(error) = save.flush() {
            eprintln!("[Pi^n] Cannot persist file-change summary: {error}");
        }
        if let (Some(start), Some(locked), Some(end)) = (waiting, acquired, unlocked) {
            eprintln!(
                "[Pi^n] [WorkerCommit] lock_wait_us={} lock_hold_us={} sidecar_us={}",
                locked.duration_since(start).as_micros(),
                end.duration_since(locked).as_micros(),
                end.elapsed().as_micros()
            );
        }
        result
    }
}

pub(super) enum RunLifecycle {
    Schedule,
    Settle,
}

impl RunLifecycle {
    pub(super) fn prune_snapshots(
        plan: Option<(
            crate::environment::Environments,
            BTreeSet<String>,
            BTreeSet<String>,
        )>,
    ) {
        if let Some((store, env, launches)) = plan {
            if let Err(error) = store.prune_unreferenced_snapshots(&env, &launches) {
                eprintln!("Cannot prune stale environment snapshots: {error}");
            }
        }
    }

    /// Seal under the Run lock, before a background Planner can replace the
    /// delivery or append to the file used for the Hook's log boundary.
    pub(super) fn seal_turn(runtime: &Runtime) {
        if let Err(e) = ambient_hooks::internal::seal_turn(runtime) {
            eprintln!("Cannot record settled Hook event for {}: {e}", runtime.state.run_id);
        }
    }

    pub(super) fn finalize(
        self,
        service: &Arc<Service>,
        runtime: MutexGuard<'_, Runtime>,
        owner: &str,
    ) {
        if runtime.state.run_id != owner {
            return;
        }
        if matches!(self, Self::Schedule) {
            drive_locked(service, runtime);
        } else if !service.planning.load(Ordering::Acquire)
            && !service.driving.load(Ordering::Acquire)
            && !runtime.active()
        {
            // A notification failure must not turn a committed operation into
            // a failed request. The watcher retries the frozen seal in order.
            Self::seal_turn(&runtime);
        }
    }

    pub(super) fn driver_finished(service: &Arc<Service>, owner: &str, allow_restart: bool) {
        let locked = service.runtime.lock();
        service.driving.store(false, Ordering::SeqCst);
        // Retirement may be the only change after an unconfirmed publication.
        // Wake observers even if the next lock acquisition will report poison.
        let runtime = match locked {
            Ok(runtime) => runtime,
            Err(error) => {
                error.get_ref().changes.notify();
                return;
            }
        };
        runtime.changes.notify();
        // Follow-ups or a durable publication may have arrived while the old
        // driver was draining output. Never resume after a writer failure.
        let state = &runtime.state;
        let resume = allow_restart
            && state.execution_admitted()
            && !state.paused
            && (state.phase == RunPhase::Publishing
                || (!state.stop_requested
                    && matches!(state.phase, RunPhase::Running | RunPhase::Followup)
                    && !runtime.active()));
        let next = if resume { Self::Schedule } else { Self::Settle };
        next.finalize(service, runtime, owner);
    }
}
