//! Exercise the boundary at the point where deletion owns the project gate
//! but has not yet checked all live owners. No sleeps or real Pi processes.
use super::*;
use std::path::Path;

fn primary(root: &Path) -> Arc<Service> {
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open_lazy(root).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: root.join("unused"),
    });
    register_primary(&service).unwrap();
    service
}

fn config(root: &Path) -> Config {
    let repo = root.join("project");
    fs::create_dir_all(&repo).unwrap();
    serde_json::from_value(serde_json::json!({
        "repository":repo, "model":"mock/model", "engine":"pi", "autoApprove":false
    }))
    .unwrap()
}

fn graph() -> Graph {
    Graph {
        nodes: vec![Node {
            isolated_workspace: None,
            id: "task".into(),
            task: "work".into(),
        }],
        edges: Vec::new(),
    }
}

#[test]
fn dag_removing_last_explicit_workspace_preserves_shared_peer_as_previewed() {
    let temp = tempfile::tempdir().unwrap();
    let cfg = config(temp.path());
    let service = primary(&temp.path().join("data"));
    let mut plan = graph();
    plan.nodes[0].isolated_workspace = Some(false);
    plan.nodes.push(Node {
        id: "manual".into(),
        task: "manual".into(),
        isolated_workspace: None,
    });
    let id = {
        let mut rt = service.runtime.lock().unwrap();
        rt.create(plan.clone(), cfg.clone()).unwrap();
        rt.set_route("graph").unwrap();
        rt.approve().unwrap();
        let jobs = rt.jobs().unwrap();
        assert_eq!(jobs.len(), 2);
        for job in jobs {
            assert!(job.source_direct);
            if job.execution.node == "task" {
                rt.finish(&job.execution, Err("failed".into())).unwrap();
            } else {
                rt.finish(&job.execution, Ok((String::new(), "done".into())))
                    .unwrap();
            }
        }
        assert!(rt.jobs().unwrap().is_empty());
        assert_eq!(rt.state.phase, "needs_attention");
        plan.nodes.remove(0);
        assert_eq!(rt.planner_node_statuses(&plan)["manual"], "completed");
        assert!(rt
            .planner_revision_context()
            .invalidated_completed(&plan)
            .is_empty());
        rt.state.run_id.clone()
    };
    let mut lifecycle = Lifecycle::acquire(&service, true).unwrap();
    let request = TurnRequest {
        goal: "delete task".into(),
        literal_slash: false,
        config: cfg,
        images: None,
        target: TurnTarget::Revision(id),
    };
    let admitted = admission::admit(&lifecycle, request).unwrap();
    let turn = preparation::prepare(&lifecycle, admitted).unwrap();
    let candidate = execution::Candidate {
        graph: plan,
        metrics: None,
    };
    let state = commit::commit(&mut lifecycle, &turn, candidate).unwrap();
    assert_eq!(state.graph.nodes[0].isolated_workspace, Some(false));
    assert_eq!(state.nodes["manual"].status, "completed");
    let peer = state
        .executions
        .iter()
        .find(|e| e.node == "manual")
        .unwrap();
    assert!(!state.superseded_execution_ids.contains(&peer.id));
}

#[test]
fn workspace_deletion_rejected_new_plan_has_no_recoverable_attempt() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("data");
    let config = config(temp.path());
    let repo = config.repository.clone();
    let service = primary(&root);
    service
        .runtime
        .lock()
        .unwrap()
        .create(graph(), config.clone())
        .unwrap();
    let id = Uuid::new_v4().to_string();
    let child = service_for_run(&service, &id, true).unwrap();
    let gate = app_context(&service).unwrap().binding_gate(&repo).unwrap();
    let removing = gate.write().unwrap();
    let err = plan_opening(
        &serde_json::json!({ "goal": "rejected", "config": config.clone(), "mode": "serial" }),
        &child,
    )
    .unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict);
    assert!(!root.join("planning").exists());
    let mut rt = child.runtime.lock().unwrap();
    assert!(rt.store.owned_cleanup_targets(&id).unwrap().is_empty());
    assert!(rt.create(graph(), config).is_err());
    assert!(rt.state.events.is_empty());
    drop(rt);
    drop((removing, child));
    assert_eq!(delete_workspace(repo.clone(), &service).unwrap().len(), 1);
    drop(service);
    let restarted = primary(&root);
    recover_plannings(&restarted).unwrap();
    enqueue_recovered_cleanup_tasks(&restarted).unwrap();
    let rt = restarted.runtime.lock().unwrap();
    assert!(!rt.store.contains_run(&id).unwrap());
    assert!(rt.store.runs_for_repository(&repo).unwrap().is_empty());
}

