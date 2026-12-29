use super::*;

fn service(root: &std::path::Path) -> Arc<Service> {
    Arc::new(Service {
        runtime: Mutex::new(Runtime::open_lazy(root).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: root.join("unused.ts"),
    })
}

#[test]
fn planner_tool_snapshots_use_current_run_state_at_each_tool_start() {
    let temp = tempfile::tempdir().unwrap();
    let primary = service(temp.path());
    let graph_path = temp.path().join("graph.json");
    let owner = "run";
    let mut candidate = {
        let mut runtime = primary.runtime.lock().unwrap();
        runtime.state.run_id = owner.into();
        runtime.state.entry = crate::model::RunEntry::Compile { approved: true };
        runtime.state.mode.compile_mut().graph.nodes = ["completed", "running", "rerun", "blocked"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: name.into(),
            })
            .collect();
        for node in &runtime.state.mode.compile_view().graph.nodes.clone() {
            runtime
                .state
                .nodes
                .insert(node.id.clone(), Default::default());
        }
        runtime.state.nodes.get_mut("completed").unwrap().status = "completed".into();
        runtime.state.nodes.get_mut("running").unwrap().status = "running".into();
        runtime.state.nodes.get_mut("rerun").unwrap().status = "dirty".into();
        runtime.state.nodes.get_mut("blocked").unwrap().status = "blocked".into();
        runtime.state.mode.compile_view().graph.clone()
    };
    let first = write_planner_revision_context(&primary, owner, &graph_path, "call/一").unwrap();
    assert_eq!(first, planner_revision_context_path(&graph_path, "call/一"));
    assert!(first.ends_with("graph.json.impact-3fb43c6ba852b42a.json"));
    let data: serde_json::Value = serde_json::from_slice(&fs::read(&first).unwrap()).unwrap();
    assert_eq!(data["toolCallId"], "call/一");
    assert_eq!(
        data["revisionContext"]["completedNodes"],
        serde_json::json!(["completed"])
    );
    assert_eq!(data["revisionContext"]["approved"], true);
    primary
        .runtime
        .lock()
        .unwrap()
        .state
        .nodes
        .get_mut("running")
        .unwrap()
        .status = "completed".into();
    let second = write_planner_revision_context(&primary, owner, &graph_path, "another").unwrap();
    assert_ne!(first, second);
    let data: serde_json::Value = serde_json::from_slice(&fs::read(second).unwrap()).unwrap();
    assert_eq!(
        data["revisionContext"]["completedNodes"],
        serde_json::json!(["completed", "running"])
    );
    assert!(write_planner_revision_context(&primary, "other-run", &graph_path, "third").is_err());

    {
        let mut runtime = primary.runtime.lock().unwrap();
        runtime.state.nodes.get_mut("running").unwrap().head = Some("private".into());
        runtime.state.nodes.get_mut("completed").unwrap().head = Some(String::new());
        // Delivery follows the producer's attempt, not its checkout's current head.
        runtime.state.executions.push(serde_json::from_value(serde_json::json!({
            "id":"writer", "node":"running", "revision":1, "attempt":1, "sessionId":"session",
            "worktree":"private", "before":"base", "after":"private", "status":"completed",
            "output":"", "outputBytes":0, "startedAt":1, "completedAt":2
        })).unwrap());
    }
    candidate.nodes[0].task = "Updated task".into();
    fs::write(&graph_path, serde_json::to_vec(&candidate).unwrap()).unwrap();
    let read = write_planner_read_snapshot(&primary, owner, &graph_path, "read").unwrap();
    let data: serde_json::Value = serde_json::from_slice(&fs::read(read).unwrap()).unwrap();
    assert_eq!(data["nodeStatuses"], serde_json::json!({
        "completed": "waiting",
        "running": "awaiting_integration",
        "rerun": "waiting",
        "blocked": "waiting",
    }));
    primary.runtime.lock().unwrap().state.mode.compile_mut().published.heads.push("private".into());
    let read = write_planner_read_snapshot(&primary, owner, &graph_path, "after-delivery").unwrap();
    let data: serde_json::Value = serde_json::from_slice(&fs::read(read).unwrap()).unwrap();
    assert_eq!(data["nodeStatuses"]["running"], "completed");
}

// Commit only T1. No driver is running so each control can be raced against
// the exact next call to jobs() without relying on a scheduler sleep.
#[cfg(feature = "fixture")]
fn opening(runtime: &mut Runtime, config: Config, goal: &str, images: Option<Vec<ImageAttachment>>) -> Result<String, String> {
    runtime.open_direct_fixture(goal.into(), config, images)?;
    Ok(runtime.state.run_id.clone())
}

#[test]
fn startup_cleanup_recovers_unqueued_completed_workspaces_and_provisional_attempts() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("data");
    let source = temp.path().join("source");
    fs::create_dir(&source).unwrap();
    let primary = service(&root);
    let id = {
        let mut runtime = primary.runtime.lock().unwrap();
        // Only Compile can publish managed workspaces. Leave its successful
        // publication as the final event to model a crash before cleanup.
        let graph = Graph {
            nodes: vec![Node { id: "task".into(), task: "test".into(), isolated_workspace: Some(false) }],
            edges: vec![],
        };
        runtime.create_with_goal("test".into(), graph, config(&source)).unwrap();
        runtime.approve().unwrap();
        let job = runtime.jobs().unwrap().remove(0);
        runtime.finish(&job.execution, Ok((String::new(), "done".into()))).unwrap();
        runtime.emit(EventKind::PublicationCompleted { head: "test".into() }).unwrap();
        assert_eq!(runtime.state.phase, "completed");
        runtime.state.run_id.clone()
    };
    let workspace = crate::workspace::workspaces_parent(&root)
        .join(".pi-n-worktrees")
        .join(&id)
        .join("node/dependencies");
    fs::create_dir_all(&workspace).unwrap();
    fs::write(workspace.join("file"), "owned").unwrap();
    let owner = Uuid::new_v4().to_string();
    let planning = Uuid::new_v4().to_string();
    let provisional = root.join("planning").join(&planning);
    primary
        .runtime
        .lock()
        .unwrap()
        .store
        .remember_cleanup_targets(
            &owner,
            &std::collections::BTreeSet::from([crate::cleanup::Target::data(
                "planning", &planning,
            )]),
        )
        .unwrap();
    fs::create_dir_all(&provisional).unwrap();
    fs::write(provisional.join("partial-output"), "incomplete request").unwrap();
    enqueue_recovered_cleanup_tasks(&primary).unwrap();
    {
        let runtime = primary.runtime.lock().unwrap();
        let queued = runtime.store.cleanup_task(&id).unwrap().unwrap();
        assert_eq!(
            queued.manifest.sequence,
            Some(runtime.state.events.last().unwrap().sequence)
        );
        assert!(workspace.exists()); // No deletion before the worker validates the generation.
    }
    retry_cleanup_tasks_with_gc(&primary, true).unwrap();
    assert!(!workspace.exists());
    assert!(!provisional.exists());
    let runtime = primary.runtime.lock().unwrap();
    assert!(runtime.store.contains_run(&id).unwrap());
    assert!(runtime.store.run_was_deleted(&owner).unwrap());
    assert!(runtime.store.pending_cleanups().unwrap().is_empty());
    drop(runtime);
    invalidate_service_cache(&root, None);
}

fn config(repository: &std::path::Path) -> Config {
    serde_json::from_value(serde_json::json!({
        "repository": repository, "model": "mock/model", "maxParallel": 1
    }))
    .unwrap()
}

#[cfg(feature = "fixture")]
mod turn_lifecycle {
    use super::*;
    use planning_turn::Lifecycle;

