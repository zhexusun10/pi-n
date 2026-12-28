//! The last owner either resumes scheduling or seals the terminal evidence.
//! Check identity and seal under the same lock as teardown: a new turn can
//! replace provisional evidence as soon as its first event is committed.
use crate::model::RunPhase;
use super::*;
use std::sync::MutexGuard;

impl Service {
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
        let Ok(runtime) = locked else { return };
        // An unconfirmed publication leaves the phase unchanged. A waiting
        // revision must also observe loss of the driver, not just events.
        runtime.revision_barrier.notify();
        // Follow-ups or a durable publication may have arrived while the old
        // driver was draining output. Never resume after a writer failure.
        let state = &runtime.state;
        let resume = allow_restart
            && state.approved
            && !state.paused
            && (state.phase == RunPhase::Publishing
                || (matches!(state.phase, RunPhase::Running | RunPhase::Followup) && !runtime.active()));
        let next = if resume { Self::Schedule } else { Self::Settle };
        next.finalize(service, runtime, owner);
    }
}
