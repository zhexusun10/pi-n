use super::*;

fn complete_first(runtime: &mut Runtime) -> Execution {
    runtime.approve().unwrap();
    let first = runtime.jobs().unwrap().remove(0).execution;
    record_input_history(runtime, &first);
    runtime
        .emit(EventKind::Finished {
            execution_id: first.id.clone(),
            head: runtime.state.mode.compile_view().base.clone(),
            output: String::new(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
    first
}

fn image(data: &str) -> ImageAttachment {
    ImageAttachment {
        r#type: "image".into(),
        mime_type: "image/png".into(),
        data: data.into(),
        name: Some(data.into()),
        original_path: None,
    }
}

fn record_input_history(runtime: &Runtime, execution: &Execution) {
    let directory = runtime.root.join("sessions").join(&execution.id);
    fs::create_dir_all(&directory).unwrap();
    fs::write(directory.join(format!("test_{}.jsonl", execution.session_id)), format!("{}\n{}\n",
        serde_json::json!({"type":"session", "version":3, "piNFormat":1, "piNRunId":runtime.state.run_id, "id":execution.session_id, "cwd":execution.worktree}),
        serde_json::json!({"type":"message", "id":"opening", "parentId":null,
            "message":{"role":"user", "content":"retained history"}}))).unwrap();
}

fn reopen_input_runtime(runtime: Runtime) -> Runtime {
    let root = runtime.root.clone();
    drop(runtime);
    let mut runtime = Runtime::open(&root).unwrap();
    runtime.recover_on_startup().unwrap();
    runtime.resume_scheduling().unwrap();
    runtime
}

fn existing_input_runtime(mode: &str) -> (TempDir, PathBuf, Runtime) {
    if mode == "serial" {
        return setup_direct(true);
    }
    let mut graph = single();
    graph.nodes[0].isolated_workspace = Some(mode == "private");
    let (temp, source, mut runtime, config) = runtime_fixture(true, &graph);
    runtime.create(graph, config).unwrap();
    runtime.approve().unwrap();
    (temp, source, runtime)
}

/// Earlier attempts can have activity while a later bound input is still unread.
fn consume_input(runtime: &mut Runtime, job: &Job) {
    let mut prepared = job.clone();
    prepare_edit_job(runtime, &mut prepared);
    assert!(prepared.fork_source().is_none());
    record_pi_turn(runtime, &prepared, "model already processed this turn");
}

fn claimed(state: &Snapshot, execution_id: &str) -> Vec<i64> {
    state
        .events
        .iter()
        .find_map(|event| match &event.kind {
            EventKind::Started {
                execution,
                message_sequences,
                ..
            } if execution.id == execution_id => message_sequences.clone(),
            _ => None,
        })
        .unwrap()
}

#[test]
fn node_message_queue_unstarted_waits_for_dependencies_and_survives_restart() {
    let graph = Graph {
        nodes: ["parent", "child"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: format!("original {name}"),
            })
            .collect(),
        edges: vec![Edge {
            from: "parent".into(),
            to: "child".into(),
            feedback: false,
        }],
    };
    let (_temp, _source, mut runtime) = setup(true, graph);
    assert!(runtime.intervene("child", "before approval").is_err());
    runtime.approve().unwrap();
    runtime.pause(true).unwrap();
    let before = runtime.state.nodes["child"].clone();
    for text in ["first", "same", "same"] {
        runtime
            .intervene_with_images("child", text, Some(vec![image(text)]))
            .unwrap();
    }
    let mut expected = before;
    expected.pending_messages = runtime.state.nodes["child"].pending_messages.clone();
    assert_eq!(
        serde_json::to_value(&runtime.state.nodes["child"]).unwrap(),
        serde_json::to_value(expected).unwrap()
    );
    assert!(runtime.state.paused && runtime.state.executions.is_empty());
    assert!(runtime.jobs().unwrap().is_empty());
    for _ in 0..128 {
        runtime.emit(EventKind::Paused { paused: true }).unwrap();
    }
    let root = runtime.root.clone();
    drop(runtime);
    let mut runtime = Runtime::open(&root).unwrap();
    runtime.recover_on_startup().unwrap();
    assert_eq!(runtime.state.nodes["child"].pending_messages.len(), 3);
    runtime.pause(false).unwrap();
    let parent = runtime.jobs().unwrap().remove(0);
    assert_eq!(parent.execution.node, "parent");
    assert!(
        runtime.jobs().unwrap().is_empty(),
        "queued input cannot bypass a live parent"
    );
    runtime
        .finish(
            &parent.execution,
            Ok((runtime.state.mode.compile_view().base.clone(), "done".into())),
        )
        .unwrap();
    let child = runtime.jobs().unwrap().remove(0);
    assert_eq!(child.execution.node, "child");
    assert!(child.task.starts_with("original child"));
    assert!(child.task.find("first").unwrap() < child.task.find("same").unwrap());
    assert_eq!(child.task.matches("same").count(), 2);
    assert_eq!(
        child
            .images
            .as_ref()
            .unwrap()
            .iter()
            .map(|image| image.data.as_str())
            .collect::<Vec<_>>(),
        ["first", "same", "same"]
    );
    assert!(child.session_origin().is_none() && child.fork_source().is_none());
    assert_eq!(claimed(&runtime.state, &child.execution.id).len(), 3);
    assert!(runtime.state.nodes["child"].pending_messages.is_empty());
    assert!(runtime.jobs().unwrap().is_empty());
}

#[test]
fn node_message_queue_initial_input_survives_failure_before_pi_session() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    runtime
        .intervene_with_images("task", "extra input", Some(vec![image("extra")]))
        .unwrap();
    let mut job = runtime.jobs().unwrap().remove(0);
    let expected = job.task.clone();
    for _ in 0..2 {
        runtime
            .finish(
                &job.execution,
                Err("failed before creating Pi session".into()),
            )
            .unwrap();
        runtime.resume_node("task").unwrap();
        job = runtime.jobs().unwrap().remove(0);
        assert_eq!(job.task, expected);
        assert_eq!(job.images.as_ref().unwrap()[0].data, "extra");
        assert!(job.recovers_initial());
    }
    runtime
        .finish(&job.execution, Err("startup failed again".into()))
        .unwrap();
    runtime.resume_node("task").unwrap();
    runtime
        .intervene_with_images("task", "later input", Some(vec![image("later")]))
        .unwrap();
    let retry = runtime.jobs().unwrap().remove(0);
    assert!(retry.recovers_initial());
    assert!(retry.task.starts_with("self-contained task"));
    assert_eq!(retry.task.matches("extra input").count(), 1);
    assert_eq!(retry.task.matches("later input").count(), 1);
    assert_eq!(
        retry
            .images
            .as_ref()
            .unwrap()
            .iter()
            .map(|image| image.data.as_str())
            .collect::<Vec<_>>(),
        ["extra", "later"]
    );
}

#[test]
fn node_input_recovery_private_followup_keeps_real_session_anchor_and_pending_input() {
    for fork_created in [false, true] {
        let (_temp, _source, mut runtime) = setup(true, single());
        let first = complete_first(&mut runtime);
        runtime
            .emit(EventKind::PublicationCompleted {
                head: runtime.state.mode.compile_view().base.clone(),
            })
            .unwrap();
        runtime
            .intervene_with_images("task", "original follow-up", Some(vec![image("original")]))
            .unwrap();
        let mut failed = runtime.jobs().unwrap().remove(0);
        // A standalone turn keeps the node's isolation policy. Its history
        // forks from the delivered writer into a fresh private checkout.
        assert!(runtime.state.is_standalone(&failed.execution));
        assert!(!failed.in_source() && failed.fork_source().is_some());
        if fork_created {
            prepare_edit_job(&mut runtime, &mut failed);
            let anchor = failed.fork_source().unwrap();
            crate::session_branch::fork_session(
                &runtime.root.join("sessions").join(&anchor.id),
                &anchor.session_id,
                Path::new(&anchor.worktree),
                &runtime.root.join("sessions").join(&failed.execution.id),
                &failed.execution.session_id,
                Path::new(&failed.execution.worktree),
            )
            .unwrap();
        }
        runtime
            .finish(
                &failed.execution,
                Err(ExecutionFailure::new(FailureKind::ProcessInterrupted, "startup failed before Pi input")),
            )
            .unwrap();
        runtime = reopen_input_runtime(runtime);
        runtime.resume_node("task").unwrap();
        runtime
            .intervene_with_images(
                "task",
                "extra queued constraint",
                Some(vec![image("extra")]),
            )
            .unwrap();
        let retry = runtime.jobs().unwrap().remove(0);
        if fork_created {
            assert!(retry.fork_source().is_none());
            assert_eq!(
                retry.session_origin(),
                Some(failed.execution.id.as_str())
            );
        } else {
            assert_eq!(
                retry.fork_source().map(|fork| fork.id.as_str()),
                Some(first.id.as_str())
            );
        }
        assert!(
            retry.task.starts_with("original follow-up")
                && retry.task.contains("extra queued constraint")
        );
        assert_eq!(
            retry
                .images
                .as_ref()
                .unwrap()
                .iter()
                .map(|image| image.data.as_str())
                .collect::<Vec<_>>(),
            ["original", "extra"]
        );
        assert!(retry.task.contains("attached images 2-2"));
        runtime
            .finish(&retry.execution, Err("startup failed again".into()))
            .unwrap();
        runtime.resume_node("task").unwrap();
        let again = runtime.jobs().unwrap().remove(0);
        assert_eq!(again.task, retry.task);
        assert_eq!(
            serde_json::to_value(&again.images).unwrap(),
            serde_json::to_value(&retry.images).unwrap()
        );
    }
}

#[test]
fn node_input_recovery_blocked_preparation_preserves_all_accepted_input() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    runtime
        .intervene("task", "first accepted constraint")
        .unwrap();
    let first = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(
            &first.execution,
            Err(ExecutionFailure::new(FailureKind::WorkspaceConflict, "Workspace composition failed: temporary error")),
        )
        .unwrap();
    runtime.jobs().unwrap();
    assert_eq!(runtime.state.nodes["task"].status, "blocked");
    runtime
        .intervene("task", "second accepted constraint")
        .unwrap();
    // Exercise passive queue classification from checkpoint + event replay.
    for _ in 0..128 {
        runtime.emit(EventKind::Paused { paused: true }).unwrap();
    }
    runtime = reopen_input_runtime(runtime);
    runtime.resume_node("task").unwrap();
    let retry = runtime.jobs().unwrap().remove(0);
    assert!(
        retry.task.contains("first accepted constraint")
            && retry.task.contains("second accepted constraint")
    );
    assert_eq!(retry.execution.session_id, first.execution.session_id);
    assert_eq!(
        retry.session_origin(),
        Some(first.execution.id.as_str())
    );
    assert!(!runtime
        .state
        .superseded_execution_ids
        .contains(&first.execution.id));
}