    fn draft() -> (tempfile::TempDir, Arc<Service>, String) {
        let temp = tempfile::tempdir().unwrap();
        let repository = crate::fixture::repository(temp.path()).unwrap();
        let service = service(&temp.path().join("runtime"));
        let run = {
            let mut runtime = service.runtime.lock().unwrap();
            let graph = Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "task".into(),
                    task: "work".into(),
                }],
                edges: vec![],
            };
            runtime.create(graph, config(&repository)).unwrap();
            runtime.set_route("graph").unwrap();
            runtime.state.run_id.clone()
        };
        (temp, service, run)
    }

    fn direct() -> (tempfile::TempDir, Arc<Service>, String) {
        let temp = tempfile::tempdir().unwrap();
        let repository = crate::fixture::repository(temp.path()).unwrap();
        let service = service(&temp.path().join("runtime"));
        let run = opening(&mut service.runtime.lock().unwrap(), config(&repository), "work", None).unwrap();
        (temp, service, run)
    }

    #[test]
    fn direct_admission_and_single_task_compile_have_disjoint_authority() {
        let (_temp, service, run) = draft();
        {
            let mut runtime = service.runtime.lock().unwrap();
            assert!(!runtime.state.execution_admitted());
            assert!(runtime.jobs().unwrap().is_empty());
            assert_eq!(runtime.state.phase, "awaiting_approval");
            assert!(runtime.state.executions.is_empty());
            let stop = serde_json::from_value(serde_json::json!({
                "action":"stop", "runId":run, "directStartIndex":0, "directStartSequence":0,
            })).unwrap();
            let seen = runtime.state.event_cursor();
            drop(runtime);
            assert_eq!(dispatch_control(stop, &service).unwrap_err().code, ErrorCode::Conflict);
            let mut runtime = service.runtime.lock().unwrap();
            assert_eq!(runtime.state.event_cursor(), seen);
            runtime.approve().unwrap();
            assert!(runtime.state.approved() && runtime.state.execution_admitted());
            assert_eq!(runtime.jobs().unwrap().len(), 1);
        }
        let (_temp, service, run) = direct();
        let initial = service.runtime.lock().unwrap().store.load(&run).unwrap();
        assert_eq!(initial.phase, "running");
        assert!(initial.execution_admitted() && !initial.approved());
        assert_eq!(initial.nodes["task"].status, "waiting");
        assert!(initial.executions.is_empty());
        assert!(initial.mode.compile_view().planning.is_none() && initial.mode.compile_view().planning_id.is_none());
        assert!(initial.approval_sequence().is_none());
        assert_eq!(initial.events.len(), 1);
        assert!(matches!(initial.events[0].kind, EventKind::DirectOpened { .. }));
        for action in ["approve", "reject"] {
            let request = serde_json::from_value(serde_json::json!({
                "action":action, "runId":run, "draftSequence":initial.event_cursor(),
            })).unwrap();
            assert_eq!(dispatch_control(request, &service).unwrap_err().code, ErrorCode::Conflict);
        }
        let mut runtime = service.runtime.lock().unwrap();
        assert_eq!(runtime.state.event_cursor(), initial.event_cursor());
        assert_eq!(runtime.jobs().unwrap().len(), 1);
        let dispatched = runtime.store.load(&run).unwrap();
        assert_eq!(dispatched.executions.len(), 1);
        assert!(!dispatched.events.iter().any(|e| matches!(e.kind,
            EventKind::PlanningStarted { .. } | EventKind::Created { .. } |
            EventKind::Routed { .. } | EventKind::Approved { .. })));
    }

    fn approved() -> (tempfile::TempDir, Arc<Service>, String) {
        let (temp, service, run) = draft();
        service.runtime.lock().unwrap().approve().unwrap();
        (temp, service, run)
    }

    fn command(service: &Arc<Service>, run: &str, action: &str) -> Snapshot {
        control(
            action.into(),
            None,
            None,
            Some(run.into()),
            None,
            None,
            service,
        )
        .unwrap()
    }

    fn private_draft() -> (tempfile::TempDir, Arc<Service>, String, Snapshot) {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("runtime");
        let service = service(&root);
        let repo = crate::fixture::repository(&root).unwrap();
        let mut config = config(&repo);
        config.engine = crate::fixture::ENGINE.into();
        config.auto_approve = false;
        config.post_task_review = false;
        config.isolated_workspaces_enabled = true;
        let graph = Graph {
            nodes: vec![Node {
                id: "task".into(),
                task: "original task".into(),
                isolated_workspace: Some(true),
            }],
            edges: vec![],
        };
        let reviewed = save_graph(None, graph, config, None, &service).unwrap();
        (temp, service, reviewed.run_id.clone(), reviewed)
    }

    fn edit_task(service: &Arc<Service>, run: &str, node: &str, original: &str, next: &str, seen: i64) -> ApiResult<Snapshot> {
        edit_conversation(
            crate::api_contract::BranchEdit {
                run_id: run.into(),
                branch_sequence: seen,
                old_text: original.into(),
                instruction: next.into(),
                version_index: None,
            },
            EditTarget::Unstarted { node: node.into() },
            service,
        )
    }

    #[test]
    fn task_editor_rejects_a_replaced_branch_even_after_the_original_text_returns() {
        for via_graph_editor in [false, true] {
            let (_temp, service, run, original) = private_draft();
            let mut view = original.clone();
            for next in ["other task", "original task"] {
                let mut graph = view.mode.compile_view().graph.clone();
                let seen = view.event_cursor();
                view = if via_graph_editor {
                    graph.nodes[0].task = next.into();
                    save_graph(None, graph, view.mode.compile_view().config.clone().unwrap(), Some((run.clone(), seen)), &service).unwrap()
                } else {
                    edit_task(&service, &run, "task", &view.mode.compile_view().graph.nodes[0].task, next, seen).unwrap()
                };
            }
            let stale = edit_task(&service, &run, "task", "original task", "stale", original.event_cursor());
            assert_eq!(stale.unwrap_err().code, ErrorCode::Conflict);
            assert_eq!(service.runtime.lock().unwrap().state.event_cursor(), view.event_cursor());
            let latest = edit_task(&service, &run, "task", "original task", "accepted", view.event_cursor()).unwrap();
            assert_eq!(latest.mode.compile_view().graph.nodes[0].task, "accepted");
        }
    }

    #[test]
    fn task_editor_survives_an_unrelated_node_change_but_not_its_first_dispatch() {
        let (_temp, service, run, mut view) = private_draft();
        view.mode.compile_mut().graph.nodes.push(Node { id: "peer".into(), task: "other".into(), isolated_workspace: Some(true) });
        let seen = view.event_cursor();
        let saved = save_graph(None, view.mode.compile_view().graph.clone(), view.mode.compile_view().config.clone().unwrap(), Some((run.clone(), seen)), &service).unwrap();
        let observed = saved.event_cursor();
        edit_task(&service, &run, "peer", "other", "changed", observed).unwrap();
        edit_task(&service, &run, "task", "original task", "accepted", observed).unwrap();

        let (_temp, service, run) = approved();
        let mut runtime = service.runtime.lock().unwrap();
        let seen = runtime.state.event_cursor();
        assert!(!runtime.jobs().unwrap().is_empty());
        let started = runtime.state.event_cursor();
        drop(runtime);
        assert!(edit_task(&service, &run, "task", "work", "late", seen).is_err());
        assert_eq!(service.runtime.lock().unwrap().state.event_cursor(), started);
    }

    #[test]
    fn graph_editor_rejects_a_stale_or_unversioned_save_but_ignores_renames() {
        let (_temp, service, run, draft) = private_draft();
        let mut request = serde_json::json!({
            "runId": run, "graph": draft.mode.compile_view().graph, "config": draft.mode.compile_view().config,
        });
        let save = |body: &serde_json::Value| dispatch(&service, "save_graph", body.clone());
        assert!(save(&request).is_err());
        request["draftSequence"] = draft.events.last().unwrap().sequence.into();
        service
            .runtime
            .lock()
            .unwrap()
            .emit(EventKind::ConversationRenamed {
                title: "renamed".into(),
            })
            .unwrap();
        let saved = save(&request).unwrap();
        request["draftSequence"] =
            saved["events"].as_array().unwrap().last().unwrap()["sequence"].clone();
        let node = &draft.mode.compile_view().graph.nodes[0];
        let current = edit_task(&service, &run, &node.id, &node.task, "new task",
            request["draftSequence"].as_i64().unwrap()).unwrap();
        assert_eq!(save(&request).unwrap_err().code, ErrorCode::Conflict);
        let replay = service.runtime.lock().unwrap().store.load(&run).unwrap();
        assert_eq!(replay.mode.compile_view().graph, current.mode.compile_view().graph);

        // Rejection leaves the graph text intact but closes this proposal.
        // Only an editor opened on that rejected state may reopen it.
        request["draftSequence"] = current.approval_sequence().unwrap().into();
        let rejected = dispatch(
            &service,
            "control",
            serde_json::json!({
                "runId": run, "action":"reject", "draftSequence": request["draftSequence"],
            }),
        )
        .unwrap();
        assert_eq!(save(&request).unwrap_err().code, ErrorCode::Conflict);
        assert_eq!(service.runtime.lock().unwrap().state.phase, "rejected");
        request["draftSequence"] =
            rejected["events"].as_array().unwrap().last().unwrap()["sequence"].clone();
        assert_eq!(save(&request).unwrap()["phase"], "awaiting_approval");
    }

    #[test]
    fn a_new_review_cannot_be_decided_with_the_previous_approval_cursor() {
        let (_temp, service, run, first) = private_draft();
        let seen = first.approval_sequence().unwrap();
        let mut runtime = service.runtime.lock().unwrap();
        runtime.approve().unwrap();
        let planning = PlanningSummary {
            planning_id: Uuid::new_v4().to_string(),
            review: Some(crate::model::ReviewDelivery { execution_id: "delivery".into() }),
            ..Default::default()
        };
        runtime.emit(EventKind::PlannerReviewStarted { planning: planning.clone() }).unwrap();
        runtime.emit(EventKind::PlannerReviewFinished { planning, approval_required: true }).unwrap();
        let current = runtime.state.approval_sequence().unwrap();
        drop(runtime);
        let decide = |sequence| dispatch(&service, "control", serde_json::json!({
            "runId": run, "action": "reject", "draftSequence": sequence,
        }));
        assert_eq!(decide(seen).unwrap_err().code, ErrorCode::Conflict);
        assert_eq!(decide(current).unwrap()["phase"], "rejected");
    }

    #[test]
    fn graph_decisions_check_the_displayed_draft_before_approve_or_reject() {
        let (_temp, service, run, first) = private_draft();
        let decide = |action: &str, cursor: i64| {
            let request = serde_json::from_value(serde_json::json!({
                "runId": run, "action": action, "draftSequence": cursor,
            }))
            .unwrap();
            dispatch_control(request, &service)
        };
        let edited = edit_task(&service, &run, "task", "original task", "edited task",
            first.event_cursor()).unwrap();
        let seen = edited.approval_sequence().unwrap();
        let mut runtime = service.runtime.lock().unwrap();
        runtime
            .emit(EventKind::ConversationRenamed {
                title: "renamed".into(),
            })
            .unwrap();
        let last = runtime.state.events.last().unwrap().sequence;
        drop(runtime);
        for action in ["reject", "approve"] {
            for stale in [first.approval_sequence().unwrap(), last, last + 1] {
                let error =
                    decide(action, stale).expect_err("a different draft must not be decided");
                assert_eq!(error.code, ErrorCode::Conflict);
                let state = service.runtime.lock().unwrap().store.load(&run).unwrap();
                assert_eq!(state.phase, "awaiting_approval");
                assert_eq!(state.events.last().unwrap().sequence, last);
            }
        }
        // A rename after the click does not replace the plan.
        assert_eq!(decide("reject", seen).unwrap().phase, "rejected");
        // A concurrent decision closes the proposal just like an edit replaces it.
        for action in ["approve", "reject"] {
            assert_eq!(decide(action, seen).unwrap_err().code, ErrorCode::Conflict);
        }
    }

    #[test]
    fn versioned_controls_must_address_their_own_run_and_action() {
        let (_temp, service, run) = draft();
        service.driving.store(true, Ordering::SeqCst);
        let seen = service
            .runtime
            .lock()
            .unwrap()
            .state
            .approval_sequence()
            .unwrap();
        for body in [
            serde_json::json!({"action":"reject", "draftSequence":seen}),
            serde_json::json!({"action":"approve"}),
            serde_json::json!({"action":"pause"}),
            serde_json::json!({"action":"resume", "runId":run}),
            serde_json::json!({"action":"stop", "directStartIndex":0, "directStartSequence":0}),
            serde_json::json!({"action":"stop", "directStartIndex":0, "runId":run}),
            serde_json::json!({"action":"stop", "directStartSequence":0, "runId":run}),
            serde_json::json!({"action":"approve", "runId":run, "recoverySequence":seen}),
            serde_json::json!({"action":"resume", "runId":run, "draftSequence":seen}),
            serde_json::json!({"action":"stop", "runId":run, "recoverySequence":seen}),
            serde_json::json!({"action":"reject", "runId":run, "draftSequence":seen, "recoverySequence":seen}),
        ] {
            if body["runId"].is_null() {
                let routed = api_service(&service, "control", &body);
                assert_eq!(
                    routed.err().map(|e| e.code),
                    Some(ErrorCode::InvalidRequest)
                );
            }
            let result = dispatch(&service, "control", body.clone());
            assert_eq!(
                result.err().map(|e| e.code),
                Some(ErrorCode::InvalidRequest),
                "{body}"
            );
        }
        assert_eq!(
            service.runtime.lock().unwrap().state.phase,
            "awaiting_approval"
        );
    }

    fn recovery_command(
        service: &Arc<Service>,
        run: &str,
        action: &str,
        seen: i64,
    ) -> ApiResult<Snapshot> {
        let request = serde_json::from_value(serde_json::json!({
            "runId": run, "action": action, "recoverySequence": seen,
            "node": (action == "resume_node").then_some("task"),
        }))
        .unwrap();
        dispatch_control(request, service)
    }

    fn recovery_pair() -> (tempfile::TempDir, Arc<Service>, String) {
        let (temp, service, run) = approved();
        // Keep ownership of dispatch in the test while issuing real commands.
        service.driving.store(true, Ordering::SeqCst);
        let mut runtime = service.runtime.lock().unwrap();
        let mut graph = runtime.state.mode.compile_view().graph.clone();
        graph.nodes.push(Node {
            id: "peer".into(),
            task: "independent work".into(),
            isolated_workspace: Some(false),
        });
        runtime
            .revise_graph(graph, PlanningSummary::default())
            .unwrap();
        drop(runtime);
        (temp, service, run)
    }

    #[test]
    fn graph_recovery_cannot_retry_a_different_failure() {
        let (_temp, service, run) = recovery_pair();
        let mut runtime = service.runtime.lock().unwrap();
        let first = runtime.jobs().unwrap().remove(0);
        assert_eq!(first.execution.node, "task");
        runtime
            .finish(&first.execution, Err("first failure".into()))
            .unwrap();
        let first_seen = runtime.state.events.last().unwrap().sequence;
        runtime.resume_node("task").unwrap();
        let second = runtime.jobs().unwrap().remove(0);
        runtime
            .finish(&second.execution, Err("second failure".into()))
            .unwrap();
        let second_seen = runtime.state.events.last().unwrap().sequence;
        drop(runtime);
        for action in ["resume_node", "resume"] {
            let error = recovery_command(&service, &run, action, first_seen)
                .expect_err("retry belongs to the first failure");
            assert_eq!(error.code, ErrorCode::Conflict);
        }
        let mut runtime = service.runtime.lock().unwrap();
        assert_eq!(runtime.state.events.last().unwrap().sequence, second_seen);
        let peer = runtime.jobs().unwrap().remove(0);
        assert_eq!(peer.execution.node, "peer");
        runtime
            .finish(&peer.execution, Err("peer failed".into()))
            .unwrap();
        drop(runtime);
        // Another branch's failure changes the Run-wide retry, not this node's.
        let error = recovery_command(&service, &run, "resume", second_seen).unwrap_err();
        assert_eq!(error.code, ErrorCode::Conflict);
        // Never silently turn an explicitly addressed recovery into a Run-wide one.
        let latest = service
            .runtime
            .lock()
            .unwrap()
            .state
            .events
            .last()
            .unwrap()
            .sequence;
        let malformed = dispatch(
            &service,
            "control",
            serde_json::json!({
                "action": "resume", "runId": run, "node": "task", "recoverySequence": latest,
            }),
        );
        assert_eq!(
            malformed.err().map(|e| e.code),
            Some(ErrorCode::InvalidRequest)
        );
        let snapshot = recovery_command(&service, &run, "resume_node", second_seen).unwrap();
        assert_eq!(snapshot.nodes["peer"].status, "failed");
    }

    #[test]
    fn graph_resume_cannot_expand_to_other_failures_after_the_interrupted_turn_is_replaced() {
        let (_temp, service, run) = recovery_pair();
        let mut runtime = service.runtime.lock().unwrap();
        let task = runtime.jobs().unwrap().remove(0);
        runtime.request_execution_stop(Some("task")).unwrap();
        runtime
            .finish(&task.execution, Err(ExecutionFailure::new(FailureKind::UserPaused, "paused")))
            .unwrap();
        let peer = runtime.jobs().unwrap().remove(0);
        assert_eq!(peer.execution.node, "peer");
        runtime
            .finish(&peer.execution, Err("provider failure".into()))
            .unwrap();
        assert!(runtime.jobs().unwrap().is_empty());
        assert!(runtime.state.can_resume_interrupted());
        let seen = runtime.state.events.last().unwrap().sequence;

        // Another client finishes the interrupted branch by sending a message,
        // not by issuing a Resume. Both snapshots offer the same Continue button.
        runtime.intervene("task", "finish this instead").unwrap();
        let replacement = runtime.jobs().unwrap().remove(0);
        assert_eq!(replacement.execution.node, "task");
        runtime
            .finish(&replacement.execution, Ok((String::new(), "done".into())))
            .unwrap();
        assert!(runtime.jobs().unwrap().is_empty());
        assert!(runtime.state.can_resume());
        assert!(!runtime.state.can_resume_interrupted());
        let now = runtime.state.events.last().unwrap().sequence;
        drop(runtime);

        let stale = recovery_command(&service, &run, "resume", seen);
        assert_eq!(stale.err().map(|e| e.code), Some(ErrorCode::Conflict));
        let replay = service.runtime.lock().unwrap().store.load(&run).unwrap();
        assert_eq!(replay.nodes["peer"].status, "failed");
        assert_eq!(replay.events.last().unwrap().sequence, now);
        recovery_command(&service, &run, "resume", now).unwrap();
    }

    #[test]
    fn direct_retry_cannot_unpause_a_replacement_message() {
        let (_temp, service, run) = direct();
        service.driving.store(true, Ordering::SeqCst);
        let mut runtime = service.runtime.lock().unwrap();
        let task = runtime.jobs().unwrap().remove(0);
        runtime.pause(true).unwrap();
        runtime.request_execution_stop(None).unwrap();
        runtime
            .finish(&task.execution, Err(ExecutionFailure::new(FailureKind::UserPaused, "paused")))
            .unwrap();
        assert!(runtime.state.can_resume_node("task"));
        let seen = runtime.state.events.last().unwrap().sequence;
        runtime.intervene("task", "new instruction").unwrap();
        assert!(runtime.state.paused_direct_task());
        drop(runtime);

        let stale = recovery_command(&service, &run, "resume_node", seen);
        assert_eq!(stale.err().map(|e| e.code), Some(ErrorCode::Conflict));
        // The message's own resume has different authority from the old retry.
        let resumed = recovery_command(&service, &run, "resume_after_intervention", seen).unwrap();
        assert!(!resumed.paused);
        assert_eq!(resumed.nodes["task"].pending_messages.len(), 1);
    }

    #[test]
    fn graph_recovery_cannot_release_a_newer_pause_after_an_intervention() {
        let (_temp, service, run) = approved();
        service.driving.store(true, Ordering::SeqCst);
        let mut runtime = service.runtime.lock().unwrap();
        let job = runtime.jobs().unwrap().remove(0);
        runtime
            .finish(&job.execution, Err("provider failure".into()))
            .unwrap();
        runtime.pause(true).unwrap();
        let sent = runtime.state.events.last().unwrap().sequence;
        runtime.intervene("task", "keep this instruction").unwrap();
        runtime.pause(true).unwrap();
        let paused = runtime.state.events.last().unwrap().sequence;
        drop(runtime);
        for action in ["resume_after_intervention", "resume"] {
            let error = recovery_command(&service, &run, action, sent)
                .expect_err("a later Pause belongs to the user");
            assert_eq!(error.code, ErrorCode::Conflict);
        }
        let mut runtime = service.runtime.lock().unwrap();
        let saved = runtime.store.load(&run).unwrap();
        assert!(saved.paused);
        assert_eq!(saved.nodes["task"].pending_messages.len(), 1);
        runtime
            .emit(EventKind::ConversationRenamed {
                title: "renamed".into(),
            })
            .unwrap();
        drop(runtime);
        assert!(
            !recovery_command(&service, &run, "resume_after_intervention", paused)
                .unwrap()
                .paused
        );
    }

    #[test]
    fn compile_audit_approve_edits_before_admission() {
        let (_temp, service, run, reviewed) = private_draft();
        // A second client can edit the draft while the browser checks the repository.
        let approve = |snapshot: &Snapshot| {
            let request = serde_json::from_value(serde_json::json!({
                "runId": run, "action": "approve",
                "draftSequence": crate::snapshot_view::snapshot_metadata(snapshot).unwrap()["approvalSequence"],
            }))
            .unwrap();
            dispatch_control(request, &service)
        };
        let mut replacement = reviewed.mode.compile_view().graph.clone();
        replacement.nodes[0].task = "unreviewed task".into();
        replacement.nodes[0].isolated_workspace = Some(false);
        let edited = save_graph(
            None,
            replacement,
            reviewed.mode.compile_view().config.clone().unwrap(),
            Some((run.clone(), reviewed.events.last().unwrap().sequence)),
            &service,
        )
        .unwrap();
        // Park the driver: observe approval without launching a worker.
        service.driving.store(true, Ordering::SeqCst);
        let error = approve(&reviewed).unwrap_err();
        assert_eq!(error.code.status(), 409);
        assert!(!service.runtime.lock().unwrap().state.approved());
        assert!(approve(&edited).unwrap().approved());
    }

    #[test]
    fn compile_audit_branch_switch_before_publication_capture() {
        let (_temp, service, run, reviewed) = private_draft();
        let config = reviewed.mode.compile_view().config.clone().unwrap();
        let repo = PathBuf::from(&config.repository);
        let git = |args: &[&str]| crate::workspace::git(&repo, args).unwrap();
        let old_ref = git(&["symbolic-ref", "HEAD"]);
        let old_oid = git(&["rev-parse", "HEAD"]);
        let publication = {
            let mut rt = service.runtime.lock().unwrap();
            rt.approve().unwrap();
            let job = rt.jobs().unwrap().remove(0);
            assert!(!job.in_source());
            assert_eq!(rt.state.mode.compile_view().source_branch.as_deref(), Some(old_ref.as_str()));
            let root = rt.root.clone();
            let result = crate::runtime::perform(
                &job,
                &root,
                |_| {},
                |head| {
                    rt.emit(EventKind::Prepared {
                        execution_id: job.execution.id.clone(),
                        head,
                    })
                },
            )
            .unwrap();
            assert!(PathBuf::from(&job.execution.worktree)
                .join("task.md")
                .exists());
            rt.finish(&job.execution, Ok(result)).unwrap();
            assert!(rt.jobs().unwrap().is_empty());
            assert_eq!(rt.state.phase, "publishing");
            assert_eq!(repo, PathBuf::from(&rt.state.mode.compile_view().publication.as_ref().unwrap().repository));
            publication_driver::PublicationTask::capture(&rt, &run).unwrap()
        };
        // The receipt is durable. Change only the branch before its worker
        // captures the checkout. There is no explicit Retry or re-approval.
        git(&["checkout", "-q", "-b", "other"]);
        assert_ne!(git(&["symbolic-ref", "HEAD"]), old_ref);
        assert_eq!(git(&["rev-parse", "HEAD"]), old_oid);
        assert!(!repo.join("task.md").exists());
        let publish = |task: publication_driver::PublicationTask| task.publish(&service);
        let retry = |error: String| {
            assert!(error.contains("Source branch changed"), "{error}");
            assert!(!repo.join("task.md").exists());
            let mut rt = service.runtime.lock().unwrap();
            rt.emit(EventKind::PublicationFailed { error }).unwrap();
            rt.state = rt.store.load(&run).unwrap();
            assert_eq!(rt.state.mode.compile_view().source_branch.as_deref(), Some(old_ref.as_str()));
            rt.retry_publication().unwrap();
            publication_driver::PublicationTask::capture(&rt, &run).unwrap()
        };
        // A dispatch refresh must fail before the wrong checkout can
        // advance the shared shadow history, even at the same user commit.
        {
            let binding = service.runtime.lock().unwrap().source_binding();
            let shadow = || crate::workspace::repository_git(&repo, &["rev-parse", "HEAD"]).unwrap();
            let before = shadow();
            fs::write(repo.join("other-only.txt"), "other branch").unwrap();
            let refresh = crate::workspace::collect_run_source(&repo, &[], true, binding.as_ref());
            assert_eq!(shadow(), before, "rejected refresh must not record an input");
            assert!(refresh.is_err_and(|error| error.to_string().contains(&old_ref)));
            fs::remove_file(repo.join("other-only.txt")).unwrap();
        }
        let second = retry(publish(publication).unwrap_err());
        // A Git Run must have an explicit binding, even if its view still exists.
        let binding = {
            let mut rt = service.runtime.lock().unwrap();
            let branch = rt.state.mode.compile_mut().source_branch.take();
            let binding = rt.source_binding().unwrap();
            rt.state.mode.compile_mut().source_branch = branch;
            binding
        };
        assert!(binding.resolve(&repo).unwrap_err().contains("Unsupported source binding"));
        assert!(crate::workspace::collect_run_source(&repo, &[], true, Some(&binding)).is_err());
        let third = retry(publish(second).unwrap_err());
        git(&["checkout", "-q", old_ref.strip_prefix("refs/heads/").unwrap()]);
        publish(third).unwrap();
        assert!(repo.join("task.md").exists());
        assert_eq!(git(&["symbolic-ref", "HEAD"]), old_ref);
        assert_eq!(git(&["rev-parse", "HEAD"]), old_oid);
        assert_eq!(service.runtime.lock().unwrap().state.executions.len(), 1);
    }

    #[test]
    fn deferred_approval_only_starts_the_matching_draft_once() {
        let (_temp, service, run) = draft();
        // Keep the driver parked so we can count wakeups and approvals.
        service.driving.store(true, Ordering::SeqCst);
        let turn = Lifecycle::acquire_revision(&service, &run).unwrap();
        let (old, committed) = {
            let mut runtime = service.runtime.lock().unwrap();
            let old = PendingDraft::capture(&runtime.state).unwrap();
            let mut graph = runtime.state.mode.compile_view().graph.clone();
            graph.nodes[0].task = "new work".into();
            let planning = PlanningSummary {
                planning_id: Uuid::new_v4().to_string(),
                run_id: Some(run.clone()),
                status: Some("success".into()),
                ..Default::default()
            };
            runtime
                .update_draft_graph(graph, planning.planning_id.clone(), planning)
                .unwrap();
            (old, runtime.capture_snapshot())
        };
        let mut enabled = committed.mode.compile_view().config.clone().unwrap();
        enabled.auto_approve = true;
        save_config_projection(enabled, Some(run), &service, false).unwrap();
        assert!(!service.runtime.lock().unwrap().state.approved());
        let approved = turn.finish(Ok(committed)).unwrap();
        assert!(approved.approved());
        assert_eq!(*service.drive_signal.0.lock().unwrap(), 1);
        assert_eq!(
            approved
                .events
                .iter()
                .filter(|event| matches!(event.kind, EventKind::Approved { .. }))
                .count(),
            1
        );
        assert!(old.approve_if_enabled(&service).unwrap().is_none());
    }

    #[test]
    fn an_approval_captured_before_a_manual_edit_cannot_start_the_edited_draft() {
        let (_temp, service, _run) = draft();
        service.driving.store(true, Ordering::SeqCst);
        let stale = {
            let mut runtime = service.runtime.lock().unwrap();
            let stale = PendingDraft::capture(&runtime.state).unwrap();
            let mut config = runtime.state.mode.compile_view().config.clone().unwrap();
            config.auto_approve = true;
            runtime.save_default_config(&config).unwrap();
            runtime
                .update_unstarted_node_task("task", "work", "edited")
                .unwrap();
            stale
        };
        assert!(stale.approve_if_enabled(&service).unwrap().is_none());
        assert_eq!(*service.drive_signal.0.lock().unwrap(), 0);
        let current = PendingDraft::capture(&service.runtime.lock().unwrap().state).unwrap();
        assert!(
            current
                .approve_if_enabled(&service)
                .unwrap()
                .unwrap()
                .approved()
        );
        assert_eq!(*service.drive_signal.0.lock().unwrap(), 1);
    }

    #[test]
    fn planning_storage_failure_before_admission_reports_a_definite_refusal() {
        let temp = tempfile::tempdir().unwrap();
        let repository = crate::fixture::repository(temp.path()).unwrap();
        let root = temp.path().join("runtime");
        let service = service(&root);
        // A file in place of the planning directory reliably fails create_dir_all
        // on every platform, even with elevated permissions.
        let planning = root.join("planning");
        if planning.is_dir() {
            std::fs::remove_dir(&planning).unwrap();
        }
        std::fs::write(planning, "not a directory").unwrap();
        let (error, summary) = fixture_graph("Keep this draft".into(), config(&repository))
            .observe(
                &service,
                PlannerCallbacks {
                    started: &mut |_, _| panic!("should not admit"),
                    route: &mut |_| {},
                    line: &mut |_| {},
                    preview: None,
                },
            )
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::PlanningNotAdmitted);
        assert_eq!(error.code.status(), 500);
        assert!(summary.is_none());
    }

    #[test]
    fn direct_stop_after_commit_keeps_the_undispatched_opening() {
        let temp = tempfile::tempdir().unwrap();
        let repository = crate::fixture::repository(temp.path()).unwrap();
        let service = service(&temp.path().join("runtime"));
        let images = vec![ImageAttachment {
            r#type: "image".into(),
            mime_type: "image/png".into(),
            data: "aGVsbG8=".into(),
            name: None,
            original_path: None,
        }];
        let id = opening(&mut service.runtime.lock().unwrap(), config(&repository),
            "Review the screenshot", Some(images.clone())).unwrap();
        let request = serde_json::from_value(serde_json::json!({
            "action": "stop", "runId": id, "directStartIndex": 0, "directStartSequence": 0,
        })).unwrap();
        let result = dispatch_control(request, &service).unwrap();
        let stale = serde_json::from_value(serde_json::json!({
            "action": "stop", "runId": id, "directStartIndex": 0, "directStartSequence": 0,
        })).unwrap();
        assert!(dispatch_control(stale, &service).is_err());
        assert_eq!(service.runtime.lock().unwrap().state.event_cursor(), result.event_cursor());
        assert_eq!(result.phase, "paused");
        assert!(result.stop_requested && result.can_resume_node("task"));
        assert_eq!(
            result.events.iter().filter(|e| matches!(e.kind, EventKind::StopRequested)).count(),
            1
        );
        assert!(!service.driving.load(Ordering::SeqCst));
        let mut runtime = service.runtime.lock().unwrap();
        assert!(runtime.state.executions.is_empty());
        assert!(runtime.store.load(&result.run_id).unwrap().can_resume_node("task"));
        runtime.resume_node("task").unwrap();
        let mut jobs = runtime.jobs().unwrap();
        assert_eq!(jobs.len(), 1);
        let job = jobs.pop().unwrap();
        assert_eq!(job.task, "Review the screenshot");
        assert_eq!(job.images, Some(images));
        assert!(!runtime.state.stop_requested);
    }

    #[test]
    fn direct_restart_after_admission_fences_old_stop_and_requires_explicit_resume() {
        let (_temp, service, run) = direct();
        let mut runtime = service.runtime.lock().unwrap();
        let original = runtime.state.event_cursor();
        let recovered = runtime.load_run(&run).unwrap();
        assert!(recovered.paused && !recovered.approved());
        assert!(recovered.execution_admitted());
        assert!(recovered.executions.is_empty());
        drop(runtime);
        let stop = serde_json::from_value(serde_json::json!({
            "action": "stop", "runId": run, "directStartIndex": 0, "directStartSequence": original,
        })).unwrap();
        assert_eq!(dispatch_control(stop, &service).unwrap_err().code, ErrorCode::Conflict);
        let mut runtime = service.runtime.lock().unwrap();
        assert!(runtime.approve().is_err());
        assert!(runtime.jobs().unwrap().is_empty());
        let saved = runtime.store.load(&run).unwrap();
        assert!(saved.paused && saved.can_resume_node("task"));
        runtime.resume_node("task").unwrap();
        assert_eq!(runtime.jobs().unwrap().remove(0).task, "work");
    }

    #[test]
    fn direct_image_write_failure_cannot_leave_an_admitted_run() {
        let temp = tempfile::tempdir().unwrap();
        let repository = crate::fixture::repository(temp.path()).unwrap();
        let root = temp.path().join("runtime");
        let service = service(&root);
        let db = rusqlite::Connection::open(root.join("events.sqlite")).unwrap();
        db.execute_batch(
            "CREATE TRIGGER reject_images BEFORE INSERT ON events
             WHEN NEW.kind='direct_opened'
             BEGIN SELECT RAISE(ABORT,'reject opening images'); END;",
        ).unwrap();
        let mut runtime = service.runtime.lock().unwrap();
        let error = opening(&mut runtime, config(&repository), "", Some(vec![ImageAttachment {
            r#type: "image".into(), mime_type: "image/png".into(), data: "aGVsbG8=".into(),
            name: None, original_path: None,
        }])).unwrap_err();
        assert!(error.contains("reject opening images"), "{error}");
        assert!(!runtime.store.contains_run(&runtime.state.run_id).unwrap());
        assert!(runtime.state.events.is_empty() && runtime.state.executions.is_empty());
        assert!(runtime.state.mode.compile_view().graph.nodes.is_empty() && !runtime.state.execution_admitted());
    }

    #[test]
    fn direct_stop_after_finished_does_not_pause_the_completed_turn() {
        let (_temp, service, run) = direct();
        {
            let mut runtime = service.runtime.lock().unwrap();
            let job = runtime.jobs().unwrap().remove(0);
            runtime.finish(&job.execution, Ok((String::new(), "done".into()))).unwrap();
        }
        // A delayed Stop can arrive either side of the driver's Settled event.
        let finished = command(&service, &run, "stop");
        assert!(!finished.paused && !finished.stop_requested);
        let scoped = control(
            "stop".into(), None, None, Some(run.clone()),
            Some(finished.executions.last().unwrap().id.clone()), None, &service,
        ).unwrap();
        assert!(!scoped.paused && !scoped.stop_requested);
        assert!(service.runtime.lock().unwrap().jobs().unwrap().is_empty());
        let settled = command(&service, &run, "stop");
        assert_eq!(settled.phase, "completed");
        assert!(!settled.paused && !settled.stop_requested);
    }

    #[test]
    fn direct_stop_before_dispatch_can_only_claim_the_observed_slot() {
        let (_temp, service, run) = direct();
        let stop = |index: usize, seen: i64| {
            let request = serde_json::from_value(serde_json::json!({
                "action": "stop", "runId": run, "directStartIndex": index, "directStartSequence": seen,
            })).unwrap();
            dispatch_control(request, &service)
        };
        let seen = {
            let mut runtime = service.runtime.lock().unwrap();
            let first = runtime.jobs().unwrap().remove(0);
            runtime.finish_test_turn(&first, "done");
            assert!(runtime.jobs().unwrap().is_empty());
            runtime.intervene("task", "next").unwrap();
            runtime.state.events.last().unwrap().sequence
        };
        assert!(stop(0, 0).is_err(), "the next pending turn must survive");
        let next = service.runtime.lock().unwrap().jobs().unwrap().remove(0).execution;
        assert!(stop(0, 0).is_err(), "late startup stop must not reach the new writer");
        assert!(stop(2, seen).is_err(), "an unqueued slot cannot stop a running writer");
        assert!(stop(3, seen).is_err(), "future slots cannot stop a writer either");
        assert!(!service.runtime.lock().unwrap().state.paused);
        let stopped = stop(1, seen).unwrap();
        assert!(stopped.paused && stopped.execution_stop_requests.contains(&next.id));
    }

    #[test]
    fn direct_stop_cannot_cross_resume_of_an_undispatched_turn() {
        let (_temp, service, run) = direct();
        let stop = |sequence: Option<i64>| {
            let request = serde_json::from_value(serde_json::json!({
                "action": "stop", "runId": run, "directStartIndex": 0, "directStartSequence": sequence,
            })).unwrap();
            dispatch_control(request, &service)
        };
        let opening = {
            let runtime = service.runtime.lock().unwrap();
            runtime.state.events.last().unwrap().sequence
        };
        assert!(stop(Some(opening)).unwrap().can_resume_node("task"));
        let resumed = {
            let mut runtime = service.runtime.lock().unwrap();
            runtime.intervene("task", "additional instruction").unwrap();
            runtime.resume_node("task").unwrap();
            runtime.state.events.last().unwrap().sequence
        };
        assert!(stop(Some(opening)).is_err(), "old click before Started");
        let job = service.runtime.lock().unwrap().jobs().unwrap().remove(0);
        assert!(job.task.contains("additional instruction"));
        assert!(stop(None).is_err(), "an index alone cannot prove a resume");
        assert!(stop(Some(opening)).is_err(), "old click after Started");
        assert!(!service.runtime.lock().unwrap().state.paused);
        let stopped = stop(Some(resumed)).unwrap();
        assert!(stopped.execution_stop_requests.contains(&job.execution.id));
    }

    #[test]
    fn direct_stop_fences_the_worker_without_losing_run_pause() {
        let (_temp, service, run) = direct();
        let (first, current) = {
            let mut runtime = service.runtime.lock().unwrap();
            let first = runtime.jobs().unwrap().remove(0);
            runtime.finish_test_turn(&first, "done");
            assert!(runtime.jobs().unwrap().is_empty());
            runtime.intervene("task", "next").unwrap();
            let current = runtime.jobs().unwrap().remove(0).execution;
            (first.execution.id, current.id)
        };
        let stop = |id: &str| control(
            "stop".into(), None, None, Some(run.clone()), Some(id.into()), None, &service,
        );
        assert!(stop(&first).is_err());
        {
            let runtime = service.runtime.lock().unwrap();
            assert!(!runtime.state.paused && !runtime.state.stop_requested);
            assert!(runtime.state.execution_stop_requests.is_empty());
        }
        let stopped = stop(&current).unwrap();
        assert!(stopped.paused && stopped.stop_requested);
        assert!(stopped.execution_stop_requests.contains(&current));
    }

    #[test]
    fn planner_stop_is_bound_to_the_published_revision() {
        let (_temp, service, run) = draft();
        let cfg = service.runtime.lock().unwrap().state.mode.compile_view().config.clone().unwrap();
        let stop = |attempt: &str| {
            let request = serde_json::from_value(serde_json::json!({
                "action":"stop_planner", "runId":run, "planningId":attempt,
            })).unwrap();
            dispatch_control(request, &service)
        };
        let mut previous = String::new();
        for _ in 0..2 {
            let failure = fixture_graph("revise".into(), cfg.clone())
                .revision(Some(run.clone()))
                .observe(
                    &service,
                    PlannerCallbacks {
                        started: &mut |owner, attempt| {
                            assert_eq!(owner, run);
                            assert_ne!(attempt, previous);
                            assert!(stop(&previous).is_err());
                            check_planning_cancelled(owner).unwrap();
                            stop(attempt).unwrap();
                            assert!(planner_conversation_stopped(owner).unwrap());
                            previous = attempt.to_owned();
                        },
                        route: &mut |_| {},
                        line: &mut |_| {},
                        preview: None,
                    },
                )
                .unwrap_err();
            assert_eq!(failure.1.unwrap().planning_id, previous);
            assert!(stop(&previous).is_err(), "no live owner after release");
        }
    }

    #[test]
    fn revision_and_continuation_announce_their_own_admitted_attempts() {
        let (temp, service, run) = draft();
        let script = temp.path().join("revision.mjs");
        fs::write(&script, r#"
import fs from 'node:fs';
import path from 'node:path';
for await (const chunk of process.stdin) {}
if (process.env.PI_N_CONTINUE_INTERRUPTED !== 'true') {
  const arg = name => process.argv[process.argv.indexOf(name) + 1];
  const id = arg('--session-id');
  const session = path.join(arg('--session-dir'), `test_${id}.jsonl`);
  const header = {type:'session',version:3,piNFormat:1,piNRunId:process.env.PI_N_ACTIVE_RUN_ID,id,cwd:process.cwd()};
  const turn = {type:'message',id:'revision',parentId:null,message:{role:'user',piNTurnId:process.env.PI_N_FIXTURE_TURN_ID,content:'revise'}};
  fs.writeFileSync(session, JSON.stringify(header)+'\n'+JSON.stringify(turn)+'\n');
  process.exit(1);
}
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'Done'}],stopReason:'stop'}}));
"#).unwrap();
        let mut cfg = service.runtime.lock().unwrap().state.mode.compile_view().config.clone().unwrap();
        cfg.pi_command = "node".into();
        cfg.pi_args = vec![script.to_string_lossy().into()];
        cfg.auto_approve = false;

        let mut announced = Vec::new();
        let mut revise = |previous: Option<&str>| {
            fixture_graph("revise".into(), cfg.clone())
                .revision(Some(run.clone()))
                .continuation(previous)
                .observe(
                    &service,
                    PlannerCallbacks {
                        started: &mut |owner, attempt| {
                            assert_eq!(owner, run);
                            announced.push(attempt.to_owned());
                        },
                        route: &mut |_| {},
                        line: &mut |_| {},
                        preview: None,
                    },
                )
        };
        let failed = revise(None).unwrap_err().1.unwrap();
        let resumed = revise(Some(&failed.planning_id)).unwrap();
        let committed = resumed.mode.compile_view().planning_id.clone().unwrap();
        assert_ne!(committed, failed.planning_id);
        assert_eq!(announced, [failed.planning_id, committed]);
    }

    #[test]
    fn stopped_initial_planner_retry_wakes_the_driver_after_auto_approval() {
        let temp = tempfile::tempdir().unwrap();
        let repository = crate::fixture::repository(temp.path()).unwrap();
        let service = service(&temp.path().join("runtime"));
        let script = temp.path().join("planner.mjs");
        fs::write(&script, r#"
import fs from 'node:fs';
for await (const chunk of process.stdin) {}
const path = process.env.PI_N_GRAPH_PATH;
const graph = JSON.parse(fs.readFileSync(path, 'utf8'));
graph.nodes.push({id:'work',task:'Do work'});
fs.writeFileSync(path, JSON.stringify(graph));
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'Ready'}]}}));
"#).unwrap();
        let mut cfg = config(&repository);
        cfg.pi_command = "node".into();
        cfg.pi_args = vec![script.to_string_lossy().into()];
        cfg.auto_approve = true;
        let failed = fixture_graph("Goal".into(), cfg.clone())
            .observe(
                &service,
                PlannerCallbacks {
                    started: &mut |id, _| {
                        command(&service, id, "stop");
                    },
                    route: &mut |_| {},
                    line: &mut |_| {},
                    preview: None,
                },
            )
            .unwrap_err()
            .1
            .unwrap();
        let run = failed.run_id.unwrap();
        assert!(service.runtime.lock().unwrap().state.stop_requested);
        assert!(!service.driving.load(Ordering::SeqCst));

        // Park the driver so its wakeup is observable without starting a worker.
        service.driving.store(true, Ordering::SeqCst);
        let retried = fixture_graph("Try again".into(), cfg)
            .revision(Some(run.clone()))
            .run(&service)
            .unwrap();
        assert_eq!(retried.run_id, run);
        assert!(retried.approved());
        assert_eq!(*service.drive_signal.0.lock().unwrap(), 1);
        assert!(!service.runtime.lock().unwrap().store.load(&run).unwrap().stop_requested);
    }

    #[test]
    fn stopped_draft_requires_explicit_approval_and_then_allows_review() {
        let (_temp, service, run) = draft();
        let before = PendingDraft::capture(&service.runtime.lock().unwrap().state).unwrap();
        let stopped = command(&service, &run, "stop");
        let draft = PendingDraft::capture(&stopped).unwrap();
        // An approval already waiting on the source lock is now stale.
        assert!(before != draft);
        let mut config = stopped.mode.compile_view().config.clone().unwrap();
        config.auto_approve = true;
        service.runtime.lock().unwrap().save_default_config(&config).unwrap();
        assert!(draft.approve_if_enabled(&service).unwrap().is_none());

        service.driving.store(true, Ordering::SeqCst);
        let approved = command(&service, &run, "approve");
        assert!(approved.approved() && !approved.stop_requested);
        let mut runtime = service.runtime.lock().unwrap();
        let job = runtime.jobs().unwrap().remove(0);
        runtime.finish(&job.execution, Ok((String::new(), "done".into()))).unwrap();
        assert!(runtime.jobs().unwrap().is_empty());
        assert!(!runtime.store.load(&run).unwrap().stop_requested);
        assert!(runtime.take_shared_workspace_review().unwrap().is_some());
    }

    #[test]
    fn user_pause_takes_precedence_over_the_revision_drain_pause() {
        let (_temp, service, run) = approved();
        let mut turn = Lifecycle::acquire_revision(&service, &run).unwrap();
        turn.publish_identity(&service.runtime.lock().unwrap().root, &Uuid::new_v4().to_string());
        turn.pause_for_revision(&mut service.runtime.lock().unwrap())
            .unwrap();
        command(&service, &run, "pause");
        let paused = service.runtime.lock().unwrap().capture_snapshot();
        command(&service, &run, "stop_planner");
        let settled = turn.finish(Ok(paused)).unwrap();
        assert!(settled.paused);
        assert_eq!(settled.phase, "paused");
        assert!(!settled.stop_requested);
        assert!(!service.driving.load(Ordering::SeqCst));
        assert!(!service.planning.load(Ordering::SeqCst));
    }

    #[test]
    fn run_stop_cannot_be_downgraded_by_a_conversation_stop() {
        let (_temp, service, run) = approved();
        let turn = Lifecycle::acquire_revision(&service, &run).unwrap();
        turn.publish_identity(&service.runtime.lock().unwrap().root, &Uuid::new_v4().to_string());
        command(&service, &run, "stop");
        command(&service, &run, "stop_planner");
        assert!(turn.check_cancelled().is_err());
        assert!(!planner_conversation_stopped(&run).unwrap());
        let owner = crate::process_control::planning_owner(&run);
        crate::process_control::with_owner(&owner, || {
            assert!(crate::process_control::check_current_owner_stop().is_err());
            assert!(turn.finish(Err(planning_turn::TurnFailure::Rejected("stopped".into()))).is_err());
            crate::process_control::check_current_owner_stop().unwrap();
        });
        let runtime = service.runtime.lock().unwrap();
        assert!(runtime.state.stop_requested && runtime.state.paused);
        assert!(!service.driving.load(Ordering::SeqCst));
    }

    #[test]
    fn unwinding_releases_the_owner_and_a_late_stop_does_not_poison_retry() {
        let (_temp, service, run) = approved();
        let id = Uuid::new_v4().to_string();
        let unwind = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let turn = Lifecycle::acquire_revision(&service, &run).unwrap();
            turn.publish_identity(&service.runtime.lock().unwrap().root, &id);
            command(&service, &run, "stop_planner");
            assert!(turn.check_cancelled().is_err());
            panic!("simulate an interrupted Planner callback");
        }));
        assert!(unwind.is_err());
        assert!(!service.planning.load(Ordering::SeqCst));
        let late = || dispatch(&service, "control", serde_json::json!({
            "action":"stop_planner", "runId":run, "planningId":id,
        }));
        assert_eq!(late().unwrap_err().code, ErrorCode::Conflict);
        let retry = Lifecycle::acquire_revision(&service, &run).unwrap();
        retry.publish_identity(&service.runtime.lock().unwrap().root, &Uuid::new_v4().to_string());
        assert_eq!(late().unwrap_err().code, ErrorCode::Conflict);
        retry.check_cancelled().unwrap();
        crate::process_control::with_owner(&crate::process_control::planning_owner(&run), || {
            crate::process_control::check_current_owner_stop().unwrap();
        });
    }
}

