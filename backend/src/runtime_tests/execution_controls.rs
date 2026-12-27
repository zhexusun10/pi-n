use super::*;

#[test]
fn interrupted_nodes_and_blocked_descendants_resume_from_the_topology_control() {
    let graph = Graph {
        nodes: vec![
            Node {
                isolated_workspace: None,
                id: "first".into(),
                task: "first".into(),
            },
            Node {
                isolated_workspace: None,
                id: "second".into(),
                task: "second".into(),
            },
            Node {
                isolated_workspace: None,
                id: "after".into(),
                task: "after".into(),
            },
        ],
        edges: vec![
            Edge {
                from: "first".into(),
                to: "after".into(),
                feedback: false,
            },
            Edge {
                from: "second".into(),
                to: "after".into(),
                feedback: false,
            },
        ],
    };
    let (_temp, _source, mut runtime) = setup(true, graph);
    runtime.approve().unwrap();
    let mut jobs = runtime.jobs().unwrap();
    assert_eq!(jobs.len(), 2);
    let mut first = jobs.remove(jobs.iter().position(|job| job.execution.node == "first").unwrap());
    let mut second = jobs.remove(0);
    prepare_edit_job(&mut runtime, &mut first);
    prepare_edit_job(&mut runtime, &mut second);
    record_pi_turn(&mut runtime, &first, "partial");
    let interrupted = first.execution;
    runtime
        .finish(
            &interrupted,
            Err(ExecutionFailure::new(
                FailureKind::ProcessInterrupted,
                "Pi exited with exit code: 0xc000013a",
            )),
        )
        .unwrap();
    finish_retained_turn(&mut runtime, &second);
    runtime.jobs().unwrap(); // The failed root blocks its dependent and settles the Run.
    assert_eq!(runtime.state.phase, "needs_attention");
    assert_eq!(runtime.state.nodes["first"].status, "failed");
    assert_eq!(runtime.state.nodes["after"].status, "blocked");
    assert!(runtime.state.can_resume_interrupted());
    assert_eq!(
        crate::snapshot_view::snapshot_metadata(&runtime.state).unwrap()["canResume"],
        true
    );

    runtime.pause(true).unwrap();
    runtime.pause(false).unwrap();
    assert_eq!(runtime.state.phase, "running");
    assert_eq!(runtime.state.nodes["first"].status, "waiting");
    assert_eq!(runtime.state.nodes["after"].status, "waiting");
    assert!(runtime.state.events.iter().any(|event| matches!(
        event.kind,
        EventKind::RecoveryQueued { ref nodes, .. } if nodes.iter().any(|node| node == "first") && nodes.iter().any(|node| node == "after")
    )));

    let resumed = runtime.jobs().unwrap();
    assert_eq!(resumed.len(), 1);
    assert_eq!(resumed[0].execution.node, "first");
    assert!(resumed[0].continuation);
    assert!(resumed[0].task.is_empty());
    assert_eq!(
        resumed[0].resume_execution_id.as_deref(),
        Some(interrupted.id.as_str())
    );
    assert_eq!(resumed[0].execution.session_id, interrupted.session_id);
    assert_ne!(resumed[0].execution.id, interrupted.id);
}

