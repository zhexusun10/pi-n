//! Resolve the saved session from the Run projection, just like export and
//! history editing. The browser supplies identities, never a transcript path.
use super::*;
use crate::engine::{idle, AgentKind, ExecutionBinding, PiModelConfig, PiRequest, PiRole};
use std::path::Path;

pub(in crate::server) fn idle_command(primary: &Arc<Service>, body: &Value) -> ApiResult<Value> {
    let run = body["sessionRunId"].as_str().ok_or("Missing command Run")?;
    let service = service_for_run(primary, run, false)?;
    let runtime = service.runtime.lock()?;
    let state = &runtime.state;
    let mut config = state.effective_config().ok_or("Missing conversation configuration")?;
    let repository = Path::new(body["repository"].as_str().ok_or("Missing command repository")?);
    let serial = runtime.is_serial();
    if state.run_id != run || !crate::path_identity::same_path(Path::new(&config.repository), repository)
        || (body["mode"] == "serial") != serial || body["home"] == true
    {
        return Err(ApiError::conflict("Pi command target changed"));
    }
    let catalog = body["operation"] == "catalog";
    let node = if catalog {
        body["sessionNode"].as_str()
    } else if !serial && body["sessionId"].is_string() {
        state.executions.iter().rev().find(|e| body["sessionId"] == e.session_id)
            .map(|e| e.node.as_str())
    } else {
        None
    };
    if node.is_some() != (body["nodeScope"] == true) || (serial && node.is_some()) {
        return Err(ApiError::conflict("Invalid Pi command role"));
    }
    let target = if let Some(node) = node {
        let writer = state.node_edit_writer(node).ok_or("Missing node session writer")?;
        let origin = state.node_session_origin(writer);
        if let Some(settings) = state.nodes.get(node).filter(|n| n.model_override).and_then(|n| n.model_config.as_ref()) {
            config.role_models.insert("nodeAgent".into(), settings.clone());
        }
        session_export::MainSession {
            directory: crate::session_branch::files::node_directory(&runtime.root, &origin.id)?,
            id: &writer.session_id,
            writer: Some(writer),
        }
    } else {
        session_export::main_session(&runtime.root, state)?.ok_or("Missing conversation session")?
    };
    if target.writer.map(|writer| writer.session_id.as_str()) != body["sessionId"].as_str()
        || target.writer.is_some_and(|writer| writer.status == "running" ||
            state.nodes.get(&writer.node).is_some_and(|node| node.status == "running"))
        || (target.writer.is_none() && service.planning.load(Ordering::SeqCst))
    {
        return Err(ApiError::conflict("The conversation changed while opening its command menu"));
    }
    let access = crate::process_control::session_access(target.id)?;
    let _gate = access.try_lock().map_err(|_| ApiError::conflict("Pi session is being bound"))?;
    let needs_checkout = || match target.writer {
        Some(writer) if !serial => runtime.command_checkout(writer, repository),
        _ => Ok(None),
    };
    if !catalog {
        if needs_checkout()?.is_some() {
            return Err(ApiError::conflict("Pi lost its private workspace"));
        }
        // Recheck the role and writer at execution, including after an edit.
        // An invocation cannot spawn a replacement for a stale catalog.
        return idle::dispatch(body)?.ok_or_else(|| ApiError::conflict("Pi command session expired"));
    }
    let role = if target.writer.is_some() { PiRole::NodeAgent } else { PiRole::Planner };
    let session = target.id.to_owned();
    let cwd = target.writer.map_or_else(|| PathBuf::from(&config.repository), |e| PathBuf::from(&e.worktree));
    let binding = ExecutionBinding {
        run_id: Some(run.into()), execution_id: target.writer.map(|e| e.id.clone()),
        agent_kind: target.writer.map(|_| if serial { AgentKind::Serial } else { AgentKind::Node }),
        data_root: Some(runtime.root.clone()), ..Default::default()
    };
    let exists = idle::has_owner(run, repository, &session)?;
    let file = if exists { None } else {
        Some(target.open(state)?.ok_or("The selected Pi session has no saved transcript")?.0)
    };
    let checkout = needs_checkout()?;
    let node = node.map(str::to_owned);
    let directory = target.directory;
    drop(runtime);
    if let Some(prepare) = checkout {
        if exists { return Err(ApiError::conflict("Pi lost its private workspace")); }
        prepare()?;
        let runtime = service.runtime.lock()?;
        let current = node.as_deref().and_then(|name| runtime.state.node_edit_writer(name));
        let writer = current.ok_or_else(|| ApiError::conflict("Missing node writer"))?;
        if runtime.state.run_id != run || writer.session_id != session
            || Some(&writer.id) != binding.execution_id.as_ref() || writer.status != "completed"
            || runtime.command_checkout(writer, repository)?.is_some()
        {
            return Err(ApiError::conflict("Node writer changed during workspace preparation"));
        }
    }
    if let Some(file) = file {
        let selection = PiModelConfig::resolve(role, &config);
        let effective = selection.effective_config(&config);
        idle::restore(&PiRequest {
            role, config: &effective, cwd: &cwd, task: "".into(), session_dir: &directory,
            extension: None, tools: None, session_id: Some(&session),
            thinking: selection.thinking.as_deref(), binding, system_prompt: None, images: None,
        }, &file)?;
    }
    idle::dispatch(body)?.ok_or_else(|| ApiError::conflict("Pi command session changed during discovery"))
}
