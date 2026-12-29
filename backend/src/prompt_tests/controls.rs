use super::*;

#[test]
fn reopening_a_paused_run_does_not_append_pause_events() {
    let temp = tempfile::TempDir::new().unwrap();
    let primary = Runtime::open(temp.path()).unwrap();
    let id = Uuid::new_v4().to_string();
    assert!(primary.open_run(&id).is_err());
    let mut run = primary.open_run("").unwrap();
    run.state.run_id = id.clone();
    let config = serde_json::from_value(serde_json::json!({
        "repository": temp.path(), "model": "test", "maxParallel": 1, "maxFeedback": 0
    }))
    .unwrap();
    run.emit(EventKind::Created {
        goal: "test".into(),
        graph: Graph {
            nodes: vec![Node {
                isolated_workspace: None,
                id: "task".into(),
                task: "test".into(),
            }],
            edges: vec![],
        },
        config,
        planning_id: None,
        planning: None,
    })
    .unwrap();
    run.emit(EventKind::Approved {
        base: String::new(),
    })
    .unwrap();
    run.emit(EventKind::Paused { paused: true }).unwrap();
    let count = run.state.events.len();
    drop(run);
    for _ in 0..3 {
        let mut reopened = primary.open_run(&id).unwrap();
        assert_eq!(reopened.state.events.len(), count);
        reopened.recover_on_startup().unwrap();
        assert_eq!(reopened.state.events.len(), count);
    }
}

#[cfg(feature = "fixture")]
#[test]
fn intervention_unpause_control_does_not_retry_unknown_failure() {
    let temp = tempfile::TempDir::new().unwrap();
    let source = temp.path().join("source");
    fs::create_dir_all(&source).unwrap();
    let mut runtime = Runtime::open(&temp.path().join("runtime")).unwrap();
    runtime.state.run_id = Uuid::new_v4().to_string();
    let config = serde_json::from_value(serde_json::json!({
        "repository": source, "model": "test", "maxParallel": 1,
    })).unwrap();
    runtime.open_direct_fixture("test".into(), config, None).unwrap();
    let failed = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(&failed.execution, Err("unrecognized failure".into()))
        .unwrap();
    runtime.pause(true).unwrap();
    let run_id = runtime.state.run_id.clone();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        // Prevent an asynchronous driver from racing the returned snapshots.
        driving: AtomicBool::new(true),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let snapshot = control(
        "resume_after_intervention".into(),
        None,
        None,
        Some(run_id.clone()),
        None,
        None,
        &service,
    )
    .unwrap();
    assert!(!snapshot.paused);
    assert_eq!(snapshot.nodes["task"].status, "failed");
    assert!(snapshot.can_resume());
    let snapshot = control(
        "resume".into(),
        None,
        None,
        Some(run_id),
        None,
        None,
        &service,
    )
    .unwrap();
    assert_eq!(snapshot.nodes["task"].status, "waiting");
    assert!(snapshot.nodes["task"].turn.continuation());
    assert_eq!(snapshot.executions[0].status, "failed");
}

#[test]
fn removed_node_action_is_rejected_before_waiting_for_planner_or_starting_a_driver() {
    let temp = tempfile::TempDir::new().unwrap();
    let mut runtime = Runtime::open(temp.path()).unwrap();
    runtime.state.run_id = Uuid::new_v4().to_string();
    runtime
        .emit(EventKind::Created {
            goal: "test".into(),
            graph: Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "task".into(),
                    task: "test".into(),
                }],
                edges: vec![],
            },
            config: serde_json::from_value(serde_json::json!({
                "repository": temp.path(), "model": "test", "maxParallel": 1,
            }))
            .unwrap(),
            planning_id: None,
            planning: None,
        })
        .unwrap();
    runtime
        .emit(EventKind::Approved {
            base: String::new(),
        })
        .unwrap();
    runtime.state.nodes.get_mut("task").unwrap().status = "completed".into();
    let run_id = runtime.state.run_id.clone();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(true),
        extension: temp.path().join("unused.ts"),
    });
    // A retired action must fail at decoding, even while a Planner owns
    // Runtime. A dispatch that reaches the Run lock would block here.
    let runtime = service.runtime.lock().unwrap();
    let before = runtime.state.event_cursor();
    let body = serde_json::json!({
        "action":"message_node", "runId":run_id, "node":"task", "instruction":"hi",
    });
    let (tx, rx) = std::sync::mpsc::channel();
    let worker = service.clone();
    let sender = thread::spawn(move || {
        for field in [None, Some("executionId"), Some("planningId"), Some("runId")] {
            let mut request = body.clone();
            if let Some(key) = field {
                request[key] = serde_json::json!(Uuid::new_v4());
            }
            let error = dispatch(&worker, "control", request).unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidRequest);
        }
        tx.send(()).unwrap();
    });
    let rejected = rx.recv_timeout(std::time::Duration::from_secs(5));
    drop(runtime);
    sender.join().unwrap();
    rejected.expect("an unknown action waited for the Run lock");
    let runtime = service.runtime.lock().unwrap();
    assert_eq!(runtime.state.event_cursor(), before);
    assert_eq!(runtime.store.load(&run_id).unwrap().event_cursor(), before);
    assert!(runtime.state.approved() && runtime.state.executions.is_empty());
    assert_eq!(runtime.state.nodes["task"].status, "completed");
    assert!(runtime.state.nodes["task"].pending_messages.is_empty());
    assert!(service.planning.load(Ordering::SeqCst));
    assert!(!service.driving.load(Ordering::SeqCst));
}