#[test]
fn node_input_recovery_mixed_messages_preserve_fifo_images_and_identical_turns() {
    for legacy in [false, true] {
        let (_temp, _source, mut runtime) = setup(true, single());
        runtime.approve().unwrap();
        runtime
            .intervene_with_images(
                "task",
                "first queued constraint",
                Some(vec![image("first")]),
            )
            .unwrap();
        let first = runtime.jobs().unwrap().remove(0);
        runtime
            .finish(&first.execution, Err("startup failed before Pi".into()))
            .unwrap();
        runtime
            .intervene_with_images(
                "task",
                "second followup constraint",
                Some(vec![image("second")]),
            )
            .unwrap();
        let second = runtime.jobs().unwrap().remove(0);
        assert!(
            second.task.find("first queued constraint").unwrap()
                < second.task.find("second followup constraint").unwrap()
        );
        assert_eq!(second.images.as_ref().unwrap().len(), 2);
        runtime
            .finish(
                &second.execution,
                Err("startup failed again before Pi".into()),
            )
            .unwrap();
        runtime = reopen_input_runtime(runtime);
        if legacy {
            runtime
                .state
                .events
                .retain(|event| !matches!(event.kind, EventKind::NodeInputBound { .. }));
        }
        runtime.resume_node("task").unwrap();
        runtime
            .intervene_with_images(
                "task",
                "second followup constraint",
                Some(vec![image("third")]),
            )
            .unwrap();
        let attempts = runtime.state.executions.len();
        if legacy {
            assert!(runtime
                .jobs()
                .err()
                .unwrap()
                .contains("Missing durable node input binding"));
            assert_eq!(runtime.state.executions.len(), attempts);
            continue;
        }
        let retry = runtime.jobs().unwrap().remove(0);
        assert_eq!(
            retry
                .images
                .as_ref()
                .unwrap()
                .iter()
                .map(|image| image.data.as_str())
                .collect::<Vec<_>>(),
            ["first", "second", "third"]
        );
        assert!(
            retry.task.find("first queued constraint").unwrap()
                < retry.task.find("second followup constraint").unwrap()
        );
        assert_eq!(
            retry.task.matches("second followup constraint").count(),
            2,
            "equal messages remain distinct by sequence"
        );
        assert!(retry.task.contains("attached images 3-3"));
    }
}

