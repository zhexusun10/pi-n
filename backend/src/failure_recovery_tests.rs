use super::*;

// These tests prepare workspaces directly, so perform the worker's lazy source
// collection before inspecting a dispatched Job's preparation base.
fn prepared_jobs(runtime: &mut Runtime) -> Vec<Job> {
    let mut jobs = runtime.jobs().unwrap();
    for job in &mut jobs {
        assert_admitted_source(runtime, job);
    }
    jobs
}

fn record_session(runtime: &Runtime, execution: &Execution) {
    let directory = runtime.root.join("sessions").join(&execution.id);
    fs::create_dir_all(&directory).unwrap();
    fs::write(directory.join(format!("test_{}.jsonl", execution.session_id)),
        format!("{}\n{}\n", serde_json::json!({"type": "session", "version":3, "piNFormat":1, "piNRunId":runtime.state.run_id, "id": execution.session_id, "cwd": execution.worktree}),
            serde_json::json!({"type": "message", "id": "opening", "parentId": null,
                "message": {"role": "user", "content": "retained session context", "piNTurnId": runtime.state.turn_input(&execution.id).unwrap().turn_id}}))).unwrap();
}

#[test]
fn user_pause_resume_keeps_attempt_number_across_restarts() {
    for route in ["graph", "serial"] {
        for has_session in [false, true] {
            for run_wide in [false, true] {
                let (_temp, _source, mut runtime) = setup_admitted(route, single());
                let first = runtime.jobs().unwrap().remove(0);
                if has_session {
                    record_session(&runtime, &first.execution);
                }
                let mut current = first.execution.clone();
                for cycle in 0..2 {
                    if run_wide {
                        runtime.pause(true).unwrap();
                    }
                    runtime
                        .request_execution_stop(if run_wide { None } else { Some("task") })
                        .unwrap();
                    runtime
                        .finish(&current, Err(ExecutionFailure::new(FailureKind::UserPaused, "Pi exited with exit code: 1")))
                        .unwrap();
                    let root = runtime.root.clone();
                    drop(runtime);
                    runtime = Runtime::open(&root).unwrap();
                    runtime.recover_on_startup().unwrap();
                    if run_wide {
                        runtime.pause(false).unwrap();
                    } else {
                        runtime.resume_node("task").unwrap();
                    }
                    let next = runtime.jobs().unwrap().remove(0);
                    assert_eq!(next.execution.attempt, 1, "pause is not a new attempt");
                    assert_ne!(
                        next.execution.id, current.id,
                        "retain separate execution evidence"
                    );
                    assert_eq!(next.execution.session_id, first.execution.session_id);
                    assert_eq!(next.execution.worktree, first.execution.worktree);
                    assert_eq!(next.is_continuation(), has_session);
                    assert_eq!(next.recovers_initial(), !has_session);
                    assert_eq!(next.task.is_empty(), has_session);
                    let replay = runtime.store.load(&runtime.state.run_id).unwrap();
                    let mut checkpoint: Snapshot = serde_json::from_value(
                        crate::snapshot_view::checkpoint_projection(&replay),
                    )
                    .unwrap();
                    // The checkpoint omits the business prefix. A bare Stop
                    // request cannot prove which failure ended this attempt.
                    assert!(checkpoint.stop_boundary("task", &current.id).is_err());
                    checkpoint.events.clone_from(&replay.events);
                    checkpoint.rebuild_planning_turns();
                    for state in [&runtime.state, &replay, &checkpoint] {
                        assert_eq!(state.executions.len(), cycle + 2);
                        assert!(state
                            .executions
                            .iter()
                            .all(|execution| execution.attempt == 1));
                        assert_eq!(state.executions[cycle].status, "failed");
                        let view = crate::snapshot_view::snapshot_metadata(state).unwrap();
                        assert_eq!(view["executions"][cycle]["status"], "paused");
                        assert_eq!(view["executions"][cycle + 1]["attempt"], 1);
                        assert_eq!(view["executions"][cycle + 1]["status"], "running");
                    }
                    current = next.execution;
                }
            }
        }
    }
}

#[test]
fn user_pause_resume_does_not_inflate_later_retries_or_followups() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let first = runtime.jobs().unwrap().remove(0);
    record_session(&runtime, &first.execution);
    runtime
        .finish(&first.execution, Err("Provider failure".into()))
        .unwrap();
    runtime.resume_node("task").unwrap();
    let retry = runtime.jobs().unwrap().remove(0);
    assert_eq!(
        retry.execution.attempt, 2,
        "a genuine failure retry advances the attempt"
    );

    runtime.request_execution_stop(Some("task")).unwrap();
    runtime
        .finish(&retry.execution, Err(ExecutionFailure::new(FailureKind::UserPaused, "stopped")))
        .unwrap();
    runtime.resume_node("task").unwrap();
    let resumed = runtime.jobs().unwrap().remove(0);
    assert_eq!(
        resumed.execution.attempt, 2,
        "a paused retry keeps its number"
    );

    runtime
        .finish(&resumed.execution, Err("Another provider failure".into()))
        .unwrap();
    runtime.resume_node("task").unwrap();
    let next_retry = runtime.jobs().unwrap().remove(0);
    assert_eq!(
        next_retry.execution.attempt, 3,
        "count attempts, not dispatches"
    );

    runtime.request_execution_stop(Some("task")).unwrap();
    runtime
        .finish(&next_retry.execution, Err(ExecutionFailure::new(FailureKind::UserPaused, "stopped")))
        .unwrap();
    runtime
        .intervene("task", "Use a different approach")
        .unwrap();
    let followup = runtime.jobs().unwrap().remove(0);
    assert_eq!(
        followup.execution.attempt, 4,
        "a new user turn is not a pause continuation"
    );
    assert_eq!(followup.task, "Use a different approach");
    assert!(!followup.is_continuation());
}

