//! Direct starts and native Pi inputs belong to the Run, not one worker.
//! A failed spawn or preparation may leave a live binding across multiple
//! Started events. Recovery must never substitute display text for a call.
use super::plan::LaunchRequirement;
use super::*;

const LOST: &str = "The original Pi host for this opening is unavailable. Cannot replay the first input; start a new conversation.";
const LOST_CALL: &str = "The original Pi host for this prepared input is unavailable. Cannot resend its display text.";

/// Loss of the primary Home prevents a Run start. A missing saved writer
/// blocks only its own attempt; independent graph branches remain eligible.
pub(super) enum LaunchDenied {
    Run(&'static str),
    Node(&'static str),
}

impl From<LaunchDenied> for String {
    fn from(denied: LaunchDenied) -> Self {
        match denied {
            LaunchDenied::Run(message) | LaunchDenied::Node(message) => message.into(),
        }
    }
}

impl Runtime {
    fn require_live(&self, node: &str, claim: OpeningClaim<'_>) -> Result<LaunchRequirement, LaunchDenied> {
        #[cfg(not(feature = "fixture"))]
        let live = match (claim, self.launches.get(node)) {
            (OpeningClaim::Home(kind), Some(engine::LaunchBinding::Home(first))) =>
                first.owns_launch() && first.run_id() == self.state.run_id && first.input() == kind,
            (OpeningClaim::Saved { session, ticket }, Some(engine::LaunchBinding::Saved(call))) =>
                call.owns_launch() && call.matches(session, ticket),
            _ => false,
        };
        #[cfg(feature = "fixture")]
        let live = { let _ = node; false };
        match claim {
            OpeningClaim::Home(_) => live.then_some(LaunchRequirement::Home).ok_or(LaunchDenied::Run(LOST)),
            OpeningClaim::Saved { .. } => live.then_some(LaunchRequirement::Saved).ok_or(LaunchDenied::Node(LOST_CALL)),
        }
    }

    /// A still-pending opening must own its original launch. The only thing
    /// that can retire that requirement after a failure is the exact receipt
    /// at its immutable writer boundary, including one that arrived late.
    fn pending_launch_claim(&self, node: &str) -> Result<Option<OpeningClaim<'_>>, String> {
        let Some((claim, previous)) = self.state.opening_claim(node) else { return Ok(None) };
        if let Some(owner) = previous {
            if !self.input_deferred(owner) {
                return Err("The original Pi input does not have a delivery decision yet".into());
            }
            if !self.turn_pending_at_writer(owner)? { return Ok(None); }
        }
        Ok(Some(claim))
    }

    /// Called only on a live Runtime, never while listing historical Runs.
    /// This read cannot consume a reservation or append delivery evidence.
    pub(crate) fn direct_recovery(&self) -> Option<DirectRecovery> {
        use DirectRecoveryAction as A;
        let state = &self.state;
        if !state.is_direct() { return None; }
        let previous = state.latest_attempt("task");
        let hint = |action, reason: &str| Some(DirectRecovery {
            action,
            reason: reason.to_owned(),
            execution_id: previous.map(|attempt| attempt.id.clone()),
            recovery_sequence: state.event_cursor(),
        });
        if previous.is_some_and(|e| e.status == "running"
            && (state.stop_requested || state.paused || state.execution_stop_requests.contains(&e.id)))
        {
            return hint(A::Wait, "exiting");
        }
        if !state.can_resume_node("task") {
            return hint(A::None, "unavailable");
        }
        match self.pending_launch_claim("task") {
            Err(_) => hint(A::Wait, "verification_pending"),
            Ok(Some(claim)) if self.require_live("task", claim).is_err() => {
                let action = match claim {
                    OpeningClaim::Home(WorkbenchInput::Prompt) => A::New,
                    OpeningClaim::Home(WorkbenchInput::Prepared) | OpeningClaim::Saved { .. } => A::Reinvoke,
                };
                hint(action, "host_lost")
            }
            Ok(None) if state.opening_claim("task").is_some() => hint(A::Resume, "delivered"),
            Ok(_) => match self.check_direct_delivery() {
                Err(_) => hint(A::Wait, "verification_pending"),
                Ok(true) => hint(A::Resume, "delivered"),
                Ok(false) => hint(A::Resume, "ready"),
            },
        }
    }

    /// Recheck the current owner under the Run lock. A hint returned to a
    /// different caller is never authority to retry an input.
    pub(crate) fn check_opening_recovery(&mut self, node: &str, adding_message: bool) -> Result<(), String> {
        #[cfg(not(feature = "fixture"))]
        self.check_launch_exit(node);
        let Some(claim) = self.pending_launch_claim(node)? else { return Ok(()) };
        self.require_live(node, claim)?;
        if adding_message && !matches!(claim, OpeningClaim::Home(WorkbenchInput::Prompt)) {
            return Err("Resume the prepared Pi input before adding another message".into());
        }
        Ok(())
    }

    pub(super) fn launch_requirement(
        &self, node: &str, late: Option<&Execution>,
    ) -> Result<LaunchRequirement, LaunchDenied> {
        let Some((claim, owner)) = self.state.opening_claim(node) else {
            return Ok(LaunchRequirement::Standard);
        };
        if owner.zip(late).is_some_and(|(a, b)| a.id == b.id) {
            return Ok(LaunchRequirement::Standard);
        }
        let requirement = self.require_live(node, claim)?;
        if matches!(claim, OpeningClaim::Home(WorkbenchInput::Prepared)) && self.state.nodes.get(node)
            .is_some_and(|node| !node.pending_messages.is_empty() || node.turn.edit_execution_id().is_some())
        {
            return Err(LaunchDenied::Run("Cannot replace a prepared Pi input with a different message"));
        }
        Ok(requirement)
    }

    #[cfg(not(feature = "fixture"))]
    pub(super) fn validate_saved_input(
        &self, execution: &Execution, text: &str, images: Option<&[ImageAttachment]>,
    ) -> Result<(), &'static str> {
        let Some(engine::LaunchBinding::Saved(call)) = self.launches.get(&execution.node) else {
            return Err(LOST_CALL);
        };
        if self.state.prepared_call(&execution.node).is_none_or(|(session, _, _)| session != execution.session_id)
            || !call.matches_input(text, images, Path::new(&execution.worktree))
        {
            return Err("Cannot move a prepared Pi input to another session, workspace or message batch");
        }
        Ok(())
    }
}