fn attempt(
    root: &std::path::Path,
    run_id: &str,
    legacy: bool,
    revision: bool,
) -> (PathBuf, PlanningSummary) {
    let id = Uuid::new_v4().to_string();
    let directory = root.join("planning").join(&id);
    fs::create_dir_all(&directory).unwrap();
    let mut request = serde_json::json!({
        "formatVersion": 1, "requiresPlanningStarted": !revision,
        "backgroundReview": false, "continuationInitial": false,
        "goal": "Original goal", "config": config(root), "mode": "graph",
        "revisionRunId": if revision { Some(run_id) } else { None },
    });
    if !legacy {
        request["runId"] = serde_json::json!(run_id);
    }
    fs::write(directory.join("request.json"), request.to_string()).unwrap();
    fs::write(
        directory.join("planner-workspace"),
        root.join(".pi-n-workspaces")
            .join(run_id)
            .join(&id)
            .to_string_lossy()
            .as_bytes(),
    )
    .unwrap();
    fs::write(directory.join("route.json"), r#"{"planType":"graph"}"#).unwrap();
    let summary = PlanningSummary {
        planning_id: id,
        status: Some("running".into()),
        created_at: Some(1000),
        repository: Some(root.to_string_lossy().into()),
        run_id: Some(run_id.into()),
        goal: Some("Original goal".into()),
        plan_type: Some("graph".into()),
        ..Default::default()
    };
    if legacy {
        fs::write(
            directory.join("summary.json"),
            serde_json::to_vec(&summary).unwrap(),
        )
        .unwrap();
    } else {
        write_planning_summary(&directory, &summary).unwrap();
    }
    fs::write(directory.join("planner.jsonl"), concat!(
        "{\"type\":\"pi_n_process_started\",\"timestamp\":1000}\n",
        "{\"type\":\"tool_execution_start\",\"toolName\":\"read\",\"piNReceivedAt\":2000}\n",
        "{\"type\":\"message_end\",\"piNReceivedAt\":3000,\"message\":{\"role\":\"assistant\",\"usage\":{\"totalTokens\":100}}}\n",
        "{\"type\":\"message_update\",\"piNReceivedAt\":6000}\n",
    )).unwrap();
    (directory, summary)
}

#[test]
fn restart_recovers_current_planning_and_leaves_legacy_files_untouched() {
    for legacy in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let primary = service(temp.path());
        let id = Uuid::new_v4().to_string();
        let (directory, running) = attempt(temp.path(), &id, legacy, false);
        let before = fs::read(directory.join("summary.json")).unwrap();
        if !legacy {
            let child = service_for_run(&primary, &id, true).unwrap();
            child
                .runtime
                .lock()
                .unwrap()
                .emit(EventKind::PlanningStarted {
                    goal: "Original goal".into(),
                    config: config(temp.path()),
                    planning: running.clone(),
                    plan_type: Some("graph".into()),
                })
                .unwrap();
            invalidate_service_cache(temp.path(), Some(&id));
        }
        recover_plannings(&primary).unwrap();
        if legacy {
            assert!(!primary
                .runtime
                .lock()
                .unwrap()
                .store
                .contains_run(&id)
                .unwrap());
            assert_eq!(fs::read(directory.join("summary.json")).unwrap(), before);
            assert!(get_planning(running.planning_id, &primary).is_err());
            assert!(list_plannings(&primary, None).unwrap().is_empty());
            continue;
        }
        let restored = service_for_run(&primary, &id, false).unwrap();
        let state = snapshot(&restored).unwrap();
        assert_eq!(state.run_id, id);
        assert_eq!(state.phase, "planning_failed");
        assert_eq!(state.plan_type(), Some("graph"));
        assert_eq!(state.original_goal, "Original goal");
        assert!(!state.approved());
        assert!(state.executions.is_empty());
        let summary = state.mode.compile_view().planning.as_ref().unwrap();
        assert_eq!(summary.roles["planner"].tools, 1);
        assert_eq!(summary.roles["planner"].usage.total_tokens, 100);
        assert_eq!(summary.roles["planner"].duration_seconds, 5.0);
        assert!(summary.error.as_ref().unwrap().contains("Backend stopped"));
        assert_eq!(
            get_planning(running.planning_id.clone(), &primary).unwrap(),
            *summary
        );
        let json = dispatch(
            &primary,
            "get_planning_snapshot",
            serde_json::json!({
                "planningId": running.planning_id, "repository": temp.path().to_string_lossy(),
            }),
        )
        .unwrap();
        assert_eq!(json["runId"], id);
        let events = state.events.len();
        // An identical failure needs neither a writer nor a replay or sidecar rewrite.
        fs::create_dir(directory.join("summary.pending")).unwrap();
        let counts = || crate::store::ACCESS_COUNTS.with_borrow(|c| (c.writers, c.replays));
        let before = counts();
        recover_plannings(&primary).unwrap();
        assert_eq!(counts(), before);
        assert_eq!(history(id.clone(), &primary).unwrap().events.len(), events);
        assert!(service_for_run(&primary, &Uuid::new_v4().to_string(), false).is_err());
        invalidate_service_cache(temp.path(), None);
    }
}