#[test]
fn targeted_continue_retries_only_the_selected_failure_even_with_another_writer() {
    let graph = Graph {
        nodes: ["first", "other", "live", "child"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: vec![Edge {
            from: "first".into(),
            to: "child".into(),
            feedback: false,
        }],
    };
    let (_temp, source, mut runtime) = setup(true, graph);
    runtime.state.mode.compile_mut().config.as_mut().unwrap().max_parallel = 3;
    runtime.approve().unwrap();
    let jobs = prepared_jobs(&mut runtime);
    assert_eq!(jobs.len(), 3);
    let first = &jobs
        .iter()
        .find(|job| job.execution.node == "first")
        .unwrap()
        .execution;
    let other = &jobs
        .iter()
        .find(|job| job.execution.node == "other")
        .unwrap()
        .execution;
    for execution in [first, other] {
        workspace::prepare(
            &source,
            Path::new(&execution.worktree),
            &execution.before,
            &[],
        )
        .unwrap();
        runtime
            .emit(EventKind::Prepared {
                execution_id: execution.id.clone(),
                head: execution.before.clone(),
            })
            .unwrap();
        record_session(&runtime, execution);
        runtime
            .finish(execution, Err("provider failure".into()))
            .unwrap();
    }
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.nodes["child"].status, "blocked");
    assert!(
        !runtime.state.can_resume_node("child"),
        "an upstream dependency block is not its own failure"
    );
    assert!(
        !runtime.state.can_resume(),
        "run-wide retry waits for the live writer"
    );
    assert!(runtime.state.can_resume_node("first"));
    let metadata = crate::snapshot_view::snapshot_metadata(&runtime.state).unwrap();
    assert_eq!(metadata["nodes"]["first"]["canResume"], true);
    assert_eq!(metadata["nodes"]["live"]["canResume"], false);
    runtime.resume_node("first").unwrap();
    assert_eq!(runtime.state.nodes["other"].status, "failed");
    assert_eq!(runtime.state.nodes["child"].status, "waiting");
    assert_eq!(runtime.state.nodes["live"].status, "running");
    let replay = runtime.store.load(&runtime.state.run_id).unwrap();
    assert!(replay.nodes["first"].turn.continuation());
    assert_eq!(replay.nodes["other"].status, "failed");
    let retry = runtime.jobs().unwrap();
    assert_eq!(retry.len(), 1);
    assert_eq!(retry[0].execution.node, "first");
    assert!(retry[0].is_continuation());
    assert!(retry[0].task.is_empty(), "retry must not add a user prompt");
    assert_eq!(retry[0].execution.session_id, first.session_id);
    assert_eq!(retry[0].execution.worktree, first.worktree);
    assert!(
        runtime.resume_node("first").is_err(),
        "an active retry cannot be started twice"
    );
}

fn direct_run(images: Option<Vec<ImageAttachment>>) -> (TempDir, Runtime) {
    let (temp, _, mut runtime, config) = runtime_project(false);
    runtime.open_direct_fixture(OPENING_TEXT.into(), config, images).unwrap();
    (temp, runtime)
}

fn restart_direct(runtime: Runtime) -> Runtime {
    let root = runtime.root.clone();
    let run = runtime.state.run_id.clone();
    let cursor = runtime.state.event_cursor();
    let phase = runtime.state.phase;
    let attempts = runtime.state.executions.len();
    drop(runtime);

    // Opening the selected Run or a scoped view is a read, even with an
    // orphaned writer or a dispatchable first turn. Only startup owns recovery.
    let mut primary = Runtime::open(&root).unwrap();
    for view in [&primary, &primary.open_run(&run).unwrap()] {
        assert_eq!(view.state.phase, phase);
        assert_eq!(view.state.event_cursor(), cursor);
        assert_eq!(view.state.executions.len(), attempts);
        assert_eq!(view.store.load(&run).unwrap().event_cursor(), cursor);
        assert_eq!(view.store.selected_run().unwrap().as_deref(), Some(run.as_str()));
    }
    primary.recover_on_startup().unwrap();
    assert_eq!(primary.state.executions.len(), attempts, "recovery cannot dispatch");
    let recovered = primary.state.event_cursor();
    primary.recover_on_startup().unwrap();
    assert_eq!(primary.state.event_cursor(), recovered, "recovery must be idempotent");
    primary
}

#[test]
fn direct_recovery_preview_cannot_take_over_a_newer_writer() {
    let (_temp, mut owner) = direct_run(None);
    let run = owner.state.run_id.clone();
    let cursor = owner.state.event_cursor();
    let mut reader = owner.open_run(&run).unwrap();
    let (view, hint) = reader.recovery_preview().unwrap().unwrap();
    let hint = hint.unwrap();
    assert!(view.paused && view.can_resume_node("task"));
    assert_eq!(view.event_cursor(), cursor);
    assert_eq!(hint.recovery_sequence, cursor);
    assert_eq!(hint.action, crate::model::DirectRecoveryAction::Resume);
    assert_eq!(reader.state.phase, "running");
    assert!(reader.state.executions.is_empty());
    assert_eq!(reader.store.load(&run).unwrap().event_cursor(), cursor);

    let job = owner.jobs().unwrap().remove(0);
    assert!(reader.recover_on_startup().is_err());
    let saved = owner.store.load(&run).unwrap();
    assert_eq!(saved.event_cursor(), owner.state.event_cursor());
    assert_eq!(saved.executions.len(), 1);
    assert_eq!(saved.executions[0].id, job.execution.id);
    assert_eq!(saved.executions[0].status, "running");
    assert!(!saved.paused && !saved.stop_requested);
}

#[test]
fn direct_restart_before_dispatch_can_continue_the_saved_turn_once() {
    for followup in [false, true] {
        let (_temp, mut runtime) = direct_run(None);
        let previous = followup.then(|| {
            let first = runtime.jobs().unwrap().remove(0).execution;
            record_session(&runtime, &first);
            runtime
                .finish(&first, Ok((String::new(), "done".into())))
                .unwrap();
            assert!(runtime.jobs().unwrap().is_empty());
            runtime.intervene("task", "saved question").unwrap();
            first
        });
        assert!(!runtime.state.can_resume_node("task"));
        let mut runtime = restart_direct(runtime);
        let view = crate::snapshot_view::snapshot_metadata(&runtime.state).unwrap();
        assert_eq!(view["phase"], "paused");
        assert_eq!(view["canResume"], true);
        assert_eq!(view["nodes"]["task"]["canResume"], true);
        assert!(runtime.jobs().unwrap().is_empty(), "opening must not dispatch");
        runtime.resume_node("task").unwrap();
        assert!(runtime.resume_node("task").is_err());
        let mut jobs = runtime.jobs().unwrap();
        assert_eq!(jobs.len(), 1);
        let job = jobs.pop().unwrap();
        if let Some(first) = previous {
            assert_eq!(job.task, "saved question");
            assert_eq!(job.execution.session_id, first.session_id);
        } else {
            assert_eq!(job.task, OPENING_TEXT);
        }
        assert!(runtime.state.nodes["task"].pending_messages.is_empty());
        assert!(runtime.jobs().unwrap().is_empty());
    }
}