#[cfg(not(feature = "fixture"))]
impl Runtime {
    pub(crate) fn has_pending_launch(&self, node: &str) -> bool {
        self.launches.contains_key(node)
    }

    pub(super) fn direct_opening(&self) -> Option<&engine::home::FirstTurnBinding> {
        match self.launches.get("task") {
            Some(engine::LaunchBinding::Home(first)) if first.run_id() == self.state.run_id => Some(first),
            _ => None,
        }
    }

    pub(crate) fn adopt_direct(&mut self, first: engine::home::FirstTurnBinding) {
        debug_assert_eq!(first.run_id(), self.state.run_id);
        debug_assert!(first.first_execution().is_some());
        self.adopt_launch("task", engine::LaunchBinding::Home(first));
    }

    pub(super) fn adopt_launch(&mut self, node: &str, launch: engine::LaunchBinding) {
        debug_assert!(!self.launches.contains_key(node));
        self.launches.insert(node.to_owned(), launch);
        if self.state.is_direct() { self.touch(); }
        if self.launches.len() == 1 {
            if let Some(binding) = &self.run_binding { binding.retain_launches(true); }
        }
    }

    fn release_launch_pin_if_empty(&self) {
        if self.launches.is_empty() {
            if let Some(binding) = &self.run_binding { binding.retain_launches(false); }
        }
    }

    fn detach_launch(&mut self, node: &str) -> Option<engine::LaunchBinding> {
        let launch = self.launches.remove(node)?;
        self.release_launch_pin_if_empty();
        if self.state.is_direct() { self.touch(); }
        Some(launch)
    }

    // Maintenance is not an admission barrier. A stored capability can
    // outlive its process between sweeps, including while a sibling runs.
    pub(super) fn check_launch_exit(&mut self, node: &str) {
        if self.launches.get_mut(node).is_some_and(engine::LaunchBinding::reap_exited) {
            self.detach_launch(node);
        }
    }