#[test]
fn workspace_deletion_prepared_files_without_planning_started_are_not_imported() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("data");
    let service = primary(&root);
    let config = config(temp.path());
    let id = Uuid::new_v4().to_string();
    let child = service_for_run(&service, &id, true).unwrap();
    let db = rusqlite::Connection::open(root.join("events.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_start BEFORE INSERT ON events WHEN NEW.kind='planning_started'
        BEGIN SELECT RAISE(ABORT, 'rejected planning start'); END;",
    )
    .unwrap();
    let error = plan_opening(
        &serde_json::json!({ "goal": "unpublished", "config": config, "mode": "serial" }),
        &child,
    )
    .unwrap_err();
    assert!(
        error.message.contains("rejected planning start"),
        "{error:?}"
    );
    db.execute_batch("DROP TRIGGER reject_start").unwrap();
    assert_eq!(fs::read_dir(root.join("planning")).unwrap().count(), 1);
    drop((db, child, service));
    let restarted = primary(&root);
    recover_plannings(&restarted).unwrap();
    enqueue_recovered_cleanup_tasks(&restarted).unwrap();
    let rt = restarted.runtime.lock().unwrap();
    assert!(!rt.store.contains_run(&id).unwrap());
    assert!(rt.store.cleanup_task(&id).unwrap().is_some());
}

fn start(service: &Arc<Service>, config: &Config) -> (Lifecycle, Turn) {
    let lifecycle = Lifecycle::acquire(service, false).unwrap();
    let request = TurnRequest {
        goal: "work".into(),
        literal_slash: false,
        config: config.clone(),
        images: None,
        target: TurnTarget::New {
            mode: "graph",
            workbench: None,
        },
    };
    let admitted = admission::admit(&lifecycle, request).unwrap();
    let turn = preparation::prepare(&lifecycle, admitted).unwrap();
    (lifecycle, turn)
}

#[test]
fn planner_workspace_option_is_frozen_and_wide_graphs_default_to_source() {
    for enabled in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let service = primary(&temp.path().join("data"));
        let mut cfg = config(temp.path());
        cfg.max_parallel = 4;
        cfg.isolated_workspaces_enabled = enabled;
        service.runtime.lock().unwrap().save_default_config(&cfg).unwrap();
        cfg.isolated_workspaces_enabled = !enabled; // stale client
        let (mut lifecycle, turn) = start(&service, &cfg);
        assert_eq!(turn.input.request.config.isolated_workspaces_enabled, enabled);
        service.runtime.lock().unwrap().save_default_config(&cfg).unwrap();

        // A stale candidate cannot override an opted-out Run.
        let graph = Graph {
            nodes: (0..4).map(|i| Node {
                id: format!("n{i}"),
                task: "work".into(),
                isolated_workspace: (i == 0).then_some(true),
            }).collect(),
            edges: vec![],
        };
        let candidate = execution::Candidate { graph: graph.clone(), metrics: None };
        let result = commit::commit(&mut lifecycle, &turn, candidate).unwrap();
        let state = lifecycle.finish(Ok(result)).unwrap();
        assert_eq!(state.config.as_ref().unwrap().isolated_workspaces_enabled, enabled);
        assert_eq!(state.graph.nodes[0].isolated_workspace, Some(enabled));
        let mut rt = service.runtime.lock().unwrap();
        rt.edit_draft_graph(graph, cfg.clone()).unwrap();
        assert_eq!(rt.state.graph.nodes[0].isolated_workspace, Some(enabled));
        rt.approve().unwrap();
        let jobs = rt.jobs().unwrap();
        assert_eq!(jobs.len(), 4);
        for job in jobs {
            let shared = !enabled || job.execution.node != "n0";
            assert_eq!(job.source_direct, shared);
            assert_eq!(Path::new(&job.execution.worktree) == Path::new(&cfg.repository), shared);
        }
    }
}