fn admit_attempt(primary: &Arc<Service>, root: &std::path::Path, summary: &PlanningSummary) {
    let id = summary.run_id.as_deref().unwrap();
    let child = service_for_run(primary, id, true).unwrap();
    child.runtime.lock().unwrap().emit(EventKind::PlanningStarted {
        goal: "Original goal".into(), config: config(root), planning: summary.clone(),
        plan_type: Some("graph".into()),
    }).unwrap();
    invalidate_service_cache(root, Some(id));
}

#[test]
fn restart_recovers_changed_failure_before_skipping_identical_retries() {
    let temp = tempfile::tempdir().unwrap();
    let primary = service(temp.path());
    let id = Uuid::new_v4().to_string();
    let (directory, mut failure) = attempt(temp.path(), &id, false, false);
    admit_attempt(&primary, temp.path(), &failure);
    failure.status = Some("failed".into());
    failure.error = Some("original failure".into());
    write_planning_summary(&directory, &failure).unwrap();
    recover_plannings(&primary).unwrap();
    let original = history(id.clone(), &primary).unwrap();
    assert_eq!(original.mode.compile_view().planning.as_ref(), Some(&failure));

    failure.error = Some("updated diagnostics".into());
    write_planning_summary(&directory, &failure).unwrap();
    recover_plannings(&primary).unwrap();
    recover_plannings(&primary).unwrap();
    let updated = history(id, &primary).unwrap();
    assert_eq!(updated.mode.compile_view().planning.as_ref(), Some(&failure));
    assert_eq!(updated.events.len(), original.events.len() + 1);
}

