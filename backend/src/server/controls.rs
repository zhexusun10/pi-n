//! Node and Planner controls, steer delivery and conversation edits.
use crate::model::{InputAction, InputIdentity, RunPhase};
use super::*;
use crate::api_contract::{ControlAction, ControlRequest, StreamingBehavior};
use crate::engine::mailbox::{InputSlot, Reservation};
use crate::keyed_gates::KeyedGates;
use std::sync::MutexGuard;
mod command;
mod edit;
mod graph;
mod merger;
mod planner_edit;
mod planner_input;
mod receipts;
mod steering;
mod stop;
mod transition;

pub(super) use command::RunCommand;
use command::AfterCommit;
use api_transport::ExternalEffect;
#[cfg(all(test, feature = "fixture"))]
pub(super) use edit::edit_conversation;
pub(super) use edit::EditTarget;
pub(super) use planner_input::live_planner;
pub(in crate::server) use steering::live_execution;

impl ControlAction {
    pub(super) fn is_planner_input(self) -> bool {
        matches!(self, Self::SteerPlanner | Self::InterruptSteerPlanner)
    }
}

/// Freeze the observed target and effective delivery intent before resolving
/// a live writer. A retry must carry the same business identity even after IPC.
struct Input {
    action: ControlAction,
    identity: InputIdentity,
    run_id: String,
    request_id: String,
    instruction: String,
    images: Option<Vec<ImageAttachment>>,
}

impl Input {
    fn normalize(request: ControlRequest) -> ApiResult<Self> {
        let action = request.action;
        let run_id = request.run_id.filter(|id| !id.trim().is_empty()).ok_or("Missing Run identity")?;
        let request_id = match request.request_id {
            None if !action.is_planner_input() => Uuid::new_v4().to_string(),
            Some(id) if Uuid::parse_str(&id).is_ok_and(|uuid| uuid.to_string() == id) => id,
            _ => return Err("Invalid steer request ID".into()),
        };
        let images = request.images.filter(|items| !items.is_empty());
        validate_message_images(images.as_deref())?;
        let instruction = request.instruction.as_deref()
            .or_else(|| (action == ControlAction::Intervene).then_some(""))
            .map(str::trim)
            .filter(|text| has_message_content(text, images.as_deref()))
            .ok_or(match action {
                ControlAction::Intervene => "Enter an instruction for the node",
                ControlAction::ContinueMerger => "Enter a message for the merger",
                ControlAction::InterruptSteer => "Enter a message before interrupting",
                _ if action.is_planner_input() => "Enter a planning message",
                _ => "Enter a steering message",
            })?;
        let intent = match action {
            ControlAction::Intervene => InputAction::Intervene,
            ControlAction::Steer => InputAction::Steer,
            ControlAction::InterruptSteer => InputAction::InterruptSteer,
            ControlAction::ContinueMerger => InputAction::ContinueMerger,
            ControlAction::SteerPlanner => InputAction::SteerPlanner,
            ControlAction::InterruptSteerPlanner => InputAction::InterruptSteerPlanner,
            _ => return Err(ApiError::invalid("Expected an input action")),
        };
        let follow_up = matches!(intent, InputAction::Intervene | InputAction::Steer | InputAction::SteerPlanner)
            && matches!(request.streaming_behavior, Some(StreamingBehavior::FollowUp));
        Ok(Self {
            action,
            identity: InputIdentity {
                action: intent,
                execution_id: request.execution_id,
                branch_sequence: request.branch_sequence,
                command_instance: request.command_instance,
                literal_slash: request.literal_slash.unwrap_or_default() && instruction.starts_with('/'),
                follow_up,
            },
            run_id,
            request_id,
            instruction: instruction.into(),
            images,
        })
    }

    fn interrupt(&self) -> bool {
        matches!(self.action, ControlAction::InterruptSteer | ControlAction::InterruptSteerPlanner)
    }

    fn queued(&self, slot: InputSlot, message: &str, rework: Option<&str>) -> Reservation {
        let lane = if self.identity.follow_up { StreamingBehavior::FollowUp } else { StreamingBehavior::Steer };
        slot.queued_with_context(message, self.identity.literal_slash, self.images.as_deref(), lane, rework)
    }

