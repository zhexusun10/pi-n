//! Direct owns one source slot. Session continuity, input binding and the
//! Started transaction use the same admission path as an eligible DAG node.
use super::*;

impl Runtime {
    pub(super) fn dispatch_direct(
        &mut self,
        step: DirectStep,
        jobs: &mut Vec<Job>,
        baselines: Option<&mut crate::file_changes::DeferredBaselines>,
    ) -> Result<(), String> {
        let DirectStep::Start(node) = step else {
            return self.emit(EventKind::Settled);
        };
        let config = self.state.effective_execution_config().ok_or("Missing Direct configuration")?;
        let resolved_repository = resolve_repository(&self.root, &config)?;
        let batch = DispatchBatch {
            ready: vec![node],
            slots: 1,
            dependencies: BTreeMap::new(),
            resolved_repository,
            placement: Placement::Direct,
            budget: None,
        };
        let blocked = self.bind_dispatch_batch(batch, &config, jobs, baselines, false)?;
        if blocked {
            self.emit(EventKind::Settled)?;
        }
        Ok(())
    }

    pub(super) fn direct_workspace(
        &self,
        request: &Request<'_>,
    ) -> Result<(Location, Workspace<'static>), String> {
        let repository = request.repository;
        let plan = WorkspacePlan::resolve(repository, repository, DispatchTarget::Direct, None, false)?;
        Ok((
            Location {
                worktree: repository.to_string_lossy().into_owned(),
                before: String::new(),
                lineage: vec![request.node.id.clone()],
            },
            Workspace {
                input: WorkspaceInput::CurrentSource,
                plan,
                copy_from: None,
                source_head: String::new(),
            },
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn direct_ignores_planner_hold_and_dispatches_without_graph_or_private_probe() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        fs::create_dir(&source).unwrap();
        let mut runtime = Runtime::open(&temp.path().join("data")).unwrap();
        let config = serde_json::from_value(serde_json::json!({
            "repository": source, "model": "test/default", "isolatedWorkspacesEnabled": true,
            "roleModels": { "nodeAgent": { "model": "test/node" }, "planner": { "model": "test/planner" } }
        })).unwrap();
        runtime.open_direct_fixture("one task".into(), config, None).unwrap();
        let gate = Arc::new(std::sync::RwLock::new(()));
        runtime.planner_batch_gate = Arc::downgrade(&gate);
        let _held = gate.write().unwrap();
        let mut probes = BatchPreflight::default();
        let mut pass = runtime.driver_pass(true, &mut probes);
        assert!(matches!(pass.next, DispatchNext::Wait));
        assert_eq!(pass.jobs.len(), 1);
        let job = pass.jobs.remove(0);
        assert_eq!(job.task, "one task");
        assert_eq!(Path::new(&job.execution.worktree), source);
        assert_eq!(job.config.node_agent_settings().model, "test/node");
        assert!(!job.config.role_models.contains_key("planner"));
        assert!(job.in_source() && job.config.environment.is_none());
        assert!(job.isolated_workspaces_enabled.is_none());
        assert!(job.parent_heads.is_empty() && !job.require_parent_heads && !job.feedback_source);
        assert!(probes.finish_pass().is_none());
        assert!(runtime.driver_pass(true, &mut probes).jobs.is_empty());
        runtime.finish(&job.execution, Ok((String::new(), "done".into()))).unwrap();
        assert!(runtime.jobs_with_pending_feedback(false, &["unrelated"]).unwrap().is_empty());
        assert_eq!(runtime.state.phase, RunPhase::Completed);
        let replay = runtime.store.load(&runtime.state.run_id).unwrap();
        assert_eq!(replay.executions.len(), 1);
        assert!(replay.mode.compile_view().graph.nodes.is_empty() && replay.mode.compile_view().plan.is_none() && replay.mode.compile_view().config.is_none());
        assert!(replay.events.iter().all(|e| !e.kind.compile_only()));
    }
}