#[test]
fn restart_discards_a_foreground_planner_preview_before_serving_the_committed_graph() {
    let temp = tempfile::tempdir().unwrap();
    let primary = service(temp.path());
    let id = Uuid::new_v4().to_string();
    let (_, running) = attempt(temp.path(), &id, false, false);
    let child = service_for_run(&primary, &id, true).unwrap();
    {
        let mut runtime = child.runtime.lock().unwrap();
        runtime
            .emit(EventKind::PlanningStarted {
                goal: "Original goal".into(),
                config: config(temp.path()),
                planning: running.clone(),
                plan_type: Some("graph".into()),
            })
            .unwrap();
        runtime
            .emit(EventKind::PlannerPreviewProgress {
                graph: Graph {
                    nodes: vec![Node {
                        isolated_workspace: None,
                        id: "draft".into(),
                        task: "draft".into(),
                    }],
                    edges: vec![],
                },
            })
            .unwrap();
        let live = snapshot_metadata(&runtime.state).unwrap();
        assert_eq!(live["graph"]["nodes"][0]["id"], "draft");
        assert_eq!(live["phase"], "planning");
    }
    drop(child); // A restart releases the old writer, not just its cache pin.
    invalidate_service_cache(temp.path(), Some(&id));
    recover_plannings(&primary).unwrap();
    let restored = service_for_run(&primary, &id, false).unwrap();
    let state = snapshot(&restored).unwrap();
    // Restarting aborts the turn; a preview that never committed must not be
    // served as the topology of a recording conversation.
    assert_eq!(state.phase, "planning_failed");
    assert!(state.mode.compile_view().preview_graph.is_none());
    assert!(state.mode.compile_view().graph.nodes.is_empty());
    assert!(snapshot_metadata(&state).unwrap()["graph"]["nodes"]
        .as_array()
        .unwrap()
        .is_empty());
}