#[test]
fn publication_merger_continuation_control_validates_phase_and_workspace() {
    let temp = tempfile::TempDir::new().unwrap();
    let mut runtime = Runtime::open(temp.path()).unwrap();
    runtime.state.run_id = Uuid::new_v4().to_string();
    runtime
        .emit(EventKind::Created {
            goal: "test".into(),
            graph: Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "task".into(),
                    task: "test".into(),
                }],
                edges: vec![],
            },
            config: serde_json::from_value(serde_json::json!({
                "repository": temp.path(), "model": "test", "maxParallel": 1,
            }))
            .unwrap(),
            planning_id: None,
            planning: None,
        })
        .unwrap();
    runtime
        .emit(EventKind::Approved {
            base: String::new(),
        })
        .unwrap();
    let workspace = temp.path().join("source");
    fs::create_dir_all(&workspace).unwrap();
    let execution = |id: &str, node: &str, status: &str| Execution {
        merger_target: None,
        id: id.into(),
        node: node.into(),
        revision: 1,
        attempt: 1,
        session_id: format!("session-{id}"),
        worktree: workspace.to_string_lossy().into(),
        before: String::new(),
        workspace_lineage: vec![],
        after: None,
        input: None,
        result: None,
        status: status.into(),
        output: String::new(),
        output_bytes: 0,
        pid: None,
        started_at: now(),
        completed_at: None,
        metrics: None,
    };
    let repair_attempt = |id: &str, target: crate::model::MergerTarget, status: &str| {
        let mut writer = execution(id, &target.display_name(), status);
        writer.merger_target = Some(target);
        writer
    };
    let merger = repair_attempt("publication-merger", crate::model::MergerTarget::Publication, "completed");
    runtime
        .emit(EventKind::MergerStarted {
            execution: merger.clone(),
        })
        .unwrap();
    assert_eq!(
        runtime.state.phase, "running",
        "a standalone merger must not own publication phase"
    );
    runtime
        .emit(EventKind::MergerFinished {
            execution_id: merger.id.clone(),
            head: String::new(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
    let run_id = runtime.state.run_id.clone();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let attempt = |node: &str, execution: &str| {
        control(
            "continue_merger".into(),
            Some(node.into()),
            Some("append a message".into()),
            Some(run_id.clone()),
            Some(execution.into()),
            None,
            &service,
        )
    };
    // Node-composition mergers are read-only when completed, but failed node mergers can be continued.
    assert!(attempt("merge:task", &merger.id).is_err());
    assert!(attempt("merger", "missing").is_err());

    let completed_node_merger = repair_attempt("node-merger-1", crate::model::MergerTarget::Node("task".into()), "completed");
    service
        .runtime
        .lock()
        .unwrap()
        .emit(EventKind::MergerStarted {
            execution: completed_node_merger.clone(),
        })
        .unwrap();
    service
        .runtime
        .lock()
        .unwrap()
        .emit(EventKind::MergerFinished {
            execution_id: completed_node_merger.id.clone(),
            head: String::new(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
    assert!(attempt("merge:task", &completed_node_merger.id).is_err());

    let failed_node_merger = repair_attempt("node-merger-2", crate::model::MergerTarget::Node("task".into()), "failed");
    service
        .runtime
        .lock()
        .unwrap()
        .emit(EventKind::MergerStarted {
            execution: failed_node_merger.clone(),
        })
        .unwrap();
    service
        .runtime
        .lock()
        .unwrap()
        .emit(EventKind::MergerFailed {
            execution_id: failed_node_merger.id.clone(),
            error: "merge conflict".into(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
    // A node merger cannot be continued unless its target node is still failed/blocked.
    assert!(attempt("merge:task", &failed_node_merger.id).is_err());
    service
        .runtime
        .lock()
        .unwrap()
        .emit(EventKind::Blocked {
            node: "task".into(),
            error: "merge conflict".into(),
        })
        .unwrap();
    // A later unrelated block isn't evidence that this Merger still owns it.
    assert!(attempt("merge:task", &failed_node_merger.id).is_err());
    let repair = repair_attempt("node-merger-3", crate::model::MergerTarget::Node("task".into()), "running");
    service.runtime.lock().unwrap().emit_outputs(vec![
        EventKind::MergerStarted { execution: repair.clone() },
        EventKind::MergerFailed {
            execution_id: repair.id.clone(), error: "merge conflict".into(),
            output_bytes: 0, metrics: None,
        },
    ]).unwrap();
    let cont_res = attempt("merge:task", &repair.id);
    assert!(
        cont_res.is_ok(),
        "failed node merger must be continuable: {:?}",
        cont_res.err()
    );

    // An active publication owns the source directory.
    service.runtime.lock().unwrap().state.phase = "publishing".into();
    assert!(attempt("merger", &merger.id).is_err());
    service.runtime.lock().unwrap().state.phase = "completed".into();
    // A running writer in the same workspace blocks the follow-up.
    let busy = execution("node-1", "task", "running");
    service
        .runtime
        .lock()
        .unwrap()
        .emit(EventKind::Started {
            execution: busy,
            message_sequences: None,
            fresh_restart: false,
        })
        .unwrap();
    assert!(attempt("merger", &merger.id).is_err());
}

#[cfg(feature = "fixture")]
#[test]
fn control_resume_node_targets_the_requested_run_and_node() {
    let temp = tempfile::tempdir().unwrap();
    let repository = crate::fixture::repository(temp.path()).unwrap();
    let mut runtime = Runtime::open(&temp.path().join("runtime")).unwrap();
    runtime
        .create_with_goal(
            "two branches".into(),
            Graph {
                nodes: ["left", "right"]
                    .into_iter()
                    .map(|name| Node {
                        isolated_workspace: None,
                        id: name.into(),
                        task: name.into(),
                    })
                    .collect(),
                edges: vec![],
            },
            serde_json::from_value(serde_json::json!({
                "repository": repository, "model": "mock/model", "maxParallel": 2,
            }))
            .unwrap(),
        )
        .unwrap();
    runtime.approve().unwrap();
    let jobs = runtime.jobs().unwrap();
    let left = jobs
        .iter()
        .find(|job| job.execution.node == "left")
        .unwrap();
    runtime
        .finish(&left.execution, Err("provider failure".into()))
        .unwrap();
    let run_id = runtime.state.run_id.clone();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(true),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let invoke = |node: Option<&str>, run: &str| {
        control(
            "resume_node".into(),
            node.map(str::to_owned),
            None,
            Some(run.into()),
            None,
            None,
            &service,
        )
    };
    assert!(invoke(None, &run_id).is_err());
    assert!(invoke(Some("right"), &run_id).is_err());
    assert!(invoke(Some("left"), "different-run").is_err());
    let snapshot = invoke(Some("left"), &run_id).unwrap();
    assert_eq!(snapshot.nodes["left"].status, "waiting");
    assert_eq!(snapshot.nodes["right"].status, "running");
    assert_eq!(*service.drive_signal.0.lock().unwrap(), 1);
    assert!(
        invoke(Some("left"), &run_id).is_err(),
        "duplicate requests cannot queue another attempt"
    );
}

#[cfg(feature = "fixture")]
#[test]
fn topology_pause_and_node_stop_recover_unlaunched_workers_without_a_phantom_session() {
    for global in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let repository = crate::fixture::repository(temp.path()).unwrap();
        let mut runtime = Runtime::open(&temp.path().join("runtime")).unwrap();
        runtime
            .create_with_goal(
                "pause".into(),
                Graph {
                    nodes: ["left", "right"]
                        .into_iter()
                        .map(|name| Node {
                            isolated_workspace: None,
                            id: name.into(),
                            task: name.into(),
                        })
                        .collect(),
                    edges: vec![],
                },
                serde_json::from_value(serde_json::json!({
                    "repository": repository, "model": "mock/model", "maxParallel": 2,
                }))
                .unwrap(),
            )
            .unwrap();
        runtime.approve().unwrap();
        let jobs = runtime.jobs().unwrap();
        let run_id = runtime.state.run_id.clone();
        let service = Arc::new(Service {
            runtime: Mutex::new(runtime),
            driving: AtomicBool::new(true),
            drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
            planning: AtomicBool::new(true),
            extension: temp.path().join("unused.ts"),
        });
        let paused = control(
            if global { "pause" } else { "stop" }.into(),
            if global { None } else { Some("left".into()) },
            None,
            Some(run_id.clone()),
            None,
            None,
            &service,
        )
        .unwrap();
        assert_eq!(paused.paused, global);
        assert!(
            !paused.stop_requested,
            "node/topology pause must not cancel the Planner"
        );
        assert!(service.planning.load(Ordering::SeqCst));
        assert_eq!(
            paused.execution_stop_requests.len(),
            if global { 2 } else { 1 }
        );
        assert!(control(
            "resume".into(),
            None,
            None,
            Some(run_id.clone()),
            None,
            None,
            &service
        )
        .is_err());
        {
            let mut runtime = service.runtime.lock().unwrap();
            for job in &jobs {
                if global || job.execution.node == "left" {
                    runtime
                        .finish(&job.execution, Err(ExecutionFailure::new(FailureKind::UserPaused, "Pi exited with exit code: 1")))
                        .unwrap();
                } else {
                    let head = runtime.state.mode.compile_view().base.clone();
                    runtime
                        .finish(&job.execution, Ok((head, "completed".into())))
                        .unwrap();
                }
            }
            if !global {
            // A stopped writer alone does not settle the DAG; the driver does.
            assert!(runtime.jobs().unwrap().is_empty());
        }
        let view = snapshot_metadata(&runtime.state).unwrap();
            assert_eq!(view["nodes"]["left"]["status"], "paused");
            assert_eq!(
                view["nodes"]["right"]["status"],
                if global { "paused" } else { "completed" }
            );
        }
        let resumed = control(
            "resume".into(),
            None,
            None,
            Some(run_id),
            None,
            None,
            &service,
        )
        .unwrap();
        assert!(!resumed.paused);
        assert_eq!(resumed.nodes["left"].status, "waiting");
        let mut runtime = service.runtime.lock().unwrap();
        let retry = runtime.jobs().unwrap();
        assert_eq!(retry.len(), if global { 2 } else { 1 });
        for job in retry {
            let prior = jobs
                .iter()
                .find(|prior| prior.execution.node == job.execution.node)
                .unwrap();
            assert!(
                !job.is_continuation(),
                "these workers were paused before Pi launched"
            );
            assert!(job.recovers_initial());
            assert_eq!(job.task, job.execution.node);
            assert_eq!(job.execution.session_id, prior.execution.session_id);
            assert_eq!(job.execution.worktree, prior.execution.worktree);
        }
    }
}

#[cfg(feature = "fixture")]
#[test]
fn planner_conversation_stop_does_not_pause_running_nodes_and_restart_offers_continue() {
    let temp = tempfile::tempdir().unwrap();
    let repository = crate::fixture::repository(temp.path()).unwrap();
    let root = temp.path().join("runtime");
    let mut runtime = Runtime::open(&root).unwrap();
    runtime
        .create_with_goal(
            "keep nodes running".into(),
            Graph {
                nodes: ["left", "right"]
                    .into_iter()
                    .map(|name| Node {
                        isolated_workspace: None,
                        id: name.into(),
                        task: name.into(),
                    })
                    .collect(),
                edges: vec![],
            },
            serde_json::from_value(serde_json::json!({
                "repository": repository, "model": "mock/model", "engine": "fixture",
                "maxParallel": 2, "maxFeedback": 0,
            }))
            .unwrap(),
        )
        .unwrap();
    runtime.approve().unwrap();
    assert_eq!(runtime.jobs().unwrap().len(), 2);
    let run_id = runtime.state.run_id.clone();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let turn = planning_turn::Lifecycle::acquire_revision(&service, &run_id).unwrap();
    turn.publish_identity(&service.runtime.lock().unwrap().root, &Uuid::new_v4().to_string());
    let stopped = control(
        "stop_planner".into(),
        None,
        None,
        Some(run_id.clone()),
        None,
        None,
        &service,
    )
    .unwrap();
    assert!(
        !stopped.paused,
        "stopping the Planner conversation must not pause the Run"
    );
    assert!(!stopped.stop_requested, "it is not a run-wide stop");
    assert!(
        stopped.execution_stop_requests.is_empty(),
        "node agents keep running"
    );
    assert_eq!(stopped.nodes.len(), 2);
    assert!(stopped.nodes.values().all(|node| node.status == crate::model::NodePhase::Running));
    assert!(
        service.planning.load(Ordering::SeqCst),
        "the owning Planner turn observes cancellation and clears its own flag"
    );
    assert!(planner_conversation_stopped(&run_id).unwrap());
    drop(turn);
    assert!(!service.planning.load(Ordering::SeqCst));
    drop(service);

    // Restart interrupts the still-running node attempts. The Run remains a
    // recoverable paused conversation, so Continue is offered rather than
    // being stranded without a failed or paused recovery root.
    let mut reopened = Runtime::open(&root).unwrap();
    assert_eq!(reopened.state.run_id, run_id);
    assert!(reopened.state.nodes.values().all(|node| node.status == crate::model::NodePhase::Running));
    assert!(!reopened.state.paused);
    reopened.recover_on_startup().unwrap();
    assert!(reopened.state.paused);
    assert!(
        reopened.state.can_resume(),
        "restart keeps Continue available"
    );
    assert_eq!(reopened.state.nodes.len(), 2);
    assert!(reopened
        .state
        .nodes
        .values()
        .all(|node| node.status == crate::model::NodePhase::Failed));
}

#[cfg(feature = "fixture")]
#[test]
fn failed_node_instruction_control_starts_a_new_running_execution() {
    for route in ["graph", "serial"] {
        let temp = tempfile::TempDir::new().unwrap();
        let root = temp.path().join("runtime");
        let repository = crate::fixture::repository(temp.path()).unwrap();
        let mut runtime = Runtime::open(&root).unwrap();
        let config = serde_json::from_value(serde_json::json!({
            "repository": repository, "model": "mock/model", "engine": "fixture",
            "maxParallel": 1, "maxFeedback": 0,
        })).unwrap();
        if route == "serial" {
            runtime.open_direct_fixture("test".into(), config, None).unwrap();
        } else {
            runtime.create_with_goal("test".into(), Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "task".into(),
                    task: "test".into(),
                }],
                edges: vec![],
            }, config).unwrap();
            runtime.set_route("graph").unwrap();
            runtime.approve().unwrap();
        }
        let failed = runtime.jobs().unwrap().remove(0);
        runtime
            .finish(&failed.execution, Err("Provider failed".into()))
            .unwrap();
        runtime.jobs().unwrap();
        let run_id = runtime.state.run_id.clone();
        let service = Arc::new(Service {
            runtime: Mutex::new(runtime),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
            planning: AtomicBool::new(false),
            extension: temp.path().join("unused.ts"),
        });
        let snapshot = control(
            "intervene".into(),
            Some("task".into()),
            Some("try again".into()),
            Some(run_id),
            None,
            None,
            &service,
        )
        .unwrap();
        assert_eq!(snapshot.phase, "running");
        assert_eq!(snapshot.nodes["task"].error, None);
        // A fixture retry still pays full worktree/publication overhead, which
        // measured ~8s on CI runners before the post-task review settles.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(120);
        loop {
            let runtime = service.runtime.lock().unwrap();
            if runtime.state.executions.len() == 2 {
                let next = &runtime.state.executions[1];
                assert_eq!(next.status, "running");
                assert_eq!(runtime.state.nodes["task"].status, "running");
                assert_eq!(next.session_id, failed.execution.session_id);
                assert_eq!(next.worktree, failed.execution.worktree);
                assert_eq!(runtime.state.executions[0].status, "failed");
                break;
            }
            assert!(std::time::Instant::now() < deadline, "retry did not start");
            drop(runtime);
            thread::sleep(std::time::Duration::from_millis(10));
        }
        while service.driving.load(Ordering::SeqCst) {
            assert!(
                std::time::Instant::now() < deadline,
                "retry driver did not settle"
            );
            thread::sleep(std::time::Duration::from_millis(20));
        }
        let runtime = service.runtime.lock().unwrap();
        assert_eq!(runtime.state.phase, "completed");
        assert_eq!(runtime.state.nodes["task"].status, "completed");
    }
}

#[cfg(feature = "fixture")]
fn branch_sequence(service: &Service) -> i64 {
    service.runtime.lock().unwrap().state.event_cursor()
}

#[cfg(feature = "fixture")]
fn planner_edit_service(runtime: Runtime) -> Arc<Service> {
    Arc::new(Service {
        extension: runtime.root.join("unused.ts"),
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
    })
}

#[cfg(feature = "fixture")]
#[test]
fn editing_a_transformed_planner_steer_keeps_only_the_consumed_prefix_after_restart() {
    use serde_json::json;
    let temp = tempfile::TempDir::new().unwrap();
    let root = temp.path().join("runtime");
    let repository = crate::fixture::repository(temp.path()).unwrap();
    let plan = Uuid::new_v4().to_string();
    let mut runtime = Runtime::open(&root).unwrap();
    runtime.create_with_planning("original".into(), Graph {
        nodes: vec![Node { isolated_workspace: None, id: "task".into(), task: "work".into() }],
        edges: vec![],
    }, serde_json::from_value(json!({
        "repository": repository, "model": "mock/model", "engine": "fixture", "maxParallel": 1, "maxFeedback": 0,
    })).unwrap(), Some(plan.clone()), None).unwrap();
    runtime.set_route("graph").unwrap();
    let run = runtime.state.run_id.clone();
    let edited = Uuid::new_v4().to_string();
    let keep = Uuid::new_v4().to_string();
    let pending = Uuid::new_v4().to_string();
    // A later Steer can precede an earlier Follow-up. An input extension
    // rewrites both instructions to the same text.
    for (id, text) in [
        (&pending, "drop pending"),
        (&edited, "drop queued"),
        (&keep, "keep delivered"),
    ] {
        runtime
            .emit(EventKind::PlannerSteerSubmitted {
                identity: crate::model::InputIdentity::fixture(crate::model::InputAction::SteerPlanner),
                receipt_in_metadata: true,
                planning_id: plan.clone(),
                request_id: id.clone(),
                instruction: text.into(),
                images: None,
            })
            .unwrap();
    }
    for id in [&keep, &edited] {
        runtime
            .emit(EventKind::PlannerSteerStatus {
                user_turn_offset: (id == &keep).then_some(0),
                planning_id: plan.clone(),
                request_id: id.clone(),
                status: DeliveryStatus::Consumed,
                error: None,
            })
            .unwrap();
    }
    let session = root.join("planner-sessions").join(&run);
    let directory = root.join("planning").join(&plan);
    fs::create_dir_all(&session).unwrap();
    fs::create_dir_all(&directory).unwrap();
    let user = |request: &str, at: u64| json!({"role":"user","content":"same","timestamp":at,"piNPlannerSteerId":request});
    let rows = [
        json!({"type":"session","version":3,"piNFormat":1,"piNRunId":run,"id":run,"cwd":repository}),
        json!({"type":"message","id":"first","parentId":null,"message":{"role":"user","content":"original","timestamp":1}}),
        json!({"type":"message","id":"kept","parentId":"first","message":user(&keep,3)}),
        json!({"type":"message","id":"cut","parentId":"kept","message":user(&edited,3)}),
    ];
    fs::write(
        session.join(format!("session_{run}.jsonl")),
        rows.iter()
            .map(|entry| format!("{entry}\n"))
            .collect::<String>(),
    )
    .unwrap();
    let start = |id: &str, at| {
        format!(
            "{}\n",
            json!({"type":"message_start","piNRequestId":id,"message":user(id,at)})
        )
    };
    let reply = |text: &str| {
        format!(
            "{}\n",
            json!({"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":text}]}})
        )
    };
    let prefix = start(&keep, 3) + &reply("保留的答复");
    let output = prefix.clone() + &start(&edited, 3) + &reply("abandoned reply");
    fs::write(directory.join("planner.jsonl"), &output).unwrap();
    // Even an exact copy of the frame in another attempt in this Run
    // cannot move the submission or its consumption to that attempt.
    let other = Uuid::new_v4().to_string();
    let other_dir = root.join("planning").join(&other);
    fs::create_dir_all(&other_dir).unwrap();
    fs::write(other_dir.join("planner.jsonl"), start(&edited, 3)).unwrap();
    runtime.emit(EventKind::PlannerTurnAborted {
        planning: PlanningSummary { planning_id: other.clone(), ..Default::default() },
    }).unwrap();
    let service = planner_edit_service(runtime);
    let hits = |service: &Arc<Service>, query: &str| {
        search::search_conversations(&json!({"query":query,"repository":repository}), service)
            .unwrap()
            .matches
            .len()
    };
    // Warm the uncut index. Editing the branch does not change the log file.
    assert_eq!(hits(&service, "abandoned reply"), 1);
    assert_eq!(hits(&service, "drop queued"), 1);
    let previous_session = fs::read(session.join(format!("session_{run}.jsonl"))).unwrap();
    let events = service.runtime.lock().unwrap().state.events.len();
    let reject = |id: &str, cursor: Option<usize>| {
        assert!(dispatch(&service, "edit_planner", json!({
            "runId":run, "branchSequence":branch_sequence(&service), "oldText":"same", "instruction":"must fail", "messageTimestamp":3, "plannerSteerId":id,
            "planningId":cursor.map(|_| &plan), "userTurnOffset":cursor,
        })).is_err());
        assert_eq!(fs::read(session.join(format!("session_{run}.jsonl"))).unwrap(), previous_session);
        assert_eq!(service.runtime.lock().unwrap().state.events.len(), events);
    };
    let log = directory.join("planner.jsonl");
    for stale in [&pending, &Uuid::new_v4().to_string()] {
        reject(stale, None);
    }
    reject(&edited, Some(0));
    assert!(dispatch(&service, "edit_planner", json!({
        "runId":run, "branchSequence":branch_sequence(&service), "oldText":"same", "instruction":"wrong owner", "messageTimestamp":3,
        "plannerSteerId":edited, "planningId":other, "userTurnOffset":0,
    })).is_err());
    assert_eq!(fs::read(session.join(format!("session_{run}.jsonl"))).unwrap(), previous_session);
    assert_eq!(service.runtime.lock().unwrap().state.events.len(), events);
    fs::remove_file(&log).unwrap();
    reject(&edited, None); // No raw frame or committed byte boundary.
    reject(&keep, Some(prefix.len()));
    fs::write(&log, format!("[stderr] moved\n{output}")).unwrap();
    reject(&keep, None); // A saved offset cannot overrule a conflicting log.
    fs::write(&log, output.replace(&edited, &pending)).unwrap();
    reject(&edited, None);
    fs::write(&log, &output).unwrap();
    let result = dispatch(&service, "edit_planner", json!({
        "runId":run, "branchSequence":branch_sequence(&service), "oldText":"same", "instruction":"replacement", "messageTimestamp":3,"plannerSteerId":edited,
        "compact":true, "detail":"metadata",
    })).unwrap();
    assert_eq!(hits(&service, "abandoned reply"), 0);
    assert_eq!(hits(&service, "drop queued"), 0);
    assert_eq!(hits(&service, "drop pending"), 0);
    assert_eq!(hits(&service, "保留的答复"), 1);
    assert_eq!(hits(&service, "keep delivered"), 1);
    drop(service);
    let restored = Runtime::open(&root).unwrap();
    let query = publication_driver::merger_query(&restored.state);
    assert!(query.contains("keep delivered"), "{query}");
    assert!(!query.contains("drop "), "{query}");
    let cut = &result["events"].as_array().unwrap().last().unwrap()["planner_cut"];
    assert_eq!(cut["prefix"]["request_id"], edited);
    assert_eq!(cut["prefix"]["end_offset"], prefix.len());
    // The first replacement failed before the next attempt was created.
    // A subsequent edit of an earlier steer must remove even that unsent turn.
    let service = planner_edit_service(restored);
    assert_eq!(hits(&service, "replacement"), 1);
    assert!(dispatch(&service, "edit_planner", json!({
        "runId":run, "branchSequence":branch_sequence(&service), "oldText":"same", "instruction":"stale", "messageTimestamp":3,"plannerSteerId":edited,
    })).is_err());
    // A missing log does not invalidate the exact persisted consumption cursor.
    fs::remove_file(&log).unwrap();
    let result = dispatch(&service, "edit_planner", json!({
        "runId":run, "branchSequence":branch_sequence(&service), "oldText":"same", "instruction":"second edit", "messageTimestamp":3,"plannerSteerId":keep,
        "planningId":plan,"userTurnOffset":0,
    })).unwrap();
    fs::write(&log, &output).unwrap();
    let cut = &result["events"].as_array().unwrap().last().unwrap()["planner_cut"];
    assert_eq!(cut["prefix"]["end_offset"], 0);
    assert_eq!(hits(&service, "replacement"), 0);
    assert_eq!(hits(&service, "保留的答复"), 0);
    assert_eq!(hits(&service, "keep delivered"), 0);
    assert_eq!(hits(&service, "second edit"), 1);
    assert_eq!(
        publication_driver::merger_query(&service.runtime.lock().unwrap().state),
        "original"
    );
    assert_eq!(
        fs::read_to_string(directory.join("planner.jsonl")).unwrap(),
        output
    );
}

#[cfg(feature = "fixture")]
#[test]
fn edit_planner_api_cuts_repeated_extension_users_at_their_own_raw_frame() {
    use serde_json::json;

    let temp = tempfile::TempDir::new().unwrap();
    let root = temp.path().join("runtime");
    let repository = crate::fixture::repository(temp.path()).unwrap();
    let plan = Uuid::new_v4().to_string();
    let mut runtime = Runtime::open(&root).unwrap();
    runtime.create_with_planning("Repeat".into(), Graph {
        nodes: vec![Node { isolated_workspace: None, id: "task".into(), task: "work".into() }],
        edges: vec![],
    }, serde_json::from_value(json!({
        "repository": repository, "model": "mock/model", "engine": "fixture", "maxParallel": 1, "maxFeedback": 0,
    })).unwrap(), Some(plan.clone()), None).unwrap();
    runtime.set_route("graph").unwrap();
    let run = runtime.state.run_id.clone();
    let mut submit = |text: &str| {
        let request_id = Uuid::new_v4().to_string();
        runtime.emit(EventKind::PlannerSteerSubmitted {
            identity: crate::model::InputIdentity::fixture(crate::model::InputAction::SteerPlanner),
            planning_id: plan.clone(), request_id: request_id.clone(), receipt_in_metadata: true,
            instruction: text.into(), images: None,
        }).unwrap();
        (request_id, runtime.state.events.last().unwrap().sequence)
    };
    let (_, pending) = submit("queued earlier but never delivered");
    let (request, delivered) = submit("overtakes the queue");
    let user = json!({"role":"user","content":"Repeat","timestamp":10});
    let later = json!({"role":"user","content":"saved version","timestamp":11});
    let steer = json!({"role":"user","content":"Repeat","timestamp":10,"piNPlannerSteerId":request});
    let reply = json!({"role":"assistant","content":[{"type":"text","text":"保留 🚀"}]});
    let session = root.join("planner-sessions").join(&run);
    let directory = root.join("planning").join(&plan);
    fs::create_dir_all(&session).unwrap();
    fs::create_dir_all(&directory).unwrap();
    let path = session.join(format!("session_{run}.jsonl"));
    let original = [
        json!({"type":"session","version":3,"piNFormat":1,"piNRunId":run,"id":run,"cwd":repository}),
        json!({"type":"message","id":"first","parentId":null,"message":user}),
        json!({"type":"message","id":"a","parentId":"first","message":reply}),
        json!({"type":"message","id":"follow","parentId":"a","message":user}),
        json!({"type":"message","id":"steer","parentId":"follow","message":steer}),
        json!({"type":"message","id":"b","parentId":"steer","message":reply}),
        json!({"type":"message","id":"again","parentId":"b","message":user}),
        json!({"type":"message","id":"later","parentId":"again","message":later}),
    ].iter().map(|row| format!("{row}\n")).collect::<String>();
    fs::write(&path, &original).unwrap();
    let log = directory.join("planner.jsonl");
    let start = format!("{}\n", json!({"type":"message_start","message":user}));
    let pair = format!("{start}{}\n", json!({"type":"message_end","message":user}));
    let answer = format!("{}\n", json!({"type":"message_end","message":reply}));
    let first = format!("[stderr] 🦆\r\n{pair}{answer}");
    let queued = json!({"type":"message_start","message":steer,"piNRequestId":request});
    let prefix = format!("{first}{pair}{queued}\n{answer}");
    let before_later = format!("{prefix}{pair}{answer}");
    let output = format!("{before_later}{}\n", json!({"type":"message_start","message":later}));
    runtime.emit(EventKind::PlannerSteerStatus {
        planning_id: plan.clone(), request_id: request.clone(), status: DeliveryStatus::Consumed,
        user_turn_offset: Some((first.len() + pair.len()) as u64), error: None,
    }).unwrap();
    let service = planner_edit_service(runtime);
    let edit = |offset| json!({
        "runId":run, "branchSequence":branch_sequence(&service), "oldText":"Repeat", "instruction":"replacement", "messageTimestamp":10,
        "planningId":plan, "userTurnOffset":offset, "compact":true, "detail":"metadata",
    });
    let reject = |body| {
        let before = fs::read(&path).unwrap();
        let count = service.runtime.lock().unwrap().state.events.len();
        assert!(dispatch(&service, "edit_planner", body).is_err());
        assert_eq!(fs::read(&path).unwrap(), before);
        assert_eq!(service.runtime.lock().unwrap().state.events.len(), count);
    };
    reject(edit(prefix.len())); // Missing raw log: the cursor alone proves nothing.
    fs::write(&log, &output).unwrap();
    let foreign = Uuid::new_v4().to_string();
    let owner = directory.join("summary.json");
    fs::write(&owner, json!({"planningId":plan, "runId":foreign}).to_string()).unwrap();
    reject(edit(prefix.len()));
    fs::remove_file(owner).unwrap();
    let elsewhere = temp.path().join("elsewhere");
    fs::rename(&directory, &elsewhere).unwrap();
    crate::path_safety::directory_link(&elsewhere, &directory);
    reject(edit(prefix.len()));
    crate::path_safety::remove_directory_link(&directory);
    fs::rename(&elsewhere, &directory).unwrap();
    fs::write(&path, original.replace(&run, &foreign)).unwrap();
    reject(edit(prefix.len()));
    fs::write(&path, &original).unwrap();
    for (key, value) in [
        ("planningId", json!(Uuid::new_v4().to_string())),
        ("planningId", json!("../outside")),
        ("planningId", json!(null)),
        ("userTurnOffset", json!(null)),
        ("messageTimestamp", json!(11)),
        ("oldText", json!("wrong")),
        ("plannerSteerId", json!(request)),
    ] {
        let mut body = edit(prefix.len());
        body[key] = value;
        reject(body);
    }
    reject(edit(prefix.len() + 1));
    reject(edit(prefix.len() + start.len())); // Paired end is not another turn.
    reject(json!({"runId":run,"branchSequence":branch_sequence(&service), "oldText":"Repeat","instruction":"no guessing","messageTimestamp":10}));
    fs::write(&log, &prefix).unwrap();
    reject(edit(first.len())); // A missing equal user must not shift an ordinal.
    for damaged in [
        format!("{prefix}{start}{}", json!({"type":"message_end","message":steer})),
        format!("{prefix}{}\n", json!({"type":"message","id":"first","message":user})),
        format!("{prefix}{}\n", json!({"type":"message_start","message":{"role":"user","content":"different","timestamp":10}})),
    ] {
        fs::write(&log, damaged).unwrap();
        reject(edit(prefix.len()));
    }
    fs::write(&log, &output).unwrap();
    write_planning_summary(&directory, &PlanningSummary {
        planning_id: plan.clone(), run_id: Some(run.clone()), status: Some("success".into()),
        repository: Some(repository.to_string_lossy().into_owned()), goal: Some("Repeat".into()),
        ..Default::default()
    }).unwrap();
    // Round-trip the actual summary/card API, not offsets in projected JSON.
    // The two untagged inline users have identical timestamps and contents.
    let projected_edit = |projection: &str, nth: usize| {
        let page = dispatch(&service, "get_planning_output", json!({
            "planningId":plan, "role":"planner", "tail":true, "projection":projection,
        })).unwrap();
        assert_eq!(page["projection"], projection);
        assert_eq!(page["nextOffset"], output.len());
        let row = page["content"].as_str().unwrap().lines()
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .filter(|v| v["type"] == "message_start" && v["message"] == user)
            .nth(nth).unwrap();
        let mut body = edit(row["piNByteOffset"].as_u64().unwrap() as usize);
        body["planningId"] = page["planningId"].clone();
        body
    };
    let marker = || {
        let bytes = fs::read_to_string(&path).unwrap();
        assert!(bytes.starts_with(&original));
        serde_json::from_str::<serde_json::Value>(bytes.lines().last().unwrap()).unwrap()
    };
    // Existing clients only send the Pi timestamp. A distinct extension
    // turn is still inline rather than a second opening of this attempt.
    let old = dispatch(&service, "edit_planner", json!({
        "runId":run, "branchSequence":branch_sequence(&service), "oldText":"saved version", "instruction":"earlier edit", "messageTimestamp":11,
    })).unwrap();
    let old = old["events"].as_array().unwrap().last().unwrap();
    assert_eq!(marker()["parentId"], "again");
    assert_eq!(old["planner_cut"]["prefix"], json!({"planning_id":plan,"end_offset":before_later.len()}));
    assert_eq!(old["planner_cut"]["removed_input_sequences"], json!([pending]));
    let version = dispatch(&service, "edit_planner", json!({
        "runId":run,"branchSequence":branch_sequence(&service), "oldText":"saved version","instruction":"saved version","versionIndex":0,
    })).unwrap();
    let version = version["events"].as_array().unwrap().last().unwrap();
    assert_eq!(version["planner_cut"]["removed_input_sequences"], json!([old["sequence"]]));
    assert_eq!(version["planner_cut"]["removed_planning_ids"], json!([]));
    assert_eq!(marker()["parentId"], "again");
    let result = dispatch(&service, "edit_planner", projected_edit("cards", 2)).unwrap();
    let event = result["events"].as_array().unwrap().last().unwrap();
    assert_eq!(marker()["parentId"], "b");
    assert_eq!(event["first_turn"], false);
    assert_eq!(event["from_occurrence"], 3);
    let cut = &event["planner_cut"];
    assert_eq!(cut["prefix"], json!({"planning_id":plan,"end_offset":prefix.len()}));
    assert_eq!(cut["removed_planning_ids"], json!([]));
    assert_eq!(cut["removed_input_sequences"], json!([version["sequence"]]));
    reject(edit(prefix.len())); // The original bytes are still present, but no longer selectable.
    let result = dispatch(&service, "edit_planner", projected_edit("summary", 1)).unwrap();
    let cut = &result["events"].as_array().unwrap().last().unwrap()["planner_cut"];
    assert_eq!(marker()["parentId"], "a");
    assert_eq!(cut["prefix"], json!({"planning_id":plan,"end_offset":first.len()}));
    assert_eq!(cut["removed_input_sequences"], json!([delivered, event["sequence"]]));
    let result = dispatch(&service, "edit_planner", edit("[stderr] 🦆\r\n".len())).unwrap();
    let event = result["events"].as_array().unwrap().last().unwrap();
    assert_eq!(event["first_turn"], true);
    assert_eq!(event["planner_cut"]["removed_planning_ids"], json!([plan]));
    assert!(event["planner_cut"].get("prefix").is_none());
    reject(edit("[stderr] 🦆\r\n".len()));
    assert_eq!(fs::read_to_string(&log).unwrap(), output);
}

#[cfg(feature = "fixture")]
#[test]
fn edit_planner_api_branches_the_same_run_and_keeps_the_previous_turn() {
    edit_repeated_planner_turns(false, [Some(2), Some(3)]);
}

#[cfg(feature = "fixture")]
#[test]
fn edit_planner_api_aligns_a_rewritten_opening_with_its_log_before_matching_older_goals() {
    edit_repeated_planner_turns(true, [Some(2), Some(3)]);
    edit_repeated_planner_turns(true, [Some(2), Some(2)]);
    edit_repeated_planner_turns(true, [None, None]);
}

#[cfg(feature = "fixture")]
fn edit_repeated_planner_turns(rewrite: bool, starts: [Option<u64>; 2]) {
    let temp = tempfile::TempDir::new().unwrap();
    let root = temp.path().join("runtime");
    let repository = crate::fixture::repository(temp.path()).unwrap();
    let id = uuid::Uuid::new_v4().to_string();
    let mut runtime = Runtime::open(&root).unwrap();
    runtime.create_with_planning("original".into(), Graph { nodes: vec![Node { isolated_workspace: None, id: "task".into(), task: "old".into() }], edges: vec![],
    }, serde_json::from_value(serde_json::json!({
        "repository": repository, "model": "mock/model", "engine": "fixture", "maxParallel": 1, "maxFeedback": 0,
    })).unwrap(), Some(id.clone()), None).unwrap();
    runtime.set_route("graph").unwrap();
    let run_id = runtime.state.run_id.clone();
    let session = root.join("planner-sessions").join(&run_id);
    fs::create_dir_all(&session).unwrap();

    let path = session.join(format!("session_{run_id}.jsonl"));
    fs::write(
        &path,
        [
            serde_json::json!({"type":"session", "version":3, "piNFormat":1, "piNRunId":run_id, "id":run_id, "cwd":repository}),
            serde_json::json!({"type":"message", "id":"first", "parentId":null,
          "message":{"role":"user", "content":"original", "timestamp":1}}),
            serde_json::json!({"type":"message", "id":"answer", "parentId":"first",
          "message":{"role":"assistant", "content":[]}}),
            serde_json::json!({"type":"message", "id":"command", "parentId":"answer",
          "message":{"role":"user", "content":"/goal explain", "timestamp":2, "piNGoal":true}}),
            serde_json::json!({"type":"message", "id":"quoted", "parentId":"command",
          "message":{"role":"user", "content":"/goal explain", "timestamp":3}}),
        ]
        .iter()
        .map(|entry| format!("{entry}\n"))
        .collect::<String>(),
    )
    .unwrap();
    let opening = root.join("planning").join(&id);
    fs::create_dir_all(&opening).unwrap();
    fs::write(opening.join("planner.jsonl"), serde_json::json!({
        "type":"message_start","message":{"role":"user","content":"original","timestamp":1}
    }).to_string()).unwrap();
    let mut plans = Vec::new();
    let mut inputs = Vec::new();
    // During a revision a steer can arrive before the graph commit.
    for (at, created_at) in [2, 3].into_iter().zip(starts) {
        let plan = Uuid::new_v4().to_string();
        let goal = if rewrite && at == 3 {
            "plain request"
        } else {
            "/goal explain"
        };
        let dir = root.join("planning").join(&plan);
        fs::create_dir_all(&dir).unwrap();
        let message = serde_json::json!({
            "type":"message_start", "message":{"role":"user","content":"/goal explain","timestamp":at}
        });
        fs::write(
            dir.join("planner.jsonl"),
            format!("[stderr] prep\n{message}\n"),
        )
        .unwrap();
        runtime
            .emit(EventKind::PlannerSteerSubmitted {
                identity: crate::model::InputIdentity::fixture(crate::model::InputAction::SteerPlanner),
                planning_id: plan.clone(),
                request_id: Uuid::new_v4().to_string(),
                receipt_in_metadata: true,
                instruction: format!("pending {at}"),
                images: None,
            })
            .unwrap();
        inputs.push(runtime.state.events.last().unwrap().sequence);
        runtime
            .emit(EventKind::GraphRevised {
                planning: PlanningSummary {
                    planning_id: plan.clone(),
                    created_at,
                    goal: Some(goal.into()),
                    ..Default::default()
                },
                planning_id: plan.clone(),
                graph: None,
                invalidated: vec![],
                source_head: None,
            })
            .unwrap();
        plans.push(plan);
    }
    let service = planner_edit_service(runtime);
    let edit_turn = |timestamp| {
        dispatch(
            &service,
            "edit_planner",
            serde_json::json!({
                "runId":run_id, "branchSequence":branch_sequence(&service), "oldText":"/goal explain", "instruction":"/goal explain again",
                "messageTimestamp": timestamp, "compact":true, "detail":"metadata",
            }),
        )
    };
    if !rewrite {
        let log = root.join("planning").join(&plans[1]).join("planner.jsonl");
        let saved = fs::read(&log).unwrap();
        fs::remove_file(&log).unwrap();
        assert!(edit_turn(3).is_err(), "a matching goal cannot substitute for a missing log");
        fs::write(log, saved).unwrap();
    } else {
        let log = root.join("planning").join(&plans[1]).join("planner.jsonl");
        let saved = fs::read(&log).unwrap();
        let before = fs::read(&path).unwrap();
        let events = service.runtime.lock().unwrap().state.events.len();
        // A conflicting attempt log cannot authorize a branch through a
        // different, older occurrence. Reject before appending either record.
        fs::copy(
            root.join("planning").join(&plans[0]).join("planner.jsonl"),
            &log,
        )
        .unwrap();
        assert!(edit_turn(3).is_err());
        assert_eq!(fs::read(&path).unwrap(), before);
        assert_eq!(service.runtime.lock().unwrap().state.events.len(), events);
        fs::write(&log, saved).unwrap();
    }
    // Identical text in two turns: only the entry actually launched by Goal
    // can invoke it again. The projected receipt drives the replacement request.
    for (timestamp, literal) in [(3, true), (2, false)] {
        let result = edit_turn(timestamp).unwrap();
        let edit = result["events"].as_array().unwrap().last().unwrap();
        assert_eq!(edit["from_message_timestamp"], timestamp);
        assert_eq!(edit["literal_slash"], literal);
        let i = (timestamp - 2) as usize;
        let cut = &edit["planner_cut"];
        assert_eq!(cut["removed_planning_ids"], serde_json::json!([plans[i]]));
        assert!(cut["removed_input_sequences"]
            .as_array()
            .unwrap()
            .contains(&serde_json::json!(inputs[i])));
        assert!(!cut["removed_input_sequences"]
            .as_array()
            .unwrap()
            .contains(&serde_json::json!(inputs[1 - i])));
    }
    let result = dispatch(&service, "edit_planner", serde_json::json!({
        "runId":run_id, "branchSequence":branch_sequence(&service), "oldText":"original", "instruction":"replacement", "compact":true, "detail":"metadata",
    })).unwrap();
    assert_eq!(result["runId"], run_id);
    assert_eq!(result["originalGoal"], "replacement");
    assert!(fs::read_to_string(&path).unwrap().contains("pi-n-edit"));
    assert!(fs::read_to_string(&path).unwrap().contains("original"));
    let edited_event = result["events"].as_array().unwrap().last().unwrap();
    assert_eq!(edited_event["type"], "planner_conversation_edited");
    assert_eq!(edited_event["from_message_timestamp"], 1);
    assert_eq!(edited_event["from_occurrence"], 0);
    assert_eq!(
        edited_event["planner_cut"]["removed_planning_ids"],
        serde_json::json!([id])
    );
    drop(service);
    let restored = Runtime::open(&root).unwrap();
    assert_eq!(restored.state.run_id, run_id);
    assert_eq!(restored.state.original_goal, "replacement");
    assert!(restored.state.events.iter().any(|event| matches!(
        event.kind,
        EventKind::PlannerConversationEdited {
            from_message_timestamp: Some(1),
            from_occurrence: Some(0),
            ..
        }
    )));
}

#[cfg(feature = "fixture")]
#[test]
fn edit_planner_api_branches_a_first_turn_that_never_committed_a_graph() {
    edit_failed_planning(true);
    edit_failed_planning(false);
}

#[cfg(feature = "fixture")]
fn edit_failed_planning(has_session: bool) {
    let temp = tempfile::TempDir::new().unwrap();
    let root = temp.path().join("runtime");
    let repository = crate::fixture::repository(temp.path()).unwrap();
    let id = Uuid::new_v4().to_string();
    let run_id = Uuid::new_v4().to_string();
    let mut runtime = Runtime::open(&root).unwrap();
    runtime.state = Snapshot {
        run_id: run_id.clone(),
        ..Default::default()
    };
    let config = serde_json::from_value(serde_json::json!({
        "repository": repository, "model": "mock/model", "engine": "fixture", "maxParallel": 1, "maxFeedback": 0,
    })).unwrap();
    runtime
        .emit(EventKind::PlanningStarted {
            goal: "original".into(),
            config,
            planning: PlanningSummary {
                planning_id: id.clone(),
                status: Some("running".into()),
                plan_type: Some("graph".into()),
                goal: Some("original".into()),
                run_id: Some(run_id.clone()),
                ..Default::default()
            },
            plan_type: Some("graph".into()),
        })
        .unwrap();
    let session = root.join("planner-sessions").join(&run_id);
    fs::create_dir_all(&session).unwrap();

    let path = session.join(format!("session_{run_id}.jsonl"));
    if has_session {
        let dir = root.join("planning").join(&id);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("planner.jsonl"), serde_json::json!({
            "type":"message_start","message":{"role":"user","content":"original","timestamp":1}
        }).to_string()).unwrap();
        fs::write(
            &path,
            [
                serde_json::json!({"type":"session", "version":3, "piNFormat":1, "piNRunId":run_id, "id":run_id, "cwd":repository}),
                serde_json::json!({"type":"message", "id":"first", "parentId":null,
              "message":{"role":"user", "content":"original", "timestamp":1}}),
                serde_json::json!({"type":"message", "id":"answer", "parentId":"first",
              "message":{"role":"assistant", "content":[]}}),
            ]
            .iter()
            .map(|entry| format!("{entry}\n"))
            .collect::<String>(),
        )
        .unwrap();
    }
    runtime
        .emit(EventKind::PlanningFailed {
            planning: PlanningSummary {
                planning_id: id.clone(),
                status: Some("failed".into()),
                error: Some("Planning was stopped for this Run".into()),
                plan_type: Some("graph".into()),
                goal: Some("original".into()),
                run_id: Some(run_id.clone()),
                ..Default::default()
            },
        })
        .unwrap();
    let service = planner_edit_service(runtime);
    let before_edit = branch_sequence(&service);
    let count = service.runtime.lock().unwrap().state.events.len();
    assert!(dispatch(&service, "edit_planner", serde_json::json!({
        "runId":run_id, "branchSequence":branch_sequence(&service), "oldText":"original", "instruction":"cannot guess", "planningId":id, "userTurnOffset":1,
    })).is_err());
    assert_eq!(service.runtime.lock().unwrap().state.events.len(), count);
    let result = dispatch(&service, "edit_planner", serde_json::json!({
        "runId":run_id, "branchSequence":branch_sequence(&service), "oldText":"original", "instruction":"replacement", "compact":true, "detail":"metadata",
    })).unwrap();
    assert_eq!(result["originalGoal"], "replacement");
    if has_session {
        assert!(fs::read_to_string(&path).unwrap().contains("pi-n-edit"));
    } else {
        assert!(!path.exists());
    }
    let edited = result["events"].as_array().unwrap().last().unwrap();
    assert_eq!(edited["type"], "planner_conversation_edited");
    assert_eq!(edited["planner_cut"]["removed_planning_ids"], serde_json::json!([id]));
    // The same version index is a valid selector on the new branch, but
    // cannot authorize an edit captured before the branch changed.
    let marker = fs::read(&path).ok();
    let error = dispatch(&service, "edit_planner", serde_json::json!({
        "runId":run_id, "branchSequence":before_edit, "oldText":"original",
        "instruction":"original", "versionIndex":0,
    })).unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    assert_eq!(fs::read(&path).ok(), marker);
    assert_eq!(branch_sequence(&service), edited["sequence"].as_i64().unwrap());
    // Choosing a saved version is the explicit exception to active-only
    // selection. Retire the unsent replacement without reopening its suffix.
    let result = dispatch(&service, "edit_planner", serde_json::json!({
        "runId":run_id, "branchSequence":branch_sequence(&service), "oldText":"original", "instruction":"original", "versionIndex":0,
    })).unwrap();
    let selected = result["events"].as_array().unwrap().last().unwrap();
    assert_eq!(selected["selected_version"], 0);
    assert_eq!(selected["planner_cut"]["removed_input_sequences"], serde_json::json!([edited["sequence"]]));
}

