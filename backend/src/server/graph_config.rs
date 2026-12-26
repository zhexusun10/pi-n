//! Validate graph edits and persist conversation and default configuration.
use super::*;

pub(super) fn compile_graph(graph: Graph) -> Result<Plan, Vec<compiler::Diagnostic>> {
    compiler::compile(&graph, true)
}

pub(super) fn save_graph(
    original_goal: Option<String>,
    graph: Graph,
    config: Config,
    draft: Option<(String, i64)>,
    service: &Arc<Service>,
) -> ApiResult<Snapshot> {
    if service.driving.load(Ordering::SeqCst) || service.planning.load(Ordering::SeqCst) {
        return Err(ApiError::conflict(
            "Wait for the current operation to finish",
        ));
    }
    // Draft edits validate their existing binding in Runtime::edit_draft_graph.
    if draft.is_none() {
        crate::workspace::validate_binding(std::path::Path::new(&config.repository))?;
    }
    let mut runtime = service.runtime.lock()?;
    if service.driving.load(Ordering::SeqCst) || service.planning.load(Ordering::SeqCst) {
        return Err(ApiError::conflict(
            "Wait for the current operation to finish",
        ));
    }
    if let Some((expected, seen)) = draft {
        // Check the editor's original cursor under the write lock. Renames
        // and other unrelated events must not invalidate a draft.
        let state = &runtime.state;
        if state.run_id != expected
            || state.approved
            || !state.unchanged_since(seen, Event::changes_graph)
        {
            return Err(ApiError::conflict(
                "Graph changed while editing; reopen the editor and review the current draft",
            ));
        }
        runtime.edit_draft_graph(graph, config)?;
    } else {
        let mut config = config;
        config.clear_legacy_workspace_settings();
        runtime.create_with_goal(original_goal.unwrap_or_default(), graph, config)?;
        // A new manual Graph IR is a graph even if its only node is "task".
        runtime.set_route("graph")?;
    }
    Ok(runtime.state.clone())
}

pub(super) fn update_unstarted_node_task(
    run_id: String,
    node: String,
    old_task: String,
    task: String,
    service: &Arc<Service>,
) -> ApiResult<Snapshot> {
    let mut runtime = service.runtime.lock()?;
    if service.planning.load(Ordering::SeqCst) {
        return Err(ApiError::conflict("Wait for the Planner to finish before editing the node task"));
    }
    if runtime.state.run_id != run_id {
        return Err(ApiError::conflict("Run changed while editing the node task"));
    }
    runtime.update_unstarted_node_task(&node, &old_task, &task)?;
    Ok(runtime.state.clone())
}

pub(super) fn add_manual_node(
    run_id: String,
    request: crate::runtime::ManualNodeRequest,
    service: &Arc<Service>,
) -> ApiResult<Snapshot> {
    // Match the source-lock -> Run-lock ordering used by Planner revisions.
    let repository = {
        let runtime = service.runtime.lock()?;
        if runtime.state.run_id != run_id {
            return Err(ApiError::conflict("Run changed while adding the node"));
        }
        runtime.source_repository()?.ok_or("Missing config")?
    };
    let lock = source_lock(&repository)?;
    let _source_guard = lock.lock()?;
    // Planner claims its flag before acquiring this mutex to read the graph.
    // Checking it under the mutex either rejects an active turn or commits
    // before a newly starting Planner can capture its revision base.
    let mut runtime = service.runtime.lock()?;
    if service.planning.load(Ordering::SeqCst) {
        return Err(ApiError::conflict("Wait for the Planner to finish before adding a node"));
    }
    if runtime.state.run_id != run_id || runtime.source_repository()?.as_ref() != Some(&repository)
    {
        return Err(ApiError::conflict("Run changed while adding the node"));
    }
    runtime.add_manual_node(request)?;
    let snapshot = runtime.state.clone();
    drop(runtime);
    if snapshot.approved && !snapshot.paused && snapshot.phase == "running" {
        drive(service.clone());
    }
    Ok(snapshot)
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
        Ok(Some(_)) => drive(service.clone()),
        Ok(None) => {}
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
