//! Node and Planner controls, steer delivery and conversation edits.
use super::*;
use crate::api_contract::{ControlAction, ControlRequest, StreamingBehavior};
use crate::engine::mailbox::{InputSlot, Reservation};
use crate::keyed_gates::KeyedGates;
use std::sync::MutexGuard;
mod merger;
mod planner_edit;
mod planner_input;
mod receipts;
mod steering;

pub(super) use planner_input::live_planner;
pub(in crate::server) use steering::live_execution;

impl ControlAction {
    pub(super) fn is_planner_input(self) -> bool {
        matches!(self, Self::SteerPlanner | Self::InterruptSteerPlanner)
    }
}

/// Normalize once, before a receipt lookup or an interrupt. The wire lane
/// and literal-slash behavior are not a second identity for a retry.
struct Input {
    action: ControlAction,
    run_id: String,
    request_id: String,
    instruction: String,
    images: Option<Vec<ImageAttachment>>,
    literal_slash: bool,
    behavior: StreamingBehavior,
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
        Ok(Self {
            action,
            run_id,
            request_id,
            instruction: instruction.into(),
            images,
            literal_slash: request.literal_slash.unwrap_or_default(),
            behavior: request.streaming_behavior.unwrap_or_default(),
        })
    }

    fn interrupt(&self) -> bool {
        matches!(self.action, ControlAction::InterruptSteer | ControlAction::InterruptSteerPlanner)
    }

    fn queued(&self, slot: InputSlot, message: &str) -> Reservation {
        let lane = if self.interrupt() { StreamingBehavior::Steer } else { self.behavior };
        slot.queued(message, self.literal_slash, self.images.as_deref(), lane)
    }

    fn runtime<'a>(&self, service: &'a Service) -> ApiResult<MutexGuard<'a, Runtime>> {
        let runtime = service.runtime.lock()?;
        if runtime.state.run_id != self.run_id {
            return Err(ApiError::conflict("Run changed while sending input"));
        }
        Ok(runtime)
    }

    fn matches(&self, text: &str, images: Option<&[ImageAttachment]>) -> bool {
        text == self.instruction
            && images.unwrap_or_default() == self.images.as_deref().unwrap_or_default()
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
            run_id,
            node: None,
            instruction: None,
            execution_id: None,
            images: None,
            request_id: None,
            planning_id: None,
            streaming_behavior: None,
            literal_slash: None,
            draft_sequence: None,
            recovery_sequence: None,
            direct_start_index: None,
            direct_start_sequence: None,
        }
    }

    fn send_input(mut self, service: &Arc<Service>) -> ApiResult<Snapshot> {
        let planner = self.action.is_planner_input();
        let execution = self.execution_id.take();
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
            // Only unbound intervention supports the legacy selected-Run API.
            if self.action == ControlAction::Intervene && execution.is_none() {
                if self.run_id.is_none() {
                    self.run_id = Some(service.runtime.lock()?.state.run_id.clone());
                }
            } else if execution.as_deref().is_none_or(|id| id.trim().is_empty()) {
                return Err("Missing execution identity".into());
            }
            self.node.take().filter(|node| !node.is_empty()).ok_or("Select a node to steer")?
        };
        let input = Input::normalize(self)?;
        let gate = input_gate(&input.run_id, planner, &input.request_id)?;
        let _guard = gate.lock()?;
        if planner {
            input.send_planner(service, owner)
        } else {
            input.send_node(service, owner, execution)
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

// Node controls and legacy unscoped actions only. Planner input must supply
// the selected attempt explicitly through dispatch_control.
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
    dispatch_control(ControlRequest {
        node, instruction, execution_id, images, request_id,
        ..ControlRequest::new(action, run_id)
    }, service)
}