#[cfg(feature = "fixture")]
#[test]
fn edit_node_api_branches_the_pi_session_before_driving_a_new_turn() {
    let temp = tempfile::TempDir::new().unwrap();
    let root = temp.path().join("runtime");
    let repository = crate::fixture::repository(temp.path()).unwrap();
    let mut runtime = Runtime::open(&root).unwrap();
    let config = serde_json::from_value(serde_json::json!({
        "repository": repository, "model": "mock/model", "engine": "fixture",
        "maxParallel": 1, "maxFeedback": 0,
    })).unwrap();
    runtime.open_direct_fixture("original".into(), config, None).unwrap();
    let job = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(
            &job.execution,
            Ok((runtime.state.mode.compile_view().base.clone(), "completed".into())),
        )
        .unwrap();
    runtime.jobs().unwrap();
    let run_id = runtime.state.run_id.clone();
    let dir = root.join("sessions").join(&job.execution.id);
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join(format!("test_{}.jsonl", job.execution.session_id));
    fs::write(&path, [
        serde_json::json!({"type":"session", "version":3,"piNFormat":1,"piNRunId":run_id,"id":job.execution.session_id, "cwd":job.execution.worktree}),
        serde_json::json!({"type":"message", "id":"one", "parentId":null,
            "message":{"role":"user", "content":"original", "timestamp":job.execution.started_at}}),
    ].iter().map(|entry| format!("{entry}\n")).collect::<String>()).unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let before_edit = branch_sequence(&service);
    let reply = dispatch(
        &service,
        "edit_node",
        serde_json::json!({
            "node":"task", "executionId":job.execution.id, "branchSequence":before_edit, "oldText":"original",
            "instruction":"replacement", "runId":run_id, "compact":true, "detail":"metadata",
        }),
    )
    .unwrap();
    assert_eq!(reply["originalGoal"], "replacement");
    assert_eq!(reply["supersededExecutionIds"].as_array().unwrap().len(), 1);
    assert!(fs::read_to_string(&path).unwrap().contains("pi-n-edit"));
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while service.driving.load(Ordering::SeqCst) {
        assert!(
            std::time::Instant::now() < deadline,
            "edit driver did not settle"
        );
        thread::sleep(std::time::Duration::from_millis(20));
    }
    // Only compare session bytes once the replacement writer has settled.
    let marker = fs::read(&path).unwrap();
    let stale = dispatch(&service, "edit_node", serde_json::json!({
        "runId":run_id, "branchSequence":before_edit, "node":"task", "executionId":job.execution.id,
        "oldText":"original", "instruction":"stale",
    })).unwrap_err();
    assert_eq!(stale.code, ErrorCode::Conflict);
    assert_eq!(fs::read(&path).unwrap(), marker);
}