#[test]
fn node_input_recovery_pending_history_edit_keeps_images_with_passive_input() {
    for extra_image in [false, true] {
        let (_temp, _source, mut runtime) = setup(true, single());
        runtime.approve().unwrap();
        let first = runtime.jobs().unwrap().remove(0);
        runtime
            .finish(&first.execution, Err("startup failed before Pi".into()))
            .unwrap();
        runtime
            .edit_node_message(
                "task",
                &first.execution.id,
                "self-contained task",
                "edited task",
                Some(vec![image("edit")]),
            )
            .unwrap();
        runtime
            .intervene_with_images(
                "task",
                "extra queued constraint",
                extra_image.then(|| vec![image("extra")]),
            )
            .unwrap();
        let next = runtime.jobs().unwrap().remove(0);
        assert!(next.task.contains("edited task") && next.task.contains("extra queued constraint"));
        let expected = if extra_image {
            vec!["edit", "extra"]
        } else {
            vec!["edit"]
        };
        assert_eq!(
            next.images
                .as_ref()
                .unwrap()
                .iter()
                .map(|image| image.data.as_str())
                .collect::<Vec<_>>(),
            expected
        );
        if extra_image {
            assert!(next.task.contains("attached images 2-2"));
        }
        runtime
            .finish(&next.execution, Err("failed before edited input".into()))
            .unwrap();
        runtime = reopen_input_runtime(runtime);
        runtime.resume_node("task").unwrap();
        let retry = runtime.jobs().unwrap().remove(0);
        assert_eq!(retry.task, next.task);
        assert_eq!(
            serde_json::to_value(&retry.images).unwrap(),
            serde_json::to_value(&next.images).unwrap()
        );
    }
}

#[test]
fn node_input_recovery_does_not_replay_consumed_bound_input() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    runtime
        .intervene_with_images("task", "already delivered", Some(vec![image("old")]))
        .unwrap();
    let first = runtime.jobs().unwrap().remove(0);
    consume_input(&mut runtime, &first);
    runtime
        .finish(&first.execution, Err("provider failure after input".into()))
        .unwrap();
    runtime = reopen_input_runtime(runtime);
    runtime.resume_node("task").unwrap();
    runtime
        .intervene_with_images("task", "new constraint", Some(vec![image("new")]))
        .unwrap();
    let retry = runtime.jobs().unwrap().remove(0);
    assert_eq!(retry.task, "new constraint");
    assert_eq!(
        retry
            .images
            .as_ref()
            .unwrap()
            .iter()
            .map(|image| image.data.as_str())
            .collect::<Vec<_>>(),
        ["new"]
    );
    assert_eq!(retry.execution.session_id, first.execution.session_id);
    assert!(!retry.recovers_initial());
}