#[test]
fn direct_restart_after_prepared_only_reissues_an_unstarted_opening() {
    for model_activity in [false, true] {
        let images = vec![ImageAttachment {
            r#type: "image".into(),
            mime_type: "image/png".into(),
            data: "aGVsbG8=".into(),
            name: None,
            original_path: None,
        }];
        let (_temp, mut runtime) = direct_run(Some(images.clone()));
        let first = runtime.jobs().unwrap().remove(0).execution;
        runtime
            .emit(EventKind::Prepared {
                execution_id: first.id.clone(),
                head: String::new(),
            })
            .unwrap();
        let mut text = "{\"type\":\"pi_n_process_started\",\"pid\":4321}\n".to_string();
        if model_activity {
            text.push_str("{\"type\":\"tool_execution_start\",\"toolName\":\"bash\"}\n");
        }
        runtime
            .emit_outputs(vec![EventKind::Output {
                execution_id: first.id.clone(),
                text,
            }])
            .unwrap();
        let mut runtime = restart_direct(runtime);
        runtime.resume_node("task").unwrap();
        if model_activity {
            assert!(runtime.jobs().err().unwrap().contains("Pi writer"));
            assert_eq!(runtime.state.executions.len(), 1);
            continue;
        }
        let retry = runtime.jobs().unwrap().remove(0);
        assert!(retry.recovers_initial() && !retry.is_continuation());
        assert_eq!(retry.execution.session_id, first.session_id);
        assert_eq!(retry.task, OPENING_TEXT);
        assert_eq!(retry.images, Some(images));
    }
}

#[test]
fn direct_restart_after_finished_settles_without_another_execution() {
    for shutdown in [false, true] {
        let (_temp, mut runtime) = direct_run(None);
        let first = runtime.jobs().unwrap().remove(0).execution;
        runtime
            .finish(&first, Ok((String::new(), "done".into())))
            .unwrap();
        // The driver normally records Settled on its next scheduling pass.
        assert_eq!(runtime.state.phase, "running");
        if shutdown {
            runtime.interrupt_scheduling().unwrap();
        }
        let mut runtime = restart_direct(runtime);
        assert_eq!(runtime.state.phase, "completed");
        assert!(!runtime.state.paused);
        assert!(!runtime.state.can_resume_node("task"));
        assert!(runtime.jobs().unwrap().is_empty());
        assert_eq!(runtime.state.executions.len(), 1);
        let replay = runtime.store.load(&runtime.state.run_id).unwrap();
        assert_eq!(replay.phase, "completed");
        assert_eq!(
            replay.events.iter().filter(|e| matches!(e.kind, EventKind::Settled)).count(),
            1
        );
    }
}

#[test]
fn targeted_continue_can_unpause_a_single_serial_node_without_adding_a_message() {
    let (_temp, _source, mut runtime) = setup_direct(true);
    let failed = runtime.jobs().unwrap().remove(0);
    record_session(&runtime, &failed.execution);
    runtime
        .finish(&failed.execution, Err("provider failure".into()))
        .unwrap();
    runtime.pause(true).unwrap();
    assert!(runtime.state.can_resume_node("task"));
    runtime.resume_node("task").unwrap();
    assert!(!runtime.state.paused);
    let retry = runtime.jobs().unwrap().remove(0);
    assert!(retry.is_continuation());
    assert!(retry.task.is_empty());
    assert_eq!(retry.execution.session_id, failed.execution.session_id);
}

