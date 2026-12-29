//! The editor owns the draft version it displayed. A new manual graph binds
//! its route, selection and receipt in the same transaction as Created.
use crate::model::RunPhase;
use super::*;

fn idle(service: &Service) -> ApiResult<()> {
    if service.driving.load(Ordering::SeqCst) || service.planning.load(Ordering::SeqCst) {
        return Err(ApiError::conflict(
            "Wait for the current operation to finish",
        ));
    }
    Ok(())
}

fn manual_ready(service: &Service) -> ApiResult<()> {
    if service.planning.load(Ordering::SeqCst) {
        return Err(ApiError::conflict(
            "Wait for the Planner to finish before adding a node",
        ));
    }
    Ok(())
}

impl RunCommand<'_> {
    pub(in crate::server) fn save_graph(
        mut self,
        original_goal: Option<String>,
        graph: Graph,
        config: Config,
        draft: Option<(String, i64)>,
    ) -> ApiResult<CapturedSnapshot> {
        crate::runtime::validate_run_settings(&config).map_err(ApiError::invalid)?;
        if let Some((run, seen)) = draft {
            let mut runtime = self.acquire(Some(&run), idle)?;
            if !runtime.state.observed(&run, seen) || runtime.state.approved()
                || !RunDecision::Draft.is_current(&runtime.state, seen)
                || !runtime.state.run_projection().capabilities.edit_graph.allowed
            {
                return Err(ApiError::conflict(
                    "Graph changed while editing; reopen the editor and review the current draft",
                ));
            }
            let change = runtime.draft_event(graph, config)?;
            self.commit_with(&mut runtime, |runtime, receipt| {
                runtime.commit_graph_change(change, receipt).map_err(ApiError::internal)
            })?;
            return Ok(runtime.capture_snapshot());
        }
        idle(self.service)?;
        let repository = std::path::Path::new(&config.repository);
        crate::workspace::validate_binding(repository)?;
        crate::workspace::validate_compile_workspace(repository)?;
        let mut runtime = self.acquire(None, idle)?;
        // RunOrNew reserves an empty child for creation. A caller bypassing
        // routing must not repurpose an existing Run or its receipt.
        if !runtime.state.events.is_empty() {
            return Err(ApiError::conflict("A new graph requires an unused Run"));
        }
        self.commit_with(&mut runtime, |runtime, receipt| {
            runtime.create_manual_graph(
                original_goal.unwrap_or_default(),
                graph,
                config,
                receipt,
            ).map_err(|error| match error {
                crate::runtime::CreationError::Invalid(message) => ApiError::invalid(message),
                crate::runtime::CreationError::Commit(message) => ApiError::internal(message),
            })
        })?;
        Ok(runtime.capture_snapshot())
    }

    pub(in crate::server) fn preview_manual_node(
        self,
        run: String,
        cursor: i64,
        request: crate::runtime::ManualNodeRequest,
    ) -> ApiResult<crate::runtime::ManualNodePreview> {
        let runtime = self.acquire(Some(&run), manual_ready)?;
        if runtime.state.event_cursor() != cursor || !runtime.state.run_projection().capabilities.add_manual_node.allowed {
            return Err(ApiError::conflict("Graph changed before preview; review the latest graph"));
        }
        runtime.preview_manual_node(request).map_err(ApiError::invalid)
    }

    pub(in crate::server) fn add_manual_node(
        mut self,
        run: String,
        request: crate::runtime::ManualNodeRequest,
    ) -> ApiResult<CapturedSnapshot> {
        let repository = {
            let runtime = self.acquire(Some(&run), |_| Ok(()))?;
            if runtime.state.is_direct() {
                return Err(ApiError::conflict("Direct cannot accept a manual graph node"));
            }
            runtime.source_repository()?.ok_or("Missing config")?
        };
        let lock = source_lock(&repository)?;
        let _source_guard = lock.lock()?;
        let mut runtime = self.acquire(Some(&run), manual_ready)?;
        if runtime.source_repository()?.as_ref() != Some(&repository) {
            return Err(ApiError::conflict("Run changed while adding the node"));
        }
        if !runtime.state.run_projection().capabilities.add_manual_node.allowed {
            return Err(ApiError::conflict("This Run cannot accept a manual node"));
        }
        let change = runtime.manual_node_event(request)?;
        self.commit_with(&mut runtime, |runtime, receipt| {
            runtime.commit_graph_change(change, receipt).map_err(ApiError::internal)
        })?;
        runtime.retire_after_manual_node();
        let snapshot = runtime.capture_snapshot();
        if snapshot.approved() && !snapshot.paused && snapshot.phase == RunPhase::Running {
            drive_locked(self.service, runtime);
        }
        Ok(snapshot)
    }
}
