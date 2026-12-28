//! Handlers with multi-step reads or side effects. Command policy and routing
//! belong to the registry in the parent module.
use crate::model::RunPhase;
use super::*;

pub(super) fn poll_snapshot(Request { service, body, .. }: Request<'_>) -> ApiResult<Value> {
    let metadata = body["detail"] == "metadata";
    let strip_output = body["compact"] == true;
    use crate::api_contract::{SnapshotPollRequest, SnapshotPollResponse};
    let poll: SnapshotPollRequest =
        serde_json::from_value(body).map_err(|e| ApiError::invalid(e.to_string()))?;
    let activity = poll.run_id.as_deref().map(run_activity).unwrap_or_default();
    let requested = poll.version.as_deref().unwrap_or_default();
    // Routing owns the Service, not its current identity. Fence the ID
    // under the same mutex as the snapshot, delta base and version.
    let runtime = match service.runtime.try_lock() {
        Ok(guard)
            if poll
                .run_id
                .as_ref()
                .is_none_or(|id| *id == guard.state.run_id) =>
        {
            Some(guard)
        }
        Err(std::sync::TryLockError::Poisoned(error)) => return Err(error.into()),
        _ => None,
    };
    let Some(mut runtime) = runtime else {
        return value(SnapshotPollResponse {
            version: requested.into(),
            snapshot: None,
            delta: None,
            activity,
            busy: Some(true),
        });
    };
    let acquired = std::time::Instant::now();
    let version = runtime.snapshot_version();
    if poll.version.as_deref() == Some(version.as_str()) {
        return value(SnapshotPollResponse {
            version,
            snapshot: None,
            delta: None,
            activity,
            busy: None,
        });
    }
    if poll.delta && metadata {
        if let Some(delta) = runtime.output_delta(requested, &version).map_err(ApiError::internal)? {
            drop(runtime);
            trace_poll(acquired, "output");
            return value(SnapshotPollResponse {
                version, snapshot: None, delta: Some(delta), activity, busy: None,
            });
        }
    }
    let base = (poll.delta && metadata)
        .then(|| runtime.browser_delta_base(requested))
        .flatten();
    let captured = if metadata {
        runtime.browser_metadata().map_err(ApiError::internal)?
    } else {
        Arc::new(snapshot_wire(&runtime.state, false).map_err(ApiError::internal)?)
    };
    drop(runtime);
    trace_poll(acquired, "projection");
    let delta = base
        .as_ref()
        .and_then(|base| snapshot_delta::between(requested, &version, base, &captured));
    let snapshot = if delta.is_some() {
        None
    } else {
        let mut value = Arc::unwrap_or_clone(captured);
        if strip_output {
            compact(&mut value);
        }
        Some(value)
    };
    run_queries::poll_reply(SnapshotPollResponse {
        version,
        snapshot,
        delta,
        activity,
        busy: None,
    })
}

fn trace_poll(acquired: std::time::Instant, path: &str) {
    if crate::trace_enabled() {
        eprintln!("[Pi^n] [SnapshotPoll] path={path} lock_hold_us={}", acquired.elapsed().as_micros());
    }
}

