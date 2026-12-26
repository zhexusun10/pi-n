//! Validate graph edits and persist conversation and default configuration.
use super::*;

pub(super) fn compile_graph(graph: Graph) -> Result<Plan, Vec<compiler::Diagnostic>> {
    compiler::compile(&graph, true)
}

#[cfg(test)]
pub(super) fn save_graph(
    original_goal: Option<String>,
    graph: Graph,
    config: Config,
    draft: Option<(String, i64)>,
    service: &Arc<Service>,
) -> ApiResult<Snapshot> {
    RunCommand::new(service, None).save_graph(original_goal, graph, config, draft)
}

#[cfg(test)]
pub(super) fn save_config(config: Config, service: &Arc<Service>) -> ApiResult<Bootstrap> {
    save_config_projection(config, None, service, false)
}

/// The persisted global Auto Approve toggle, or `None` when no config has been
/// saved yet. A Planner turn consults it when it commits its plan, so toggling
/// Auto Approve while that turn runs still decides the plan it produces.
pub(super) fn saved_auto_approve(runtime: &Runtime) -> Option<bool> {
    match runtime.app.settings.load() {
        Ok(saved) => saved.map(|config| config.auto_approve),
        Err(error) => {
            // Only a missing file permits the request's (possibly stale) opt-in.
            eprintln!("Cannot read Auto Approve setting; requiring manual approval: {error}");
            Some(false)
        }
    }
}

#[cfg(test)]
pub(super) fn save_config_projection(
    config: Config,
    run_id: Option<String>,
    service: &Arc<Service>,
    metadata: bool,
) -> ApiResult<Bootstrap> {
    save_settings_projection(config, None, run_id, service, metadata)
}

pub(super) fn save_settings_projection(
    mut config: Config,
    hide_compile_mode: Option<bool>,
    run_id: Option<String>,
    service: &Arc<Service>,
    metadata: bool,
) -> ApiResult<Bootstrap> {
    config.environment = None; // Native admission is Runtime-owned, never a UI default.
    crate::runtime::validate_run_settings(&config)?;
    config.max_feedback = normalize_max_feedback(config.max_feedback);
    config.max_parallel = normalize_max_parallel(config.max_parallel);
    let mut runtime = service.runtime.lock()?;
    if let Some(run_id) = &run_id {
        if runtime.state.run_id != *run_id {
            return Err(ApiError::conflict("Run changed while saving settings"));
        }
        // A Planner turn publishes its Run identity before it commits the Run's
        // configuration. The repository binding is validated at commit, so a
        // settings save may still proceed while that Run is planning.
        if let Some(current) = runtime.state.config.as_ref() {
            if !same_repository_binding(&current.repository, &config.repository) {
                return Err(ApiError::conflict("Settings repository does not match the selected Run"));
            }
        }
    }
    if run_id.is_some() {
        runtime.app.settings.save_conversation(&config, runtime.state.config.as_ref(), hide_compile_mode)
            .map_err(ApiError::internal)?;
        runtime.update_node_models(&config)?;
    } else {
        runtime.app.settings.replace(&config, hide_compile_mode).map_err(ApiError::internal)?;
    }
    // A live turn will reconcile the saved toggle after releasing its slot.
    let draft = if run_id.is_some()
        && config.auto_approve
        && !service.planning.load(Ordering::SeqCst)
    {
        PendingDraft::capture(&runtime.state)
    } else {
        None
    };
    drop(runtime);
    // Settings are durable. Approval is best effort and the returned snapshot
    // still shows a waiting draft if its source capture fails.
    let approval = match draft {
        Some(draft) => draft.approve_if_enabled(service),
        None => Ok(None),
    };
    match approval {
        Ok(_) => {}
        Err(error) => eprintln!(
            "[Pi^n] Auto Approve saved but could not start Run {}: {error}",
            run_id.as_deref().unwrap_or_default()
        ),
    }
    #[cfg(not(feature = "fixture"))]
    {
        crate::engine::invalidate_warm_node();
        crate::provider_auth::warm();
        crate::engine::warm_planning_engines(config);
    }
    // Saving settings must not depend on a global sidebar read after commit.
    bootstrap_projection(service, metadata, false, false).map_err(ApiError::internal)
}