pub(super) fn dispatch_control(
    request: ControlRequest,
    service: &Arc<Service>,
) -> ApiResult<Snapshot> {
    use ControlAction::*;
    let recovery = request.checked_versions()?;
    if (request.direct_start_index.is_some() || request.direct_start_sequence.is_some())
        && (request.direct_start_index.is_none() || request.action != Stop
            || request.run_id.as_deref().is_none_or(str::is_empty) || request.node.is_some()
            || request.execution_id.is_some() || request.planning_id.is_some())
    {
        return Err(ApiError::invalid("Inconsistent Direct startup stop owner"));
    }
    match request.action {
        SteerPlanner | InterruptSteerPlanner | Steer | InterruptSteer | Intervene => {
            request.send_input(service)
        }
        // Other controls (especially Stop) may be unscoped, but never apply
        // an explicitly scoped request to a different conversation.
        _ if matches!(&request.run_id, Some(id) if *id != service.runtime.lock()?.state.run_id) => {
            Err(ApiError::conflict(
                "Run changed; reload this conversation before controlling it",
            ))
        }
        MessageNode => request.message_node(service),
        ContinueMerger => request.continue_merger(service),
        StopPlanner | StopMerger | Stop | Cancel => request.stop(service),
        Approve | Reject | Resume | ResumeNode | ResumeAfterIntervention | Resolve
        | RetryPublication | Pause => request.transition(service, recovery),
    }
}

impl ControlRequest {
    fn stop(self, service: &Arc<Service>) -> ApiResult<Snapshot> {
        let Self {
            action,
            node,
            run_id,
            mut execution_id,
            direct_start_index,
            direct_start_sequence,
            planning_id,
            ..
        } = self;
        let mut runtime = service.runtime.lock()?;
        let active_id = runtime.state.run_id.clone();
        if run_id.as_ref().is_some_and(|id| id != &active_id) {
            return Err(ApiError::conflict("Run changed before stopping execution"));
        }
        if action == ControlAction::StopPlanner {
            // The published owner can precede the new durable summary on a
            // revision. Acquisition and release also take this Runtime lock.
            if node.is_some() || execution_id.is_some() {
                return Err(ApiError::invalid("Inconsistent Planner stop owner"));
            }
            if let Some(id) = planning_id {
                if run_id.is_none() || id.trim().is_empty() {
                    return Err(ApiError::invalid("Missing Planner stop identity"));
                }
                if active_planning_id(&runtime)?.as_deref() != Some(id.as_str()) {
                    return Err(ApiError::conflict("Planner attempt changed before stopping"));
                }
            }
            // A conversation Stop leaves workers and the Run's pause state alone.
            cancel_planning(service, &active_id, StopScope::Planner)?;
            return Ok(runtime.state.clone());
        }
        if planning_id.is_some() {
            return Err(ApiError::invalid("Unexpected Planner stop identity"));
        }
        if action == ControlAction::StopMerger {
            let id = execution_id
                .as_deref()
                .ok_or("Missing merger execution identity")?;
            if run_id.is_none()
                || !runtime
                    .state
                    .mergers
                    .iter()
                    .any(|m| m.id == id && Some(&m.node) == node.as_ref() && m.status == "running")
            {
                return Err(ApiError::conflict(
                    "Merger execution is no longer running in this Run",
                ));
            }
            crate::process_control::stop_merger(id)?;
            // Only a successful cancellation of this reservation is user intent.
            // Do not route through node stop: a literal node can have the same name.
            runtime.emit(EventKind::ExecutionStopRequested {
                execution_ids: vec![id.to_owned()],
            })?;
            return Ok(runtime.state.clone());
        }
        // Resolve the slot and stop under the same Run lock. It can still
        // be queued, or have become an exact writer since the click. Never
        // let it become an unscoped Stop once that slot has been consumed.
        if let Some(index) = direct_start_index {
            if !runtime.is_serial() {
                return Err(ApiError::invalid("Startup stop requires a Direct Run"));
            }
            // An index-only client can prove only the original launch.
            if !runtime.state.owns_direct_dispatch(direct_start_sequence.unwrap_or(0)) {
                return Err(ApiError::conflict("Direct dispatch changed before stopping"));
            }
            let attempts = &runtime.state.executions;
            if let Some(attempt) = attempts.get(index) {
                execution_id = Some(attempt.id.clone());
            } else if index != attempts.len()
                || !(index == 0 && runtime.state.phase == "planning"
                    || runtime.state.nodes.get("task").is_some_and(|node| {
                        matches!(node.status.as_str(), "waiting" | "dirty")
                    }))
            {
                return Err(ApiError::conflict("Direct execution is not awaiting dispatch"));
            }
        }
        // Graph IDs are literal. Trimming a valid all-space ID would turn a
        // node-scoped Stop into a Run-wide Stop.
        let target_node = node.as_deref().filter(|n| !n.is_empty());
        if let Some(id) = execution_id.as_deref() {
            // Direct pauses the Run, but an observed worker still fences a
            // delayed Stop against a later follow-up in that Run.
            let direct = action == ControlAction::Stop && node.is_none()
                && run_id.is_some() && runtime.is_serial();
            let attempt = target_node.or(direct.then_some("task"))
                .and_then(|name| runtime.state.latest_attempt(name))
                .filter(|attempt| attempt.id == id);
            if direct && attempt.is_some_and(|e| e.status == "completed") {
                return Ok(runtime.state.clone());
            }
            if attempt.is_none_or(|e| e.status != "running") {
                return Err(ApiError::conflict(
                    "Node execution is no longer running in this Run",
                ));
            }
        }
        if let Some(name) = target_node {
            // Node names are literal (including `merger` and `merge:<node>`).
            stop_node_executions(&mut runtime, Some(name))?;
            return Ok(runtime.state.clone());
        }

        if action == ControlAction::Stop && runtime.is_serial() {
            if runtime.state.phase == "planning" && !runtime.state.approved {
                // Direct has no Planner process. Let admission persist the task
                // and attachments, then pause it before the first dispatch.
                if !runtime.state.stop_requested {
                    runtime.emit(EventKind::StopRequested)?;
                }
                return Ok(runtime.state.clone());
            }
            // The final output can beat the Stop RPC to the Run lock.
            if runtime.state.nodes.get("task").is_some_and(|node| node.status == "completed") {
                return Ok(runtime.state.clone());
            }
        }
        cancel_planning(service, &active_id, StopScope::Run)?;
        if runtime.state.approved {
            let _ = runtime.pause(true);
        }
        runtime.emit(EventKind::StopRequested)?;
        stop_node_executions(&mut runtime, None)?;
        // Do not let Resume dispatch a fresh attempt before the run-wide stop
        // takes its process snapshot. Termination does not wait for workers.
        crate::engine::terminate_run(&active_id);
        Ok(runtime.state.clone())
    }

