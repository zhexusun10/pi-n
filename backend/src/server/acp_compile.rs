//! One stdio request owns one complete Compile turn. The adapter gives each
//! ACP conversation its own data lease, never the workbench's selected Run.
use crate::model::RunPhase;
use super::*;
use crate::api_contract::{ControlAction, ControlRequest};
use crate::model::ReviewRetry;
use serde_json::{json, Value};
use std::time::Duration;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    goal: String,
    config: Config,
    images: Option<Vec<ImageAttachment>>,
    trust_project: bool,
    control: Option<String>,
}

fn send(frame: Value) {
    // The stdin watcher handles client loss, including a broken stdout pipe.
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{frame}").and_then(|_| out.flush());
}

fn planner_output(chunk: &str) {
    // Pi can coalesce several JSONL lines. Never send graph mutations, tool
    // results, the synthetic review prompt, or another role's output to ACP.
    for line in chunk.lines() {
        let Ok(mut event) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        match event["type"].as_str() {
            Some("message_start" | "message_end") if event["message"]["role"] == "assistant" => {
                if let Some(parts) = event["message"]["content"].as_array_mut() {
                    // Delta contentIndex refers to the unfiltered array. Keep
                    // its slots until the adapter has reconciled message_end.
                    for part in parts {
                        if !matches!(part["type"].as_str(), Some("text" | "thinking" | "image")) {
                            *part = Value::Null;
                        }
                    }
                }
            }
            Some("message_update")
                if matches!(
                    event["assistantMessageEvent"]["type"].as_str(),
                    Some("text_delta" | "thinking_delta")
                ) => {}
            _ => continue,
        }
        send(event);
    }
}

fn open_service(trust_project: bool) -> Result<Arc<Service>, String> {
    // Never use a workbench data directory, load project .env, open an HTTP
    // listener or prepare speculative agents in this one-shot process.
    let root =
        PathBuf::from(std::env::var_os("PI_N_DATA_DIR").ok_or("Missing ACP data directory")?);
    let agent = PathBuf::from(std::env::var_os("PI_CODING_AGENT_DIR").ok_or("Missing agent dir")?);
    if !root.is_absolute()
        || root.parent().is_none_or(|parent| {
            !crate::path_identity::same_path(parent, &agent.join("acp-compile"))
        })
    {
        return Err("Expected a private ACP Compile directory".into());
    }
    crate::engine::set_compile_prewarm_enabled(false);
    crate::engine::ACP_COMPILE
        .set(crate::engine::AcpCompilePolicy {
            trust_node_project: trust_project,
        })
        .map_err(|_| "ACP Compile is already initialized")?;
    let mut runtime = Runtime::open(&root)?;
    crate::native::check_retired_leases(&root)?;
    runtime.review_output = Some(planner_output);
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: root.join("pi-n-planner.ts"),
    });
    register_primary(&service)?;
    recover_plannings(&service)?;
    enqueue_recovered_cleanup_tasks(&service)?;
    Ok(service)
}

fn watch_cancellation(service: &Arc<Service>) -> Arc<AtomicBool> {
    let cancelled = Arc::new(AtomicBool::new(false));
    let stop = cancelled.clone();
    let target = Arc::downgrade(service);
    // EOF is cancellation too: a disconnected client cannot orphan a driver.
    // The second line is never another prompt, even if sent before admission.
    thread::spawn(move || {
        let _ = std::io::stdin().read_line(&mut String::new());
        stop.store(true, Ordering::SeqCst);
        let Some(target) = target.upgrade() else {
            return;
        };
        let Ok(runtime) = target.runtime.lock() else {
            return;
        };
        let owner = runtime.state.run_id.clone();
        if owner.is_empty() {
            return;
        }
        // Stopping a question about an already completed graph must not
        // pause that graph. Once dispatch starts, stop the entire Run.
        if !target.driving.load(Ordering::Acquire) && runtime.state.phase != RunPhase::Running {
            let _ = cancel_planning(&target, &owner, StopScope::Run);
            return;
        }
        drop(runtime);
        let _ = dispatch_control(
            ControlRequest::new(ControlAction::Stop, Some(owner)),
            &target,
        );
    });
    cancelled
}

const RETRY_PUBLICATION: &str = "/retry-publication";
const RETRY_REVIEW: &str = "/retry-review";

