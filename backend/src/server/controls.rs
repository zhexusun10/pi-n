//! Node and Planner controls, steer delivery and conversation edits.
use super::*;
use crate::api_contract::{ControlAction, ControlRequest};
mod merger;
mod receipts;
mod steering;

/// The identity marker lives in Pi's session and event stream, not its model
/// context. An extension that removes it makes delivery unknown, never guessed
/// from text (which may be repeated or transformed).
pub(super) fn planner_steer_marker(request_id: &str) -> String {
    format!("\n\n<pi-n-steer-id>{request_id}</pi-n-steer-id>")
}

pub(super) fn planner_steer_status(
    state: &Snapshot,
    planning_id: &str,
    request_id: &str,
) -> Option<String> {
    let mut status = None;
    for event in &state.events {
        match &event.kind {
            EventKind::PlannerSteerSubmitted {
                planning_id: plan,
                request_id: id,
                ..
            } if plan == planning_id && id == request_id => status = Some("submitted".to_string()),
            EventKind::PlannerSteerStatus {
                planning_id: plan,
                request_id: id,
                status: next,
                ..
            } if plan == planning_id && id == request_id && status.is_some() => {
                status = Some(next.clone())
            }
            _ => {}
        }
    }
    status
}

pub(super) fn expire_planner_steer_confirmation(
    service: &Arc<Service>,
    owner: &str,
    planning_id: &str,
    request_id: &str,
) {
    let Ok(mut runtime) = service.runtime.lock() else {
        return;
    };
    if runtime.state.run_id != owner
        || planner_steer_status(&runtime.state, planning_id, request_id).as_deref()
            != Some("submitted")
    {
        return;
    }
    if let Err(error) = runtime.emit(EventKind::PlannerSteerStatus {
        planning_id: planning_id.into(),
        request_id: request_id.into(),
        status: "unknown".into(),
        error: None,
    }) {
        eprintln!("[Pi^n] Cannot record Planner steer confirmation timeout: {error}");
    }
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
    if line.contains("\"assistantMessageEvent\"") {
        return;
    }
    let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
        return;
    };
    observe_planner_steer_value(service, owner, planning_id, &value);
}

pub(super) fn observe_planner_steer_value(
    service: &Arc<Service>,
    owner: &str,
    planning_id: &str,
    value: &serde_json::Value,
) {
    let (request_id, next, error) = match value["type"].as_str() {
        Some("response") if value["command"] == "prompt" => {
            let Some((id, status, error)) = DeliveryStatus::response(value) else {
                return;
            };
            (id.to_owned(), status.as_str(), error)
        }
        Some("message_start") if value["message"]["role"] == "user" => {
            let texts: Vec<&str> = match &value["message"]["content"] {
                serde_json::Value::String(text) => vec![text],
                serde_json::Value::Array(parts) => parts
                    .iter()
                    .filter_map(|part| part["text"].as_str())
                    .collect(),
                _ => vec![],
            };
            let ids: BTreeSet<String> = texts
                .iter()
                .filter_map(|text| {
                    let text = crate::session_branch::without_image_dimension_hints(text);
                    let (_, tail) = text.rsplit_once("\n\n<pi-n-steer-id>")?;
                    let id = tail.strip_suffix("</pi-n-steer-id>")?;
                    Uuid::parse_str(id).ok().map(|_| id.to_string())
                })
                .collect();
            if ids.len() != 1 {
                return;
            }
            (ids.into_iter().next().unwrap(), "consumed", None)
        }
        _ => return,
    };
    let Ok(mut runtime) = service.runtime.lock() else {
        return;
    };
    if runtime.state.run_id != owner {
        return;
    }
    let Some(current) = planner_steer_status(&runtime.state, planning_id, &request_id) else {
        return;
    };
    if current == next
        || (matches!(
            current.as_str(),
            "consumed" | "handled" | "failed" | "withdrawn"
        ) && next != "consumed")
    {
        return;
    }
    if let Err(error) = runtime.emit(EventKind::PlannerSteerStatus {
        planning_id: planning_id.to_string(),
        request_id,
        status: next.to_string(),
        error,
    }) {
        eprintln!("[Pi^n] Cannot record Planner steer status: {error}");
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
        action, node, instruction, run_id, execution_id, images, request_id, streaming_behavior: None, literal_slash: None,
    }, service)
}

