use super::*;

#[test]
fn queued_child_input_keeps_its_completed_parent_and_running_writer_protected() {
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
    let images = Some(vec![ImageAttachment {
        r#type: "image".into(),
        mime_type: "image/png".into(),
        data: "abc".into(),
        name: None,
        original_path: None,
    }]);
    let draft = runtime.state.event_cursor();
    assert!(runtime.intervene_with_images("child", "not approved", images.clone()).is_err());
    assert_eq!(runtime.state.event_cursor(), draft);
    runtime.approve().unwrap();
    let parent = runtime.jobs().unwrap().remove(0);
    runtime.intervene_with_images("child", "  new instruction  ", images.clone()).unwrap();
    let queued = runtime.store.load(&runtime.state.run_id).unwrap();
    let message = queued.events.last().unwrap();
    assert!(matches!(&message.kind, EventKind::NodeMessaged {
        node, instruction, images: saved, queued: true, ..
    } if node == "child" && instruction == "new instruction" && saved == &images));
    assert_eq!(queued.nodes["child"].pending_messages.len(), 1);
    assert_eq!(queued.nodes["child"].pending_messages[0].sequence, message.sequence);
    assert!(runtime.jobs().unwrap().is_empty(), "the parent still owns the dependency");
    runtime
        .finish(
            &parent.execution,
            Ok((runtime.state.mode.compile_view().base.clone(), "completed".into())),
        )
        .unwrap();
    let child = runtime.jobs().unwrap().remove(0);
    let before = runtime.state.nodes.clone();
    let executions = runtime.state.executions.len();
    assert_eq!(child.execution.node, "child");
    assert_eq!(child.task.matches("new instruction").count(), 1);
    assert_eq!(child.images, images);
    assert!(runtime.state.nodes["child"].pending_messages.is_empty());
    assert_eq!(runtime.state.nodes["parent"].status, "completed");
    let cursor = runtime.state.event_cursor();
    // Once the dependent owns its input the parent's result cannot be
    // invalidated. Neither producer is a waiting queue target anymore.
    let blocked = runtime.intervene_with_images("parent", "new instruction", images).unwrap_err();
    assert!(blocked.contains("dependent nodes"), "{blocked}");
    for node in ["parent", "child"] {
        assert!(!runtime.queue_waiting_node_message(node, "no", None, None).unwrap());
    }
    assert!(runtime.intervene("parent", "   ").is_err());
    assert_eq!(serde_json::to_value(&runtime.state.nodes).unwrap(), serde_json::to_value(&before).unwrap());
    assert_eq!(runtime.state.executions.len(), executions);
    assert_eq!(runtime.state.nodes["child"].status, "running");
    assert!(runtime.jobs().unwrap().is_empty());
    let replayed = runtime.store.load(&runtime.state.run_id).unwrap();
    for state in [&runtime.state, &replayed] {
        assert_eq!(state.event_cursor(), cursor);
        assert_eq!(state.executions.last().unwrap().id, child.execution.id);
        assert_eq!(state.nodes["parent"].head, before["parent"].head);
        assert_eq!(state.nodes["child"].status, "running");
        assert!(state.nodes["child"].pending_messages.is_empty());
        assert_eq!(state.events.iter().filter(|e| matches!(e.kind, EventKind::NodeMessaged { .. })).count(), 1);
    }
}

#[test]
fn completed_run_cannot_accept_an_input_into_a_waiting_queue() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let job = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(
            &job.execution,
            Ok((runtime.state.mode.compile_view().base.clone(), "completed".into())),
        )
        .unwrap();
    runtime.emit(EventKind::Settled).unwrap();
    let head = runtime.state.nodes["task"].head.clone();
    let cursor = runtime.state.event_cursor();
    assert!(!runtime.queue_waiting_node_message("task", "hello", None, None).unwrap());
    assert!(runtime.intervene("task", "  ").is_err());
    assert!(runtime.jobs().unwrap().is_empty());
    let replayed = runtime.store.load(&runtime.state.run_id).unwrap();
    for state in [&runtime.state, &replayed] {
        assert_eq!(state.event_cursor(), cursor);
        assert_eq!(state.phase, "completed");
        assert!(state.approved());
        assert_eq!(state.nodes["task"].head, head);
        assert_eq!(state.nodes["task"].status, "completed");
        assert!(state.nodes["task"].pending_messages.is_empty());
        assert_eq!(state.executions.len(), 1);
        assert_eq!(state.executions[0].id, job.execution.id);
    }
}