    fn runtime<'a>(&self, service: &'a Service) -> ApiResult<MutexGuard<'a, Runtime>> {
        let runtime = service.runtime.lock()?;
        if runtime.state.run_id != self.run_id {
            return Err(ApiError::conflict("Run changed while sending input"));
        }
        Ok(runtime)
    }

    /// Look up the immutable submission, never infer its target from a current
    /// execution or from a later delivery of the same queued turn.
    fn recorded(&self, state: &Snapshot, owner: &str) -> ApiResult<bool> {
        let Some(event) = state.recorded_input(self.action.is_planner_input(), &self.request_id)
            .map_err(ApiError::conflict)? else { return Ok(false) };
        let conflict = || ApiError::conflict("Input request ID was already used for another message or target");
        let (identity, target, text, images, writer) = match &event.kind {
            EventKind::PlannerSteerSubmitted { identity, planning_id, instruction, images, .. } =>
                (identity, planning_id, instruction, images, None),
            EventKind::MergerContinued { identity, node, previous_execution_id, instruction, images, .. }
                if identity.execution_id.as_ref() == Some(previous_execution_id) =>
                (identity, node, instruction, images, None),
            EventKind::Steered { identity, execution_id, node, instruction, images, .. }
                if identity.execution_id.as_ref().is_none_or(|id| id == execution_id) =>
                (identity, node, instruction, images, Some(execution_id)),
            EventKind::NodeMessaged { identity: Some(identity), node, instruction, images, queued: true, .. }
            | EventKind::Invalidated { identity: Some(identity), target: node, instruction, images, human: true, .. } =>
                (identity, node, instruction, images, None),
            _ => return Err(conflict()),
        };
        if target != owner || text != &self.instruction
            || images.as_deref().unwrap_or_default() != self.images.as_deref().unwrap_or_default()
            || (identity != &self.identity && !self.claimed_intervention(state, owner, event, identity))
        {
            return Err(conflict());
        }
        if let Some(id) = writer {
            if let Some(error) = DeliveryTarget::Execution(id.as_str()).request(&self.request_id).failure(state) {
                return Err(ApiError::conflict(error));
            }
        }
        Ok(true)
    }

    /// A Compile queue entry can also be queried at its exact Started claim.
    /// Direct's observed branch and a prepared call's original owner cannot be
    /// replaced by this proof, nor can a retry inherit a later attempt.
    fn claimed_intervention(
        &self,
        state: &Snapshot,
        node: &str,
        event: &crate::model::Event,
        original: &InputIdentity,
    ) -> bool {
        if state.plan_type() != Some("graph") || original.action != InputAction::Intervene
            || original.execution_id.is_some() || original.branch_sequence.is_some()
            || original.command_instance.is_some()
            || !matches!(event.kind, EventKind::NodeMessaged { queued: true, .. }
                | EventKind::Invalidated { human: true, .. })
        {
            return false;
        }
        let Some(id) = &self.identity.execution_id else { return false };
        let Some((_, start)) = state.turn_admission(id) else { return false };
        let at_claim = InputIdentity { execution_id: Some(id.clone()), ..original.clone() };
        self.identity == at_claim && start.sequence > event.sequence && matches!(&start.kind,
            EventKind::Started { execution, message_sequences: Some(ids), .. }
                if execution.node == node && ids.contains(&event.sequence))
    }

    fn check_branch(&self, state: &Snapshot, node: &str) -> ApiResult<()> {
        if self.action != ControlAction::Intervene || self.identity.execution_id.is_some() {
            return Ok(());
        }
        match self.identity.branch_sequence {
            Some(seen) if state.observed(&self.run_id, seen)
                && RunDecision::NodeEdit(node).is_current(state, seen) => Ok(()),
            None if !state.is_direct() => Ok(()),
            _ => Err(ApiError::conflict("Conversation branch changed; review the current conversation before sending")),
        }
    }
}

// An abort has no receipt until Pi replies. Serialize retries across that gap
// by Run and role family, not attempt, node, delivery lane or action.
pub(super) fn input_gate(run: &str, planner: bool, request: &str) -> ApiResult<Arc<Mutex<()>>> {
    static GATES: KeyedGates<(String, bool, String)> = KeyedGates::new();
    GATES.get((run.into(), planner, request.into())).map_err(ApiError::internal)
}

impl ControlRequest {
    pub(super) fn new(action: ControlAction, run_id: Option<String>) -> Self {
        Self {
            action,
            command_instance: None,
            run_id,
            node: None,
            instruction: None,
            execution_id: None,
            images: None,
            request_id: None,
            planning_id: None,
            streaming_behavior: None,
            literal_slash: None,
            branch_sequence: None,
            draft_sequence: None,
            recovery_sequence: None,
            direct_start_index: None,
            direct_start_sequence: None,
        }
    }