    /// A sequence is local to one Run and one kind of decision. Never
    /// downgrade an inconsistent versioned request to a legacy command.
    fn checked_versions(&self) -> ApiResult<Option<(RecoveryTarget<'_>, i64)>> {
        use ControlAction::*;
        if self.draft_sequence.is_none() && self.recovery_sequence.is_none() {
            return Ok(None);
        }
        if self.run_id.as_deref().is_none_or(|id| id.trim().is_empty()) {
            return Err(ApiError::invalid("Missing Run identity"));
        }
        if self.execution_id.is_some() || self.planning_id.is_some() {
            return Err(ApiError::invalid("Inconsistent control owner"));
        }
        let target = match (
            self.action,
            self.draft_sequence,
            self.recovery_sequence,
            self.node.as_deref(),
        ) {
            (Approve | Reject, Some(_), None, None) => return Ok(None),
            (Resume, None, Some(seen), None) => (RecoveryTarget::Run, seen),
            (ResumeAfterIntervention, None, Some(seen), None) => {
                (RecoveryTarget::AfterIntervention, seen)
            }
            (RetryPublication, None, Some(seen), None) => (RecoveryTarget::Publication, seen),
            (ResumeNode | Resolve, None, Some(seen), Some(node)) if !node.is_empty() => {
                (RecoveryTarget::Node(node), seen)
            }
            _ => return Err(ApiError::invalid("Inconsistent control version")),
        };
        Ok(Some(target))
    }