#[test]
fn intervention_continues_the_previous_result_in_place() {
    let (_temp, source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let mut first = runtime.jobs().unwrap().remove(0);
    assert_admitted_source(&mut runtime, &mut first);
    record_session(&runtime, &first.execution);
    let session_id = first.execution.session_id.clone();
    let first_execution_id = first.execution.id.clone();
    let path = Path::new(&first.execution.worktree);
    workspace::prepare(&source, path, &first.execution.before, &[]).unwrap();
    fs::write(path.join("tracked.txt"), "first result").unwrap();
    let head = workspace::snapshot_node_for_run(path, &source, "task", Some(&runtime.state.run_id))
        .unwrap();
    runtime
        .finish(&first.execution, Ok((head.clone(), "completed".into())))
        .unwrap();
    runtime.intervene("task", "continue").unwrap();
    assert_eq!(runtime.state.nodes["task"].head, Some(head.clone()));
    let followup = runtime.jobs().unwrap().remove(0);
    assert_eq!(followup.execution.before, head);
    assert_eq!(followup.execution.worktree, path.to_string_lossy());
    assert_eq!(followup.execution.session_id, session_id);
    assert_eq!(
        followup.session_origin(),
        Some(first_execution_id.as_str())
    );
}

#[test]
fn serial_followup_resumes_completed_pi_session_with_images_after_settlement() {
    let (_temp, _source, mut runtime) = setup_direct(true);
    let first = runtime.jobs().unwrap().remove(0);
    record_session(&runtime, &first.execution);
    runtime
        .finish(
            &first.execution,
            Ok((runtime.state.mode.compile_view().base.clone(), "completed".into())),
        )
        .unwrap();
    runtime.jobs().unwrap(); // settle the run
    assert_eq!(runtime.state.phase, "completed");

    let images = vec![ImageAttachment {
        r#type: "image".into(),
        mime_type: "image/png".into(),
        data: "aGVsbG8=".into(),
        name: None,
        original_path: None,
    }];
    runtime
        .intervene_with_images("task", "next turn", Some(images.clone()))
        .unwrap();
    assert_eq!(runtime.state.phase, "running");
    let replayed = runtime.store.load(&runtime.state.run_id).unwrap();
    assert_eq!(
        serde_json::to_value(&replayed.nodes["task"].instruction_images).unwrap(),
        serde_json::to_value(&images).unwrap()
    );
    let next = runtime.jobs().unwrap().remove(0);
    assert_eq!(next.task, "next turn");
    assert_eq!(
        serde_json::to_value(&next.images).unwrap(),
        serde_json::to_value(&images).unwrap()
    );
    assert_eq!(next.session_origin(), Some(first.execution.id.as_str()));
    assert_eq!(next.execution.session_id, first.execution.session_id);
    assert_eq!(next.execution.worktree, first.execution.worktree);
}

#[test]
fn messaging_a_failed_node_resumes_its_session_without_a_successful_result() {
    for route in ["graph", "serial"] {
        for paused in [false, true] {
            let (_temp, _source, mut runtime) = setup_admitted(route, single());
            let failed = runtime.jobs().unwrap().remove(0);
            runtime
                .finish(&failed.execution, Err("Provider failed".into()))
                .unwrap();
            runtime.jobs().unwrap();
            // Delivery can become visible after failure. A session header
            // alone is not a receipt for the previous user turn.
            let session_dir = runtime.root.join("sessions").join(&failed.execution.id);
            fs::create_dir_all(&session_dir).unwrap();
            fs::write(session_dir.join(format!("test_{}.jsonl", failed.execution.session_id)),
                format!("{}\n{}\n", serde_json::json!({"type": "session", "version":3, "piNFormat":1, "piNRunId":runtime.state.run_id, "id": failed.execution.session_id, "cwd": failed.execution.worktree}),
                    serde_json::json!({"type":"message","id":"first","parentId":null,
                        "message":{"role":"user","piNTurnId":failed.turn_id(),"content":failed.task}}))).unwrap();
            assert_eq!(runtime.state.phase, "needs_attention");
            assert!(!runtime.state.can_resume_interrupted());
            assert_eq!(runtime.state.nodes["task"].status, "failed");
            assert!(runtime.state.executions[0].after.is_none());
            if paused {
                runtime.pause(true).unwrap();
            }
            let event_count = runtime.state.events.len();
            assert!(runtime.intervene("task", "   ").is_err());
            assert!(runtime.intervene("missing", "retry").is_err());
            assert_eq!(runtime.state.events.len(), event_count);

            let images = Some(vec![ImageAttachment {
                r#type: "image".into(),
                mime_type: "image/png".into(),
                data: "aGVsbG8=".into(),
                name: None,
                original_path: None,
            }]);
            runtime
                .intervene_with_images("task", "  retry with this image  ", images.clone())
                .unwrap();
            assert_eq!(runtime.state.nodes["task"].status, "dirty");
            assert_eq!(runtime.state.nodes["task"].error, None);
            assert_eq!(runtime.state.nodes["task"].revision, 2);
            let replayed = runtime.store.load(&runtime.state.run_id).unwrap();
            assert_eq!(replayed.phase, if paused { "paused" } else { "running" });
            assert_eq!(replayed.nodes["task"].instruction, "retry with this image");
            assert_eq!(replayed.executions[0].status, "failed");
            if paused {
                assert!(runtime.jobs().unwrap().is_empty());
                runtime.pause(false).unwrap();
            }

            let next = runtime.jobs().unwrap().remove(0);
            assert_eq!(runtime.state.phase, "running");
            assert_eq!(runtime.state.nodes["task"].status, "running");
            assert_eq!(next.task, "retry with this image");
            assert_eq!(
                serde_json::to_value(&next.images).unwrap(),
                serde_json::to_value(&images).unwrap()
            );
            assert_ne!(next.execution.id, failed.execution.id);
            assert_eq!(next.execution.attempt, 2);
            assert!(
                !next.recovers_initial(),
                "a persisted conversation is resumed instead of restarted"
            );
            assert_eq!(next.execution.session_id, failed.execution.session_id);
            assert_eq!(next.execution.worktree, failed.execution.worktree);
            assert_eq!(next.session_origin(), Some(failed.execution.id.as_str()));
            assert_eq!(runtime.state.executions[0].status, "failed");
            assert!(runtime.state.executions[0].after.is_none());
            runtime
                .finish(
                    &next.execution,
                    Ok((runtime.state.mode.compile_view().base.clone(), "recovered".into())),
                )
                .unwrap();
            assert_eq!(runtime.state.nodes["task"].status, "completed");
        }
    }
}

#[test]
fn failed_start_followup_restarts_the_task_in_the_retained_session_slot() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    // The first attempt exited while loading extensions, before Pi created any
    // conversation file in the execution's session directory.
    let failed = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(&failed.execution, Err("Pi exited with exit code: 1".into()))
        .unwrap();
    runtime.jobs().unwrap();
    assert_eq!(runtime.state.phase, "needs_attention");

    runtime.intervene("task", "continue your work").unwrap();
    let next = runtime.jobs().unwrap().remove(0);
    assert!(
        next.recovers_initial(),
        "a missing conversation restarts the first turn in the retained slot"
    );
    assert!(!next.is_continuation());
    assert_eq!(next.session_origin(), Some(failed.execution.id.as_str()));
    assert_eq!(next.execution.session_id, failed.execution.session_id);
    assert_eq!(next.execution.worktree, failed.execution.worktree);
    assert_eq!(
        next.task, "self-contained task\ncontinue your work",
        "the fresh session still receives the node task"
    );
}