#[test]
fn starting_an_upstream_node_returns_its_blocked_descendants_to_waiting() {
    let graph = Graph {
        nodes: ["first", "after", "last", "second", "other"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: vec![
            Edge {
                from: "first".into(),
                to: "after".into(),
                feedback: false,
            },
            Edge {
                from: "after".into(),
                to: "last".into(),
                feedback: false,
            },
            Edge {
                from: "second".into(),
                to: "other".into(),
                feedback: false,
            },
        ],
    };
    let (_temp, _source, mut runtime) = setup(true, graph);
    runtime.approve().unwrap();
    let jobs = runtime.jobs().unwrap();
    assert_eq!(jobs.len(), 2);
    let first = jobs
        .iter()
        .find(|job| job.execution.node == "first")
        .unwrap()
        .execution
        .clone();
    let second = jobs
        .iter()
        .find(|job| job.execution.node == "second")
        .unwrap()
        .execution
        .clone();
    runtime.finish(&first, Err("boom".into())).unwrap();
    runtime.finish(&second, Err("boom".into())).unwrap();
    runtime.jobs().unwrap(); // Both failed roots block their branches.
    for name in ["after", "last", "other"] {
        assert_eq!(runtime.state.nodes[name].status, "blocked");
        assert!(runtime.state.nodes[name].error.is_some());
    }

    // Retrying one root clears only its own blocked dependency branch, and the
    // scheduler waits for the new result instead of the failed one.
    runtime.intervene("first", "retry the first root").unwrap();
    let retried = runtime.jobs().unwrap().remove(0);
    assert_eq!(retried.execution.node, "first");
    for name in ["after", "last"] {
        assert_eq!(runtime.state.nodes[name].status, "waiting");
        assert!(runtime.state.nodes[name].error.is_none());
    }
    assert_eq!(runtime.state.nodes["other"].status, "blocked");
    assert!(runtime.state.nodes["other"].error.is_some());
}

#[test]
fn manual_node_pause_is_replayable_and_does_not_disguise_an_unrelated_failure() {
    let graph = Graph {
        nodes: ["left", "right"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: vec![],
    };
    let (_temp, _source, mut runtime) = setup(true, graph);
    runtime.approve().unwrap();
    let jobs = runtime.jobs().unwrap();
    let left = &jobs
        .iter()
        .find(|job| job.execution.node == "left")
        .unwrap()
        .execution;
    let right = &jobs
        .iter()
        .find(|job| job.execution.node == "right")
        .unwrap()
        .execution;
    runtime
        .emit_outputs(vec![EventKind::Output {
            execution_id: left.id.clone(),
            text: "{\"type\":\"pi_n_process_started\",\"pid\":1234}\n".into(),
        }])
        .unwrap();
    let stopped = runtime.request_execution_stop(Some("left")).unwrap();
    assert_eq!(stopped.len(), 1);
    assert!(
        !runtime.state.paused,
        "node stop must not pause unrelated branches"
    );
    assert!(
        runtime.pause(false).is_err(),
        "do not resume before the writer drains"
    );
    runtime
        .finish(left, Err(ExecutionFailure::new(FailureKind::UserPaused, "Pi exited with exit code: 1")))
        .unwrap();
    runtime
        .finish(right, Err("Pi exited with exit code: 1".into()))
        .unwrap();
    runtime.jobs().unwrap();
    assert!(runtime.state.can_resume());
    let replay = runtime.store.load(&runtime.state.run_id).unwrap();
    for state in [&runtime.state, &replay] {
        let view = crate::snapshot_view::snapshot_metadata(state).unwrap();
        assert_eq!(view["nodes"]["left"]["status"], "paused");
        assert_eq!(view["nodes"]["right"]["status"], "failed");
        assert_eq!(view["executions"][0]["status"], "paused");
        assert_eq!(view["executions"][1]["status"], "failed");
        assert!(!view["nodes"]["left"]["error"]
            .as_str()
            .unwrap()
            .contains("exit code"));
        assert_eq!(view["canResume"], true);
    }
    let mut checkpoint: Snapshot =
        serde_json::from_value(crate::snapshot_view::checkpoint_projection(&runtime.state))
            .unwrap();
    assert_eq!(checkpoint.execution_stop_requests, vec![left.id.clone()]);
    assert!(checkpoint.stop_boundary("left", &left.id).is_err());
    // Just as in Store::load, restore the business prefix before projecting
    // the terminal cause. Never infer a pause from the request list alone.
    checkpoint.events.clone_from(&replay.events);
    checkpoint.rebuild_planning_turns();
    assert!(checkpoint.stop_boundary("left", &left.id).unwrap().is_some());
    assert_eq!(
        crate::snapshot_view::snapshot_metadata(&checkpoint).unwrap()["executions"][0]["status"],
        "paused"
    );
    // Give both attempts their persisted conversations before continuing them.
    for execution in [left, right] {
        let directory = runtime.root.join("sessions").join(&execution.id);
        fs::create_dir_all(&directory).unwrap();
        fs::write(
            directory.join(format!("test_{}.jsonl", execution.session_id)),
            "{}\n",
        )
        .unwrap();
    }
    runtime.pause(false).unwrap();
    let resumed = runtime.jobs().unwrap();
    assert_eq!(
        resumed.len(),
        1,
        "Continue first resumes only interrupted work"
    );
    let continued_left = &resumed[0];
    assert_eq!(continued_left.execution.node, "left");
    assert!(continued_left.continuation);
    assert_eq!(continued_left.execution.session_id, left.session_id);
    assert_eq!(continued_left.execution.worktree, left.worktree);
    assert_eq!(
        continued_left.resume_execution_id.as_deref(),
        Some(left.id.as_str())
    );
    assert_eq!(runtime.state.nodes["right"].status, "failed");
    runtime
        .finish(
            &continued_left.execution,
            Ok((runtime.state.base.clone(), "resumed".into())),
        )
        .unwrap();
    runtime.jobs().unwrap();
    assert!(
        runtime.state.can_resume(),
        "the unrelated failure still offers Continue"
    );
    runtime.pause(false).unwrap();
    let retry = runtime.jobs().unwrap();
    assert_eq!(retry.len(), 1);
    assert_eq!(retry[0].execution.node, "right");
    assert!(retry[0].continuation);
}

#[test]
fn running_output_exposes_live_session_metrics_before_completion() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let job = runtime.jobs().unwrap().remove(0);
    let execution_id = job.execution.id.clone();
    let session_id = job.execution.session_id.clone();
    runtime.emit_outputs(vec![
        EventKind::Output {
            execution_id: execution_id.clone(),
            text: "{\"type\":\"message_start\",\"message\":{\"role\":\"assistant\",\"provider\":\"p\",\"model\":\"m\"}}\n".into(),
        },
        EventKind::Output {
            execution_id: execution_id.clone(),
            text: "{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"usage\":{\"input\":100,\"cacheRead\":900,\"output\":10,\"totalTokens\":1010}}}\n".into(),
        },
    ]).unwrap();

    let execution = runtime
        .state
        .executions
        .iter()
        .find(|item| item.id == execution_id)
        .unwrap();
    assert_eq!(execution.status, "running");
    let metrics = execution
        .metrics
        .as_ref()
        .expect("live metrics appear before Finished");
    assert_eq!(metrics.model.as_deref(), Some("p/m"));
    assert_eq!(metrics.usage.input, 100);
    assert_eq!(metrics.usage.consumed_tokens, 110);
    assert_eq!(metrics.context_tokens, 1_010);

    let run = runtime
        .state
        .run_metrics
        .as_ref()
        .expect("Run totals refresh with live output");
    assert_eq!(run.session_usage[&session_id].input, 100);
    assert_eq!(run.session_usage[&session_id].consumed_tokens, 110);
    assert_eq!(run.session_context[&session_id].tokens, 1_010);
}

#[test]
fn explicit_pause_wins_a_completion_race_without_publishing_a_result() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let job = runtime.jobs().unwrap().remove(0);
    runtime.pause(true).unwrap();
    runtime.request_execution_stop(None).unwrap();
    runtime
        .finish(
            &job.execution,
            Ok((runtime.state.base.clone(), "racing success".into())),
        )
        .unwrap();
    assert_eq!(runtime.state.phase, "paused");
    assert!(runtime.state.nodes["task"].head.is_none());
    assert!(runtime.state.executions[0].after.is_none());
    assert!(runtime.state.publication.is_none());
    assert_eq!(
        crate::snapshot_view::snapshot_metadata(&runtime.state).unwrap()["nodes"]["task"]["status"],
        "paused"
    );
    runtime.pause(false).unwrap();
    assert_eq!(runtime.jobs().unwrap().len(), 1);
}