    fn send_input(mut self, mut command: RunCommand<'_>) -> ApiResult<CapturedSnapshot> {
        let planner = self.action.is_planner_input();
        let execution = self.execution_id.clone();
        let owner = if planner {
            if self.node.is_some() || execution.is_some() {
                return Err(ApiError::invalid("Inconsistent Planner input owner"));
            }
            self.planning_id.take().filter(|id| !id.trim().is_empty())
                .ok_or("Missing Planner attempt identity")?
        } else {
            if self.planning_id.is_some() {
                return Err(ApiError::invalid("Inconsistent node input owner"));
            }
            // Passive intervention names a Run and node, not a live writer.
            if execution.as_deref().map_or(self.action != ControlAction::Intervene, |id| id.trim().is_empty()) {
                return Err("Missing execution identity".into());
            }
            self.node.take().filter(|node| !node.is_empty()).ok_or("Select a node to steer")?
        };
        let input = Input::normalize(self)?;
        let gate = input_gate(&input.run_id, planner, &input.request_id)?;
        let _guard = gate.lock()?;
        // Keep the business gate until receipt publication. A replay, conflict
        // or stale branch must not reserve Pi or create an external intent.
        let service = command.service;
        let runtime = command.acquire_owner(Some(&input.run_id), |_| Ok(()))?;
        if input.recorded(&runtime.state, &owner)? {
            return Ok(runtime.capture_snapshot());
        }
        if runtime.replayed_interruption()
            && !(input.action == ControlAction::Intervene && execution.is_none()
                && owner == "task" && runtime.direct_input_can_settle())
        {
            return Err(ApiError::conflict("Select or resume the interrupted Run before sending another message"));
        }
        if !planner && input.action != ControlAction::ContinueMerger {
            input.check_branch(&runtime.state, &owner)?;
            return input.send_node(command, runtime, owner);
        }
        if runtime.state.is_direct() {
            return Err(ApiError::conflict("Direct has no Planner or Merger input target"));
        }
        command.intent(&runtime, ExternalEffect::DeliverInput)?;
        drop(runtime);
        if planner {
            input.send_planner(service, owner)
        } else {
            input.continue_merger(service, owner, execution.ok_or("Missing merger execution identity")?)
        }
    }
}

fn commit_delivery(
    runtime: &mut Runtime,
    key: DeliveryKey<'_>,
    evidence: DeliveryEvidence<'_>,
) -> Result<(), String> {
    if let Some(change) = runtime.state.deliveries().transition(key, evidence) {
        runtime.emit(change)?;
    }
    Ok(())
}

fn record_delivery(
    service: &Arc<Service>,
    owner: &str,
    key: DeliveryKey<'_>,
    evidence: DeliveryEvidence<'_>,
) {
    let Ok(mut runtime) = service.runtime.lock() else {
        return;
    };
    if runtime.state.run_id != owner {
        return;
    }
    if let Err(error) = commit_delivery(&mut runtime, key, evidence) {
        eprintln!("[Pi^n] Cannot record steer status: {error}");
    }
}

pub(super) fn expire_steer_confirmation(service: &Arc<Service>, run: &str, key: DeliveryKey<'_>) {
    record_delivery(service, run, key, DeliveryEvidence::MissingReply);
}

/// Translate Pi's asynchronous RPC response and exact marked user turn into
/// durable evidence. Repeated text and extension input transformations never
/// manufacture a consumption acknowledgement.
#[cfg(all(test, feature = "fixture"))]
pub(super) fn observe_planner_steer_line(
    service: &Arc<Service>,
    owner: &str,
    planning_id: &str,
    line: &str,
) {
    for value in crate::engine::mailbox::receipt_frames(line) {
        observe_planner_steer_value(service, owner, planning_id, &value, None);
    }
}

pub(super) fn observe_planner_steer_value(
    service: &Arc<Service>,
    owner: &str,
    planning_id: &str,
    value: &serde_json::Value,
    offset: Option<u64>,
) {
    let target = DeliveryTarget::Planner(planning_id);
    if let Some((key, evidence)) = crate::engine::mailbox::receipt(target, value, offset) {
        record_delivery(service, owner, key, evidence);
    }
}

#[cfg(test)]
pub(super) fn control(
    action: String,
    node: Option<String>,
    instruction: Option<String>,
    run_id: Option<String>,
    execution_id: Option<String>,
    images: Option<Vec<crate::model::ImageAttachment>>,
    service: &Arc<Service>,
) -> Result<Snapshot, String> {
    control_with_request_id(
        action,
        node,
        instruction,
        run_id,
        execution_id,
        images,
        None,
        service,
    )
    .map_err(Into::into)
}