#[test]
fn editing_a_failed_start_opening_turn_replaces_the_task_without_branching() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let failed = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(&failed.execution, Err("Pi exited with exit code: 1".into()))
        .unwrap();
    runtime.jobs().unwrap();

    // There is no JSONL to branch, but the opening turn can still be replaced.
    runtime
        .edit_node_message(
            "task",
            &failed.execution.id,
            "self-contained task",
            "edited task",
            None,
        )
        .unwrap();
    assert_eq!(runtime.state.mode.compile_view().graph.nodes[0].task, "edited task");
    let next = runtime.jobs().unwrap().remove(0);
    assert!(next.recovers_initial());
    assert_eq!(next.session_origin(), Some(failed.execution.id.as_str()));
    assert_eq!(next.execution.session_id, failed.execution.session_id);
    assert_eq!(
        next.task, "edited task",
        "the replacement opening turn is not duplicated"
    );
}

#[test]
fn failed_preflight_edit_requires_a_genuinely_unwritten_session() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let first = runtime.jobs().unwrap().remove(0);
    let e = &first.execution;
    runtime.finish(e, Err("extension failed".into())).unwrap();
    runtime.jobs().unwrap();
    let dir = runtime.root.join("sessions").join(&e.id);
    let file = dir.join(format!("test_{}.jsonl", e.session_id));
    let header = serde_json::json!({"type":"session","version":3,"piNFormat":1,
        "piNRunId":runtime.state.run_id,"id":e.session_id,"cwd":e.worktree});
    let turn = serde_json::json!({"type":"message","id":"first","parentId":null,
        "message":{"role":"user","timestamp":e.started_at,"content":first.task}});
    let body = format!("{header}\n{turn}\n");
    let count = runtime.state.events.len();
    let reject = |rt: &mut Runtime| {
        assert!(rt.edit_node_message("task", &e.id, &first.task, "wrong", None).is_err());
        assert_eq!(rt.state.events.len(), count);
        assert!(rt.state.execution_stop_requests.is_empty());
    };
    fs::create_dir_all(&dir).unwrap();
    fs::write(&file, body.trim_end()).unwrap();
    reject(&mut runtime);
    fs::write(&file, &body).unwrap();
    let extra = dir.join("foreign.jsonl");
    fs::copy(&file, &extra).unwrap();
    reject(&mut runtime);
    fs::remove_file(extra).unwrap();
    let retained = runtime.root.join("retained");
    fs::rename(&dir, &retained).unwrap();
    crate::path_safety::directory_link(&retained, &dir);
    reject(&mut runtime);
    assert_eq!(fs::read_to_string(&file).unwrap(), body);
    crate::path_safety::remove_directory_link(&dir);

    runtime.edit_node_message("task", &e.id, &first.task, "replacement", None).unwrap();
    runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
    fs::rename(&retained, &dir).unwrap();
    assert!(runtime.jobs().is_err(), "a new file cannot receive the edited opening");
    assert_eq!(fs::read_to_string(&file).unwrap(), body);
    assert_eq!(runtime.state.executions.len(), 1);
    fs::rename(&dir, &retained).unwrap();
    let mut jobs = runtime.jobs().unwrap();
    assert_eq!(jobs.len(), 1, "{:?}", runtime.state.nodes["task"].error);
    let mut retry = jobs.remove(0);
    assert!(retry.recovers_initial());
    assert!(!retry.history_edit);
    assert_eq!(retry.plan.environment.selected, first.plan.environment.selected);
    assert_eq!(retry.task, "replacement");
    assert_eq!(retry.execution.session_id, e.session_id);
    assert_eq!(retry.session_origin(), Some(e.id.as_str()));
    let root = runtime.root.clone();
    assert_admitted_source(&mut runtime, &mut retry);
    let result = perform(
        &retry,
        &root,
        |_| panic!("unverified writer received input"),
        |head| {
            runtime.emit(EventKind::Prepared { execution_id: retry.execution.id.clone(), head })?;
            fs::rename(&retained, &dir).unwrap();
            Ok(())
        },
    );
    assert!(result.unwrap_err().as_str().contains("appeared during initial recovery"));
    assert_eq!(fs::read_to_string(file).unwrap(), body);
    assert!(Path::new(&retry.execution.worktree).is_dir());
}