#[test]
fn node_input_recovery_existing_session_keeps_unstarted_passive_turn() {
    for mode in ["serial", "shared", "private"] {
        for append_followup in [false, true] {
            let (_temp, _source, mut runtime) = existing_input_runtime(mode);
            let first = runtime.jobs().unwrap().remove(0);
            assert_eq!(first.in_source(), mode != "private");
            consume_input(&mut runtime, &first);
            runtime
                .finish(
                    &first.execution,
                    Err("provider failure after model activity".into()),
                )
                .unwrap();
            runtime.resume_node("task").unwrap();
            runtime
                .intervene_with_images("task", "new queued requirement", Some(vec![image("new")]))
                .unwrap();
            let mut pending = runtime.jobs().unwrap().remove(0);
            assert_eq!(pending.task, "new queued requirement");
            for cycle in 0..2 {
                // No Prepared for THIS attempt: the older session/activity is
                // not evidence that this queued turn reached Pi.
                runtime
                    .finish(
                        &pending.execution,
                        Err("startup failure before sending the queued turn".into()),
                    )
                    .unwrap();
                assert!(runtime
                    .state
                    .execution_is_preparation_only(runtime.state.executions.last().unwrap()));
                runtime = reopen_input_runtime(runtime);
                if append_followup && cycle == 0 {
                    runtime
                        .intervene_with_images(
                            "task",
                            "one more requirement",
                            Some(vec![image("extra")]),
                        )
                        .unwrap();
                } else {
                    runtime.resume_node("task").unwrap();
                }
                let retry = runtime.jobs().unwrap().remove(0);
                assert!(
                    !retry.is_continuation() && !retry.recovers_initial(),
                    "{mode}: resend only this unread turn"
                );
                assert_eq!(retry.execution.session_id, first.execution.session_id);
                assert!(!retry.task.contains("self-contained task"));
                assert_eq!(retry.task.matches("new queued requirement").count(), 1);
                if append_followup && cycle == 0 {
                    assert!(
                        retry.task.find("new queued requirement").unwrap()
                            < retry.task.find("one more requirement").unwrap()
                    );
                    assert!(retry.task.contains("attached images 2-2"));
                } else {
                    assert_eq!(retry.task, pending.task);
                }
                let expected = if append_followup {
                    vec!["new", "extra"]
                } else {
                    vec!["new"]
                };
                assert_eq!(
                    retry
                        .images
                        .as_ref()
                        .unwrap()
                        .iter()
                        .map(|image| image.data.as_str())
                        .collect::<Vec<_>>(),
                    expected
                );
                pending = retry;
            }
            consume_input(&mut runtime, &pending);
            runtime
                .finish(
                    &pending.execution,
                    Err("provider failure after queued input was consumed".into()),
                )
                .unwrap();
            runtime.resume_node("task").unwrap();
            let continued = runtime.jobs().unwrap().remove(0);
            assert!(
                continued.is_continuation() && continued.task.is_empty(),
                "a consumed binding must not be replayed"
            );
            assert!(continued.images.is_none());
        }
    }
}

#[test]
fn node_input_recovery_existing_session_does_not_prepend_consumed_directive() {
    for mode in ["serial", "shared", "private"] {
        for equal_text in [false, true] {
            let (_temp, _source, mut runtime) = existing_input_runtime(mode);
            let mut first = runtime.jobs().unwrap().remove(0);
            assert_eq!(first.in_source(), mode != "private");
            prepare_edit_job(&mut runtime, &mut first);
            finish_retained_turn(&mut runtime, &first);
            runtime
                .intervene_with_images(
                    "task",
                    "old follow-up already acted on",
                    Some(vec![image("old")]),
                )
                .unwrap();
            let followup = runtime.jobs().unwrap().remove(0);
            consume_input(&mut runtime, &followup);
            runtime
                .finish(
                    &followup.execution,
                    Err("provider failed after acting on the follow-up".into()),
                )
                .unwrap();
            runtime = reopen_input_runtime(runtime);
            runtime.resume_node("task").unwrap();
            let new_text = if equal_text {
                "old follow-up already acted on"
            } else {
                "new requirement only"
            };
            runtime
                .intervene_with_images("task", new_text, Some(vec![image("new")]))
                .unwrap();
            let retry = runtime.jobs().unwrap().remove(0);
            assert_eq!(
                retry.task, new_text,
                "{mode}: dispatched directives are not new user requests"
            );
            assert_eq!(
                retry
                    .images
                    .as_ref()
                    .unwrap()
                    .iter()
                    .map(|image| image.data.as_str())
                    .collect::<Vec<_>>(),
                ["new"]
            );
            assert_eq!(retry.execution.session_id, followup.execution.session_id);
            runtime
                .finish(
                    &retry.execution,
                    Err("preparation failed before the new input".into()),
                )
                .unwrap();
            runtime = reopen_input_runtime(runtime);
            runtime.resume_node("task").unwrap();
            let again = runtime.jobs().unwrap().remove(0);
            assert_eq!(again.task, new_text);
            assert_eq!(
                again
                    .images
                    .as_ref()
                    .unwrap()
                    .iter()
                    .map(|image| image.data.as_str())
                    .collect::<Vec<_>>(),
                ["new"]
            );
        }
    }
}

