use super::*;

#[test]
fn fan_in_conflict_invokes_merger_and_preserves_both_parents() {
    for standard_git in [true, false] {
        let (_temp, source, mut runtime) = setup(standard_git, single());
        runtime.approve().unwrap();
        let base = collect_source_snapshot(&source, &runtime.exclusions().unwrap(), true).unwrap();
        for (name, text) in [("left", "left\n"), ("right", "right\n")] {
            let path = source.parent().unwrap().join(format!("{name}-workspace"));
            workspace::prepare(&source, &path, &base, &[]).unwrap();
            fs::write(path.join("tracked.txt"), text).unwrap();
            workspace::snapshot_node_for_run(&path, &source, name, Some(&runtime.state.run_id))
                .unwrap();
        }
        let target = source.parent().unwrap().join("fan-in");
        let mut calls = 0;
        let head = workspace::prepare_with_merger_expected_for_run(
            &source,
            &target,
            &base,
            &["left".into(), "right".into()],
            &base,
            Some(&runtime.state.run_id),
            || {
                calls += 1;
                assert!(workspace::git(&target, &["rev-parse", "MERGE_HEAD"]).is_ok());
                fs::write(target.join("tracked.txt"), "left and right\n").unwrap();
                workspace::git(&target, &["add", "-A"]).unwrap();
                workspace::git(&target, &["commit", "--no-edit"]).unwrap();
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(calls, 1);
        for name in ["left", "right"] {
            workspace::git(
                &target,
                &[
                    "merge-base",
                    "--is-ancestor",
                    &format!("refs/pi-n/parents/{name}"),
                    &head,
                ],
            )
            .unwrap();
        }
        assert_eq!(
            fs::read_to_string(target.join("tracked.txt")).unwrap(),
            "left and right\n"
        );
    }
}

#[test]
fn failed_fan_in_merger_preserves_conflict_for_manual_resolution() {
    let (_temp, source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let base = collect_source_snapshot(&source, &runtime.exclusions().unwrap(), true).unwrap();
    for (name, content) in [("a", "a"), ("b", "b")] {
        let path = source.parent().unwrap().join(format!("workspace-{name}"));
        workspace::prepare(&source, &path, &base, &[]).unwrap();
        fs::write(path.join("tracked.txt"), content).unwrap();
        workspace::snapshot_node_for_run(&path, &source, name, Some(&runtime.state.run_id))
            .unwrap();
    }
    let target = source.parent().unwrap().join("conflicted");
    let error = workspace::prepare_with_merger_expected_for_run(
        &source,
        &target,
        &base,
        &["a".into(), "b".into()],
        &base,
        Some(&runtime.state.run_id),
        || Err("resolver unavailable".into()),
    )
    .unwrap_err();
    assert!(error.starts_with("Workspace composition blocked"));
    assert!(error.contains("resolver unavailable"));
    assert!(workspace::git(&target, &["rev-parse", "MERGE_HEAD"]).is_ok());
    assert!(
        !workspace::git(&target, &["diff", "--name-only", "--diff-filter=U"])
            .unwrap()
            .is_empty()
    );
}

#[test]
fn node_merger_events_do_not_enter_publication_phase() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let mut merger = runtime.jobs().unwrap().remove(0).execution;
    merger.id = Uuid::new_v4().to_string();
    merger.node = "merge:task".into();
    merger.merger_target = Some(crate::model::MergerTarget::Node("task".into()));
    runtime
        .emit(EventKind::MergerStarted {
            execution: merger.clone(),
        })
        .unwrap();
    assert_eq!(runtime.state.phase, "running");
    runtime
        .emit(EventKind::MergerFinished {
            execution_id: merger.id,
            head: runtime.state.mode.compile_view().base.clone(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
    assert_eq!(runtime.state.phase, "running");
    assert_eq!(
        runtime.state.nodes["task"].status, "running",
        "initial composition must not requeue its active node"
    );
    assert!(runtime.state.mode.compile_view().publication.is_none());
}

fn running_repair(runtime: &mut Runtime) -> String {
    let id = Uuid::new_v4().to_string();
    let execution = serde_json::from_value(serde_json::json!({
        "id": id, "node":"merge:task", "mergerTarget": crate::model::MergerTarget::Node("task".into()),"attempt":1,"revision":runtime.state.nodes["task"].revision,
        "sessionId":id,"worktree":"merging","before":"base","status":"running","startedAt":1
    })).unwrap();
    runtime.emit_outputs(vec![
        EventKind::Blocked { node: "task".into(), error: "merge conflict".into() },
        EventKind::MergerStarted { execution },
    ]).unwrap();
    id
}

#[test]
fn stop_after_validation_cannot_release_a_repaired_node_or_overwrite_a_failure() {
    let (_temp, _source, mut runtime) = setup(false, single());
    runtime.approve().unwrap();
    let revision = runtime.state.nodes["task"].revision;
    for inline in [true, false] {
        for failed in [false, true] {
            let id = running_repair(&mut runtime);
            runtime.emit(EventKind::ExecutionStopRequested { execution_ids: vec![id.clone()] }).unwrap();
            let result = if failed {
                Err(ExecutionFailure::new(FailureKind::Authentication, "provider failure"))
            } else {
                Ok("repaired".into())
            };
            if inline {
                let event = crate::graph_merge::merger_terminal(id.clone(), result);
                assert_eq!(runtime.emit_inline_merger(event).is_err(), !failed);
            } else {
                runtime.finish_merger(&id, result).unwrap();
            }
            let state = runtime.store.load(&runtime.state.run_id).unwrap();
            assert_eq!(state.nodes["task"].revision, revision);
            assert_eq!(state.nodes["task"].status, "blocked");
            let EventKind::MergerFailed { error, .. } = &state.events.last().unwrap().kind else {
                panic!("unexpected successful handoff");
            };
            if failed {
                assert_eq!(error.kind(), FailureKind::Authentication);
            } else {
                assert_eq!(error.kind(), FailureKind::UserPaused);
                assert!(!error.user_interrupted());
            }
            let before = runtime.state.event_cursor();
            assert!(runtime.finish_merger(&id, Ok("late".into())).is_err());
            assert_eq!(runtime.state.event_cursor(), before);
        }
    }
}

#[test]
fn inline_terminal_rollback_does_not_release_the_parent_to_continue() {
    let (_temp, _source, mut runtime) = setup(false, single());
    runtime.approve().unwrap();
    let id = running_repair(&mut runtime);
    let revision = runtime.state.nodes["task"].revision;
    let db = rusqlite::Connection::open(runtime.root.join("events.sqlite")).unwrap();
    db.execute_batch("CREATE TRIGGER reject_success BEFORE INSERT ON events WHEN NEW.kind='merger_finished'
        BEGIN SELECT RAISE(ABORT, 'lost merge terminal'); END;").unwrap();
    let event = crate::graph_merge::merger_terminal(id, Ok("repaired".into()));
    let error = runtime.emit_inline_merger(event).unwrap_err();
    assert!(error.contains("lost merge terminal"));
    let state = runtime.store.load(&runtime.state.run_id).unwrap();
    assert_eq!(state.nodes["task"].revision, revision);
    assert_eq!(state.mode.compile_view().mergers.last().unwrap().status, "failed");
    assert!(matches!(&state.events.last().unwrap().kind,
        EventKind::MergerFailed { error, .. } if error.kind() == FailureKind::Persistence));
}

#[test]
fn running_merger_reserves_its_workspace() {
    let (_temp, source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let id = Uuid::new_v4().to_string();
    let path = source.parent().unwrap().join("merge-workspace");
    let merger = Execution {
        merger_target: Some(crate::model::MergerTarget::Node("task".into())),
        id: id.clone(),
        node: "merge:task".into(),
        revision: 1,
        attempt: 1,
        session_id: id.clone(),
        worktree: path.to_string_lossy().into(),
        before: runtime.state.mode.compile_view().base.clone(),
        workspace_lineage: vec![],
        after: None,
        input: None,
        result: None,
        status: "running".into(),
        output: String::new(),
        output_bytes: 0,
        pid: None,
        started_at: now(),
        completed_at: None,
        metrics: None,
    };
    assert!(!runtime.path_is_running(&path));
    runtime
        .emit(EventKind::MergerStarted {
            execution: merger.clone(),
        })
        .unwrap();
    assert!(runtime.path_is_running(&path));
    runtime
        .emit(EventKind::MergerFailed {
            execution_id: id,
            error: "fixture".into(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
    assert!(!runtime.path_is_running(&path));
}

#[test]
fn failed_node_merger_marks_posterior_node_blocked_and_descendants_recover_on_node_start() {
    let graph = Graph {
        nodes: ["left", "right", "join", "after"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: vec![
            Edge {
                from: "left".into(),
                to: "join".into(),
                feedback: false,
            },
            Edge {
                from: "right".into(),
                to: "join".into(),
                feedback: false,
            },
            Edge {
                from: "join".into(),
                to: "after".into(),
                feedback: false,
            },
        ],
    };
    let (_temp, _source, mut runtime) = setup(true, graph);
    runtime.approve().unwrap();
    let jobs = runtime.jobs().unwrap();
    assert_eq!(jobs.len(), 2);
    let left = jobs
        .iter()
        .find(|j| j.execution.node == "left")
        .unwrap()
        .execution
        .clone();
    let right = jobs
        .iter()
        .find(|j| j.execution.node == "right")
        .unwrap()
        .execution
        .clone();
    runtime
        .finish(&left, Ok(("head-left".into(), "ok".into())))
        .unwrap();
    runtime
        .finish(&right, Ok(("head-right".into(), "ok".into())))
        .unwrap();

    // Now start a merger for node "join".
    let merger_id = Uuid::new_v4().to_string();
    let merger = Execution {
        merger_target: Some(crate::model::MergerTarget::Node("join".into())),
        id: merger_id.clone(),
        node: "merge:join".into(),
        revision: 1,
        attempt: 1,
        session_id: merger_id.clone(),
        worktree: "test-tree".into(),
        before: "head-left".into(),
        workspace_lineage: vec![],
        after: None,
        input: None,
        result: None,
        status: "running".into(),
        output: String::new(),
        output_bytes: 0,
        pid: None,
        started_at: now(),
        completed_at: None,
        metrics: None,
    };
    runtime
        .emit(EventKind::MergerStarted {
            execution: merger.clone(),
        })
        .unwrap();

    // Merger fails: its corresponding posterior node "join" must be "blocked", NOT "failed".
    runtime
        .emit(EventKind::MergerFailed {
            execution_id: merger_id.clone(),
            error: "conflict could not be resolved".into(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();

    assert_eq!(runtime.state.nodes["join"].status, "blocked");
    assert_eq!(
        runtime.state.nodes["join"].failure(),
        Some(FailureKind::WorkspaceConflict)
    );
    assert!(runtime.state.nodes["join"]
        .error
        .as_deref()
        .unwrap()
        .contains("Merger failed"));

    // Schedule passes: descendants of "join" ("after") are blocked as well.
    runtime.jobs().unwrap();
    assert_eq!(runtime.state.nodes["after"].status, "blocked");

    // Sending a message to the failed merger starts a new merger execution.
    // Downstream blocked nodes must NOT become "waiting" yet; they remain blocked.
    let merger_retry_id = Uuid::new_v4().to_string();
    let mut retry_merger = merger.clone();
    retry_merger.id = merger_retry_id.clone();
    retry_merger.attempt = 2;
    runtime
        .emit(EventKind::MergerStarted {
            execution: retry_merger.clone(),
        })
        .unwrap();
    runtime
        .emit(EventKind::Steered {
            identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
            execution_id: merger_retry_id.clone(),
            node: "merge:join".into(),
            instruction: "please fix conflict".into(),
            request_id: "merger".into(),
            images: None,
        })
        .unwrap();

    // Nodes still remain blocked while the merger is retrying.
    assert_eq!(runtime.state.nodes["join"].status, "blocked");
    assert_eq!(runtime.state.nodes["after"].status, "blocked");

    // Once the merger finishes and "join" starts running (Started), its descendants return to "waiting".
    runtime
        .emit(EventKind::MergerFinished {
            execution_id: merger_retry_id,
            head: "merged-head".into(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();

    // Emitting Started for "join" resets its blocked descendants to waiting.
    let join_exec = Execution {
        id: Uuid::new_v4().to_string(),
        session_id: Uuid::new_v4().to_string(),
        merger_target: None,
        node: "join".into(),
        ..merger
    };
    runtime
        .emit(EventKind::Started {
            execution: join_exec,
            message_sequences: None,
            fresh_restart: false,
        })
        .unwrap();
    assert_eq!(runtime.state.nodes["after"].status, "waiting");
}