#[cfg(feature = "fixture")]
#[test]
fn failed_followup_cannot_claim_a_deleted_completed_session_as_preflight() {
    let (_temp, _source, mut runtime) = setup_direct(true);
    let first = runtime.jobs().unwrap().remove(0);
    let file = feedback_workspace::history(&runtime, &first, &first.task);
    runtime.finish(&first.execution, Ok((runtime.state.mode.compile_view().base.clone(), "done".into()))).unwrap();
    runtime.intervene("task", "followup").unwrap();
    let next = runtime.jobs().unwrap().remove(0);
    assert_eq!(next.execution.session_id, first.execution.session_id);
    runtime.finish(&next.execution, Err("startup failed".into())).unwrap();
    runtime.jobs().unwrap();
    fs::remove_file(file).unwrap();
    let count = runtime.state.events.len();
    assert!(runtime.edit_node_message("task", &next.execution.id, "followup", "unsafe", None).is_err());
    assert_eq!(runtime.state.events.len(), count);
}

#[test]
fn editing_a_failed_start_followup_keeps_the_node_task() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let first = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(&first.execution, Err("Pi exited with exit code: 1".into()))
        .unwrap();
    runtime.jobs().unwrap();
    runtime.intervene("task", "continue your work").unwrap();
    let retry = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(&retry.execution, Err("Pi exited with exit code: 1".into()))
        .unwrap();
    runtime.jobs().unwrap();

    runtime
        .edit_node_message(
            "task",
            &retry.execution.id,
            "continue your work",
            "keep going",
            None,
        )
        .unwrap();
    let next = runtime.jobs().unwrap().remove(0);
    assert!(next.recovers_initial());
    assert_eq!(next.session_origin(), Some(first.execution.id.as_str()));
    assert_eq!(next.execution.session_id, first.execution.session_id);
    assert_eq!(next.task, "self-contained task\nkeep going");
}