#[test]
fn unscoped_planner_control_never_selects_an_active_planning_run() {
    let temp = tempfile::TempDir::new().unwrap();
    let primary = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(temp.path()).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let unknown_id = Uuid::new_v4().to_string();
    assert!(service_for_run(&primary, &unknown_id, false).is_err());
    let child = service_for_run(&primary, &Uuid::new_v4().to_string(), true).unwrap();
    child.planning.store(true, Ordering::SeqCst);
    assert!(api_service(&primary, "control", &serde_json::json!({"action":"stop"})).is_err());
    let run = child.runtime.lock().unwrap().state.run_id.clone();
    child.runtime.lock().unwrap().emit(EventKind::ConversationRenamed { title: "active".into() }).unwrap();
    let selected = api_service(&primary, "control", &serde_json::json!({"action":"stop", "runId":run})).unwrap();
    assert!(Arc::ptr_eq(&selected, &child));
    let other = service_for_run(&primary, &Uuid::new_v4().to_string(), true).unwrap();
    other.planning.store(true, Ordering::SeqCst);
    assert!(api_service(&primary, "control", &serde_json::json!({"action":"stop"})).is_err());
    other.planning.store(false, Ordering::SeqCst);
    child.planning.store(false, Ordering::SeqCst);
    assert!(api_service(&primary, "control", &serde_json::json!({"action":"stop"})).is_err());
}