#[test]
fn failed_planning_survives_cache_eviction_and_keeps_a_stable_id_on_commit() {
    let temp = tempfile::tempdir().unwrap();
    let primary = service(temp.path());
    let id = Uuid::new_v4().to_string();
    let child = service_for_run(&primary, &id, true).unwrap();
    let running = PlanningSummary {
        planning_id: Uuid::new_v4().to_string(),
        status: Some("running".into()),
        ..Default::default()
    };
    {
        let mut runtime = child.runtime.lock().unwrap();
        runtime
            .emit(EventKind::PlanningStarted {
                goal: "Goal".into(),
                config: config(temp.path()),
                planning: running.clone(),
                plan_type: Some("graph".into()),
            })
            .unwrap();
        let mut success = running.clone();
        success.status = Some("success".into());
        runtime
            .create_with_planning(
                "Goal".into(),
                Graph {
                    nodes: vec![Node {
                        isolated_workspace: None,
                        id: "work".into(),
                        task: "Do work".into(),
                    }],
                    edges: vec![],
                },
                config(temp.path()),
                Some(running.planning_id),
                Some(success),
            )
            .unwrap();
        assert_eq!(runtime.state.run_id, id);
        assert!(matches!(
            runtime.state.events[0].kind,
            EventKind::PlanningStarted { .. }
        ));
        assert_eq!(runtime.state.phase, "awaiting_approval");
    }
    invalidate_service_cache(temp.path(), Some(&id));
    drop(child);
    let reloaded = service_for_run(&primary, &id, false).unwrap();
    assert_eq!(snapshot(&reloaded).unwrap().mode.compile_view().graph.nodes.len(), 1);
    invalidate_service_cache(temp.path(), None);
}