pub(super) fn read_snapshot(r: Request<'_>) -> ApiResult<Value> {
    if !r.metadata() {
        return r.snapshot(scoped_snapshot(r.service, r.body["runId"].as_str())?);
    }
    let Request { service, body, .. } = r;
    let run_id = body.get("runId").and_then(serde_json::Value::as_str);
    // Pair a version only with bytes captured under that exact runtime lock.
    // A contended read still returns plain durable metadata, never a live cursor.
    let versioned = body["withVersion"] == true && run_id.is_some_and(|id| !id.is_empty());
    let (captured, version) = match service.runtime.try_lock() {
        Ok(runtime) => {
            if let Some(id) = run_id.filter(|id| runtime.state.run_id != *id) {
                drop(runtime);
                return durable_snapshot_metadata(id, service);
            }
            (runtime.browser_metadata().map_err(ApiError::internal)?,
                versioned.then(|| runtime.snapshot_version()))
        }
        Err(std::sync::TryLockError::WouldBlock) => {
            if let Some(id) = run_id {
                return durable_snapshot_metadata(id, service);
            }
            (service.runtime.lock()?.browser_metadata().map_err(ApiError::internal)?, None)
        }
        Err(error) => return Err(ApiError::internal(error)),
    };
    let snapshot = Arc::unwrap_or_clone(captured);
    if let (Some(version), Some(id)) = (version, run_id) {
        return run_queries::poll_reply(crate::api_contract::SnapshotPollResponse {
            version, snapshot: Some(snapshot), delta: None, activity: run_activity(id), busy: None,
        });
    }
    Ok(snapshot)
}

pub(super) fn read_history(r: Request<'_>) -> ApiResult<Value> {
    let id = r.arg("runId")?;
    if r.body["view"] == "pi-session" {
        return session_export::export_main_session(id, r.service);
    }
    if r.metadata() && r.body["view"] == "sidebar" {
        let root = service_data_root(r.service).map_err(ApiError::internal)?;
        let store = history_reader(&root).map_err(ApiError::internal)?;
        return value(
            store
                .conversation_preview(&id)
                .map_err(ApiError::internal)?,
        );
    }
    let state = history(id, r.service)?;
    if !r.metadata() {
        // Raw diagnostic trace, not a workbench view or a delta base.
        let mut trace = value(state)?;
        if r.compact() {
            compact(&mut trace);
        }
        return Ok(trace);
    }
    r.snapshot(state)
}

pub(super) fn extensions(request: Request<'_>) -> ApiResult<Value> {
    let (result, runtime_changed) = crate::pi_extensions::request(request.body)?;
    if runtime_changed {
        crate::engine::invalidate_runtime_resources();
        #[cfg(not(feature = "fixture"))]
        warm_selected_engines(request.service);
    }
    Ok(result)
}

pub(super) fn session_ui(Request { body, .. }: Request<'_>) -> ApiResult<Value> {
    if body["operation"] == "tui" {
        crate::engine::session_ui::tui::input(&body).map_err(ApiError::conflict)?;
        return Ok(Value::Null);
    }
    if body["operation"] == "editor" {
        return crate::engine::session_ui::editor(&argument::<String>(&body, "key")?, &body["request"])
            .map_err(ApiError::conflict);
    }
    if body["operation"] == "respond" {
        crate::engine::session_ui::respond(&argument::<String>(&body, "key")?, &body["response"])
            .map_err(ApiError::conflict)?;
        return Ok(Value::Null);
    }
    let previous = body["version"].as_str();
    if body["operation"] == "home" {
        #[cfg(not(feature = "fixture"))]
        return value(crate::engine::home::display_read(
            argument::<String>(&body, "instance")?.as_str(),
            std::path::Path::new(body["repository"].as_str().unwrap_or_default()),
            previous,
        )?);
        #[cfg(feature = "fixture")]
        return value(crate::engine::session_ui::empty_home(previous));
    }
    value(crate::engine::session_ui::run_display(
        &argument::<String>(&body, "runId")?,
        body["sessionId"].as_str(), previous,
    ))
}