enum CompileTurn {
    Message,
    Recover(RecoveryAction<'static>),
    ContinueReview(String),
}

// A retry is a control on the original delivery. Resolve it from the same
// projection as the workbench, before modifying settings or spawning Pi.
fn select_turn(state: &Snapshot, control: Option<&str>) -> Result<CompileTurn, CompileError> {
    if state.phase == RunPhase::PublicationFailed && control != Some(RETRY_PUBLICATION) {
        return Err(publication_error(state));
    }
    match control {
        None => Ok(CompileTurn::Message),
        Some(RETRY_PUBLICATION) if state.phase == RunPhase::PublicationFailed => {
            Ok(CompileTurn::Recover(RecoveryAction::Publication))
        }
        Some(RETRY_PUBLICATION) => Err("Only failed publication can be retried".into()),
        Some(RETRY_REVIEW) => {
            let review = state.planner_projection().review;
            match review.and_then(|r| r.retry.map(|retry| (retry, r.planning_id))) {
                Some((ReviewRetry::Resume, _)) => Ok(CompileTurn::Recover(RecoveryAction::Run)),
                Some((ReviewRetry::ContinuePlanner, Some(id))) => {
                    Ok(CompileTurn::ContinueReview(id.to_owned()))
                }
                _ => Err("No pending or unverified Compile review to retry".into()),
            }
        }
        Some(_) => Err("Unknown Compile control".into()),
    }
}

enum CompileError {
    PublicationFailed(String),
    ReviewIncomplete(String),
    Other(String),
}

impl<T: Into<String>> From<T> for CompileError {
    fn from(error: T) -> Self {
        Self::Other(error.into())
    }
}

fn publication_error(state: &Snapshot) -> CompileError {
    let reason = state
        .publication
        .as_ref()
        .and_then(|publication| publication.error.as_deref())
        .unwrap_or("Write-back failed");
    CompileError::PublicationFailed(format!(
        "Piⁿ Compile publication_failed: {reason}. Resolve the cause and send {RETRY_PUBLICATION} in this thread."
    ))
}

fn review_error(reason: &str) -> CompileError {
    CompileError::ReviewIncomplete(format!(
        "{reason} Send {RETRY_REVIEW} alone in this thread to retry the review."
    ))
}

fn execute() -> Result<(), CompileError> {
    let mut line = String::new();
    std::io::stdin()
        .read_line(&mut line)
        .map_err(|e| e.to_string())?;
    let Request {
        goal,
        mut config,
        images,
        trust_project,
        control,
    } = serde_json::from_str(&line).map_err(|e| format!("Invalid ACP Compile request: {e}"))?;
    drop(line);
    let service = open_service(trust_project)?;
    // Only the normal commit path may approve a validated, nonempty graph.
    config.auto_approve = true;
    config.post_task_review = true;
    // Only the adapter can distinguish a text command from a flattened resource.
    if control.as_deref().is_some_and(|command| {
        command != goal.trim() || images.as_ref().is_some_and(|v| !v.is_empty())
    }) {
        return Err("Invalid Compile control request".into());
    }
    let (revision, stopped_graph, seen, selected_turn) = {
        let mut runtime = service.runtime.lock().map_err(|e| e.to_string())?;
        let selected = runtime.store.selected_run()?;
        if let Some(id) = &selected {
            if *id != runtime.state.run_id
                || !runtime.state.config.as_ref().is_some_and(|current| {
                    current.repository == config.repository
                        || crate::path_identity::same_repository_binding(
                            &current.repository,
                            &config.repository,
                        )
                })
            {
                return Err("ACP Compile conversation does not match this project".into());
            }
            if let Some(current) = runtime.state.config.as_ref() {
                config.repository.clone_from(&current.repository);
            }
        } else if control.is_some() {
            return Err("No Compile conversation to retry".into());
        }
        let selected_turn = select_turn(&runtime.state, control.as_deref())?;
        if selected.is_some() {
            runtime.update_node_models(&config)?;
        }
        // A no-op Planner reply clears stop_requested, but it does not end
        // the pause. Don't mistake a disk or failure pause for a user Stop.
        let stopped = (control.is_none()
            && runtime.state.paused
            && RunDecision::Scheduling
                .latest(&runtime.state)
                .is_some_and(|event| matches!(event.kind, EventKind::StopRequested)))
        .then(|| runtime.state.graph.clone());
        (
            selected,
            stopped,
            runtime.state.event_cursor(),
            selected_turn,
        )
    };
    let cancelled = watch_cancellation(&service);
    let continuation = match selected_turn {
        CompileTurn::Message => None,
        CompileTurn::ContinueReview(id) => Some(id),
        CompileTurn::Recover(action) => {
            let owner = revision.ok_or("No Compile conversation to retry")?;
            let mut runtime = service.runtime.lock().map_err(|e| e.to_string())?;
            if cancelled.load(Ordering::SeqCst) {
                return Err("ACP Compile stopped".into());
            }
            // Announce the authorized control before the driver can stream review.
            // Runtime owns the pinned receipt and all checks for retry eligibility.
            action.apply(&mut runtime, &service, &owner, seen)?;
            send(json!({"type":"started"}));
            drive_locked(&service, runtime);
            return finish_run(&service, &owner, &cancelled);
        }
    };
    let turn = TurnRequest::try_from(crate::api_contract::PlannerRequest {
        goal: if continuation.is_some() {
            String::new()
        } else {
            goal
        },
        config,
        mode: Some("graph".into()),
        images,
        revision_run_id: revision,
        continue_planning_id: continuation,
        edit_sequence: None,
        extension_draft_id: None,
        literal_slash: Some(true),
    })?;
    let state = turn
        .submit(
            &service,
            PlannerCallbacks {
                started: &mut |id, _| {
                    if cancelled.load(Ordering::SeqCst) {
                        let _ = cancel_planning(&service, id, StopScope::Run);
                    } else {
                        send(json!({"type":"started"}));
                    }
                },
                route: &mut |_| {},
                preview: None,
                line: &mut |text| planner_output(text),
            },
        )
        .map_err(|(error, admitted)| {
            let reason = error.to_string();
            if control.as_deref() == Some(RETRY_REVIEW)
                && admitted.is_some()
                && service.runtime.lock().is_ok_and(|runtime| {
                    runtime
                        .state
                        .planner_projection()
                        .review
                        .is_some_and(|r| r.retry.is_some())
                })
            {
                return review_error(&reason);
            }
            CompileError::Other(reason)
        })?;
    // A stopped Run has no separate Resume button in ACP. A newly authorized,
    // validated change can schedule work again; a question alone cannot.
    if let Some(previous) = stopped_graph.filter(|_| state.paused) {
        if previous == state.graph {
            return Ok(());
        }
        let mut runtime = service.runtime.lock().map_err(|e| e.to_string())?;
        if !cancelled.load(Ordering::SeqCst) {
            RecoveryAction::AfterIntervention.apply(&mut runtime, &service, &state.run_id, seen)?;
            drive_locked(&service, runtime);
        }
    }
    let owner = state.run_id.clone();
    drop(state);
    finish_run(&service, &owner, &cancelled)
}

// Both entry points wait for execution, delivery and review on this Run.
fn finish_run(
    service: &Arc<Service>,
    owner: &str,
    cancelled: &AtomicBool,
) -> Result<(), CompileError> {
    wait_for_run(service, owner, cancelled)?;
    if let Err(error) = retry_cleanup_tasks_with_gc(service, false) {
        eprintln!("ACP Compile cleanup deferred: {error}");
    }
    Ok(())
}

// 'Planner finished' is not 'Run finished'. The driver owns execution,
// publication, and any number of subsequent review / rework cycles.
fn wait_for_run(
    service: &Service,
    owner: &str,
    cancelled: &AtomicBool,
) -> Result<(), CompileError> {
    loop {
        let runtime = service.runtime.lock().map_err(|e| e.to_string())?;
        if !service.driving.load(Ordering::Acquire) && !service.planning.load(Ordering::Acquire) {
            let final_state = &runtime.state;
            if final_state.run_id != owner || cancelled.load(Ordering::SeqCst) {
                return Err("ACP Compile stopped".into());
            }
            return settled_result(final_state);
        }
        drop(runtime);
        thread::sleep(Duration::from_millis(50));
    }
}

fn settled_result(state: &Snapshot) -> Result<(), CompileError> {
    if state.phase == RunPhase::PublicationFailed {
        return Err(publication_error(state));
    }
    let planner = state.planner_projection();
    let outcome = state.turn_outcome(&planner, state.activity_facts(), false);
    match outcome.status {
        TurnStatus::Completed => return Ok(()),
        TurnStatus::Stopped => return Err("ACP Compile stopped".into()),
        TurnStatus::Failed | TurnStatus::Pending | TurnStatus::AwaitingApproval => {}
    }
    if let Some(error) = planner.completion_error() {
        if planner.review.is_some_and(|r| r.retry.is_some()) {
            return Err(review_error(error));
        }
        return Err(error.into());
    }
    Err(format!("Piⁿ Compile stopped in phase: {}", state.phase).into())
}

#[cfg(test)]
#[test]
fn headless_compile_uses_the_browser_turn_outcome_and_the_same_review_retry() {
    let mut state = Snapshot {
        run_id: "run".into(),
        lifecycle: RunState::fixture("completed", true),
        plan_type: Some("graph".into()),
        original_goal: "Check the result".into(),
        config: Some(
            serde_json::from_value(json!({"repository":"project","model":"test"})).unwrap(),
        ),
        ..Default::default()
    };
    // An answer without a graph is a valid Compile turn.
    assert!(settled_result(&state).is_ok());
    state.graph = serde_json::from_value(json!({
        "nodes":[{"id":"task","task":"Check the result"}],"edges":[]
    }))
    .unwrap();
    state.nodes.insert(
        "task".into(),
        NodeState {
            status: "completed".into(),
            ..Default::default()
        },
    );
    state.executions.push(
        serde_json::from_value(json!({
            "id":"worker","node":"task","sessionId":"worker","attempt":1,"revision":1,
            "worktree":"project","before":"","status":"completed","startedAt":1,"completedAt":2
        }))
        .unwrap(),
    );
    let emit = |state: &mut Snapshot, kind| {
        let sequence = state.event_cursor() + 1;
        apply(
            state,
            &Event {
                sequence,
                timestamp: 1,
                kind,
            },
        );
    };
    emit(&mut state, EventKind::Settled);
    let check = |state: &Snapshot, expected| {
        assert_eq!(
            snapshot_metadata(state).unwrap()["turnOutcome"]["status"],
            expected
        );
        assert!(matches!(
            settled_result(state),
            Err(CompileError::ReviewIncomplete(_))
        ));
    };
    check(&state, "pending");
    assert!(matches!(
        select_turn(&state, Some(RETRY_REVIEW)),
        Ok(CompileTurn::Recover(RecoveryAction::Run))
    ));
    let mut disabled = state.clone();
    disabled.config.as_mut().unwrap().post_task_review = false;
    assert!(settled_result(&disabled).is_ok());
    emit(&mut disabled, EventKind::StopRequested);
    assert!(settled_result(&disabled).is_err());

    let mut review = PlanningSummary {
        planning_id: "audit".into(),
        plan_type: Some("graph".into()),
        run_id: Some(state.run_id.clone()),
        worktree: Some("project".into()),
        status: Some("running".into()),
        acceptance: Some(Acceptance::for_delivery(&state, "worker")),
        ..Default::default()
    };
    emit(
        &mut state,
        EventKind::SharedWorkspaceReviewRequested {
            execution_id: "worker".into(),
        },
    );
    emit(
        &mut state,
        EventKind::PlannerReviewStarted {
            planning: review.clone(),
        },
    );
    let mut failed = state.clone();
    let mut interruption = review.clone();
    interruption.fail("unfinished");
    emit(
        &mut failed,
        EventKind::PlannerReviewFinished {
            planning: interruption,
            approval_required: false,
        },
    );
    check(&failed, "failed");
    assert!(matches!(select_turn(&failed, Some(RETRY_REVIEW)),
        Ok(CompileTurn::ContinueReview(id)) if id == "audit"));

    review.status = Some("success".into());
    let report = review.acceptance.as_mut().unwrap();
    let id = &report.items[0].id;
    report
        .record(
            serde_json::from_value(json!([{
                "id":id, "verdict":"passed", "evidence":"Verified the output"
            }]))
            .unwrap(),
        )
        .unwrap();
    report.finish(&state, false).unwrap();
    emit(
        &mut state,
        EventKind::PlannerReviewFinished {
            planning: review,
            approval_required: false,
        },
    );
    assert_eq!(
        snapshot_metadata(&state).unwrap()["turnOutcome"]["status"],
        "completed"
    );
    assert!(settled_result(&state).is_ok());
    assert!(select_turn(&state, Some(RETRY_REVIEW)).is_err());
}

pub fn run_acp_compile() {
    let result = execute();
    crate::provider_auth::begin_shutdown();
    crate::native::begin_shutdown();
    crate::engine::stop_prewarm();
    crate::engine::stop_lingering();
    crate::engine::terminate_all();
    crate::native::shutdown_runtime();
    crate::provider_auth::shutdown();
    send(match result {
        Ok(()) => json!({"type":"complete"}),
        Err(CompileError::PublicationFailed(error)) => {
            json!({"type":"error", "code":"publication_failed", "error":error})
        }
        Err(CompileError::ReviewIncomplete(error)) => {
            json!({"type":"error", "code":"review_incomplete", "error":error})
        }
        Err(CompileError::Other(error)) => json!({"type":"error", "error":error}),
    });
}
