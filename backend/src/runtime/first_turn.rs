//! A Direct opening belongs to the Run, not a particular worker attempt.
//! A Stop or failed spawn can leave it here across several Started records.
//! After handoff only Pi's delivery evidence can authorize normal recovery.
use super::*;

const LOST: &str = "The original Pi host for this opening is unavailable. Cannot replay the first input; start a new conversation.";

impl Runtime {
    /// Follow retry edges, not the latest execution (which can be a follow-up).
    /// Only a delivery decision or successful turn retires the requirement.
    fn pending_opening(&self) -> Option<(WorkbenchInput, Option<&Execution>)> {
        if self.state.plan_type.as_deref() != Some("serial") { return None; }
        let kind = self.state.planning.as_ref()?.workbench_input?;
        let Some(mut owner) = self.state.executions.first() else {
            return Some((kind, None));
        };
        while let Some(next) = self.state.next_input(owner) {
            owner = next;
        }
        match self.state.node_turns.delivery(&owner.id) {
            Some(InputDelivery::Delivered | InputDelivery::Completed) => None,
            _ => Some((kind, Some(owner))),
        }
    }

    fn has_first_turn(&self, kind: WorkbenchInput) -> bool {
        #[cfg(not(feature = "fixture"))]
        { self.first_turn.as_ref().is_some_and(|first| {
            first.run_id() == self.state.run_id && first.input() == kind && first.first_execution().is_some()
        }) }
        #[cfg(feature = "fixture")]
        { let _ = kind; false }
    }

    /// Refuse before changing the queue, not after a successful Resume.
    /// A late append can still prove receipt; dispatch rechecks that writer.
    pub(super) fn check_opening_recovery(&self, adding_message: bool) -> Result<(), String> {
        let Some((kind, previous)) = self.pending_opening() else { return Ok(()); };
        if let Some(owner) = previous {
            if self.input_deferred(owner) && !self.turn_pending_at_writer(owner)? {
                return Ok(());
            }
        }
        if !self.has_first_turn(kind) { return Err(LOST.into()); }
        if adding_message && kind == WorkbenchInput::Prepared {
            return Err("Resume the prepared Pi input before adding another message".into());
        }
        Ok(())
    }

    /// Admission may borrow the capability but must not take it until the
    /// worker is prepared. A recovered Run has facts, never a new capability.
    pub(super) fn requires_first_turn(&self, late: Option<&Execution>) -> Result<bool, String> {
        let Some((kind, previous)) = self.pending_opening() else { return Ok(false); };
        if let Some(received) = late {
            if previous.is_some_and(|owner| owner.id == received.id) { return Ok(false); }
        }
        if !self.has_first_turn(kind) { return Err(LOST.into()); }
        if kind == WorkbenchInput::Prepared && self.state.nodes.get("task")
            .is_some_and(|node| !node.pending_messages.is_empty() || node.edit_execution_id.is_some())
        {
            return Err("Cannot replace a prepared Pi input with a different message".into());
        }
        Ok(true)
    }
}

#[cfg(not(feature = "fixture"))]
impl Runtime {
    pub(crate) fn adopt_direct(&mut self, first: engine::home::FirstTurnBinding) {
        debug_assert_eq!(first.run_id(), self.state.run_id);
        debug_assert!(first.first_execution().is_some() && self.first_turn.is_none());
        self.first_turn = Some(first);
        if let Some(binding) = &self.run_binding { binding.retain_first_turn(true); }
    }

    fn detach_first_turn(&mut self) -> Option<engine::home::FirstTurnBinding> {
        let first = self.first_turn.take()?;
        if let Some(binding) = &self.run_binding { binding.retain_first_turn(false); }
        Some(first)
    }

    pub(super) fn retire_first_turn(&mut self) {
        if let Some(first) = self.detach_first_turn() {
            // Retiring a Pi tree waits for the child. Do not stall a Run
            // lock, deletion gate or HTTP publication on that wait.
            let _ = std::thread::Builder::new().name("pi-n-retire-opening".into())
                .spawn(move || drop(first));
        }
    }

    /// Caller holds the Run lock. Check the live worker, its immutable turn
    /// and the original writer directory together before consuming the host.
    pub(crate) fn take_direct_first_turn(
        &mut self, job: &Job,
    ) -> Result<engine::home::FirstTurnBinding, ExecutionFailure> {
        use crate::process_control;
        process_control::check_current_owner_stop_typed()?;
        let e = &job.execution;
        // Stop records intent under this lock, but sends the OS signal
        // afterwards. Do not consume the only host in between the two.
        if self.state.execution_stop_requests.contains(&e.id) {
            return Err(ExecutionFailure::new(FailureKind::UserStopped, "Stopped before Pi startup"));
        }
        let first = self.first_turn.as_ref().ok_or(LOST)?;
        let origin = job.resume_execution_id.as_deref().unwrap_or(&e.id);
        let worker = process_control::execution_owner(&job.run_id, &e.node, &e.id);
        if !job.requires_first_turn || job.agent_kind != engine::AgentKind::Serial
            || self.state.planning.as_ref().and_then(|plan| plan.workbench_input) != Some(first.input())
            || job.run_id != self.state.run_id || first.run_id() != job.run_id
            || first.run_id() != e.session_id || e.node != "task"
            || process_control::current_owner().as_deref() != Some(worker.as_str())
            || first.first_execution() != Some(origin)
            || !self.state.latest_attempt(&e.node).is_some_and(|live| {
                live.id == e.id && live.session_id == e.session_id && live.status == "running"
                    && self.state.node_session_origin(live).id == origin
            })
            || !self.state.turn_input(&e.id).is_some_and(|input| {
                input.prepared && job.turn_id().and_then(|id| Uuid::parse_str(id).ok()) == Some(input.turn_id)
                    && input.matches(&job.task, job.images.as_deref(), job.literal_slash)
            })
        {
            return Err("First turn belongs to a different worker or input".into());
        }
        self.detach_first_turn().ok_or_else(|| LOST.into())
    }
}