    pub(crate) fn reap_exited_launches(&mut self) {
        if self.launches.is_empty() { return; }
        // Revocation of the checkout can precede process exit. Remove it
        // immediately without waiting for the process tree under the lock.
        let revoked: Vec<_> = self.launches.iter().filter_map(|(node, launch)| {
            let current = match launch {
                engine::LaunchBinding::Home(first) => first.owns_launch(),
                engine::LaunchBinding::Saved(call) => call.owns_launch(),
            };
            (!current).then(|| node.clone())
        }).collect();
        for node in revoked { self.retire_launch(&node); }
        let before = self.launches.len();
        self.launches.retain(|_, binding| !binding.reap_exited());
        self.release_launch_pin_if_empty();
        if self.launches.len() != before && self.state.is_direct() { self.touch(); }
    }

    fn retire_launch(&mut self, node: &str) {
        if let Some(launch) = self.detach_launch(node) {
            // Retiring a Pi tree waits for the child. Do not stall a Run lock.
            let _ = std::thread::Builder::new().name("pi-n-retire-opening".into())
                .spawn(move || drop(launch));
        }
    }

    pub(super) fn retire_launches(&mut self) {
        while let Some(node) = self.launches.keys().next().cloned() { self.retire_launch(&node); }
    }

    pub(super) fn prune_launches(&mut self) {
        if self.launches.is_empty() { return; }
        let retired: Vec<_> = self.launches.iter().filter_map(|(node, binding)| {
            let keep = match binding {
                engine::LaunchBinding::Home(_) => self.state.is_direct() && self.state.phase != RunPhase::Completed,
                engine::LaunchBinding::Saved(call) => self.state.phase != RunPhase::Rejected
                    && self.state.prepared_call(node).is_some_and(|(session, ticket, _)| call.matches(session, ticket)),
            };
            (!keep).then(|| node.clone())
        }).collect();
        for node in retired { self.retire_launch(&node); }
    }

    /// Check ownership after Prepared, before the worker takes the only
    /// launch capability. A cloned job cannot extend or duplicate that right.
    pub(crate) fn take_launch(&mut self, job: &Job) -> Result<engine::LaunchBinding, ExecutionFailure> {
        use crate::process_control;
        process_control::check_current_owner_stop_typed()?;
        let e = &job.execution;
        if self.state.execution_stop_requests.contains(&e.id) {
            return Err(ExecutionFailure::new(FailureKind::UserStopped, "Stopped before Pi startup"));
        }
        let origin = job.session_origin().unwrap_or(&e.id);
        let worker = process_control::execution_owner(&job.run_id, &e.node, &e.id);
        let authorized = match (job.plan.launch, self.launches.get(&e.node)) {
            (LaunchRequirement::Home, Some(engine::LaunchBinding::Home(first))) => job.agent_kind() == engine::AgentKind::Serial
                && self.state.direct_origin().and_then(DirectOrigin::workbench_input) == Some(first.input())
                && first.owns_launch() && first.run_id() == job.run_id && first.run_id() == e.session_id && e.node == "task"
                && first.first_execution() == Some(origin),
            (LaunchRequirement::Saved, Some(engine::LaunchBinding::Saved(call))) => self.state.prepared_call(&e.node)
                .is_some_and(|(session, ticket, owner)| session == e.session_id
                    && owner.is_some_and(|owner| owner.id == e.id) && call.owns_launch() && call.matches(session, ticket)),
            _ => false,
        };
        if !authorized || job.run_id != self.state.run_id
            || process_control::current_owner().as_deref() != Some(worker.as_str())
            || !self.state.latest_attempt(&e.node).is_some_and(|live| {
                live.id == e.id && live.session_id == e.session_id && live.status == "running"
                    && !self.state.stale_node_attempt(live) && self.state.node_session_origin(live).id == origin
            })
            || !self.state.turn_input(&e.id).is_some_and(|input| {
                input.prepared && job.turn_id().and_then(|id| Uuid::parse_str(id).ok()) == Some(input.turn_id)
                    && input.matches(&job.task, job.images.as_deref(), job.literal_slash)
            })
        {
            return Err("Pi launch belongs to a different worker or input".into());
        }
        self.detach_launch(&e.node).ok_or_else(|| LOST_CALL.into())
    }
}