#[test]
fn node_message_queue_blocked_input_does_not_retry_failed_dependencies() {
    let graph = Graph {
        nodes: ["parent", "child"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: vec![Edge {
            from: "parent".into(),
            to: "child".into(),
            feedback: false,
        }],
    };
    let (_temp, _source, mut runtime) = setup(true, graph);
    runtime.approve().unwrap();
    let parent = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(&parent.execution, Err("provider failed".into()))
        .unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.nodes["child"].status, "blocked");
    runtime.intervene("child", "when ready").unwrap();
    assert_eq!(runtime.state.nodes["parent"].status, "failed");
    assert_eq!(runtime.state.nodes["child"].status, "blocked");
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.executions.len(), 1);
}

#[test]
fn literal_slash_follows_the_exact_direct_input_across_restart_and_retry() {
    let (_temp, _source, mut runtime, config) = runtime_project(true);
    let text = "/goal explain this";
    runtime.state.run_id = Uuid::new_v4().to_string();
    let opening = runtime.prepare_direct(
        &runtime.state.run_id, text.into(), config.into(), None, true, DirectOrigin::Standalone,
    ).unwrap();
    opening.commit(&mut runtime, None, Box::new(|| {})).unwrap();
    let first = runtime.jobs().unwrap().remove(0);
    assert!(first.literal_slash);
    assert_eq!(first.task, text);
    runtime.finish(&first.execution, Err("failed before creating Pi session".into())).unwrap();
    runtime.resume_node("task").unwrap();
    let retry = runtime.jobs().unwrap().remove(0);
    assert!(retry.literal_slash);
    assert_eq!(retry.task, text);
    consume_input(&mut runtime, &retry);
    runtime.finish(&retry.execution, Ok((String::new(), "done".into()))).unwrap();
    for literal in [false, true] {
        runtime.intervene_with_request_id("task", text, None, Some((Uuid::new_v4().to_string(), InputIdentity {
            literal_slash: literal,
            branch_sequence: Some(runtime.state.event_cursor()),
            ..InputIdentity::fixture(InputAction::Intervene)
        }))).unwrap();
        runtime = reopen_input_runtime(runtime);
        let next = runtime.jobs().unwrap().remove(0);
        assert_eq!(next.task, text);
        assert_eq!(next.literal_slash, literal);
        consume_input(&mut runtime, &next);
        runtime.finish(&next.execution, Ok((String::new(), "done".into()))).unwrap();
    }
}

#[test]
fn graph_opening_edit_cannot_replace_a_task_with_only_images() {
    for route in ["graph", "serial"] {
        let (_temp, _, mut runtime) = setup_admitted(route, single());
        let first = runtime.jobs().unwrap().remove(0);
        prepare_edit_job(&mut runtime, &first);
        finish_retained_turn(&mut runtime, &first);
        let before = runtime.state.event_cursor();
        let images = vec![image("replacement")];
        let edit = runtime.edit_node_message_at(
            "task", &first.execution.id, &first.task, "  ", Some(images.clone()), None, None,
        );
        if route == "graph" {
            assert!(edit.is_err(), "Graph tasks must remain compilable");
            assert_eq!(runtime.state.event_cursor(), before);
            assert_eq!(runtime.state.mode.compile_view().graph.nodes[0].task, first.task);
            assert!(runtime.state.mode.compile_view().plan.is_some());
        } else {
            edit.unwrap();
            assert_direct_slot(&runtime.state, "");
            let job = runtime.jobs().unwrap().remove(0);
            assert!(job.task.is_empty());
            assert_eq!(job.images, Some(images));
            assert_direct_slot(&runtime.state, "");
        }
    }
}

#[test]
fn graph_opening_edit_refreshes_plan_on_commit_and_replay() {
    let (_temp, _, mut runtime) = setup(true, single());
    runtime.set_route("graph").unwrap();
    runtime.approve().unwrap();
    let first = runtime.jobs().unwrap().remove(0);
    prepare_edit_job(&mut runtime, &first);
    finish_retained_turn(&mut runtime, &first);
    let task = "Review the result and send <FEEDBACK>";
    runtime.edit_node_message("task", &first.execution.id, &first.task, task, None).unwrap();
    let replay = runtime.store.load(&runtime.state.run_id).unwrap();
    for state in [&runtime.state, &replay] {
        assert_eq!(state.mode.compile_view().graph.nodes[0].task, task);
        let expected = compile(&state.mode.compile_view().graph, true).unwrap();
        assert!(expected.warnings.iter().any(|warning| warning.starts_with("W302")));
        assert_eq!(state.mode.compile_view().plan.as_ref().unwrap().warnings, expected.warnings);
    }
    assert_eq!(runtime.jobs().unwrap().remove(0).task, task);
}

