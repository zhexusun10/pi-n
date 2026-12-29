//! Load a persisted Run and convert interrupted work to explicit recovery events.
use super::*;
use crate::model::RunPhase;

impl Runtime {
    pub fn load_run(&mut self, run_id: &str) -> Result<Snapshot, String> {
        self.load_captured_run(run_id).map(CapturedSnapshot::into_state)
    }

    pub(crate) fn load_captured_run(&mut self, run_id: &str) -> Result<CapturedSnapshot, String> {
        if self.active() && !(self.replayed_interruption() && run_id == self.state.run_id) {
            return Err("Pause and wait for the current executions to finish first".into());
        }
        #[allow(unused_mut)]
        let mut state = self.store.load(run_id)?;
        #[cfg(feature = "fixture")]
        Self::select_fixture_engine(&mut state);
        let select = || self.store.select_run(Some(run_id));
        if let Some(binding) = &mut self.run_binding {
            binding.rebind_after(&self.root, &state.run_id, &select)?;
        } else {
            select()?;
        }
        self.install_projection(state);
        self.replay_cursor = Some(self.state.event_cursor());
        self.touch();
        self.recover_on_startup()?;
        Ok(self.capture_snapshot())
    }

    /// Only the process taking over the selected Run at startup, or an
    /// explicit load after selection, may settle the entire interrupted Run.
    /// Looking up a service and reading the journal grant no such authority.
    pub fn recover_on_startup(&mut self) -> Result<(), String> {
        let Some(cursor) = self.replay_cursor else { return Ok(()) };
        if self.state.event_cursor() != cursor {
            return Err("Run changed before recovery; reopen it first".into());
        }
        self.check_recovery_head()?;
        // Explicit selection can follow service registration. Reconstruct the
        // same history as at startup, without claiming a new live Hook turn.
        // Only a verified delivery opts into its own transactional producer.
        let live = self.store.producer.take();
        let recovered = self.recover_interrupted_run();
        self.store.producer = live;
        recovered?;
        self.replay_cursor = None;
        Ok(())
    }

    /// A title or model selection neither takes over a writer nor grants a
    /// fresh dispatch. Every other committed transition retires the replay.
    fn metadata_since(&self, cursor: i64) -> bool {
        self.state.events.iter().rev().take_while(|e| e.sequence > cursor)
            .all(|e| matches!(e.kind, EventKind::ConversationRenamed { .. }
                | EventKind::NodeModelOverrideUpdated { .. } | EventKind::ConversationModelsUpdated { .. }))
    }

    pub(crate) fn observed_interruption(&self, owner: &str, seen: i64) -> bool {
        self.state.observed(owner, seen) && self.metadata_since(seen)
    }

    /// A live driver's current execution must never be classified as stale.
    pub(crate) fn replayed_interruption(&self) -> bool {
        let Some(cursor) = self.replay_cursor else { return false };
        if !self.metadata_since(cursor) { return false; }
        let facts = self.state.activity_facts();
        facts.has_active_executions() || facts.publishing || self.state.mode.compile_view().review_graph.is_some()
            || self.state.phase == RunPhase::LaunchingResult
            || (self.state.execution_admitted() && matches!(self.state.phase, RunPhase::Running | RunPhase::Followup))
    }

    fn interrupted_workers(&self) -> Vec<EventKind> {
        // A committed Stop is not OS ownership. Never reconstruct a signal
        // from a persisted PID, Run prefix or old execution attempt.
        self.state.executions.iter().filter(|e| e.status == "running").map(|e| EventKind::Failed {
            node: e.node.clone(),
            execution_id: Some(e.id.clone()),
            error: ExecutionFailure::new(FailureKind::HostInterrupted,
                "Application stopped during this execution. Its result is not trusted; inspect and rerun with a fresh Execution Instance."),
            output_bytes: e.output_bytes,
            metrics: None,
        }).collect()
    }