pub(super) fn dispatch_control(
    request: ControlRequest,
    service: &Arc<Service>,
) -> ApiResult<Snapshot> {
    use ControlAction::*;
    // Never apply controls (especially stop) to a different conversation.
    if let Some(expected) = &request.run_id {
        let runtime = service.runtime.lock()?;
        if runtime.state.run_id != *expected {
            return Err(ApiError::conflict(
                "Run changed; reload this conversation before controlling it",
            ));
        }
    }
    match request.action {
        InterruptSteer => request.interrupt(service, false),
        InterruptSteerPlanner => request.interrupt(service, true),
        SteerPlanner => request.steer_planner(service),
        MessageNode => request.message_node(service),
        Intervene => request.intervene(service),
        Steer => request.steer_node(service),
        ContinueMerger => request.continue_merger(service),
        StopPlanner | StopMerger | Stop | Cancel => request.stop(service),
        Approve | Reject | Resume | ResumeNode | ResumeAfterIntervention | Resolve
        | RetryPublication | Pause => request.transition(service),
    }
}

impl ControlRequest {
    fn stop(self, service: &Arc<Service>) -> ApiResult<Snapshot> {
        let Self {
            action,
            node,
            run_id,
            execution_id,
            ..
        } = self;
        let mut runtime = service.runtime.lock()?;
        let active_id = runtime.state.run_id.clone();
        if run_id.as_ref().is_some_and(|id| id != &active_id) {
            return Err(ApiError::conflict("Run changed before stopping execution"));
        }
        if action == ControlAction::StopPlanner {
            // A conversation Stop leaves workers and the Run's pause state alone.
            cancel_planning(service, &active_id, StopScope::Planner)?;
            return Ok(runtime.state.clone());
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
            return Ok(runtime.state.clone());
        }
        // Graph IDs are literal. Trimming a valid all-space ID would turn a
        // node-scoped Stop into a Run-wide Stop.
        let target_node = node.as_deref().filter(|n| !n.is_empty());
        if let Some(id) = execution_id.as_deref() {
            if !runtime.state.executions.iter().any(|e| {
                e.id == id && Some(e.node.as_str()) == target_node && e.status == "running"
            }) {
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

    fn transition(self, service: &Arc<Service>) -> ApiResult<Snapshot> {
        use ControlAction::*;
        let Self { action, node, run_id, .. } = self;
        check_transition(service, action)?;
        if action == Approve {
            return approve_manually(service, run_id.as_deref());
        }
        let mut runtime = service.runtime.lock()?;
        if run_id
            .as_deref()
            .is_some_and(|expected| runtime.state.run_id != expected)
        {
            return Err(ApiError::conflict(
                "Run changed; reload this conversation before controlling it",
            ));
        }
        check_transition(service, action)?;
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
                node.as_deref()
                    .filter(|name| !name.is_empty())
                    .ok_or("Select a node to continue")?,
            )?,
            ResumeAfterIntervention => runtime.resume_after_intervention()?,
            Reject => {
                if runtime.state.phase != "awaiting_approval" {
                    return Err("Only an unapproved plan can be rejected".into());
                }
                runtime.emit(EventKind::Rejected)?;
            }
            Resolve => runtime.resolved(node.as_deref().unwrap_or_default())?,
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
    runtime: &mut Runtime,
    execution: &Execution,
) -> Result<(String, crate::process_control::OperationControl), String> {
    let owner = format!("{}:merger:{}", runtime.state.run_id, execution.id);
    let reservation =
        crate::process_control::OperationControl::reserve_merger(&owner, &execution.id)?;
    runtime.emit(EventKind::MergerStarted {
        execution: execution.clone(),
    })?;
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
    message_timestamp: Option<u64>,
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
    let first = state
        .events
        .iter()
        .find_map(|event| event_planner_id(&event.kind))
        .or(state.planning_id.as_deref())
        .ok_or("No persisted Planner conversation")?
        .to_owned();
    let attempt = runtime.root.join("planning").join(&first);
    let workspace = fs::read_to_string(attempt.join("planner-workspace"))
        .map(PathBuf::from)
        .unwrap_or_else(|_| repository.clone());
    let (session_dir, session_id) = planner_session_directory_for_workspace(
        &runtime.root,
        &attempt,
        &repository,
        &workspace,
        Some(state),
    )?;
    let session_file = match fs::read_dir(&session_dir) {
        Ok(entries) => entries
            .filter_map(Result::ok)
            .find(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .ends_with(&format!("_{session_id}.jsonl"))
            })
            .map(|entry| entry.path()),
        // An attempt that never launched Pi has no conversation to branch.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(ApiError::internal(error)),
    };
    let branch = match session_file {
        Some(file) => {
            let header = fs::read_to_string(&file).map_err(|error| error.to_string())?;
            let cwd = serde_json::from_str::<serde_json::Value>(
                header.lines().next().ok_or("Empty Planner session")?,
            )
            .map_err(|error| error.to_string())?["cwd"]
                .as_str()
                .ok_or("Missing Planner cwd")?
                .to_string();
            Some(crate::session_branch::branch_before_planner_user(
                &session_dir,
                &session_id,
                std::path::Path::new(&cwd),
                old_text.trim(),
                message_timestamp,
            )?)
        }
        None => {
            if message_timestamp.is_some() {
                return Err("The selected Planner user turn has no persisted Pi session".into());
            }
            // A persisted conversation under an unexpected filename must
            // fail loudly rather than be silently replaced by a fresh one.
            let has_sessions = fs::read_dir(&session_dir).ok().is_some_and(|entries| {
                entries.filter_map(Result::ok).any(|entry| {
                    entry.path().extension().is_some_and(|ext| ext == "jsonl")
                        && entry.path().is_file()
                })
            });
            if has_sessions {
                return Err("Planner Pi session is missing".into());
            }
            None
        }
    };
    let first_turn = branch.as_ref().map_or_else(
        || old_text.trim() == state.original_goal.trim() || selected_version == Some(0),
        |branch| branch.first_user_turn,
    );
    if let Err(error) = runtime.emit(EventKind::PlannerConversationEdited {
        literal_slash: crate::session_branch::literal_slash_for_edit(branch.as_ref(), &instruction, has_images),
        old_instruction: old_text.trim().into(),
        instruction: instruction.trim().into(),
        first_turn,
        selected_version,
        from_message_timestamp: branch.as_ref().and_then(|branch| branch.selected_timestamp),
        from_occurrence: branch.as_ref().map(|branch| branch.selected_occurrence),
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
        let run_a = {
            let mut runtime = service.runtime.lock().unwrap();
            runtime.create(graph("Run A"), config.clone()).unwrap();
            let run_a = runtime.state.run_id.clone();
            runtime.create(graph("Run B"), config).unwrap();
            run_a
        };

        let start = std::time::Instant::now();
        let err = control(
            "steer_planner".into(),
            None,
            Some("follow up".into()),
            Some(run_a),
            None,
            None,
            &service,
        )
        .unwrap_err();
        assert!(err.contains("Run changed"), "{err}");
        assert!(
            start.elapsed() < std::time::Duration::from_secs(2),
            "stale steer_planner must fail immediately instead of polling for 8s: {:?}",
            start.elapsed()
        );
    }
}