#[test]
fn image_only_direct_opening_does_not_require_a_graph_task_description() {
    let mut graph = single();
    graph.nodes[0].task.clear();
    assert!(compile(&graph, true).is_err());
    let (_temp, _source, mut runtime, config) = runtime_project(true);
    let images = vec![image("opening")];
    runtime.open_direct_fixture(String::new(), config, Some(images.clone())).unwrap();
    assert_direct_slot(&runtime.state, "");
    let job = runtime.jobs().unwrap().remove(0);
    assert_eq!(job.task, "");
    assert_eq!(job.images, Some(images));
}

#[test]
fn direct_image_edit_replays_one_source_slot_without_a_compile_draft() {
    let (_temp, source, mut runtime) = setup_direct(true);
    let first = runtime.jobs().unwrap().remove(0);
    prepare_edit_job(&mut runtime, &first);
    finish_retained_turn(&mut runtime, &first);
    let images = vec![image("replacement-a"), image("replacement-b")];
    let text = "edited caption";
    runtime.edit_node_message_at(
        "task", &first.execution.id, &first.task, text, Some(images.clone()), None, None,
    ).unwrap();
    let cursor = runtime.state.event_cursor();
    let check = |state: &Snapshot| {
        assert_direct_slot(state, text);
        assert_eq!(state.event_cursor(), cursor);
        assert_eq!(state.repository(), source.to_str());
        assert_eq!(state.nodes["task"].instruction_images.as_ref(), Some(&images));
        assert!(state.events.iter().all(|event| !event.kind.compile_only()));
        let view = crate::snapshot_view::snapshot_metadata(state).unwrap();
        let edited = view["events"].as_array().unwrap().iter()
            .find(|row| row["type"] == "conversation_edited").unwrap();
        assert_eq!(edited["images"], serde_json::to_value(&images).unwrap());
    };
    check(&runtime.state);
    runtime.store.check_replay_cuts(&runtime.state, |_, state| check(state));
    let job = runtime.jobs().unwrap().remove(0);
    assert!(job.in_source() && job.config.environment.is_none());
    assert_eq!(job.task, text);
    assert_eq!(job.images, Some(images));
    assert_eq!(job.execution.session_id, first.execution.session_id);
    assert_direct_slot(&runtime.state, text);
}

#[test]
fn image_only_followup_keeps_empty_text_and_delivers_images_once() {
    let (_temp, _source, mut runtime) = existing_input_runtime("serial");
    let first = runtime.jobs().unwrap().remove(0);
    consume_input(&mut runtime, &first);
    runtime
        .finish(&first.execution, Ok((String::new(), "done".into())))
        .unwrap();
    assert!(runtime
        .intervene_with_images("task", " ", Some(vec![]))
        .is_err());
    let images = vec![image("one"), image("two")];
    runtime
        .intervene_with_images("task", "", Some(images.clone()))
        .unwrap();
    assert_eq!(runtime.state.nodes["task"].pending_messages.len(), 1);
    let job = runtime.jobs().unwrap().remove(0);
    assert_eq!(job.task, "");
    assert_eq!(job.images, Some(images));
    assert!(!job.is_continuation());
    assert!(runtime.state.nodes["task"].pending_messages.is_empty());
}

#[test]
fn pending_followup_edit_after_stop_replays_and_dispatches_only_the_replacement() {
    let (_temp, _source, mut runtime) = existing_input_runtime("serial");
    let first = runtime.jobs().unwrap().remove(0);
    consume_input(&mut runtime, &first);
    runtime.pause(true).unwrap();
    runtime.request_execution_stop(Some("task")).unwrap();
    runtime.finish(&first.execution, Err(ExecutionFailure::new(FailureKind::UserPaused, "stopped"))).unwrap();
    runtime.intervene_with_images("task", "again", Some(vec![image("old")])).unwrap();
    let original = runtime.state.nodes["task"].pending_messages[0].sequence;
    let replacement = runtime.pending_followup_edit("task", original, "again", "again", None).unwrap();
    runtime.emit(replacement).unwrap();
    let current = runtime.state.nodes["task"].pending_messages[0].sequence;
    assert_ne!(original, current);
    assert!(runtime.pending_followup_edit("task", original, "again", "stale", None).is_err());
    assert!(runtime.state.nodes["task"].instruction_images.is_none());
    let images = Some(vec![image("new")]);
    let edit = runtime.pending_followup_edit("task", current, "again", "/edited", images.clone()).unwrap();
    runtime.emit(edit).unwrap();
    let replay = runtime.store.load(&runtime.state.run_id).unwrap();
    let queue = &replay.nodes["task"].pending_messages;
    assert!(replay.paused);
    assert_eq!(queue.len(), 1);
    assert_eq!(queue[0].instruction, "/edited");
    assert!(queue[0].literal_slash);
    assert_eq!(queue[0].images, images);
    assert_eq!(replay.executions.len(), 1);
    assert!(replay.superseded_execution_ids.is_empty());
    let history = serde_json::to_value(replay.execution_branch().facts(&replay)).unwrap();
    assert_eq!(history["removedInputSequences"], serde_json::json!([original, current]));

    runtime.resume_after_intervention().unwrap();
    let next = runtime.jobs().unwrap().remove(0);
    assert_eq!(next.execution.session_id, first.execution.session_id);
    assert_eq!(next.task, "/edited");
    assert_eq!(next.images, images);
    assert_eq!(claimed(&runtime.state, &next.execution.id), [queue[0].sequence]);
    assert!(runtime.pending_followup_edit("task", queue[0].sequence, "/edited", "late", None).is_err());
}