// Test clients capture the current view at the point of the simulated
// click. Tests of malformed and delayed wire input call dispatch_control directly.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(super) fn control_with_request_id(
    action: String,
    node: Option<String>,
    instruction: Option<String>,
    run_id: Option<String>,
    execution_id: Option<String>,
    images: Option<Vec<crate::model::ImageAttachment>>,
    request_id: Option<String>,
    service: &Arc<Service>,
) -> ApiResult<Snapshot> {
    let action = serde_json::from_value(serde_json::Value::String(action))
        .map_err(|_| ApiError::invalid("Unknown action"))?;
    let mut request = ControlRequest {
        node, instruction, execution_id, images, request_id,
        ..ControlRequest::new(action, run_id)
    };
    use ControlAction::*;
    match action {
        Intervene if request.execution_id.is_none() => {
            let runtime = service.runtime.lock()?;
            if runtime.state.is_direct() {
                request.branch_sequence = Some(runtime.state.event_cursor());
            }
        }
        StopPlanner => {
            let runtime = service.runtime.lock()?;
            request.planning_id = active_planning_id(&runtime)?;
        }
        Stop if request.execution_id.is_none() => {
            let runtime = service.runtime.lock()?;
            if let Some(node) = request.node.as_deref() {
                request.execution_id = runtime.state.latest_attempt(node).map(|e| e.id.clone());
            } else if runtime.is_serial() {
                if let Some(attempt) = runtime.state.latest_attempt("task").filter(|e| e.status == "running") {
                    request.execution_id = Some(attempt.id.clone());
                } else {
                    request.direct_start_index = Some(runtime.state.executions.len());
                    request.direct_start_sequence = Some(runtime.state.event_cursor());
                }
            }
        }
        Approve | Reject => {
            let runtime = service.runtime.lock()?;
            request.draft_sequence = runtime.state.approval_sequence();
        }
        Resume | ResumeNode | ResumeAfterIntervention | Resolve | RetryPublication => {
            let runtime = service.runtime.lock()?;
            request.recovery_sequence = Some(runtime.state.event_cursor());
        }
        _ => {}
    }
    dispatch_control(request, service)
}

pub(super) fn dispatch_control(
    request: ControlRequest,
    service: &Arc<Service>,
) -> ApiResult<Snapshot> {
    RunCommand::new(service, None).control(request).map(CapturedSnapshot::into_state)
}

impl RunCommand<'_> {
    pub(in crate::server) fn control(self, request: ControlRequest) -> ApiResult<CapturedSnapshot> {
        use ControlAction::*;
        if request.run_id.as_deref().is_none_or(|id| id.trim().is_empty()) {
            return Err(ApiError::invalid("Missing Run identity"));
        }
        if let Some(seen) = request.branch_sequence {
            if request.action != Intervene || request.execution_id.is_some()
                || !(1..=9_007_199_254_740_991).contains(&seen)
            {
                return Err(ApiError::invalid("Invalid intervention branch selector"));
            }
        }
        match request.action {
            StopPlanner | StopMerger | Stop | Cancel => self.stop(request),
            _ if request.direct_start_index.is_some() || request.direct_start_sequence.is_some() => {
                Err(ApiError::invalid("Inconsistent Direct startup stop owner"))
            }
            Approve | Reject | Resume | ResumeNode | ResumeAfterIntervention | Resolve
            | RetryPublication | Pause => self.transition(&request),
            _ if request.draft_sequence.is_some() || request.recovery_sequence.is_some() => {
                Err(ApiError::invalid("Inconsistent control version"))
            }
            SteerPlanner | InterruptSteerPlanner | Steer | InterruptSteer | Intervene | ContinueMerger => {
                request.send_input(self)
            }
        }
    }
}

/// Reserve cancellation before exposing MergerStarted. The guard moves into
/// the worker, so Stop also covers delivery, thread creation and model launch.
pub(super) fn reserve_merger_continuation(
    run_id: &str,
    execution_id: &str,
) -> Result<(String, crate::process_control::OperationControl), String> {
    let owner = format!("{run_id}:merger:{execution_id}");
    let reservation = crate::process_control::OperationControl::reserve_merger(&owner, execution_id)?;
    Ok((owner, reservation))
}

