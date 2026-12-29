//! Load a persisted Run and convert interrupted work to explicit recovery events.
use super::*;
use crate::model::RunPhase;

impl Runtime {
    pub fn load_run(&mut self, run_id: &str) -> Result<Snapshot, String> {
        self.load_captured_run(run_id).map(CapturedSnapshot::into_state)
    }

    pub(crate) fn load_captured_run(&mut self, run_id: &str) -> Result<CapturedSnapshot, String> {
        if self.active() {
            return Err("Pause and wait for the current executions to finish first".into());
        }
        #[allow(unused_mut)]
        let mut state = self.store.load(run_id)?;
        #[cfg(feature = "fixture")]
        if let Some(config) = state.config.as_mut() {
            if !known_engine(&config.engine) {
                config.engine = "pi".into();
            }
        }
        let select = || self.store.select_run(Some(run_id));
        if let Some(binding) = &mut self.run_binding {
            binding.rebind_after(&self.root, &state.run_id, &select)?;
        } else {
            select()?;
        }
        self.install_projection(state);
        self.touch();
        self.recover_interrupted_run()?;
        Ok(self.capture_snapshot())
    }

    /// Only live ownership transitions recover writers. Read-only history loads
    /// must never manufacture failures or change scheduling state.
    pub(super) fn recover_interrupted_run(&mut self) -> Result<(), String> {
        // A committed Stop records a scheduling decision, not OS ownership.
        // Never reconstruct a signal from a stored PID, Run prefix or old
        // attempt; absent a worker terminal its result remains untrusted.
        let interrupted: Vec<_> = self
            .state
            .executions
            .iter()
            .filter(|e| e.status == "running")
            .map(|e| (e.node.clone(), e.id.clone()))
            .collect();
        for (node, id) in interrupted {
            self.emit(EventKind::Failed {
                node,
                execution_id: Some(id),
                error: ExecutionFailure::new(FailureKind::HostInterrupted,
                    "Application stopped during this execution. Its result is not trusted; inspect and rerun with a fresh Execution Instance."),
                output_bytes: 0,
                metrics: None,
            })?;
        }
        self.sync_failed_node_models(None)?;
        self.recover_publication()?;
        if self.state.execution_admitted()
            && !matches!(
                self.state.phase,
                RunPhase::Completed
                    | RunPhase::NeedsAttention
                    | RunPhase::PublicationFailed
                    | RunPhase::Paused
            )
        {
            self.interrupt_scheduling()?;
        }
        Ok(())
    }

    /// Stop the scheduler on shutdown or crash recovery. Direct writes in
    /// source: after Finished only Settled remains, never a write-back or retry.
    pub(crate) fn interrupt_scheduling(&mut self) -> Result<(), String> {
        if self.is_serial()
            && matches!(self.state.phase, RunPhase::Running | RunPhase::Followup)
            && !self.state.paused
            && !self.state.stop_requested
            && self
                .state
                .nodes
                .get("task")
                .is_some_and(|node| node.status == "completed")
        {
            self.emit(EventKind::Settled)
        } else {
            self.emit(EventKind::Paused { paused: true })
        }
    }
}