#[test]
fn node_message_queue_batches_fifo_text_images_and_identical_turns() {
    for route in ["serial", "graph"] {
        let (_temp, _source, mut runtime) = setup_admitted(route, single());
        let mut opening = runtime.jobs().unwrap().remove(0);
        prepare_edit_job(&mut runtime, &mut opening);
        let head = finish_retained_turn(&mut runtime, &opening);
        let first = opening.execution;
        runtime.pause(true).unwrap();
        let texts = [
            "first\n<file path=\"notes.txt\">附件内容🚀</file>",
            "same",
            "same",
            "last",
        ];
        for (index, text) in texts.iter().enumerate() {
            runtime
                .intervene_with_images("task", text, Some(vec![image(&index.to_string())]))
                .unwrap();
        }
        let queue = &runtime.state.nodes["task"].pending_messages;
        assert_eq!(queue.len(), texts.len());
        let sequences = queue
            .iter()
            .map(|message| message.sequence)
            .collect::<Vec<_>>();
        assert!(sequences.windows(2).all(|pair| pair[0] < pair[1]));
        assert!(runtime.pending_followup_edit("task", sequences[0], texts[0], "cut", None).is_err());
        assert_eq!(
            runtime.state.nodes["task"].instruction, texts[0],
            "later turns cannot overwrite the first pending instruction"
        );
        assert!(runtime.jobs().unwrap().is_empty());
        runtime.pause(false).unwrap();
        let job = runtime.jobs().unwrap().remove(0);
        assert_eq!(job.execution.session_id, first.session_id);
        assert_eq!(job.session_origin(), Some(first.id.as_str()));
        assert!(job.fork_source().is_none());
        assert_eq!(job.execution.worktree, first.worktree);
        assert_eq!(job.execution.before, head);
        assert_eq!(job.in_source(), route == "serial");
        assert_eq!(job.inherits_workspace(), route == "graph");
        let mut previous_end = 0;
        for text in texts {
            let position = job.task[previous_end..].find(text).unwrap() + previous_end;
            previous_end = position + text.len();
        }
        assert_eq!(job.task.matches("[User message ").count(), 4);
        assert_eq!(
            job.images
                .unwrap()
                .iter()
                .map(|image| image.data.as_str())
                .collect::<Vec<_>>(),
            ["0", "1", "2", "3"]
        );
        assert_eq!(claimed(&runtime.state, &job.execution.id), sequences);
        assert!(runtime.state.nodes["task"].pending_messages.is_empty());
        assert!(
            runtime.store.load(&runtime.state.run_id).unwrap().nodes["task"]
                .pending_messages
                .is_empty()
        );
        assert!(
            runtime.jobs().unwrap().is_empty(),
            "the batch has exactly one live writer"
        );
    }
}

#[test]
fn node_message_queue_survives_checkpoint_restart_and_claims_exactly_once() {
    let (_temp, _source, mut runtime) = setup(true, single());
    complete_first(&mut runtime);
    runtime.pause(true).unwrap();
    for text in ["before checkpoint", "after checkpoint"] {
        runtime
            .intervene_with_images("task", text, Some(vec![image(text)]))
            .unwrap();
        // Exercise a real projection checkpoint while the queue is pending.
        for _ in 0..128 {
            runtime.emit(EventKind::Paused { paused: true }).unwrap();
        }
    }
    let sequences = runtime.state.nodes["task"]
        .pending_messages
        .iter()
        .map(|message| message.sequence)
        .collect::<Vec<_>>();
    let root = runtime.root.clone();
    drop(runtime);
    let mut runtime = Runtime::open(&root).unwrap();
    runtime.recover_on_startup().unwrap();
    assert!(runtime.state.paused);
    assert_eq!(runtime.state.nodes["task"].pending_messages.len(), 2);
    runtime.pause(false).unwrap();
    let job = runtime.jobs().unwrap().remove(0);
    assert!(job.task.contains("before checkpoint") && job.task.contains("after checkpoint"));
    assert_eq!(job.images.as_ref().unwrap().len(), 2);
    assert_eq!(claimed(&runtime.state, &job.execution.id), sequences);
    let replayed = runtime.store.load(&runtime.state.run_id).unwrap();
    assert!(replayed.nodes["task"].pending_messages.is_empty());
    assert_eq!(claimed(&replayed, &job.execution.id), sequences);
    runtime
        .finish(
            &job.execution,
            Ok((runtime.state.mode.compile_view().base.clone(), "completed".into())),
        )
        .unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(
        runtime.state.executions.len(),
        2,
        "a completed claim is never replayed as another user turn"
    );
}

