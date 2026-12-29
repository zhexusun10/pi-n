//! A write owns its selected service and, for HTTP, the original admission.
//! The same gate is used by direct callers. Only persistence of the HTTP
//! evidence depends on where the command originated.
use super::*;
use crate::server::api_transport::ReceiptGuard;

pub(in crate::server) struct RunCommand<'a> {
    pub(super) service: &'a Arc<Service>,
    receipt: Option<&'a mut ReceiptGuard>,
}

pub(super) enum AfterCommit {
    Return,
    Drive,
    PlannerMarker,
    Stop(stop::Signals),
}

impl<'a> RunCommand<'a> {
    pub(in crate::server) fn new(
        service: &'a Arc<Service>,
        receipt: Option<&'a mut ReceiptGuard>,
    ) -> Self {
        Self { service, receipt }
    }

    /// Cheap service checks may reject a busy Run before waiting. Recheck
    /// them after acquiring the lock, where the Run identity is authoritative.
    pub(super) fn acquire(
        &self,
        owner: Option<&str>,
        ready: impl Fn(&Service) -> ApiResult<()>,
    ) -> ApiResult<MutexGuard<'a, Runtime>> {
        let runtime = self.acquire_owner(owner, ready)?;
        if runtime.replayed_interruption() {
            return Err(ApiError::conflict("Select or resume the interrupted Run before making changes"));
        }
        Ok(runtime)
    }

    /// Recovery and receipt lookups may inspect a cold owner. Neither the
    /// lookup nor a rejected decision can signal or settle a historical PID.
    pub(super) fn acquire_owner(
        &self,
        owner: Option<&str>,
        ready: impl Fn(&Service) -> ApiResult<()>,
    ) -> ApiResult<MutexGuard<'a, Runtime>> {
        ready(self.service)?;
        let runtime = self.service.runtime.lock()?;
        if owner.is_some_and(|id| id != runtime.state.run_id) {
            return Err(ApiError::conflict(
                "Run changed; reload this conversation before controlling it",
            ));
        }
        ready(self.service)?;
        Ok(runtime)
    }

    /// A process handoff or filesystem change cannot participate in SQLite.
    /// Persist an uncertain intent before touching it. The attempt's business
    /// events decide whether a caller may later recover it.
    pub(super) fn intent(&mut self, runtime: &Runtime, effect: ExternalEffect) -> ApiResult<()> {
        if let Some(guard) = &mut self.receipt {
            guard.intent(
                &runtime.root,
                &runtime.state.run_id,
                effect,
                runtime.state.event_cursor(),
                None,
            )?;
        }
        Ok(())
    }

    pub(super) fn planner_stop_intent(&mut self, runtime: &Runtime, planning: Uuid) -> ApiResult<()> {
        let run = &runtime.state.run_id;
        let cursor = runtime.state.event_cursor();
        if let Some(guard) = &mut self.receipt {
            guard.intent(&runtime.root, run, ExternalEffect::StopPlanner, cursor, Some(planning))
        } else {
            // Plain JSON and in-process callers have no query token, but
            // crossing the external session boundary still requires intent.
            ExternalEffect::StopPlanner.record_intent(
                &runtime.root, &Uuid::new_v4().to_string(), run, cursor, Some(planning),
            )
        }
    }

    pub(super) fn commit(
        &mut self,
        runtime: &mut Runtime,
        events: Vec<EventKind>,
    ) -> ApiResult<()> {
        if events.is_empty() {
            return Ok(());
        }
        self.commit_with(runtime, |runtime, receipt| {
            runtime
                .emit_command(events, receipt)
                .map_err(ApiError::internal)
        })
    }

    pub(super) fn commit_with(
        &mut self,
        runtime: &mut Runtime,
        apply: impl FnOnce(&mut Runtime, Option<&crate::store::CommandReceipt>) -> ApiResult<()>,
    ) -> ApiResult<()> {
        if let Some(guard) = &mut self.receipt {
            let root = runtime.root.clone();
            let run = runtime.state.run_id.clone();
            guard.commit_snapshot(&root, &run, &run, |receipt| apply(runtime, Some(receipt)))
        } else {
            apply(runtime, None)
        }
    }

    pub(in crate::server) fn fork(
        self,
        run: String,
        checkpoint: Option<crate::session_branch::conversation::Checkpoint>,
        mode: Option<String>,
    ) -> ApiResult<Snapshot> {
        conversation_fork::create(self.service, run, checkpoint, mode, self.receipt)
    }

    pub(super) fn publish(
        mut self,
        mut runtime: MutexGuard<'_, Runtime>,
        events: Vec<EventKind>,
        after: AfterCommit,
    ) -> ApiResult<CapturedSnapshot> {
        self.commit(&mut runtime, events)?;
        match after {
            AfterCommit::PlannerMarker => {
                // The committed edit also owns repair after an interrupted write.
                if let Err(error) =
                    crate::session_branch::ensure_planner_marker(&runtime.root, &runtime.state)
                {
                    eprintln!("Planner edit saved; marker pending: {error}");
                }
            }
            // Hold the Run lock through signalling: a resume must not hand
            // ownership to another writer. COMMIT, not signal delivery, is
            // the acceptance boundary; no error below can reverse it.
            AfterCommit::Stop(signals) => signals.send(self.service, &runtime),
            AfterCommit::Drive => {
                let snapshot = runtime.capture_snapshot();
                drive_locked(self.service, runtime);
                return Ok(snapshot);
            }
            AfterCommit::Return => {}
        }
        Ok(runtime.capture_snapshot())
    }

    /// Edits may inspect the locked state but only this command publishes
    /// the change. A no-op returns the same projection without a new event.
    pub(in crate::server) fn update_metadata(
        mut self,
        run: &str,
        prepare: impl FnOnce(&Runtime) -> ApiResult<Option<EventKind>>,
    ) -> ApiResult<serde_json::Value> {
        let mut runtime = self.acquire_owner(Some(run), |_| Ok(()))?;
        if let Some(event) = prepare(&runtime)? {
            self.commit(&mut runtime, vec![event])?;
        }
        crate::server::run_queries::versioned_metadata(&runtime)
            .map_err(|error| ApiError::new(ErrorCode::OperationOutcomeUnknown, error))
    }
}

#[cfg(test)]
mod tests;