#[test]
fn git_planning_failure_diagnostics_survive_restart() {
    let temp = tempfile::tempdir().unwrap();
    let primary = service(temp.path());
    let id = Uuid::new_v4().to_string();
    let (directory, mut planning) = attempt(temp.path(), &id, false, false);
    let error = crate::workspace::git(
        temp.path(),
        &[
            "-c",
            "alias.pi-n-fail=!printf 'warning: line endings\\n' >&2; exit 23",
            "pi-n-fail",
        ],
    )
    .unwrap_err();
    let child = service_for_run(&primary, &id, true).unwrap();
    {
        let mut runtime = child.runtime.lock().unwrap();
        runtime
            .emit(EventKind::PlanningStarted {
                goal: "Original goal".into(),
                config: config(temp.path()),
                planning: planning.clone(),
                plan_type: Some("graph".into()),
            })
            .unwrap();
        planning.status = Some("failed".into());
        planning.error = Some(error.clone());
        write_planning_summary(&directory, &planning).unwrap();
        runtime
            .emit(EventKind::PlanningFailed {
                planning: planning.clone(),
            })
            .unwrap();
    }
    invalidate_service_cache(temp.path(), Some(&id));
    drop(child);
    drop(primary);

    let restarted = service(temp.path());
    recover_plannings(&restarted).unwrap();
    let restored = history(id, &restarted).unwrap();
    assert_eq!(restored.phase, "planning_failed");
    assert!(!restored.approved());
    assert!(restored.executions.is_empty());
    assert_eq!(
        restored.mode.compile_view().planning.as_ref().unwrap().error.as_deref(),
        Some(error.as_str())
    );
    assert_eq!(
        get_planning(planning.planning_id.clone(), &restarted)
            .unwrap()
            .error,
        Some(error.clone())
    );
    let json = dispatch(
        &restarted,
        "get_planning_snapshot",
        serde_json::json!({
            "planningId": planning.planning_id, "repository": temp.path().to_string_lossy(),
        }),
    )
    .unwrap();
    assert_eq!(json["planning"]["error"], error);
    invalidate_service_cache(temp.path(), None);
}

