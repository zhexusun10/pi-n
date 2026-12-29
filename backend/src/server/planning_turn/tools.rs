//! Turn-scoped graph tool access. RPC edits and file-based edits share
//! the same gate with batch delivery until the last preview is settled.
use super::*;
use std::path::Path;
use std::sync::{RwLock, RwLockWriteGuard};

fn register_rpc(
    lifecycle: &Lifecycle,
    input: &Admitted,
    graph_path: &Path,
    preview: DraftPreview,
    gate: &Arc<RwLock<()>>,
) -> ApiResult<Option<PlannerRpcGuard>> {
    let request = &input.request;
    lifecycle.check_cancelled()?;
    #[cfg(all(test, feature = "fixture"))]
    let port = planner_test_server::port(&lifecycle.service)?;
    #[cfg(not(all(test, feature = "fixture")))]
    let port = bound_server_port_value();
    Ok(port
        .map(|port| {
            register_planner_rpc(
                port,
                lifecycle.service.clone(),
                lifecycle.owner.clone(),
                request.target.run_id().map(str::to_owned),
                graph_path.to_owned(),
                PlannerRpcOptions {
                    feedback_enabled: request.config.feedback_enabled,
                    isolated_workspaces_enabled: request.config.isolated_workspaces_enabled,
                    preview,
                },
                gate.clone(),
            )
        })
        .transpose()?)
}

pub(super) struct PlannerTools<'a> {
    lifecycle: &'a Lifecycle,
    input: &'a Admitted,
    graph_path: &'a Path,
    rpc: Option<PlannerRpcGuard>,
    preview: DraftPreview,
    batch_gate: &'a Arc<RwLock<()>>,
    fallback_edit: Option<RwLockWriteGuard<'a, ()>>,
    snapshots: Vec<PathBuf>,
}

impl<'a> PlannerTools<'a> {
    pub(super) fn open(
        lifecycle: &'a Lifecycle,
        input: &'a Admitted,
        graph_path: &'a Path,
        batch_gate: &'a Arc<RwLock<()>>,
        callback: Option<GraphPreviewCallback>,
    ) -> ApiResult<Self> {
        let preview = DraftPreview {
            review: input.kind == TurnKind::Review,
            callback,
        };
        let rpc = register_rpc(lifecycle, input, graph_path, preview.clone(), batch_gate)?;
        let tools = Self {
            lifecycle,
            input,
            graph_path,
            rpc,
            preview,
            batch_gate,
            fallback_edit: None,
            snapshots: Vec::new(),
        };
        tools.allow_current_batch()?;
        Ok(tools)
    }

    pub(super) fn binding(&self) -> crate::engine::ExecutionBinding {
        let service = &self.lifecycle.service;
        let request = &self.input.request;
        // Use the same live protections as read_graph and edit_graph.
        let unremovable_nodes = request
            .target
            .run_id()
            .and_then(|run_id| {
                let runtime = service.runtime.lock().ok()?;
                (runtime.state.run_id == *run_id).then(|| runtime.planner_unremovable_nodes())
            })
            .unwrap_or_default();
        crate::engine::ExecutionBinding {
            run_id: Some(self.lifecycle.owner.clone()),
            planner: Some(crate::engine::PlannerBinding {
                revision_run_id: request.target.run_id().map(str::to_owned),
                graph_path: self.graph_path.to_owned(),
                unremovable_nodes,
                rpc: self
                    .rpc
                    .as_ref()
                    .map(|guard| (guard.url().to_owned(), guard.token().to_owned())),
            }),
            ..Default::default()
        }
    }

    // A foreground revision can deliver eligible results while the Planner
    // runs. Share the RPC's draft lock so write-back cannot race an edit
    // that removes or invalidates an input.
    fn allow_current_batch(&self) -> ApiResult<()> {
        if self.input.kind != TurnKind::Revision {
            return Ok(());
        }
        let service = &self.lifecycle.service;
        let continuing = self.input.continuation.is_some();
        if continuing
            && !self
                .preview
                .project_file(service, &self.lifecycle.owner, self.graph_path)
        {
            return Ok(());
        }
        let mut runtime = service.runtime.lock()?;
        if runtime.state.run_id != self.lifecycle.owner {
            return Err(ApiError::conflict("Run changed before Planner launch"));
        }
        if runtime.state.approved()
            && runtime.state.is_compile()
            && (!continuing || runtime.state.mode.compile_view().preview_graph.is_some())
        {
            runtime.planner_batch_gate = Arc::downgrade(self.batch_gate);
            drop(runtime);
            wake_driver(service);
        }
        Ok(())
    }

    pub(super) fn observe(&mut self, event: &serde_json::Value) {
        let service = &self.lifecycle.service;
        let owner = &self.lifecycle.owner;
        if self.rpc.is_none()
            && self.input.request.target.run_id().is_some()
            && event["type"] == "tool_execution_start"
        {
            // File snapshots are consumed by the native extension. Its provider
            // ID can differ from the unique ID used by the execution log.
            let Some(tool_call_id) = event["piNNativeToolCallId"]
                .as_str()
                .or_else(|| event["toolCallId"].as_str())
            else {
                return;
            };
            let snapshot = match event["toolName"].as_str() {
                Some("edit_graph") => {
                    // Hold the same gate from the live snapshot through the preview.
                    self.fallback_edit.get_or_insert_with(|| {
                        self.batch_gate.write().unwrap_or_else(|e| e.into_inner())
                    });
                    write_planner_revision_context(service, owner, self.graph_path, tool_call_id)
                }
                Some("read_graph") => {
                    write_planner_read_snapshot(service, owner, self.graph_path, tool_call_id)
                }
                _ => return,
            };
            match snapshot {
                Ok(path) => self.snapshots.push(path),
                Err(error) => eprintln!("[Pi^n] [Planner] Cannot snapshot runtime state: {error}"),
            }
        }
        if event["type"] == "tool_execution_end" && event["toolName"] == "edit_graph" {
            // RPC edits persist their own previews synchronously.
            if event["isError"] != true
                && !self.rpc.as_ref().is_some_and(|guard| guard.handled_edit())
            {
                self.preview.project_file(service, owner, self.graph_path);
            }
            self.fallback_edit.take();
            wake_driver(service);
        }
    }
}

impl Drop for PlannerTools<'_> {
    fn drop(&mut self) {
        self.fallback_edit.take();
        self.rpc.take();
        // The driver and RPC may still hold leases. Revoke this gate under
        // the same mutex as dispatch before validation or recovery can start.
        if let Ok(mut runtime) = self.lifecycle.service.runtime.lock() {
            if runtime
                .planner_batch_gate
                .ptr_eq(&Arc::downgrade(self.batch_gate))
            {
                runtime.planner_batch_gate = Default::default();
            }
        }
        for path in &self.snapshots {
            let _ = fs::remove_file(path);
        }
    }
}