#[test]
fn stale_conversation_cannot_stop_active_run() {
    let temp = tempfile::TempDir::new().unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(temp.path()).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.state.run_id = "active-run".into();
        runtime.state.phase = "running".into();
    }
    let error = control(
        "stop".into(),
        None,
        None,
        Some("old-run".into()),
        None,
        None,
        &service,
    )
    .unwrap_err();
    assert!(error.contains("Run changed"));
    let runtime = service.runtime.lock().unwrap();
    assert_eq!(runtime.state.run_id, "active-run");
    assert_eq!(runtime.state.phase, "running");
}

#[test]
fn user_stopped_node_is_recognized_as_interrupted_and_recoverable() {
    let mut snapshot = Snapshot {
        mode: crate::model::CompileState {
            graph: Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "stopped_worker".into(),
                    task: "do work".into(),
                }],
                edges: vec![],
            },
            ..Default::default()
        }.into(),
        lifecycle: crate::model::RunState::fixture("needs_attention", true),
        original_goal: "test goal".into(),
        ..Snapshot::default()
    };

    let node_state = NodeState {
        status: "failed".into(),
        error: Some("用户已停止本次执行；可以修改消息或重新运行。".into()),
        ..NodeState::default()
    };
    snapshot.nodes.insert("stopped_worker".into(), node_state);

    snapshot.executions.push(Execution {
        merger_target: None,
        id: "exec-stop".into(),
        node: "stopped_worker".into(),
        revision: 1,
        attempt: 1,
        session_id: "sess-stop".into(),
        worktree: "".into(),
        before: "base".into(),
        after: None,
        input: None,
        result: None,
        workspace_lineage: vec![],
        status: "failed".into(),
        output: String::new(),
        output_bytes: 0,
        pid: None,
        started_at: 100,
        completed_at: Some(200),
        metrics: None,
    });

    // A familiar diagnostic alone cannot authorize interruption recovery.
    assert!(snapshot.interrupted_nodes().is_empty());
    snapshot.nodes.get_mut("stopped_worker").unwrap().failure_kind = Some(FailureKind::UserStopped);
    assert_eq!(
        snapshot.interrupted_nodes(),
        vec!["stopped_worker".to_string()]
    );
    assert!(snapshot.can_resume_interrupted());
    assert!(snapshot.is_node_user_paused("stopped_worker"));
    assert!(!snapshot.is_node_failed("stopped_worker"));
}