#[test]
fn scheduling_only_pause_does_not_reclassify_provider_failure() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let job = runtime.jobs().unwrap().remove(0);
    runtime.pause(true).unwrap(); // Planner's temporary drain is not a user stop.
    runtime
        .finish(&job.execution, Err("Pi exited with exit code: 1".into()))
        .unwrap();
    let view = crate::snapshot_view::snapshot_metadata(&runtime.state).unwrap();
    assert_eq!(view["nodes"]["task"]["status"], "failed");
    assert_eq!(view["executions"][0]["status"], "failed");
    assert!(
        runtime.state.can_resume(),
        "a failed attempt can still be explicitly retried"
    );
    runtime.resume_scheduling().unwrap();
    assert_eq!(
        runtime.state.nodes["task"].status, "failed",
        "internal unpause does not retry it"
    );
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(
        runtime.store.load(&runtime.state.run_id).unwrap().nodes["task"].status,
        "failed"
    );
}

#[test]
fn only_an_explicit_stop_hides_pis_forced_exit_code() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.set_route("serial").unwrap();
    runtime.approve().unwrap();
    let job = runtime.jobs().unwrap().remove(0);
    runtime.pause(true).unwrap();
    runtime.emit(EventKind::StopRequested).unwrap();
    runtime
        .finish(&job.execution, Err("Pi exited with exit code: 1: ".into()))
        .unwrap();
    assert!(!runtime.state.nodes["task"]
        .error
        .as_deref()
        .unwrap()
        .contains("exit code"));
    runtime.pause(false).unwrap();
    assert!(!runtime.state.stop_requested);
}
