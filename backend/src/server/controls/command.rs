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
    Stop {
        workers: Vec<(String, String)>,
        whole_run: bool,
    },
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
            )?;
        }
        Ok(())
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
    ) -> ApiResult<Snapshot> {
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
            AfterCommit::Stop { workers, whole_run } => {
                // Keep the lock until the process snapshot is taken. Resume
                // must not dispatch a new writer between the intent and stop.
                let run = &runtime.state.run_id;
                if whole_run {
                    cancel_planning(self.service, run, StopScope::Run)?;
                }
                stop_workers(run, workers)?;
                if whole_run {
                    crate::engine::terminate_run(run);
                }
            }
            AfterCommit::Drive => {
                let snapshot = runtime.state.clone();
                drive_locked(self.service, runtime);
                return Ok(snapshot);
            }
            AfterCommit::Return => {}
        }
        Ok(runtime.state.clone())
    }

    pub(super) fn stop_workers(
        self,
        runtime: MutexGuard<'_, Runtime>,
        mut events: Vec<EventKind>,
        node: Option<&str>,
        whole_run: bool,
    ) -> ApiResult<Snapshot> {
        let workers = runtime
            .state
            .executions
            .iter()
            .filter(|e| e.status == "running" && node.is_none_or(|node| e.node == node))
            .map(|e| (e.node.clone(), e.id.clone()))
            .collect::<Vec<_>>();
        if !workers.is_empty() {
            events.push(EventKind::ExecutionStopRequested {
                execution_ids: workers.iter().map(|(_, id)| id.clone()).collect(),
            });
        }
        self.publish(runtime, events, AfterCommit::Stop { workers, whole_run })
    }

    pub(in crate::server) fn rename(
        mut self,
        run: &str,
        title: &str,
    ) -> ApiResult<MutexGuard<'a, Runtime>> {
        let mut runtime = self.acquire(Some(run), |_| Ok(()))?;
        if runtime.state.title.as_deref() != Some(title) {
            self.commit(
                &mut runtime,
                vec![EventKind::ConversationRenamed {
                    title: title.into(),
                }],
            )?;
        }
        Ok(runtime)
    }
}

#[cfg(test)]
mod tests;
