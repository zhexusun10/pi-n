//! Resolve the saved session from the Run projection, just like export and
//! history editing. The browser supplies identities, never a transcript path.
use super::*;
use crate::engine::{idle, AgentKind, ExecutionBinding, PiModelConfig, PiRequest, PiRole};
use std::path::Path;

fn selected_profile<C: crate::engine::PiConfig + 'static>(
    role: PiRole, config: C,
) -> (PiModelConfig, Box<dyn crate::engine::PiConfig>) {
    let selection = PiModelConfig::resolve(role, &config);
    let launch = selection.effective_config(&config);
    (selection, Box::new(launch))
}

pub(in crate::server) fn idle_command(primary: &Arc<Service>, body: &Value) -> ApiResult<Value> {
    let run = body["sessionRunId"].as_str().ok_or("Missing command Run")?;
    let service = service_for_run(primary, run, false)?;
    let runtime = service.runtime.lock()?;
    let state = &runtime.state;
    let source = state.repository().ok_or("Missing conversation configuration")?;
    let repository = Path::new(body["repository"].as_str().ok_or("Missing command repository")?);
    let serial = runtime.is_serial();
    if state.run_id != run || !crate::path_identity::same_path(Path::new(source), repository)
        || (body["mode"] == "serial") != serial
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
        session_export::MainSession {
            directory: crate::session_branch::files::node_directory(&runtime.root, &origin.id)?,
            id: &writer.session_id,
            writer: Some(writer),
        }
    } else {
        session_export::main_session(&runtime.root, state)?.ok_or("Missing conversation session")?
    };
    if target.writer.map(|writer| writer.session_id.as_str()) != body["sessionId"].as_str() {
        return Err(ApiError::conflict("Pi command target changed"));
    }
    let role = if target.writer.is_some() { PiRole::NodeAgent } else { PiRole::Planner };
    let (selection, profile) = if serial {
        selected_profile(role, state.effective_execution_config().ok_or("Missing Direct configuration")?)
    } else {
        let mut config = state.effective_config().ok_or("Missing Compile configuration")?;
        if let Some(settings) = node.and_then(|name| state.nodes.get(name))
            .filter(|n| n.model_override).and_then(|n| n.model_config.as_ref())
        {
            config.role_models.insert("nodeAgent".into(), settings.clone());
        }
        selected_profile(role, config)
    };
    let session = target.id.to_owned();
    let writer_node = target.writer.map(|writer| writer.node.clone());
    let cwd = target.writer.map_or_else(|| PathBuf::from(source), |e| PathBuf::from(&e.worktree));
    let binding = ExecutionBinding {
        run_id: Some(run.into()), execution_id: target.writer.map(|e| e.id.clone()),
        agent_kind: target.writer.map(|_| if serial { AgentKind::Serial } else { AgentKind::Node }),
        data_root: Some(runtime.root.clone()), ..Default::default()
    };
    let directory = target.directory;
    saved_session::Access::with(&service, runtime, &session, writer_node.as_deref(), |access| {
        // Only discovery may open a saved transcript. Waiting for the
        // previous command or cancellation is outside the Runtime mutex.
        let exists = !catalog || matches!(
            idle::prepare_catalog(run, repository, &session, binding.agent_kind).map_err(ApiError::conflict)?,
            idle::CatalogTarget::Resident
        );
        let (file, checkout) = {
            let current = access.command_runtime()?;
            let writer = writer_node.as_deref().and_then(|name| current.state.node_edit_writer(name));
            let checkout = match writer {
                Some(writer) if !serial => current.command_checkout(writer, repository)?,
                _ => None,
            };
            let file = if exists { None } else {
                let target = session_export::MainSession { directory: directory.clone(), id: &session, writer };
                Some(target.open(&current.state)?.ok_or("The selected Pi session has no saved transcript")?.0)
            };
            (file, checkout)
        };
        if let Some(prepare) = checkout {
            if exists { return Err(ApiError::conflict("Pi lost its private workspace")); }
            prepare()?;
            let current = access.command_runtime()?;
            let writer = writer_node.as_deref().and_then(|name| current.state.node_edit_writer(name))
                .ok_or("Missing node writer")?;
            if writer.status != "completed" || current.command_checkout(writer, repository)?.is_some() {
                return Err(ApiError::conflict("Node writer changed during workspace preparation"));
            }
        }
        if let Some(file) = file {
            let publish = idle::restore(&PiRequest {
                role, config: profile.as_ref(), cwd: &cwd, task: "".into(), session_dir: &directory,
                extension: None, tools: None, session_id: Some(&session),
                thinking: selection.thinking.as_deref(), binding, system_prompt: None, images: None,
            }, &file)?;
            // A concurrent deletion may have completed during Pi startup.
            // Only register the claimed writer while its Run is still current.
            let _current = access.command_runtime()?;
            publish();
        }
        let reply = idle::dispatch_checked(body, || catalog || access.permits_command())?
            .ok_or_else(|| ApiError::conflict("Pi command session changed during discovery"))?;
        if catalog {
            // A delayed catalog cannot grant execution on a different writer.
            drop(access.command_runtime()?);
        }
        Ok(reply)
    })
}