#[cfg(all(test, feature = "fixture"))]
pub(super) fn stop_node_executions(
    runtime: &mut Runtime,
    node: Option<&str>,
) -> Result<(), String> {
    let workers = runtime.request_execution_stop(node)?;
    for (node, execution_id) in workers {
        crate::process_control::stop_attempt(&crate::process_control::execution_owner(
            &runtime.state.run_id, &node, &execution_id,
        ))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn approve_rejects_when_active_run_changes_while_waiting_for_source_lock() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        crate::workspace::git(&repo, &["init", "-q"]).unwrap();
        fs::write(repo.join("file.txt"), "hello\n").unwrap();
        crate::workspace::git(&repo, &["add", "-A"]).unwrap();
        crate::workspace::git(&repo, &["commit", "-qm", "init"]).unwrap();
        let data = temp.path().join("data");
        let service = Arc::new(Service {
            runtime: Mutex::new(Runtime::open(&data).unwrap()),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), Condvar::new()),
            planning: AtomicBool::new(false),
            extension: data.join("pi-n-planner.ts"),
        });
        let config: Config = serde_json::from_value(serde_json::json!({
            "repository": repo.to_string_lossy(),
            "model": "test/model",
        }))
        .unwrap();
        let graph = |goal: &str| Graph {
            nodes: vec![Node {
                isolated_workspace: None,
                id: "task".into(),
                task: goal.into(),
            }],
            edges: vec![],
        };
        let (run_a, run_b) = {
            let mut runtime = service.runtime.lock().unwrap();
            runtime.create(graph("Run A"), config.clone()).unwrap();
            let run_a = runtime.state.run_id.clone();
            runtime.create(graph("Run B"), config.clone()).unwrap();
            let run_b = runtime.state.run_id.clone();
            runtime.load_run(&run_a).unwrap();
            (run_a, run_b)
        };

        // Hold source_lock so `approve(run_a)` passes the initial run_id check
        // and blocks waiting for source_lock; switch the active Run to `run_b`
        // before releasing source_lock.
        let lock = source_lock(&repo).unwrap();
        let guard = lock.lock().unwrap();
        let svc = service.clone();
        let expected_run = run_a.clone();
        let worker = thread::spawn(move || {
            control(
                "approve".into(),
                None,
                None,
                Some(expected_run),
                None,
                None,
                &svc,
            )
        });
        // Give the worker a moment to pass the initial check and block on source_lock.
        thread::sleep(std::time::Duration::from_millis(40));
        service.runtime.lock().unwrap().load_run(&run_b).unwrap();
        drop(guard);

        let err = worker.join().unwrap().unwrap_err();
        assert!(err.contains("Run changed"), "{err}");
        let runtime = service.runtime.lock().unwrap();
        assert_eq!(runtime.state.run_id, run_b);
        assert!(
            !runtime.state.approved(),
            "switching Runs while approve waited on source_lock must never approve the new Run"
        );
    }

    #[test]
    fn steer_planner_fails_fast_when_active_run_changed_while_another_run_is_planning() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        crate::workspace::git(&repo, &["init", "-q"]).unwrap();
        fs::write(repo.join("file.txt"), "hello\n").unwrap();
        crate::workspace::git(&repo, &["add", "-A"]).unwrap();
        crate::workspace::git(&repo, &["commit", "-qm", "init"]).unwrap();
        let data = temp.path().join("data");
        let service = Arc::new(Service {
            runtime: Mutex::new(Runtime::open(&data).unwrap()),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), Condvar::new()),
            planning: AtomicBool::new(true),
            extension: data.join("pi-n-planner.ts"),
        });
        let config: Config = serde_json::from_value(serde_json::json!({
            "repository": repo.to_string_lossy(),
            "model": "test/model",
        }))
        .unwrap();
        let graph = |goal: &str| Graph {
            nodes: vec![Node {
                isolated_workspace: None,
                id: "task".into(),
                task: goal.into(),
            }],
            edges: vec![],
        };
        let planning_a = Uuid::new_v4().to_string();
        let run_a = {
            let mut runtime = service.runtime.lock().unwrap();
            let summary = PlanningSummary {
                planning_id: planning_a.clone(),
                status: Some("completed".into()),
                ..Default::default()
            };
            runtime.create_with_planning(
                "Run A".into(), graph("Run A"), config.clone(), Some(planning_a.clone()), Some(summary),
            ).unwrap();
            let run_a = runtime.state.run_id.clone();
            runtime.create(graph("Run B"), config).unwrap();
            run_a
        };

        let start = std::time::Instant::now();
        let err = dispatch(&service, "control", serde_json::json!({
            "action": "steer_planner", "runId": run_a, "planningId": planning_a,
            "requestId": Uuid::new_v4(), "instruction": "follow up",
        })).unwrap_err();
        assert_eq!(err.code, ErrorCode::Conflict);
        assert!(err.message.contains("Run changed"), "{err}");
        assert!(
            start.elapsed() < std::time::Duration::from_secs(2),
            "stale steer_planner must fail immediately instead of polling for 8s: {:?}",
            start.elapsed()
        );
    }
}
