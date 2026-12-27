//! One stdio request owns one complete Compile turn. The adapter gives each
//! ACP conversation its own data lease, never the workbench's selected Run.
use super::*;
use crate::api_contract::{ControlAction, ControlRequest};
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
        if !target.driving.load(Ordering::Acquire) && !runtime.state.graph_scheduling() {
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

#[derive(Debug, PartialEq, Eq)]
enum CompileTurn {
    Message,
    RetryPublication,
}

fn select_turn(state: &Snapshot, control: Option<&str>) -> Result<CompileTurn, CompileError> {
    let view = state.run_projection();
    if view.capabilities.retry_publication.allowed {
        return match control {
            Some(RETRY_PUBLICATION) => Ok(CompileTurn::RetryPublication),
            _ => Err(CompileError::PublicationFailed),
        };
    }
    match control {
        None => Ok(CompileTurn::Message),
        Some(RETRY_PUBLICATION) => Err("Only failed publication can be retried".into()),
        Some(_) => Err("Unknown Compile control".into()),
    }
}

#[derive(Debug)]
enum CompileError {
    PublicationFailed,
    ExecutionFailed(FailureKind),
    Stopped,
    Incomplete,
    Other(String),
}

impl<T: Into<String>> From<T> for CompileError {
    fn from(error: T) -> Self {
        Self::Other(error.into())
    }
}

struct Admission {
    revision: Option<String>,
    stopped_graph: Option<Graph>,
    seen: i64,
    selected_turn: CompileTurn,
}

fn bind_turn(
    runtime: &mut Runtime,
    config: &mut Config,
    control: Option<&str>,
) -> Result<Admission, CompileError> {
    let selected = runtime.store.selected_run()?;
    if let Some(id) = &selected {
        if *id != runtime.state.run_id
            || runtime.state.plan_type.as_deref() != Some("graph")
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
    let selected_turn = select_turn(&runtime.state, control)?;
    if let Some(id) = &selected {
        if selected_turn == CompileTurn::Message {
            if let Some(blocker) = runtime.state.planner_revision_blocker(id) {
                return Err(blocker.into());
            }
        }
        runtime.update_node_models(config)?;
    }
    // A no-op Planner reply clears stop_requested, but it does not end
    // the pause. Don't mistake a disk or failure pause for a user Stop.
    let stopped = (control.is_none()
        && runtime.state.paused
        && RunDecision::Scheduling
            .latest(&runtime.state)
            .is_some_and(|event| matches!(event.kind, EventKind::StopRequested)))
    .then(|| runtime.state.graph.clone());
    Ok(Admission {
        revision: selected,
        stopped_graph: stopped,
        seen: runtime.state.event_cursor(),
        selected_turn,
    })
}

// Pre-admission errors must not borrow an earlier attempt's retry hint.
// A failed continuation has a new durable identity.
fn planner_failure(
    service: &Service,
    plan: Option<&PlanningSummary>,
    reason: String,
) -> CompileError {
    let Some(plan) = plan else {
        return reason.into();
    };
    let failed = CompileError::from("Piⁿ Compile Planner failed");
    let Ok(runtime) = service.runtime.lock() else {
        return failed;
    };
    let state = &runtime.state;
    if plan.run_id.as_deref() != Some(&state.run_id)
        || state.current_planning_id() != Some(&plan.planning_id)
    {
        return failed;
    }
    match settled_result(state) {
        Err(CompileError::Stopped) => CompileError::Stopped,
        _ => failed,
    }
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
    let Admission {
        revision,
        stopped_graph,
        seen,
        selected_turn,
    } = {
        let mut runtime = service.runtime.lock().map_err(|e| e.to_string())?;
        bind_turn(&mut runtime, &mut config, control.as_deref())?
    };
    let cancelled = watch_cancellation(&service);
    if selected_turn == CompileTurn::RetryPublication {
        let owner = revision.ok_or("No Compile conversation to retry")?;
        let mut runtime = service.runtime.lock().map_err(|e| e.to_string())?;
        if cancelled.load(Ordering::SeqCst) {
            return Err(CompileError::Stopped);
        }
        if select_turn(&runtime.state, control.as_deref())? != selected_turn {
            return Err("Compile retry target changed".into());
        }
        RecoveryAction::Publication.apply(&mut runtime, &service, &owner, seen)?;
        send(json!({"type":"started"}));
        drive_locked(&service, runtime);
        return finish_run(&service, &owner, &cancelled);
    }
    let turn = TurnRequest::try_from(crate::api_contract::PlannerRequest {
        goal,
        config,
        mode: Some("graph".into()),
        images,
        revision_run_id: revision,
        continue_planning_id: None,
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
            planner_failure(&service, admitted.as_deref(), error.to_string())
        })?;
    // A stopped Run has no separate Resume button in ACP. A newly authorized,
    // validated change can schedule work again; a question alone cannot.
    if let Some(previous) = stopped_graph.filter(|_| state.paused) {
        if previous == state.graph {
            // The submitted Planner answer is complete, not the paused Run.
            // Never resume the worker or manufacture a Run notification.
            return if cancelled.load(Ordering::SeqCst) {
                Err(CompileError::Stopped)
            } else {
                Ok(())
            };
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
            if final_state.run_id != owner {
                return Err("Compile Run changed".into());
            }
            if cancelled.load(Ordering::SeqCst) {
                return Err(CompileError::Stopped);
            }
            return settled_result(final_state);
        }
        drop(runtime);
        thread::sleep(Duration::from_millis(50));
    }
}

fn settled_result(state: &Snapshot) -> Result<(), CompileError> {
    let view = state.run_projection();
    let outcome = state.turn_outcome(view.activity);
    match outcome.status {
        TurnStatus::Completed => return Ok(()),
        TurnStatus::Stopped => return Err(CompileError::Stopped),
        TurnStatus::Failed if view.capabilities.retry_publication.allowed => {
            return Err(CompileError::PublicationFailed)
        }
        TurnStatus::Failed => Err(outcome.worker_failure.map(CompileError::ExecutionFailed)
            .unwrap_or_else(|| "Piⁿ Compile failed".into())),
        TurnStatus::Pending | TurnStatus::AwaitingApproval => Err(CompileError::Incomplete),
    }
}

#[cfg(test)]
mod tests;

pub fn run_acp_compile() {
    let result = execute();
    crate::provider_auth::begin_shutdown();
    crate::native::begin_shutdown();
    crate::engine::stop_prewarm();
    crate::engine::stop_lingering();
    crate::engine::terminate_all();
    crate::native::shutdown_runtime();
    crate::provider_auth::shutdown();
    send(result_frame(result));
}

fn result_frame(result: Result<(), CompileError>) -> Value {
    match result {
        Ok(()) => json!({"type":"complete"}),
        Err(CompileError::PublicationFailed) => json!({
            "type":"error", "code":"publication_failed",
            "error":format!("Piⁿ Compile publication_failed: Write-back failed. Resolve the cause and send {RETRY_PUBLICATION} in this thread.")
        }),
        Err(CompileError::ExecutionFailed(kind)) => json!({
            "type":"error", "code":"execution_failed", "failureKind":kind, "error":"Piⁿ execution failed"
        }),
        Err(CompileError::Stopped) => json!({"type":"stopped"}),
        Err(CompileError::Incomplete) => json!({
            "type":"error", "code":"incomplete", "error":"Piⁿ Compile has no settled result"
        }),
        Err(CompileError::Other(error)) => json!({"type":"error", "error":error}),
    }
}