#[test]
fn concurrent_planners_keep_bootstrap_and_discovery_scoped_to_their_project() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(&temp.path().join("data"));
    let first = config(&temp.path().join("first"));
    let second = config(&temp.path().join("second"));
    let (_owner, turn) = start(&service, &first);
    let child = service_for_run(&service, &Uuid::new_v4().to_string(), true).unwrap();
    let (_other, mut sibling) = start(&child, &second);
    sibling.running.created_at = Some(turn.running.created_at.unwrap() + 1);
    write_planning_summary(&sibling.directory, &sibling.running).unwrap();

    let projection = || bootstrap_projection(&service, true, false, false).unwrap();
    assert_eq!(projection().config.repository, first.repository);
    assert_eq!(active_plannings(&service, None).unwrap().len(), 2);

    // A damaged sidecar must not hide a different Run's healthy Planner.
    fs::write(sibling.directory.join("summary.json"), b"{").unwrap();
    let active = active_plannings(&service, Some(first.repository.clone())).unwrap();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].planning_id, turn.running.planning_id);
    assert!(get_planning(sibling.running.planning_id, &service).is_err());
    assert_eq!(projection().config.repository, first.repository);
}

#[test]
fn active_planner_discovery_is_scoped_to_published_live_turns() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(&temp.path().join("data"));
    let cfg = config(temp.path());
    let (lifecycle, turn) = start(&service, &cfg);
    let list = |repo: &str| dispatch(&service, "list_plannings",
        serde_json::json!({"repository":repo,"activeOnly":true})).unwrap();
    let running = list(&cfg.repository);
    assert_eq!(running.as_array().unwrap().len(), 1);
    assert_eq!(running[0]["planningId"], turn.running.planning_id);
    assert!(list("").as_array().unwrap().is_empty());
    assert!(list(temp.path().to_str().unwrap()).as_array().unwrap().is_empty());
    let other = primary(&temp.path().join("other"));
    assert!(active_plannings(&other, None).unwrap().is_empty());
    drop(lifecycle);
    // Simulate an interrupted service: even a valid "running" sidecar is not
    // evidence of a writer once its admission has been released.
    assert_eq!(list_plannings(&service, None).unwrap().len(), 1);
    assert!(list(&cfg.repository).as_array().unwrap().is_empty());
}

#[test]
fn workspace_deletion_admission_marker_preserves_recovery_after_planning_started() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("data");
    let service = primary(&root);
    let (lifecycle, turn) = start(&service, &config(temp.path()));
    let id = lifecycle.owner.clone();
    let planning = turn.running.planning_id.clone();
    drop((turn, lifecycle, service)); // crash after SQLite admission, before Pi runs
    let restarted = primary(&root);
    recover_plannings(&restarted).unwrap();
    recover_plannings(&restarted).unwrap();
    let state = restarted.runtime.lock().unwrap().store.load(&id).unwrap();
    assert_eq!(state.phase, "planning_failed");
    assert_eq!(state.planning_id, Some(planning));
    assert_eq!(state.events.len(), 2, "recover the same attempt only once");
}

#[test]
fn workspace_deletion_does_not_interrupt_an_admitted_planner_or_its_draft() {
    let temp = tempfile::tempdir().unwrap();
    let config = config(temp.path());
    let service = primary(&temp.path().join("data"));
    let (mut lifecycle, turn) = start(&service, &config);
    assert!(delete_workspace(config.repository.clone(), &service).is_err());
    let gate = app_context(&service)
        .unwrap()
        .binding_gate(&config.repository)
        .unwrap();
    let _removing = gate.write().unwrap();
    let candidate = execution::Candidate {
        graph: graph(),
        metrics: None,
    };
    let snapshot = commit::commit(&mut lifecycle, &turn, candidate).unwrap();
    let snapshot = lifecycle.finish(Ok(snapshot)).unwrap();
    assert_eq!(snapshot.phase, "awaiting_approval");
    let mut runtime = service.runtime.lock().unwrap();
    runtime.edit_draft_graph(graph(), config.clone()).unwrap();
    assert!(runtime.create(graph(), config).is_err());
    assert_eq!(runtime.state.run_id, snapshot.run_id);
    let durable = runtime.store.load(&snapshot.run_id).unwrap();
    assert_eq!(durable.phase, "awaiting_approval");
    assert!(matches!(
        durable.events.last().unwrap().kind,
        EventKind::DraftEdited { .. }
    ));
}