pub(super) fn extension_command(Request { body, service, .. }: Request<'_>) -> ApiResult<Value> {
    #[cfg(feature = "fixture")]
    let _ = service;
    let repository: Option<String> = argument(&body, "repository")?;
    if body["operation"] == "pending_opening" {
        let home = body["instance"].as_str().is_some_and(|id| id.starts_with("home:"));
        let saved = body["sessionRunId"].is_string() && repository.is_some()
            && (body["mode"] == "graph" || body["sessionId"].is_string());
        if !(home && !body["sessionRunId"].is_string() && !body["sessionId"].is_string()
            || saved && !body["instance"].is_string()) {
            return Err(ApiError::invalid("Expected one idle Pi session"));
        }
    }
    if matches!(body["operation"].as_str(), Some("catalog" | "execute")) {
        if let Some(repository) = repository.as_deref().filter(|value| !value.is_empty()) {
            crate::workspace::validate_binding(std::path::Path::new(repository))?;
        }
    }
    #[cfg(not(feature = "fixture"))]
    if body.get("sessionRunId").is_some() && matches!(body["operation"].as_str(), Some("catalog" | "execute")) {
        return composer::idle_command(service, &body);
    }
    #[cfg(not(feature = "fixture"))]
    if crate::engine::home::handles(&body) {
        return crate::engine::home::dispatch(&body);
    }
    #[cfg(not(feature = "fixture"))]
    if let Some(reply) = crate::engine::idle::dispatch(&body)? {
        return Ok(reply);
    }
    if body["operation"] == "pending_opening" {
        return Ok(Value::Null);
    }
    Ok(crate::provider_auth::request(serde_json::json!({
        "version": 1, "operation": "extension_command", "command": body,
    }))?)
}

pub(super) fn provider_auth(request: Request<'_>) -> ApiResult<Value> {
    let operation = request.body["operation"].as_str().map(str::to_owned);
    let result = crate::provider_auth::request(request.body)?;
    if operation.as_deref() == Some("logout")
        || (operation.as_deref() == Some("poll") && result["status"] == "complete")
    {
        crate::engine::invalidate_runtime_resources();
        #[cfg(not(feature = "fixture"))]
        if operation.as_deref() == Some("poll") {
            warm_selected_engines(request.service);
        }
    }
    Ok(result)
}

pub(super) fn cancel_result(Request { body, .. }: Request<'_>) -> ApiResult<Value> {
    let run: String = argument(&body, "runId")?;
    Uuid::parse_str(&run).map_err(|_| "Invalid result Run ID")?;
    crate::process_control::cancel_result(&run)?;
    Ok(serde_json::json!({"requested": true}))
}

pub(super) fn launch_result(Request { body, service, .. }: Request<'_>) -> ApiResult<Value> {
    // Publication can be durable before the driver thread has finished its
    // final cleanup. Give that short teardown window to close before starting
    // a result execution; otherwise drive() below can observe the old driver
    // and fail to start a new one.
    if service.driving.load(Ordering::SeqCst) && !service.planning.load(Ordering::SeqCst) {
        let settled = {
            let runtime = service.runtime.lock()?;
            runtime.state.phase == RunPhase::Completed && !runtime.active()
        };
        if settled {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
            while service.driving.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
                thread::sleep(std::time::Duration::from_millis(10));
            }
        }
    }
    if service.driving.load(Ordering::SeqCst) || service.planning.load(Ordering::SeqCst) {
        return Err(ApiError::conflict(
            "Wait for the Run driver/Planner before launching its published result",
        ));
    }
    let args: Vec<String> = argument(&body, "args")?;
    if args.iter().any(|arg| arg.contains('\0')) {
        return Err(ApiError::invalid("NUL in result arguments"));
    }
    let entry: Option<String> = body
        .get("entryId")
        .map(|_| argument(&body, "entryId"))
        .transpose()?;
    let (owner, job, control) = {
        let mut runtime = service.runtime.lock()?;
        if explicit_run(&body)? != runtime.state.run_id {
            return Err(ApiError::conflict("Run changed before launching its result"));
        }
        if service.driving.load(Ordering::SeqCst) || service.planning.load(Ordering::SeqCst) {
            return Err(ApiError::conflict(
                "Wait for the Run driver/Planner before launching its published result",
            ));
        }
        let (job, control) = runtime
            .start_result_entry(&args, entry.as_deref())
            .map_err(ApiError::conflict)?;
        (runtime.state.run_id.clone(), job, control)
    };
    let outcome = crate::runtime::perform_result(&job, &control, |input| {
        service
            .runtime
            .lock()
            .map_err(|e| e.to_string())?
            .emit(EventKind::ResultExecutionPrepared { input })
    });
    let mut runtime = service.runtime.lock()?;
    let result = runtime.finish_result(&job, &control, outcome);
    // A failed launch can already have committed ResultExecutionFailed. Do not
    // return the API error until its turn has passed the settlement barrier.
    let next = if result.is_ok() { RunLifecycle::Schedule } else { RunLifecycle::Settle };
    next.finalize(service, runtime, &owner);
    let output = result.map_err(ApiError::internal)?;
    Ok(serde_json::json!({"output": output}))
}