    /// The worker recovery plan is private until a checked Continue commits
    /// it. Keep the source projection untouched, including its delivery index.
    /// Publication and native installation require explicit selection instead.
    pub(crate) fn worker_recovery_plan(&self) -> Result<Option<(Runtime, Vec<EventKind>)>, String> {
        if !self.replayed_interruption() { return Ok(None); }
        let state = &self.state;
        let facts = state.activity_facts();
        if !state.execution_admitted() || state.mode.compile_view().review_graph.is_some() || facts.planner_running
            || state.phase.owns_publication() || facts.result_running || facts.merger_running
            || state.phase == RunPhase::LaunchingResult
        {
            return Ok(None);
        }
        let mut prefix = self.interrupted_workers();
        let mut draft = Self::from_projection(self.app.clone(), self.app.retention_reader()?, state.clone())?;
        draft.replay_cursor = None;
        let timestamp = state.events.last().map_or(0, |e| e.timestamp);
        // Tentative decisions use the observed boundary only within this
        // private evaluation. SQLite assigns every real sequence at commit.
        let project = |view: &mut Snapshot, kind| {
            let event = Event { kind, sequence: state.event_cursor(), timestamp };
            apply_without_metrics(view, &event);
        };
        for kind in self.with_input_decisions(prefix.clone())? {
            project(&mut draft.projection.state, kind);
        }
        if let Some(models) = draft.failed_node_models_event(None) {
            project(&mut draft.projection.state, models.clone());
            prefix.push(models);
        }
        if matches!(draft.state.phase, RunPhase::Running | RunPhase::Followup) {
            let interruption = draft.scheduling_interruption();
            project(&mut draft.projection.state, interruption.clone());
            prefix.push(interruption);
        }
        Ok(Some((draft, prefix)))
    }

    pub(super) fn check_recovery_head(&self) -> Result<(), String> {
        if self.store.run_event_revision(&self.state.run_id)?.map(|r| r.0) != Some(self.state.event_cursor()) {
            return Err("Run changed before recovery; reopen it first".into());
        }
        Ok(())
    }

    /// Only the authorized commit needs terminal accounting. A preview may
    /// use the projected byte count but must not page through all prior logs.
    pub(crate) fn seal_recovery_terminals(&self, events: &mut [EventKind]) -> Result<(), String> {
        self.check_recovery_head()?;
        for event in events {
            self.fill_terminal(event, "")?;
        }
        Ok(())
    }

    /// A cold workbench may describe available recovery before takeover.
    /// Its event log, delivery evidence and version always belong to the
    /// original read, never the candidate command.
    pub(crate) fn recovery_preview(&self) -> Result<Option<(Snapshot, Option<DirectRecovery>)>, String> {
        let Some((draft, _)) = self.worker_recovery_plan()? else { return Ok(None) };
        let recovery = draft.direct_recovery();
        let mut view = draft.into_snapshot();
        view.events.truncate(self.state.events.len());
        view.indexes = self.state.indexes.clone();
        Ok(Some((view, recovery)))
    }

    fn recover_interrupted_run(&mut self) -> Result<(), String> {
        for terminal in self.interrupted_workers() {
            self.emit(terminal)?;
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
        self.emit(self.scheduling_interruption())
    }

    /// Finished already owns the response. A new message may close its
    /// remaining scheduler boundary; it cannot adopt an abandoned writer.
    pub(crate) fn direct_input_can_settle(&self) -> bool {
        self.finished_direct_turn() && self.replayed_interruption()
            && !self.state.activity_facts().has_active_executions()
    }

    fn finished_direct_turn(&self) -> bool {
        self.state.is_direct()
            && matches!(self.state.phase, RunPhase::Running | RunPhase::Followup)
            && !self.state.paused
            && !self.state.stop_requested
            && self
                .state
                .nodes
                .get("task")
                .is_some_and(|node| node.status == crate::model::NodePhase::Completed)
    }

    fn scheduling_interruption(&self) -> EventKind {
        if self.finished_direct_turn() {
            EventKind::Settled
        } else {
            EventKind::Paused { paused: true }
        }
    }
}