    fn transition(
        &self,
        service: &Arc<Service>,
        recovery: Option<(RecoveryTarget<'_>, i64)>,
    ) -> ApiResult<Snapshot> {
        use ControlAction::*;
        let action = self.action;
        let node = self.node.as_deref();
        let run_id = self.run_id.as_deref();
        check_transition(service, action)?;
        if action == Approve {
            return approve_manually(service, run_id, self.draft_sequence);
        }
        let mut runtime = service.runtime.lock()?;
        if run_id.is_some_and(|expected| runtime.state.run_id != expected) {
            return Err(ApiError::conflict(
                "Run changed; reload this conversation before controlling it",
            ));
        }
        check_transition(service, action)?;
        if let Some((target, seen)) = recovery {
            if !target.unchanged_since(&runtime.state, seen) {
                return Err(ApiError::conflict(
                    "Recovery target changed; reload and review before continuing",
                ));
            }
        }
        if action == RetryPublication
            && service.driving.load(Ordering::SeqCst)
            && !runtime.can_overlap_publication_retry()
        {
            return Err(ApiError::conflict(
                "Wait for active executions to finish before retrying publication",
            ));
        }
        match action {
            RetryPublication => runtime.retry_publication()?,
            Pause => {
                runtime.pause(true)?;
                // UI Pause interrupts current nodes, not the Planner or other Runs.
                stop_node_executions(&mut runtime, None)?;
            }
            Resume => runtime.pause(false)?,
            ResumeNode => runtime.resume_node(
                node.filter(|name| !name.is_empty())
                    .ok_or("Select a node to continue")?,
            )?,
            ResumeAfterIntervention => runtime.resume_after_intervention()?,
            Reject => {
                PendingDraft::reviewed(&runtime.state, self.draft_sequence)?;
                runtime.emit(EventKind::Rejected)?;
            }
            Resolve => runtime.resolved(node.unwrap_or_default())?,
            _ => return Err("Unknown action".into()),
        }
        let snapshot = runtime.state.clone();
        drop(runtime);
        if matches!(
            action,
            Resume | ResumeNode | ResumeAfterIntervention | Resolve | RetryPublication
        ) {
            drive(service.clone());
        }
        Ok(snapshot)
    }
}

fn check_transition(service: &Service, action: ControlAction) -> ApiResult<()> {
    use ControlAction::*;
    if !matches!(action, Pause | Resume | ResumeAfterIntervention)
        && service.planning.load(Ordering::SeqCst)
    {
        return Err(ApiError::conflict("Wait for planning to finish"));
    }
    if action == Resolve && service.driving.load(Ordering::SeqCst) {
        return Err(ApiError::conflict(
            "Wait for active executions to finish before resolving",
        ));
    }
    Ok(())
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

pub(super) fn stop_node_executions(
    runtime: &mut Runtime,
    node: Option<&str>,
) -> Result<(), String> {
    for (node, execution_id) in runtime.request_execution_stop(node)? {
        crate::process_control::stop_owner(&crate::process_control::execution_owner(
            &runtime.state.run_id,
            &node,
            &execution_id,
        ))?;
    }
    Ok(())
}

pub(super) fn edit_planner(
    run_id: String,
    old_text: String,
    instruction: String,
    has_images: bool,
    selected_version: Option<usize>,
    selector: Option<crate::session_branch::OutputUserTurn>,
    service: &Arc<Service>,
) -> ApiResult<Snapshot> {
    if service.planning.load(Ordering::SeqCst) {
        return Err(ApiError::conflict(
            "Wait for the current Planner turn to finish before editing history",
        ));
    }
    let mut runtime = service.runtime.lock()?;
    if service.planning.load(Ordering::SeqCst) {
        return Err(ApiError::conflict(
            "Wait for the current Planner turn to finish before editing history",
        ));
    }
    let state = &runtime.state;
    if state.run_id != run_id || state.plan_type.as_deref() != Some("graph") {
        return Err("Select the active Graph Planner conversation".into());
    }
    if matches!(
        state.phase.as_str(),
        "publishing" | "merging" | "publication_failed"
    ) {
        return Err(ApiError::conflict(
            "Wait for publication before editing the Planner",
        ));
    }
    // The replacement planning request sends and validates the actual images.
    if instruction.trim().is_empty() && !has_images {
        return Err("Enter a Planner message".into());
    }
    let repository = PathBuf::from(&state.config.as_ref().ok_or("Missing config")?.repository);
    crate::workspace::validate_binding(&repository)?;
    let (branch, planner_cut) =
        planner_edit::prepare(&runtime, &repository, old_text.trim(), selector, selected_version)?;
    let first_turn = branch.as_ref().is_none_or(|branch| branch.first_user_turn);
    let branch = branch
        .map(crate::session_branch::UserBranch::commit)
        .transpose()?;
    if let Err(error) = runtime.emit(EventKind::PlannerConversationEdited {
        literal_slash: crate::session_branch::literal_slash_for_edit(branch.as_ref(), &instruction, has_images),
        old_instruction: old_text.trim().into(),
        instruction: instruction.trim().into(),
        first_turn,
        selected_version,
        from_message_timestamp: branch.as_ref().and_then(|branch| branch.selected_timestamp),
        from_occurrence: branch.as_ref().map(|branch| branch.selected_occurrence),
        planner_cut: Some(planner_cut),
    }) {
        return Err(ApiError::internal(match branch {
            Some(branch) => match branch.rollback() {
                Ok(()) => error,
                Err(rollback) => format!("{error}; {rollback}"),
            },
            None => error,
        }));
    }
    Ok(runtime.state.clone())
}

#[allow(clippy::too_many_arguments)]
pub(super) fn edit_node(
    node: String,
    execution_id: String,
    old_text: String,
    instruction: String,
    run_id: String,
    images: Option<Vec<crate::model::ImageAttachment>>,
    selected_version: Option<usize>,
    user_turn_offset: Option<usize>,
    service: &Arc<Service>,
) -> ApiResult<Snapshot> {
    if service.planning.load(Ordering::SeqCst) {
        return Err(ApiError::conflict("Wait for planning to finish"));
    }
    let mut runtime = service.runtime.lock()?;
    if service.planning.load(Ordering::SeqCst) {
        return Err(ApiError::conflict("Wait for planning to finish"));
    }
    if runtime.state.run_id != run_id {
        return Err(ApiError::conflict("Run changed while editing a message"));
    }
    runtime.edit_node_message_at(
        &node,
        &execution_id,
        &old_text,
        &instruction,
        images,
        selected_version,
        user_turn_offset,
    )?;
    let snapshot = runtime.state.clone();
    drop(runtime);
    drive(service.clone());
    Ok(snapshot)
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
            !runtime.state.approved,
            "switching Runs while approve waited on source_lock must never approve the new Run"
        );
    }

    #[test]
    fn approve_without_explicit_run_id_rejects_when_run_changes_during_source_lock() {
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

        let lock = source_lock(&repo).unwrap();
        let guard = lock.lock().unwrap();
        let svc = service.clone();
        let worker =
            thread::spawn(move || control("approve".into(), None, None, None, None, None, &svc));
        thread::sleep(std::time::Duration::from_millis(40));
        service.runtime.lock().unwrap().load_run(&run_b).unwrap();
        drop(guard);

        let err = worker.join().unwrap().unwrap_err();
        assert!(err.contains("Run changed"), "{err}");
        let runtime = service.runtime.lock().unwrap();
        assert_eq!(runtime.state.run_id, run_b);
        assert!(!runtime.state.approved);
        assert_ne!(run_a, run_b);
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