#[test]
fn messaging_a_failed_followup_keeps_the_original_session_and_last_result() {
    let (_temp, source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let mut first = runtime.jobs().unwrap().remove(0);
    // An in-place follow-up needs a live private checkout. Reclamation
    // intentionally forks the session into the new writer's directory.
    prepare_edit_job(&mut runtime, &mut first);
    record_session(&runtime, &first.execution);
    let path = Path::new(&first.execution.worktree);
    fs::write(path.join("tracked.txt"), "first result").unwrap();
    let head = workspace::snapshot_node_for_run(path, &source, "task", Some(&runtime.state.run_id))
        .unwrap();
    if let Some(store) = runtime.environments().unwrap() {
        let input = store.load_record_metadata(&first.execution.id, "before").unwrap();
        store.seal(path, &input, &head).unwrap();
    }
    runtime
        .finish(&first.execution, Ok((head.clone(), "completed".into())))
        .unwrap();
    assert_eq!(runtime.state.nodes["task"].status, "completed");
    runtime.intervene("task", "second turn").unwrap();
    let failed = runtime.jobs().unwrap().remove(0);
    assert_eq!(failed.execution.session_id, first.execution.session_id);
    assert_eq!(failed.execution.worktree, first.execution.worktree);
    assert_eq!(failed.session_origin(), Some(first.execution.id.as_str()));
    runtime
        .finish(&failed.execution, Err("Provider failed".into()))
        .unwrap();
    runtime.jobs().unwrap();
    runtime.intervene("task", "try again").unwrap();
    let next = runtime.jobs().unwrap().remove(0);
    assert_eq!(runtime.state.nodes["task"].status, "running");
    assert_eq!(next.execution.before, head);
    assert_eq!(next.execution.attempt, 3);
    assert_eq!(next.task, "second turn\n\ntry again");
    assert_eq!(next.execution.session_id, failed.execution.session_id);
    assert_eq!(next.execution.worktree, failed.execution.worktree);
    assert_eq!(next.session_origin(), Some(first.execution.id.as_str()));
    assert_eq!(runtime.state.executions[1].status, "failed");
}

#[test]
fn mid_run_intervention_on_a_completed_node_keeps_worktree_semantics() {
    let graph = Graph {
        nodes: vec![
            Node {
                isolated_workspace: None,
                id: "parent".into(),
                task: "parent".into(),
            },
            Node {
                isolated_workspace: None,
                id: "child".into(),
                task: "child".into(),
            },
        ],
        edges: vec![Edge {
            from: "parent".into(),
            to: "child".into(),
            feedback: false,
        }],
    };
    let (_temp, source, mut runtime) = setup(false, graph);
    workspace::remove_shadow_repo(&source).unwrap();
    runtime.approve().unwrap();
    let mut parent = runtime.jobs().unwrap().remove(0);
    assert_admitted_source(&mut runtime, &mut parent);
    let path = Path::new(&parent.execution.worktree);
    workspace::prepare(&source, path, &parent.execution.before, &[]).unwrap();
    fs::write(path.join("parent.txt"), "parent").unwrap();
    let head =
        workspace::snapshot_node_for_run(path, &source, "parent", Some(&runtime.state.run_id))
            .unwrap();
    record_session(&runtime, &parent.execution);
    runtime
        .finish(&parent.execution, Ok((head, "completed".into())))
        .unwrap();
    // The Run is still executing, so a completed-node message keeps worktree
    // (and downstream invalidation) semantics instead of source-direct editing.
    assert_ne!(runtime.state.phase, "completed");
    runtime.intervene("parent", "again").unwrap();
    let retry = runtime.jobs().unwrap().remove(0);
    assert!(!retry.in_source());
    assert_ne!(Path::new(&retry.execution.worktree), source);
}

#[test]
fn failed_node_intervention_resumes_running_phase_and_clears_needs_attention() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let job = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(&job.execution, Err("Model error".into()))
        .unwrap();
    runtime.jobs().unwrap();
    assert_eq!(runtime.state.phase, "needs_attention");
    assert_eq!(runtime.state.nodes["task"].status, "failed");

    // Intervening sets the node to dirty and transitions phase to running
    runtime.intervene("task", "retry please").unwrap();
    assert_eq!(runtime.state.nodes["task"].status, "dirty");
    assert_eq!(runtime.state.phase, "running");

    // Replay the real admission against a stale phase, without inserting
    // another Started with the same execution identity.
    let mut stale = runtime.state.clone();
    stale.phase = "needs_attention".into();
    let retry_job = runtime.jobs().unwrap().remove(0);
    assert_eq!(runtime.state.nodes["task"].status, "running");
    assert_eq!(runtime.state.phase, "running");

    for event in &runtime.state.events[stale.events.len()..] {
        crate::model::apply(&mut stale, event);
    }
    assert_eq!(stale.phase, "running");

    runtime.state.phase = "needs_attention".into();
    runtime
        .emit(EventKind::Steered {
            identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
            execution_id: retry_job.execution.id.clone(),
            node: "task".into(),
            instruction: "steer msg".into(),
            request_id: "followup".into(),
            images: None,
        })
        .unwrap();
    assert_eq!(runtime.state.phase, "running");

    runtime.state.phase = "needs_attention".into();
    let merger_exec = Execution {
        merger_target: Some(crate::model::MergerTarget::Node("task".into())),
        id: "merger-1".into(),
        node: "merge:task".into(),
        revision: 1,
        attempt: 1,
        session_id: "s1".into(),
        worktree: "w1".into(),
        before: String::new(),
        workspace_lineage: vec![],
        after: None,
        input: None,
        result: None,
        status: "running".into(),
        output: String::new(),
        output_bytes: 0,
        pid: None,
        started_at: 0,
        completed_at: None,
        metrics: None,
    };
    runtime
        .emit(EventKind::MergerStarted {
            execution: merger_exec,
        })
        .unwrap();
    assert_eq!(runtime.state.phase, "running");
}