#[test]
fn targeted_continue_does_not_bypass_a_global_graph_pause() {
    let graph = Graph {
        nodes: ["first", "other"]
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
    let first = &jobs
        .iter()
        .find(|job| job.execution.node == "first")
        .unwrap()
        .execution;
    runtime.finish(first, Err("failure".into())).unwrap();
    runtime.pause(true).unwrap();
    let count = runtime.state.events.len();
    assert!(!runtime.state.can_resume_node("first"));
    assert!(runtime.resume_node("first").is_err());
    assert_eq!(runtime.state.events.len(), count);
    assert!(runtime.state.paused);
    assert_eq!(runtime.state.nodes["first"].status, "failed");
}

#[test]
fn unknown_failure_continue_replays_and_retains_session_and_partial_work() {
    for route in ["graph", "serial"] {
        let (_temp, source, mut runtime) = setup_admitted(route, single());
        let failed = prepared_jobs(&mut runtime).remove(0);
        if route == "graph" {
            workspace::prepare(
                &source,
                Path::new(&failed.execution.worktree),
                &failed.execution.before,
                &[],
            )
            .unwrap();
            runtime
                .emit(EventKind::Prepared {
                    execution_id: failed.execution.id.clone(),
                    head: failed.execution.before.clone(),
                })
                .unwrap();
        }
        record_session(&runtime, &failed.execution);
        let partial = Path::new(&failed.execution.worktree).join("unfinished.txt");
        fs::write(&partial, "do not discard").unwrap();
        runtime
            .finish(
                &failed.execution,
                Err("Unrecognized frobnicator error #843".into()),
            )
            .unwrap();
        runtime.jobs().unwrap();
        assert!(!runtime.state.can_resume_interrupted());
        assert!(runtime.state.can_resume());
        let metadata = crate::snapshot_view::snapshot_metadata(&runtime.state).unwrap();
        assert_eq!(metadata["canResume"], true);
        assert_eq!(metadata["nodes"]["task"]["status"], "failed");
        assert_eq!(metadata["executions"][0]["status"], "failed");

        let root = runtime.root.clone();
        drop(runtime);
        let mut runtime = Runtime::open(&root).unwrap();
        runtime.recover_on_startup().unwrap();
        assert!(
            runtime.state.can_resume(),
            "the error remains retryable after restart"
        );
        runtime.pause(false).unwrap();
        let replay = runtime.store.load(&runtime.state.run_id).unwrap();
        assert!(
            replay.nodes["task"].turn.continuation(),
            "the recovery decision replays without error classification"
        );
        assert_eq!(replay.executions[0].status, "failed");
        drop(runtime);
        let mut runtime = Runtime::open(&root).unwrap();
        runtime.recover_on_startup().unwrap();
        assert!(
            runtime.state.paused,
            "restart never dispatches a queued retry automatically"
        );
        assert!(runtime.state.nodes["task"].turn.continuation());
        runtime.pause(false).unwrap();
        let retry = runtime.jobs().unwrap().remove(0);
        assert!(retry.is_continuation());
        assert!(!retry.recovers_initial());
        assert!(retry.task.is_empty(), "do not invent or resend a user turn");
        assert_eq!(retry.execution.session_id, failed.execution.session_id);
        assert_eq!(retry.execution.worktree, failed.execution.worktree);
        assert_eq!(
            retry.session_origin(),
            Some(failed.execution.id.as_str())
        );
        assert_ne!(retry.execution.id, failed.execution.id);
        if route == "graph" {
            assert!(retry.retained_workspace().is_some());
        }
        assert_eq!(fs::read_to_string(partial).unwrap(), "do not discard");
        assert_eq!(runtime.state.executions[0].status, "failed");
        assert!(
            !runtime.state.can_resume(),
            "an active retry is not offered again"
        );
        runtime
            .finish(
                &retry.execution,
                Ok((runtime.state.mode.compile_view().base.clone(), "recovered".into())),
            )
            .unwrap();
        assert_eq!(runtime.state.nodes["task"].status, "completed");
    }
}

#[test]
fn unknown_failure_unblocks_dependents_without_disturbing_completed_work() {
    let graph = Graph {
        nodes: ["first", "after", "other"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: vec![Edge {
            from: "first".into(),
            to: "after".into(),
            feedback: false,
        }],
    };
    let (_temp, _source, mut runtime) = setup(true, graph);
    runtime.approve().unwrap();
    let jobs = runtime.jobs().unwrap();
    let first = &jobs
        .iter()
        .find(|job| job.execution.node == "first")
        .unwrap()
        .execution;
    let other = &jobs
        .iter()
        .find(|job| job.execution.node == "other")
        .unwrap()
        .execution;
    record_session(&runtime, first);
    runtime
        .finish(first, Err("unrecognized failure".into()))
        .unwrap();
    assert!(
        !runtime.state.can_resume(),
        "do not offer recovery while another writer runs"
    );
    runtime
        .finish(other, Ok((runtime.state.mode.compile_view().base.clone(), "done".into())))
        .unwrap();
    runtime.jobs().unwrap();
    assert_eq!(runtime.state.nodes["after"].status, "blocked");
    assert!(runtime.state.can_resume());
    runtime.pause(false).unwrap();
    assert_eq!(runtime.state.nodes["after"].status, "waiting");
    assert_eq!(runtime.state.nodes["other"].status, "completed");
    let retry = runtime.jobs().unwrap();
    assert_eq!(retry.len(), 1);
    assert_eq!(retry[0].execution.node, "first");
    assert!(retry[0].is_continuation());
    runtime
        .finish(
            &retry[0].execution,
            Ok((runtime.state.mode.compile_view().base.clone(), "recovered".into())),
        )
        .unwrap();
    let after = runtime.jobs().unwrap();
    assert_eq!(after.len(), 1);
    assert_eq!(after[0].execution.node, "after");
    assert!(
        !after[0].is_continuation(),
        "unstarted dependents get their own task"
    );
    assert_eq!(runtime.state.nodes["other"].status, "completed");
}

#[test]
fn unknown_startup_failure_without_a_session_restarts_the_initial_task() {
    for route in ["graph", "serial"] {
        let (_temp, source, mut runtime) = setup_admitted(route, single());
        let failed = prepared_jobs(&mut runtime).remove(0);
        if route == "graph" {
            workspace::prepare(
                &source,
                Path::new(&failed.execution.worktree),
                &failed.execution.before,
                &[],
            )
            .unwrap();
            runtime
                .emit(EventKind::Prepared {
                    execution_id: failed.execution.id.clone(),
                    head: failed.execution.before.clone(),
                })
                .unwrap();
        }
        let partial = Path::new(&failed.execution.worktree).join("unfinished.txt");
        fs::write(&partial, "preserve").unwrap();
        runtime
            .finish(&failed.execution, Err("unknown startup failure".into()))
            .unwrap();
        runtime.jobs().unwrap();
        assert!(runtime.state.can_resume());
        runtime.pause(false).unwrap();
        let retry = runtime.jobs().unwrap().remove(0);
        assert!(retry.recovers_initial());
        assert!(!retry.is_continuation());
        assert_eq!(retry.task, "self-contained task");
        assert_eq!(retry.execution.session_id, failed.execution.session_id);
        assert_eq!(retry.execution.worktree, failed.execution.worktree);
        assert_eq!(
            retry.session_origin(),
            Some(failed.execution.id.as_str())
        );
        if route == "graph" {
            assert!(retry.retained_workspace().is_some());
        }
        assert_eq!(fs::read_to_string(partial).unwrap(), "preserve");
    }
}

#[test]
fn missing_session_after_a_completed_turn_is_not_silently_restarted() {
    let (_temp, _source, mut runtime) = setup_direct(true);
    let first = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(&first.execution, Ok((String::new(), "done".into())))
        .unwrap();
    record_session(&runtime, &first.execution);
    runtime.intervene("task", "follow up").unwrap();
    let failed = runtime.jobs().unwrap().remove(0);
    fs::remove_dir_all(runtime.node_session_directory(&failed.execution).unwrap()).unwrap();
    runtime
        .finish(&failed.execution, Err("unknown follow-up failure".into()))
        .unwrap();
    runtime.jobs().unwrap();
    assert!(runtime.state.can_resume());
    runtime.pause(false).unwrap();
    let count = runtime.state.executions.len();
    assert!(runtime.jobs().err().unwrap().contains("Pi writer"));
    assert_eq!(runtime.state.executions.len(), count, "a lost writer must not claim another attempt");
}

fn check_unstarted_private_followup(fork_created: bool) {
    let (_temp, source, mut runtime, _) = publish_single_node();
    let original = runtime.state.latest_attempt("task").unwrap();
    let original_id = original.id.clone();
    record_session(&runtime, original);
    runtime.cleanup_worktrees().unwrap();
    runtime.intervene("task", "the original follow-up").unwrap();
    let failed = runtime.jobs().unwrap().remove(0);
    assert!(!failed.in_source());
    let first_anchor = failed.fork_source().unwrap();
    let root = runtime.root.clone();
    if fork_created {
        crate::session_branch::fork_session(
            &root.join("sessions").join(&first_anchor.id),
            &first_anchor.session_id,
            Path::new(&first_anchor.worktree),
            &root.join("sessions").join(&failed.execution.id),
            &failed.execution.session_id,
            Path::new(&failed.execution.worktree),
        )
        .unwrap();
    }
    // Fail before Pi received the follow-up, with or without a prepared fork.
    runtime
        .finish(&failed.execution, Err("unknown startup failure".into()))
        .unwrap();
    runtime.jobs().unwrap();
    drop(runtime);
    let mut runtime = Runtime::open(&root).unwrap();
    runtime.recover_on_startup().unwrap();
    runtime.pause(false).unwrap();
    if !fork_created {
        // Losing both the uncreated fork and its only anchor must not
        // manufacture a Continue without a writer or retire this claim.
        let file = root.join("sessions").join(&first_anchor.id)
            .join(format!("test_{}.jsonl", first_anchor.session_id));
        let parked = file.with_extension("parked");
        fs::rename(&file, &parked).unwrap();
        let count = runtime.state.executions.len();
        assert!(runtime.jobs().is_err());
        assert_eq!(runtime.state.executions.len(), count);
        fs::rename(&parked, &file).unwrap();
    }
    let retry = runtime.jobs().unwrap().remove(0);
    assert!(!retry.in_source());
    assert!(!retry.recovers_initial());
    assert!(!retry.is_continuation());
    assert_eq!(retry.turn_id(), failed.turn_id());
    assert_eq!(retry.task, "the original follow-up");
    assert_eq!(retry.execution.worktree, failed.execution.worktree);
    assert_ne!(Path::new(&retry.execution.worktree), source.as_path());
    let fork = if fork_created {
        assert!(retry.fork_source().is_none());
        assert_eq!(
            retry.session_origin(),
            Some(failed.execution.id.as_str())
        );
        root.join("sessions")
            .join(&failed.execution.id)
            .join(format!("pi_n_{}.jsonl", failed.execution.session_id))
    } else {
        let anchor = retry.fork_source().unwrap();
        assert_eq!(anchor.id, original_id);
        crate::session_branch::fork_session(
            &root.join("sessions").join(&anchor.id),
            &anchor.session_id,
            Path::new(&anchor.worktree),
            &root.join("sessions").join(&retry.execution.id),
            &retry.execution.session_id,
            Path::new(&retry.execution.worktree),
        )
        .unwrap();
        root.join("sessions")
            .join(&retry.execution.id)
            .join(format!("pi_n_{}.jsonl", retry.execution.session_id))
    };
    assert!(fs::read_to_string(fork)
        .unwrap()
        .contains("retained session context"));
}

#[test]
fn unstarted_private_followup_preserves_session_and_instruction() {
    for fork_created in [false, true] {
        check_unstarted_private_followup(fork_created);
    }
}

#[test]
fn unstarted_followup_in_an_existing_session_replays_only_its_original_instruction() {
    for route in ["graph", "serial"] {
        let (_temp, source, mut runtime) = setup_admitted(route, single());
        let first = prepared_jobs(&mut runtime).remove(0);
        if route == "graph" {
            workspace::prepare(
                &source,
                Path::new(&first.execution.worktree),
                &first.execution.before,
                &[],
            )
            .unwrap();
        }
        record_session(&runtime, &first.execution);
        runtime
            .finish(
                &first.execution,
                Ok((runtime.state.mode.compile_view().base.clone(), "done".into())),
            )
            .unwrap();
        runtime.intervene("task", "the original follow-up").unwrap();
        let failed = runtime.jobs().unwrap().remove(0);
        assert_eq!(failed.execution.session_id, first.execution.session_id);
        runtime
            .finish(&failed.execution, Err("failed before launch".into()))
            .unwrap();
        runtime.jobs().unwrap();
        let root = runtime.root.clone();
        drop(runtime);
        let mut runtime = Runtime::open(&root).unwrap();
        runtime.recover_on_startup().unwrap();
        runtime.pause(false).unwrap();
        let retry = runtime.jobs().unwrap().remove(0);
        assert!(!retry.recovers_initial());
        assert!(!retry.is_continuation());
        assert_eq!(retry.task, "the original follow-up");
        assert_eq!(retry.execution.session_id, first.execution.session_id);
        assert_eq!(
            retry.session_origin(),
            Some(first.execution.id.as_str())
        );
    }
}

#[test]
fn missing_feedback_fork_uses_the_target_session_and_original_instruction() {
    let graph = Graph {
        nodes: ["owner", "review"]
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
    let owner = &jobs
        .iter()
        .find(|job| job.execution.node == "owner")
        .unwrap()
        .execution;
    let review = &jobs
        .iter()
        .find(|job| job.execution.node == "review")
        .unwrap()
        .execution;
    fs::create_dir_all(&owner.worktree).unwrap();
    fs::create_dir_all(&review.worktree).unwrap();
    record_session(&runtime, owner);
    runtime
        .finish(owner, Ok((runtime.state.mode.compile_view().base.clone(), "owner done".into())))
        .unwrap();
    runtime
        .finish(
            review,
            Ok((runtime.state.mode.compile_view().base.clone(), "review done".into())),
        )
        .unwrap();
    // A reclaimed checkout cannot resume the old writer in place.
    fs::remove_dir_all(&owner.worktree).unwrap();
    runtime
        .emit(EventKind::Invalidated {
            identity: None,
            replaces_sequence: None,
            prepared_session: None,
            nodes: vec!["owner".into()],
            target: "owner".into(),
            instruction: "apply the review".into(),
            literal_slash: false,
            human: false,
            request_id: None,
            images: None,
            workspace: Some(FeedbackWorkspace {
                source_execution_id: review.id.clone(),
                target_execution_id: owner.id.clone(),
                worktree: review.worktree.clone(),
                head: runtime.state.mode.compile_view().base.clone(),
                additional_sources: vec![],
                instruction_lengths: vec![],
            }),
            source_direct: false,
        })
        .unwrap();
    let failed = runtime.jobs().unwrap().remove(0);
    assert!(failed.fork_source().is_some());
    runtime
        .finish(&failed.execution, Err("unknown startup failure".into()))
        .unwrap();
    runtime.jobs().unwrap();
    let root = runtime.root.clone();
    drop(runtime);
    let mut runtime = Runtime::open(&root).unwrap();
    runtime.recover_on_startup().unwrap();
    runtime.pause(false).unwrap();
    let retry = runtime.jobs().unwrap().remove(0);
    assert!(!retry.recovers_initial());
    assert!(!retry.is_continuation());
    assert_eq!(retry.task, "apply the review");
    assert!(
        retry.feedback_workspace.is_none(),
        "current batches retain their own workspace"
    );
    assert_eq!(retry.execution.worktree, failed.execution.worktree);
    let anchor = retry.fork_source().unwrap();
    assert_eq!(anchor.id, owner.id);
    crate::session_branch::fork_session(
        &root.join("sessions").join(&anchor.id),
        &anchor.session_id,
        Path::new(&anchor.worktree),
        &root.join("sessions").join(&retry.execution.id),
        &retry.execution.session_id,
        Path::new(&retry.execution.worktree),
    )
    .unwrap();
    let fork = root
        .join("sessions")
        .join(&retry.execution.id)
        .join(format!("pi_n_{}.jsonl", retry.execution.session_id));
    assert!(fs::read_to_string(fork)
        .unwrap()
        .contains("retained session context"));
}

#[test]
fn missing_session_after_observed_activity_never_restarts_the_original_task() {
    for route in ["graph", "serial"] {
        let (_temp, _source, mut runtime) = setup_admitted(route, single());
        let mut failed = prepared_jobs(&mut runtime).remove(0);
        prepare_edit_job(&mut runtime, &mut failed);
        runtime.emit_outputs(vec![EventKind::Output {
            execution_id: failed.execution.id.clone(),
            text: "{\"type\":\"pi_n_process_started\",\"pid\":1234}\n{\"type\":\"tool_execution_start\",\"toolName\":\"bash\"}\n".into(),
        }]).unwrap();
        runtime
            .finish(&failed.execution, Err("unrecognized failure".into()))
            .unwrap();
        runtime.jobs().unwrap();
        let root = runtime.root.clone();
        drop(runtime);
        let mut runtime = Runtime::open(&root).unwrap();
        runtime.recover_on_startup().unwrap();
        assert_eq!(runtime.state.executions[0].pid, Some(1234));
        assert!(runtime.state.can_resume());
        runtime.pause(false).unwrap();
        let count = runtime.state.executions.len();
        for _ in 0..2 {
            assert!(runtime.jobs().err().unwrap().contains("Pi writer"));
            assert_eq!(runtime.state.executions.len(), count);
            assert_eq!(runtime.state.executions.last().unwrap().id, failed.execution.id);
        }
    }
}

#[cfg(not(feature = "fixture"))]
#[test]
fn production_continue_fails_closed_when_an_active_session_is_missing() {
    let (_temp, _source, mut runtime) = setup_direct(true);
    let failed = runtime.jobs().unwrap().remove(0);
    runtime.emit_outputs(vec![EventKind::Output {
        execution_id: failed.execution.id.clone(),
        text: "{\"type\":\"pi_n_process_started\",\"pid\":1234}\n{\"type\":\"tool_execution_start\",\"toolName\":\"bash\"}\n".into(),
    }]).unwrap();
    runtime
        .finish(&failed.execution, Err("unrecognized failure".into()))
        .unwrap();
    runtime.jobs().unwrap();
    runtime.pause(false).unwrap();
    assert!(runtime.jobs().err().unwrap().contains("Pi writer"));
    // A writer can also disappear after admission. The engine must retain
    // its own launch-time check even when called without the scheduler.
    let error = crate::engine::execute(
        &failed.run_id,
        &failed.config,
        &failed.execution,
        crate::engine::ExecutionInput::Continue,
        failed.feedback_source,
        crate::engine::AgentKind::Serial,
        Some(&failed.execution.id),
        false,
        None,
        &runtime.root,
        |_| {},
    )
    .unwrap_err();
    assert_eq!(error.kind(), FailureKind::SessionStart);
    assert!(error.as_str().contains("Cannot resume node session"), "{error}");
}

#[test]
fn pause_before_session_persisted_recovers_initial_task_despite_startup_output() {
    let routes: &[&str] = if cfg!(feature = "fixture") {
        &["graph", "serial"]
    } else {
        &["serial"]
    };
    for &route in routes {
        for run_wide in [false, true] {
            let (_temp, _source, mut runtime) = setup_admitted(route, single());
            let first = runtime.jobs().unwrap().remove(0);
            runtime
                .emit_outputs(vec![EventKind::Output {
                    execution_id: first.execution.id.clone(),
                    text: concat!(
                        "{\"type\":\"pi_n_process_started\",\"pid\":4321}\n",
                        "[stderr] Warning: No project session found with id 'x'; creating a new session with that id.\n",
                        "{\"type\":\"pi_n_process_exited\",\"code\":null}\n"
                    )
                    .into(),
                }])
                .unwrap();
            if run_wide {
                runtime.pause(true).unwrap();
            }
            runtime
                .request_execution_stop(if run_wide { None } else { Some("task") })
                .unwrap();
            runtime
                .finish(&first.execution, Err(ExecutionFailure::new(FailureKind::ProcessInterrupted, "Execution stopped by user")))
                .unwrap();
            let root = runtime.root.clone();
            drop(runtime);
            runtime = Runtime::open(&root).unwrap();
            runtime.recover_on_startup().unwrap();
            assert_eq!(runtime.state.executions[0].pid, Some(4321));
            assert!(runtime.state.executions[0].output_bytes > 0);
            if run_wide {
                runtime.pause(false).unwrap();
            } else {
                runtime.resume_node("task").unwrap();
            }
            let next = runtime.jobs().unwrap().remove(0);
            assert!(
                next.recovers_initial(),
                "{route} (run_wide={run_wide}): startup-only output without a session file must recover the initial task"
            );
            assert!(!next.is_continuation());
            assert_eq!(next.task, "self-contained task");
            assert_eq!(next.execution.attempt, 1);
            assert_eq!(next.execution.session_id, first.execution.session_id);
        }
    }
}

#[cfg(feature = "fixture")]
#[test]
fn unmanaged_composition_failure_can_retry_without_forking_a_missing_session() {
    let graph = Graph {
        nodes: ["first", "after", "other"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: vec![Edge {
            from: "first".into(),
            to: "after".into(),
            feedback: false,
        }],
    };
    let (temp, source, mut runtime) = setup(true, graph);
    runtime.approve().unwrap();
    let jobs = prepared_jobs(&mut runtime);
    let first = &jobs
        .iter()
        .find(|job| job.execution.node == "first")
        .unwrap()
        .execution;
    let other = &jobs
        .iter()
        .find(|job| job.execution.node == "other")
        .unwrap()
        .execution;
    workspace::prepare(&source, Path::new(&other.worktree), &other.before, &[]).unwrap();
    runtime
        .finish(other, Ok((runtime.state.mode.compile_view().base.clone(), "done".into())))
        .unwrap();
    runtime
        .finish(
            first,
            Err(ExecutionFailure::new(FailureKind::WorkspaceConflict, "Workspace composition failed: opaque underlying error")),
        )
        .unwrap();
    runtime.jobs().unwrap();
    assert_eq!(runtime.state.nodes["first"].status, "blocked");
    assert_eq!(runtime.state.nodes["after"].status, "blocked");
    assert_eq!(runtime.state.preparation_failed_nodes(), vec!["first"]);
    assert!(runtime.state.can_resume());
    let root = runtime.root.clone();
    drop(runtime);
    let mut runtime = Runtime::open(&root).unwrap();
    runtime.recover_on_startup().unwrap();
    assert!(runtime.state.can_resume());
    runtime.pause(false).unwrap();
    assert_eq!(runtime.state.nodes["after"].status, "waiting");
    let mut retry = runtime.jobs().unwrap().remove(0);
    assert_eq!(retry.execution.node, "first");
    assert!(retry.recovers_initial());
    assert!(
        retry.fork_source().is_none(),
        "a missing session cannot be forked"
    );
    assert_eq!(
        retry.session_origin(),
        Some(first.id.as_str())
    );
    assert_eq!(retry.execution.session_id, first.session_id);
    assert_eq!(
        retry.execution.worktree, first.worktree,
        "the current batch retains the failed attempt's directory"
    );
    let script = temp.path().join("recover.mjs");
    fs::write(&script, "for await (const chunk of process.stdin) {}\nconsole.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'Recovered'}]}}));\n").unwrap();
    retry.config.pi_command = crate::native::trusted_node()
        .unwrap()
        .to_string_lossy()
        .into();
    retry.config.pi_args = vec![script.to_string_lossy().into()];
    let result = perform(
        &retry,
        &root,
        |_| {},
        |head| {
            runtime.emit(EventKind::Prepared {
                execution_id: retry.execution.id.clone(),
                head,
            })
        },
    );
    runtime.finish(&retry.execution, result.clone()).unwrap();
    result.expect("initial recovery should dispatch without a nonexistent session fork");
    assert_eq!(runtime.state.nodes["first"].status, "completed");
    assert_eq!(runtime.jobs().unwrap()[0].execution.node, "after");
}

#[test]
fn typed_worker_failure_survives_finish_replay_and_replaced_block() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let job = runtime.jobs().unwrap().remove(0);
    let failure = ExecutionFailure::new(FailureKind::WorkspaceConflict, "unauthorized");
    runtime.finish(&job.execution, Err(failure)).unwrap();
    let replay = runtime.store.load(&runtime.state.run_id).unwrap();
    for state in [&runtime.state, &replay] {
        assert_eq!(state.nodes["task"].failure(), Some(FailureKind::WorkspaceConflict));
        assert!(state.node_has_own_blocked_failure("task"));
        assert!(state.can_resume_node("task"));
    }

    // The active block may have a different translation from the Failed event.
    // A newer, unrelated block with identical text must revoke that ownership.
    let mut projected = replay;
    let block = projected.events.iter_mut().rev().find_map(|event| match &mut event.kind {
        EventKind::Blocked { error, .. } => Some(error),
        _ => None,
    }).unwrap();
    *block = ExecutionFailure::new(FailureKind::WorkspaceConflict, "工作区冲突");
    projected.nodes.get_mut("task").unwrap().error = Some("工作区冲突".into());
    assert!(projected.node_has_own_blocked_failure("task"));
    let sequence = projected.events.last().unwrap().sequence + 1;
    apply(&mut projected, &Event {
        sequence,
        timestamp: now(),
        kind: EventKind::Blocked {
            node: "task".into(),
            error: ExecutionFailure::new(FailureKind::WorkspaceConflict, "工作区冲突"),
        },
    });
    assert!(!projected.node_has_own_blocked_failure("task"));
    assert!(!projected.can_resume_node("task"));
}

#[test]
fn untyped_diagnostic_does_not_block_or_authorize_session_recovery() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let mut job = runtime.jobs().unwrap().remove(0);
    prepare_edit_job(&mut runtime, &mut job);
    runtime
        .finish(&job.execution, Err("Cannot open node session: Workspace composition blocked".into()))
        .unwrap();
    let replay = runtime.store.load(&runtime.state.run_id).unwrap();
    assert_eq!(replay.nodes["task"].failure(), Some(FailureKind::Unknown));
    assert_eq!(replay.nodes["task"].status, "failed");
    assert!(!replay.execution_is_preparation_only(&replay.executions[0]));
}

#[test]
fn upstream_block_does_not_turn_an_old_descendant_failure_into_a_recovery_root() {
    let graph = Graph {
        nodes: ["first", "after"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: vec![Edge {
            from: "first".into(),
            to: "after".into(),
            feedback: false,
        }],
    };
    let (_temp, _source, mut runtime) = setup(true, graph);
    runtime.approve().unwrap();
    let mut first = runtime.jobs().unwrap().remove(0);
    prepare_edit_job(&mut runtime, &mut first);
    finish_retained_turn(&mut runtime, &first);
    let after = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(&after.execution, Err("old descendant failure".into()))
        .unwrap();
    runtime.intervene("first", "recompute first").unwrap();
    let mut again = runtime.jobs().unwrap().remove(0);
    prepare_edit_job(&mut runtime, &mut again);
    runtime
        .finish(&again.execution, Err("new upstream failure".into()))
        .unwrap();
    runtime
        .emit(EventKind::Blocked {
            node: "after".into(),
            error: ExecutionFailure::upstream_blocked(),
        })
        .unwrap();
    runtime.jobs().unwrap();
    assert_eq!(runtime.state.nodes["after"].status, "blocked");
    assert!(
        runtime.state.preparation_failed_nodes().is_empty(),
        "the block belongs to the upstream failure"
    );
    runtime.pause(false).unwrap();
    assert_eq!(runtime.state.nodes["after"].status, "waiting");
    assert!(
        !runtime.state.nodes["after"].turn.continuation(),
        "the descendant must recompute, not resume its old failure"
    );
}

fn check_implicit_unpause_after_intervention(error: &str) {
    let graph = Graph {
        nodes: ["interrupted", "unknown"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        ..Graph::default()
    };
    let (_temp, _source, mut runtime) = setup(true, graph);
    runtime.approve().unwrap();
    let jobs = runtime.jobs().unwrap();
    let interrupted = &jobs
        .iter()
        .find(|job| job.execution.node == "interrupted")
        .unwrap()
        .execution;
    let unknown = &jobs
        .iter()
        .find(|job| job.execution.node == "unknown")
        .unwrap()
        .execution;
    record_session(&runtime, interrupted);
    record_session(&runtime, unknown);
    runtime.pause(true).unwrap();
    runtime
        .finish(
            interrupted,
            Err(ExecutionFailure::new(FailureKind::HostInterrupted, "Application stopped during this execution")),
        )
        .unwrap();
    runtime.finish(unknown, Err(error.into())).unwrap();
    runtime.resume_after_intervention().unwrap();
    assert_eq!(runtime.state.nodes["unknown"].status, "failed");
    assert_eq!(
        runtime.store.load(&runtime.state.run_id).unwrap().nodes["unknown"].status,
        "failed"
    );
    let retry = runtime.jobs().unwrap();
    assert_eq!(retry.len(), 1);
    assert_eq!(retry[0].execution.node, "interrupted");
    runtime
        .finish(
            &retry[0].execution,
            Ok((runtime.state.mode.compile_view().base.clone(), "recovered".into())),
        )
        .unwrap();
    runtime.jobs().unwrap();
    assert!(runtime.state.can_resume());
    runtime.pause(false).unwrap();
    let retry = runtime.jobs().unwrap();
    assert_eq!(retry.len(), 1);
    assert_eq!(
        retry[0].execution.node, "unknown",
        "explicit Continue opts in the unrelated failure"
    );
}

#[test]
fn implicit_unpause_after_intervention_does_not_retry_unrelated_failures() {
    for error in [
        "unrecognized failure",
        "Connection error.",
        "OAuth refresh failed: invalid_grant",
    ] {
        check_implicit_unpause_after_intervention(error);
    }
}

#[test]
fn recovery_hint_excludes_superseded_attempts_and_publication() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let failed = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(&failed.execution, Err("unknown failure".into()))
        .unwrap();
    runtime.jobs().unwrap();
    assert!(runtime.state.can_resume());
    let mut missing_reason = runtime.state.clone();
    missing_reason.nodes.get_mut("task").unwrap().error = None;
    assert!(
        missing_reason.can_resume(),
        "recovery does not require an error message"
    );
    let mut superseded = runtime.state.clone();
    superseded
        .superseded_execution_ids
        .push(failed.execution.id.clone());
    assert!(!superseded.can_resume());
    for phase in ["completed", "publishing", "merging", "publication_failed"] {
        let mut snapshot = runtime.state.clone();
        snapshot.phase = phase.into();
        assert!(!snapshot.can_resume(), "{phase} has its own lifecycle");
    }
}

#[test]
fn a_workspace_alias_alone_does_not_authorize_source_direct_recovery() {
    let (_temp, source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let failed = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(&failed.execution, Err("unknown failure".into()))
        .unwrap();
    runtime.jobs().unwrap();
    // Model a corrupt or aliased Graph slot, without any source-direct message
    // claim. A matching path must not grant source-direct execution.
    runtime.state.executions[0].worktree = source.to_string_lossy().into_owned();
    runtime.pause(false).unwrap();
    assert!(!runtime.state.nodes["task"].turn.standalone());
}

#[test]
fn recovery_events_require_explicit_resume_semantics() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let failed = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(&failed.execution, Err("unknown failure".into()))
        .unwrap();
    let event = EventKind::RecoveryQueued {
        nodes: vec!["task".into()],
        continuation_nodes: vec!["task".into()],
        resume_failed: false,
        source_direct_nodes: vec![],
    };
    let mut json = serde_json::to_value(&event).unwrap();
    assert_eq!(json["resume_failed"], false);
    json.as_object_mut().unwrap().remove("resume_failed");
    assert!(serde_json::from_value::<EventKind>(json).is_err());
    runtime.emit(event).unwrap();
    assert!(!runtime.state.nodes["task"].turn.continuation());
    let replay = runtime.store.load(&runtime.state.run_id).unwrap();
    assert!(
        !replay.nodes["task"].turn.continuation(),
        "an explicit false retains its current replay semantics"
    );
}