#[test]
fn committed_graph_wins_over_an_interrupted_summary_write() {
    let temp = tempfile::tempdir().unwrap();
    let primary = service(temp.path());
    let id = Uuid::new_v4().to_string();
    let (directory, mut summary) = attempt(temp.path(), &id, false, false);
    summary.status = Some("success".into());
    let child = service_for_run(&primary, &id, true).unwrap();
    child
        .runtime
        .lock()
        .unwrap()
        .create_with_planning(
            "Goal".into(),
            Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "work".into(),
                    task: "Do work".into(),
                }],
                edges: vec![],
            },
            config(temp.path()),
            Some(summary.planning_id.clone()),
            Some(summary.clone()),
        )
        .unwrap();
    let pending = directory.join("summary.pending");
    fs::create_dir(&pending).unwrap();
    recover_plannings(&primary).unwrap(); // failed projection must not fail startup
    assert_eq!(get_planning(summary.planning_id.clone(), &primary).unwrap().status.as_deref(), Some("success"));
    fs::remove_dir(pending).unwrap();
    recover_plannings(&primary).unwrap();
    assert_eq!(
        get_planning(summary.planning_id, &primary)
            .unwrap()
            .status
            .as_deref(),
        Some("success")
    );
    let sidecar: serde_json::Value = serde_json::from_slice(&fs::read(directory.join("summary.json")).unwrap()).unwrap();
    assert_eq!(sidecar["status"], "success");
    assert_eq!(snapshot(&child).unwrap().phase, "awaiting_approval");
    invalidate_service_cache(temp.path(), None);
}

#[test]
fn deleted_and_cleared_planning_runs_are_not_reimported() {
    for clear in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let primary = service(temp.path());
        let id = Uuid::new_v4().to_string();
        let (_, running) = attempt(temp.path(), &id, false, false);
        admit_attempt(&primary, temp.path(), &running);
        recover_plannings(&primary).unwrap();
        assert!(primary
            .runtime
            .lock()
            .unwrap()
            .store
            .contains_run(&id)
            .unwrap());
        {
            let runtime = primary.runtime.lock().unwrap();
            if clear {
                runtime.store.clear().unwrap();
            } else {
                runtime.store.delete_run(&id).unwrap();
            }
        }
        recover_plannings(&primary).unwrap();
        assert!(!primary
            .runtime
            .lock()
            .unwrap()
            .store
            .contains_run(&id)
            .unwrap());
        assert!(service_for_run(&primary, &id, false).is_err());
        invalidate_service_cache(temp.path(), None);
    }
}

#[test]
fn interrupted_revision_does_not_replace_a_compiled_graph() {
    let temp = tempfile::tempdir().unwrap();
    let primary = service(temp.path());
    let id = Uuid::new_v4().to_string();
    let child = service_for_run(&primary, &id, true).unwrap();
    child
        .runtime
        .lock()
        .unwrap()
        .create_with_goal(
            "Existing graph".into(),
            Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "work".into(),
                    task: "Do work".into(),
                }],
                edges: vec![],
            },
            config(temp.path()),
        )
        .unwrap();
    let (directory, running) = attempt(temp.path(), &id, false, true);
    recover_plannings(&primary).unwrap();
    let state = snapshot(&child).unwrap();
    assert_eq!(state.phase, "awaiting_approval");
    assert_eq!(state.original_goal, "Existing graph");
    assert_eq!(
        get_planning(running.planning_id.clone(), &primary)
            .unwrap()
            .status
            .as_deref(),
        Some("failed")
    );
    // The aborted turn stays part of the Run conversation: one history marker,
    // its durable planner.jsonl remains replayable, and recovery is idempotent.
    let recorded_history = history(id.clone(), &primary).unwrap();
    let aborted = recorded_history
        .events
        .iter()
        .filter(|event| {
            matches!(event.kind, EventKind::PlannerTurnAborted { ref planning }
            if planning.planning_id == running.planning_id)
        })
        .count();
    assert_eq!(aborted, 1);
    let page = get_planning_output(
        running.planning_id.clone(),
        "planner".into(),
        0,
        false,
        None,
        None,
        &primary,
    )
    .unwrap();
    assert!(page["totalBytes"].as_u64().unwrap() > 0);
    recover_plannings(&primary).unwrap();
    assert_eq!(
        history(id.clone(), &primary).unwrap().events.len(),
        recorded_history.events.len()
    );
    drop(directory);
    invalidate_service_cache(temp.path(), None);
}

#[cfg(feature = "fixture")]
#[test]
fn run_started_is_published_after_persistence_and_commit_reuses_its_id() {
    let temp = tempfile::tempdir().unwrap();
    let repository = temp.path().join("repository");
    fs::create_dir_all(&repository).unwrap();
    let root = temp.path().join("runtime");
    let primary = service(&root);
    let id = Uuid::new_v4().to_string();
    let child = service_for_run(&primary, &id, true).unwrap();
    let script = temp.path().join("planner.sh");
    fs::write(&script, concat!(
        "printf '%s' '{\"nodes\":[{\"id\":\"work\",\"task\":\"Do work\"}],\"edges\":[]}' > \"$PI_N_GRAPH_PATH\"\n",
        "echo '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"completed\"}],\"stopReason\":\"stop\"}}'\n",
    )).unwrap();
    let mut cfg = config(&repository);
    cfg.auto_approve = false; // This lifecycle test stops at the approval boundary.
    cfg.pi_command = "/bin/sh".into();
    cfg.pi_args = vec![script.to_string_lossy().into()];
    let mut published = None;
    let result = fixture_graph("Goal".into(), cfg)
        .observe(
            &child,
            PlannerCallbacks {
                started: &mut |run_id, _| {
                    published = Some(run_id.to_owned());
                    let saved = history(run_id.to_owned(), &primary).unwrap();
                    assert_eq!(saved.phase, "planning");
                    assert_eq!(saved.original_goal, "Goal");
                    assert!(saved.mode.compile_view().config.is_some());
                },
                route: &mut |_| {},
                line: &mut |_| {},
                preview: None,
            },
        )
        .unwrap();
    assert_eq!(published.as_deref(), Some(id.as_str()));
    assert_eq!(result.run_id, id);
    assert_eq!(result.phase, "awaiting_approval");
    invalidate_service_cache(&root, Some(&id));
    assert_eq!(
        snapshot(&service_for_run(&primary, &id, false).unwrap())
            .unwrap()
            .phase,
        "awaiting_approval"
    );
    invalidate_service_cache(&root, None);
}

#[test]
fn restart_preserves_the_review_failure_context_in_the_durable_summary() {
    let temp = tempfile::tempdir().unwrap();
    let primary = service(temp.path());
    let id = Uuid::new_v4().to_string();
    let (directory, running) = attempt(temp.path(), &id, false, true);
    admit_attempt(&primary, temp.path(), &running);
    let request_path = directory.join("request.json");
    let mut request: serde_json::Value =
        serde_json::from_slice(&fs::read(&request_path).unwrap()).unwrap();
    request["backgroundReview"] = serde_json::json!(true);
    fs::write(&request_path, request.to_string()).unwrap();

    recover_plannings(&primary).unwrap();
    let summary = read_planning_summary(&fs::read(directory.join("summary.json")).unwrap()).unwrap();
    assert_eq!(summary.status.as_deref(), Some("failed"));
    let error = summary.error.as_deref().unwrap();
    assert!(error.contains("post-task Planner review"), "{error}");
    assert!(error.contains("send a follow-up to continue"), "{error}");
    assert!(!error.contains("start a new planning attempt"), "{error}");

    // Unsupported sidecars are left unchanged, including their diagnostic.
    let generic =
        "Backend stopped during planning. Saved output is preserved; start a new planning attempt.";
    let mut stale = summary;
    stale.error = Some(generic.into());
    fs::write(
        directory.join("summary.json"),
        serde_json::to_vec(&stale).unwrap(),
    )
    .unwrap();
    let before = fs::read(directory.join("summary.json")).unwrap();
    recover_plannings(&primary).unwrap();
    assert_eq!(fs::read(directory.join("summary.json")).unwrap(), before);
}