#[cfg(feature = "fixture")]
#[test]
fn stopping_a_concurrent_planner_does_not_stop_the_other_run() {
    let temp = tempfile::TempDir::new().unwrap();
    let project = temp.path().join("project");
    fs::create_dir(&project).unwrap();
    let repository = crate::fixture::repository(&project).unwrap();
    let primary = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(&temp.path().join("runtime")).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let first = service_for_run(&primary, &Uuid::new_v4().to_string(), true).unwrap();
    let second = service_for_run(&primary, &Uuid::new_v4().to_string(), true).unwrap();
    let stopped_id = second.runtime.lock().unwrap().state.run_id.clone();
    let started = temp.path().join("first-started");
    let release = temp.path().join("release");
    let second_started = temp.path().join("second-started");
    let second_release = temp.path().join("second-release");
    let first_script = temp.path().join("first.sh");
    let second_script = temp.path().join("second.sh");
    let graph = "printf '%s' '{\"nodes\":[{\"id\":\"worker\",\"task\":\"test\"}],\"edges\":[]}' > \"$PI_N_GRAPH_PATH\"\nprintf '%s\\n' '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Planned\"}]}}'\n";
    fs::write(
        &first_script,
        format!(
            "cat >/dev/null\ntouch '{}'\nwhile [ ! -f '{}' ]; do sleep 0.02; done\n{graph}",
            started.display(),
            release.display()
        ),
    )
    .unwrap();
    fs::write(
        &second_script,
        format!(
            "cat >/dev/null\ntouch '{}'\nwhile [ ! -f '{}' ]; do sleep 0.02; done\n{graph}",
            second_started.display(),
            second_release.display()
        ),
    )
    .unwrap();
    let config = |script: &std::path::Path| Config {
        feedback_enabled: false,
        environment: None,
        repository: repository.to_string_lossy().into(),
        engine: "pi".into(),
        pi_command: "/bin/sh".into(),
        pi_args: vec![script.to_string_lossy().into()],
        model: "mock/model".into(),
        thinking_level: "medium".into(),
        post_task_review: false,
        isolated_workspaces_enabled: false,
        max_parallel: 1,
        max_feedback: 0,
        auto_approve: false,
        role_models: Default::default(),
    };
    let first_config = config(&first_script);
    let second_config = config(&second_script);
    let first_worker =
        thread::spawn(move || fixture_graph("first".into(), first_config).run(&first));
    let mut deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while !started.exists() && std::time::Instant::now() < deadline {
        thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(started.exists());
    let second_worker = thread::spawn({
        let second = second.clone();
        move || fixture_graph("second".into(), second_config).run(&second)
    });
    deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while !second.planning.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
        thread::sleep(std::time::Duration::from_millis(20));
    }
    while !second_started.exists() && std::time::Instant::now() < deadline {
        thread::sleep(std::time::Duration::from_millis(20));
    }
    let concurrent = second_started.exists();
    let result = control(
        "stop".into(),
        None,
        None,
        Some(stopped_id),
        None,
        None,
        &second,
    );
    fs::write(&release, "go").unwrap();
    fs::write(&second_release, "go").unwrap();
    assert!(concurrent, "same-project Planners did not run concurrently");
    assert!(result.is_ok());
    assert!(first_worker.join().unwrap().is_ok());
    assert!(second_worker.join().unwrap().is_err());
}