pub(super) fn conversation_revisions(Request { body, service, .. }: Request<'_>) -> ApiResult<Value> {
    let ids: Vec<String> = argument(&body, "runIds")?;
    let root = service_data_root(service).map_err(ApiError::internal)?;
    let reader = history_reader(&root).map_err(ApiError::internal)?;
    value(
        reader
            .conversation_revisions(&ids)
            .map_err(ApiError::internal)?,
    )
}

pub(super) fn planning_snapshot(Request { body, service, .. }: Request<'_>) -> ApiResult<Value> {
    let id: String = argument(&body, "planningId")?;
    let repository: String = argument(&body, "repository")?;
    let (in_memory, root) = {
        let runtime = service.runtime.lock()?;
        if runtime.state.planning_id.as_ref() == Some(&id) {
            (
                Some(snapshot_metadata(&runtime.state).map_err(ApiError::internal)?),
                runtime.root.clone(),
            )
        } else {
            (None, runtime.root.clone())
        }
    };
    let state = match in_memory {
        Some(state) => state,
        None => {
            let reader = history_reader(&root).map_err(ApiError::internal)?;
            let run_id = reader
                .run_for_planning_id(&id)
                .map_err(ApiError::internal)?
                .ok_or_else(|| ApiError::missing("Planning run not found"))?;
            let run = reader.load(&run_id).map_err(ApiError::internal)?;
            if run.planning_id.as_ref() != Some(&id) {
                return Err(ApiError::missing("Planning run not found"));
            }
            snapshot_metadata(&run).map_err(ApiError::internal)?
        }
    };
    if !state["config"]["repository"]
        .as_str()
        .is_some_and(|saved| same_repository_binding(saved, &repository))
    {
        return Err(ApiError::conflict("Planning repository mismatch"));
    }
    Ok(state)
}

pub(super) fn read_repository_status(Request { body, .. }: Request<'_>) -> ApiResult<Value> {
    let repository: String = argument(&body, "repository")?;
    let mut status = repository_status(repository.clone())?;
    if status["valid"] == true {
        let root = std::path::Path::new(&repository);
        if body["includeBranch"] == true {
            status["branchStatus"] = value(branch_status::read(root))?;
        }
        // Workspace opens and hover previews request a worktree scan. Ordinary
        // branch polling and pre-write binding checks remain metadata-only.
        if body["includeLocalChangeCount"] == true {
            status["localChangeCount"] = value(crate::file_changes::local::change_count(root)?)?;
        }
    }
    Ok(status)
}

pub(super) fn planning_output(Request { service, body, .. }: Request<'_>) -> ApiResult<Value> {
    get_planning_output_with_options(
        argument(&body, "planningId")?,
        argument(&body, "role")?,
        body.get("offset")
            .map(|_| argument(&body, "offset"))
            .transpose()?
            .unwrap_or(0),
        body.get("tail")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false),
        body.get("before")
            .map(|_| argument(&body, "before"))
            .transpose()?,
        body.get("limit")
            .map(|_| argument(&body, "limit"))
            .transpose()?,
        transcript::parse_requested_projection(&body, true).map_err(ApiError::invalid)?,
        Some(&body),
        service,
    )
}