#[test]
fn node_message_queue_rejects_incomplete_checkpoint_without_rewriting_events() {
    let (_temp, _source, mut runtime) = setup(true, single());
    complete_first(&mut runtime);
    runtime.pause(true).unwrap();
    runtime.intervene("task", "legacy first").unwrap();
    runtime.intervene("task", "legacy second").unwrap();
    let mut projection = crate::snapshot_view::checkpoint_projection(&runtime.state);
    projection
        .as_object_mut()
        .unwrap()
        .remove("nodeMessageQueueVersion");
    projection["nodes"]["task"]
        .as_object_mut()
        .unwrap()
        .remove("pendingMessages");
    let db = rusqlite::Connection::open(runtime.root.join("events.sqlite")).unwrap();
    db.execute(
        "INSERT OR REPLACE INTO checkpoints(run_id,sequence,payload) VALUES(?1,?2,?3)",
        rusqlite::params![
            runtime.state.run_id,
            runtime.state.events.last().unwrap().sequence,
            projection.to_string()
        ],
    )
    .unwrap();
    let error = runtime.store.load(&runtime.state.run_id).unwrap_err();
    assert!(error.contains("Unsupported checkpoint layout"), "{error}");
    let stored: String = db.query_row("SELECT payload FROM checkpoints WHERE run_id=?1",
        [&runtime.state.run_id], |row| row.get(0)).unwrap();
    assert_eq!(stored, projection.to_string());
    let count: usize = db.query_row("SELECT count(*) FROM events WHERE run_id=?1",
        [&runtime.state.run_id], |row| row.get(0)).unwrap();
    assert_eq!(count, runtime.state.events.len());
}

#[test]
fn node_message_queue_waits_for_capacity_without_cross_node_claims() {
    let graph = Graph {
        nodes: ["task", "other"]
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
    let task = jobs
        .iter()
        .find(|job| job.execution.node == "task")
        .unwrap();
    let other = jobs
        .iter()
        .find(|job| job.execution.node == "other")
        .unwrap();
    record_session(&runtime, &task.execution);
    runtime
        .finish(
            &task.execution,
            Ok((runtime.state.mode.compile_view().base.clone(), "completed".into())),
        )
        .unwrap();
    runtime.state.mode.compile_mut().config.as_mut().unwrap().max_parallel = 1;
    runtime.intervene("task", "first waiting turn").unwrap();
    runtime.intervene("task", "second waiting turn").unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.nodes["task"].pending_messages.len(), 2);
    assert!(runtime.state.nodes["other"].pending_messages.is_empty());
    runtime
        .finish(
            &other.execution,
            Ok((runtime.state.mode.compile_view().base.clone(), "completed".into())),
        )
        .unwrap();
    let next = runtime.jobs().unwrap().remove(0);
    assert_eq!(next.execution.node, "task");
    assert!(next.task.contains("first waiting turn") && next.task.contains("second waiting turn"));
    assert_eq!(claimed(&runtime.state, &next.execution.id).len(), 2);
}

#[test]
fn node_message_queue_post_publication_keeps_source_direct_mode_across_restart() {
    let (_temp, source, mut runtime) = post_publication::published_shared_task(true);
    runtime.intervene("task", "source first").unwrap();
    runtime.intervene("task", "source second").unwrap();
    let root = runtime.root.clone();
    drop(runtime);
    let mut runtime = Runtime::open(&root).unwrap();
    runtime.recover_on_startup().unwrap();
    runtime.pause(false).unwrap();
    let job = runtime.jobs().unwrap().remove(0);
    assert!(job.in_source());
    assert_eq!(Path::new(&job.execution.worktree), source);
    assert!(job.task.contains("source first") && job.task.contains("source second"));
    assert_eq!(runtime.state.phase, "followup");
    assert_eq!(
        runtime.store.load(&runtime.state.run_id).unwrap().phase,
        "followup"
    );
    runtime
        .finish(&job.execution, Ok((String::new(), "done".into())))
        .unwrap();
    assert_eq!(runtime.state.phase, "followup");
    assert_eq!(
        runtime.store.load(&runtime.state.run_id).unwrap().phase,
        "followup"
    );
}

#[test]
fn node_message_queue_claim_failure_keeps_all_pending_turns() {
    let (_temp, _source, mut runtime) = setup(true, single());
    complete_first(&mut runtime);
    runtime.intervene("task", "first").unwrap();
    runtime.intervene("task", "second").unwrap();
    let bound_inputs = runtime
        .state
        .events
        .iter()
        .filter(|event| matches!(event.kind, EventKind::NodeInputBound { .. }))
        .count();
    let db = rusqlite::Connection::open(runtime.root.join("events.sqlite")).unwrap();
    db.execute_batch("CREATE TRIGGER reject_claim BEFORE INSERT ON events WHEN NEW.kind='started' BEGIN SELECT RAISE(ABORT,'claim failed'); END;").unwrap();
    assert!(runtime.jobs().is_err());
    assert_eq!(runtime.state.nodes["task"].pending_messages.len(), 2);
    assert_eq!(runtime.state.executions.len(), 1);
    for state in [
        &runtime.state,
        &runtime.store.load(&runtime.state.run_id).unwrap(),
    ] {
        assert_eq!(
            state
                .events
                .iter()
                .filter(|event| matches!(event.kind, EventKind::NodeInputBound { .. }))
                .count(),
            bound_inputs,
            "input binding and the rejected Started claim must roll back together"
        );
    }
    assert_eq!(
        runtime.store.load(&runtime.state.run_id).unwrap().nodes["task"]
            .pending_messages
            .len(),
        2
    );
    db.execute_batch("DROP TRIGGER reject_claim;").unwrap();
    let next = runtime.jobs().unwrap().remove(0);
    assert_eq!(claimed(&runtime.state, &next.execution.id).len(), 2);
}
