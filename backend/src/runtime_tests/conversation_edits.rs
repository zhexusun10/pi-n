use super::*;

#[test]
fn editing_an_earlier_serial_turn_branches_pi_and_supersedes_later_executions() {
    let (_temp, source, mut runtime) = setup(true, single());
    runtime.set_route("serial").unwrap();
    runtime.approve().unwrap();
    let first = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(
            &first.execution,
            Ok((runtime.state.base.clone(), "first".into())),
        )
        .unwrap();
    runtime.intervene("task", "second").unwrap();
    let second = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(
            &second.execution,
            Ok((runtime.state.base.clone(), "second".into())),
        )
        .unwrap();
    runtime.intervene("task", "third").unwrap();
    let third = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(
            &third.execution,
            Ok((runtime.state.base.clone(), "third".into())),
        )
        .unwrap();
    let session_dir = runtime.root.join("sessions").join(&first.execution.id);
    fs::create_dir_all(&session_dir).unwrap();
    let file = session_dir.join(format!("test_{}.jsonl", first.execution.session_id));
    let entries = [
        serde_json::json!({"type":"session", "version":3, "piNFormat":1, "piNRunId":runtime.state.run_id, "id":first.execution.session_id, "cwd":source}),
        serde_json::json!({"type":"message", "id":"root", "parentId":null, "message":{"role":"system", "content":"system"}}),
        serde_json::json!({"type":"message", "id":"one", "parentId":"root", "message":{"role":"user", "content":"self-contained task", "timestamp":first.execution.started_at}}),
        serde_json::json!({"type":"message", "id":"answer1", "parentId":"one", "message":{"role":"assistant", "content":[]}}),
        serde_json::json!({"type":"message", "id":"two", "parentId":"answer1", "message":{"role":"user", "content":"second", "timestamp":second.execution.started_at}}),
        serde_json::json!({"type":"message", "id":"answer2", "parentId":"two", "message":{"role":"assistant", "content":[]}}),
        serde_json::json!({"type":"message", "id":"three", "parentId":"answer2", "message":{"role":"user", "content":"third", "timestamp":third.execution.started_at}}),
    ];
    fs::write(
        &file,
        entries.iter().map(|e| format!("{e}\n")).collect::<String>(),
    )
    .unwrap();
    let before = fs::read(&file).unwrap();
    assert!(runtime
        .edit_node_message("task", &second.execution.id, "wrong", "edited", None)
        .is_err());
    assert_eq!(fs::read(&file).unwrap(), before);
    runtime
        .edit_node_message(
            "task",
            &second.execution.id,
            "second",
            "edited second",
            None,
        )
        .unwrap();
    let replayed = runtime.store.load(&runtime.state.run_id).unwrap();
    assert_eq!(replayed.superseded_execution_ids.len(), 2);
    assert_eq!(
        replayed.nodes["task"].edit_execution_id.as_deref(),
        Some(second.execution.id.as_str())
    );
    let marker: serde_json::Value =
        serde_json::from_str(fs::read_to_string(&file).unwrap().lines().last().unwrap()).unwrap();
    assert_eq!(marker["parentId"], "answer1");
    let edited = runtime.jobs().unwrap().remove(0);
    assert_eq!(edited.task, "edited second");
    assert_eq!(edited.execution.session_id, first.execution.session_id);
    assert_eq!(
        edited.resume_execution_id.as_deref(),
        Some(first.execution.id.as_str())
    );
    assert_eq!(edited.execution.before, second.execution.before);
    assert!(!runtime
        .state
        .superseded_execution_ids
        .contains(&edited.execution.id));
}

#[test]
fn editing_a_repeated_steer_uses_its_log_cursor_and_can_reedit_the_retained_prefix() {
    for route in ["serial", "graph"] {
        let (_temp, _source, mut runtime) = setup(true, single());
        runtime.set_route(route).unwrap();
        runtime.approve().unwrap();
        let mut first = runtime.jobs().unwrap().remove(0);
        prepare_edit_job(&mut runtime, &mut first);
        let time = first.execution.started_at;
        let session_dir = runtime.root.join("sessions").join(&first.execution.id);
        fs::create_dir_all(&session_dir).unwrap();
        let file = session_dir.join(format!("test_{}.jsonl", first.execution.session_id));
        let entries = [
            serde_json::json!({"type":"session", "version":3, "piNFormat":1, "piNRunId":runtime.state.run_id, "id":first.execution.session_id, "cwd":first.execution.worktree}),
            serde_json::json!({"type":"message", "id":"opening", "parentId":null, "message":{"role":"user", "content":first.task, "timestamp":time}}),
            serde_json::json!({"type":"message", "id":"answer", "parentId":"opening", "message":{"role":"assistant", "content":[]}}),
            serde_json::json!({"type":"message", "id":"steer-one", "parentId":"answer", "message":{"role":"user", "content":"继续 中文🚀", "timestamp":time}}),
            serde_json::json!({"type":"message", "id":"reply-one", "parentId":"steer-one", "message":{"role":"assistant", "content":[]}}),
            serde_json::json!({"type":"message", "id":"steer-two", "parentId":"reply-one", "message":{"role":"user", "content":"继续 中文🚀", "timestamp":time}}),
        ];
        let history = entries
            .iter()
            .map(|entry| format!("{entry}\n"))
            .collect::<String>();
        fs::write(&file, &history).unwrap();
        let line = |kind: &str, role: &str, text: &str| {
            format!(
                "{}\n",
                serde_json::json!({"type":kind,
            "message":{"role":role,"content":[{"type":"text","text":text}],"timestamp":time}})
            )
        };
        let mut output = line("message_end", "user", &first.task)
            + &line("message_end", "assistant", "original response");
        let earlier = output.len();
        output += &(line("message_start", "user", "继续 中文🚀")
            + &line("message_end", "user", "继续 中文🚀"));
        output += &line("message_end", "assistant", "keep this reply");
        let later = output.len();
        output += &(line("message_start", "user", "继续 中文🚀")
            + &line("message_end", "user", "继续 中文🚀"));
        runtime
            .emit(EventKind::Output {
                execution_id: first.execution.id.clone(),
                text: output,
            })
            .unwrap();
        for _ in 0..2 {
            runtime
                .emit(EventKind::Steered {
                    execution_id: first.execution.id.clone(),
                    node: "task".into(),
                    instruction: "继续 中文🚀".into(),
                    request_id: None,
                    images: None,
                })
                .unwrap();
        }
        assert!(runtime
            .edit_node_message("task", &first.execution.id, "继续 中文🚀", "wrong", None)
            .is_err());
        assert!(runtime
            .edit_node_message_at(
                "task",
                &first.execution.id,
                "继续 中文🚀",
                "wrong",
                None,
                None,
                Some(later + 1)
            )
            .is_err());
        assert!(
            runtime.state.execution_stop_requests.is_empty(),
            "invalid or ambiguous edits must not stop the writer"
        );
        assert_eq!(fs::read_to_string(&file).unwrap(), history);
        runtime
            .edit_node_message_at(
                "task",
                &first.execution.id,
                "继续 中文🚀",
                "edited later",
                None,
                None,
                Some(later),
            )
            .unwrap();
        let marker: serde_json::Value =
            serde_json::from_str(fs::read_to_string(&file).unwrap().lines().last().unwrap())
                .unwrap();
        assert_eq!(
            marker["parentId"], "reply-one",
            "the second identical message was selected"
        );
        runtime
            .emit(EventKind::Failed {
                node: "task".into(),
                execution_id: Some(first.execution.id.clone()),
                error: "stopped".into(),
                output_bytes: 0,
                metrics: None,
            })
            .unwrap();
        let next = runtime.jobs().unwrap().remove(0);
        // Pi appends the replacement onto the newly selected branch.
        use std::io::Write;
        let replacement = serde_json::json!({"type":"message", "id":"replacement", "parentId":marker["id"],
            "message":{"role":"user","content":"edited later","timestamp":next.execution.started_at}});
        writeln!(
            fs::OpenOptions::new().append(true).open(&file).unwrap(),
            "{replacement}"
        )
        .unwrap();
        runtime.emit(EventKind::Output { execution_id: next.execution.id.clone(), text: format!("{}\n", serde_json::json!({
            "type":"message_end", "message":{"role":"user","content":"edited later","timestamp":next.execution.started_at}
        })) }).unwrap();
        let checkpoint = runtime.store.load(&runtime.state.run_id).unwrap();
        assert!(
            matches!(&checkpoint.events.iter().rev().find(|event| matches!(event.kind, EventKind::ConversationEdited { .. })).unwrap().kind,
            EventKind::ConversationEdited { from_output_offset: Some(end), .. } if *end == later)
        );
        runtime.state = checkpoint;
        let before_invalid = fs::read_to_string(&file).unwrap();
        assert!(runtime
            .edit_node_message_at(
                "task",
                &first.execution.id,
                "继续 中文🚀",
                "abandoned",
                None,
                None,
                Some(later)
            )
            .is_err());
        assert!(!runtime
            .state
            .execution_stop_requests
            .contains(&next.execution.id));
        assert_eq!(fs::read_to_string(&file).unwrap(), before_invalid);
        let opening_sequence = runtime
            .state
            .events
            .iter()
            .rev()
            .find(|event| matches!(event.kind, EventKind::ConversationEdited { .. }))
            .unwrap()
            .sequence;
        runtime
            .edit_node_message(
                "task",
                &next.execution.id,
                "edited later",
                "edited replacement opening",
                None,
            )
            .unwrap();
        assert!(
            matches!(&runtime.state.events.last().unwrap().kind, EventKind::ConversationEdited {
            from_event_sequence, from_output_offset: Some(0), ..
        } if *from_event_sequence == opening_sequence),
            "editing the replacement prompt must replace, not append to, its human event"
        );
        runtime
            .edit_node_message_at(
                "task",
                &first.execution.id,
                "继续 中文🚀",
                "edited earlier",
                None,
                None,
                Some(earlier),
            )
            .unwrap();
        let marker: serde_json::Value =
            serde_json::from_str(fs::read_to_string(&file).unwrap().lines().last().unwrap())
                .unwrap();
        assert_eq!(
            marker["parentId"], "answer",
            "the retained earlier message remains editable"
        );
        assert_eq!(runtime.state.graph.nodes[0].task, "self-contained task");
        assert!(
            matches!(&runtime.store.load(&runtime.state.run_id).unwrap().events.last().unwrap().kind,
            EventKind::ConversationEdited { from_output_offset: Some(end), first_turn: false, .. } if *end == earlier)
        );
        // The surrounding task bubble has no log cursor; a uniquely retained
        // opening turn must still be editable after editing a Steer.
        runtime
            .edit_node_message(
                "task",
                &first.execution.id,
                "self-contained task",
                "edited opening",
                None,
            )
            .unwrap();
        assert_eq!(runtime.state.graph.nodes[0].task, "edited opening");
        assert!(matches!(
            &runtime
                .store
                .load(&runtime.state.run_id)
                .unwrap()
                .events
                .last()
                .unwrap()
                .kind,
            EventKind::ConversationEdited {
                from_output_offset: Some(0),
                first_turn: true,
                ..
            }
        ));
    }
}

#[test]
fn reordered_execution_edits_keep_only_prior_deliveries_after_replay() {
    use serde_json::json;
    let (_temp, _, mut runtime) = setup(true, single());
    runtime.set_route("serial").unwrap();
    runtime.approve().unwrap();
    let job = runtime.jobs().unwrap().remove(0);
    let e = &job.execution;
    let start = runtime.state.events.iter().find(|event| matches!(
        &event.kind, EventKind::Started { execution, .. } if execution.id == e.id
    )).unwrap().sequence;
    let mut submissions = BTreeMap::new();
    // The last two submissions overtake an earlier Follow-up. Bodies and
    // timestamps, even after Pi's rewrite, cannot distinguish these rows.
    for id in ["later", "selected", "second", "withdrawn", "first"] {
        runtime.emit(EventKind::Steered {
            execution_id: e.id.clone(), node: e.node.clone(), request_id: Some(id.into()),
            instruction: "same".into(), images: None,
        }).unwrap();
        submissions.insert(id, runtime.state.events.last().unwrap().sequence);
    }
    runtime.emit(EventKind::SteersWithdrawn {
        execution_id: e.id.clone(), message_sequences: vec![submissions["withdrawn"]],
    }).unwrap();
    let dir = runtime.root.join("sessions").join(&e.id);
    fs::create_dir_all(&dir).unwrap();
    let file = dir.join(format!("test_{}.jsonl", e.session_id));
    let header = json!({"type":"session", "version":3, "piNFormat":1, "piNRunId":runtime.state.run_id,
        "id":e.session_id, "cwd":e.worktree});
    let mut history = format!("{header}\n");
    let mut output = String::from("启动🚀\r\n");
    let mut parent = None;
    let mut offsets = BTreeMap::new();
    for id in ["opening", "first", "withdrawn", "second", "selected", "later"] {
        let content = match id {
            "opening" => json!(job.task),
            "second" => json!([{"type":"image","mimeType":"image/png","data":"AAAA"}]),
            _ => json!("改写🚀"),
        };
        let message = json!({"role":"user","content":content,"timestamp":e.started_at});
        let entry = json!({"type":"message","id":id,"parentId":parent,"message":message});
        history += &format!("{entry}\n");
        parent = Some(id);
        offsets.insert(id, output.len());
        for kind in ["message_start", "message_end"] {
            let mut frame = json!({"type":kind,"message":message});
            if id != "opening" {
                frame["piNRequestId"] = json!(id);
            }
            if id == "first" && kind == "message_start" {
                frame["message"]["content"] = json!("before message_end");
            }
            output += &format!("{frame}\r\n");
        }
    }
    fs::write(&file, history).unwrap();
    runtime.emit(EventKind::Output { execution_id: e.id.clone(), text: output }).unwrap();
    for (id, text, kept) in [
        ("selected", "改写🚀", vec![submissions["first"], submissions["second"]]),
        ("second", "", vec![submissions["first"]]),
        ("first", "before message_end", vec![]),
    ] {
        runtime.edit_node_message_at("task", &e.id, text, "replacement", None, None, Some(offsets[id])).unwrap();
        runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
        let edit = serde_json::to_value(&runtime.state.events.last().unwrap().kind).unwrap();
        assert_eq!(edit["from_event_sequence"], start);
        assert_eq!(edit["from_output_offset"], offsets[id]);
        assert_eq!(edit["retained_steer_sequences"], json!(kept));
    }

    // A fork can display this prefix, but a version selector cannot grant
    // write access to the former session or stop the new writer.
    let mut fork = e.clone();
    fork.id = Uuid::new_v4().to_string();
    fork.session_id = Uuid::new_v4().to_string();
    runtime.emit(EventKind::Started {
        execution: fork.clone(), message_sequences: None, fresh_restart: false,
    }).unwrap();
    let before = fs::read(&file).unwrap();
    for (version, offset) in [(None, Some(offsets["opening"])), (Some(0), None)] {
        assert!(runtime.edit_node_message_at("task", &e.id, &job.task, "wrong session", None,
            version, offset).is_err());
    }
    assert!(!runtime.state.execution_stop_requests.contains(&fork.id));
    assert_eq!(fs::read(file).unwrap(), before);
}

#[test]
fn a_text_only_edit_scans_only_the_retained_prefix() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.set_route("serial").unwrap();
    runtime.approve().unwrap();
    let first = runtime.jobs().unwrap().remove(0);
    let time = first.execution.started_at;
    let session_dir = runtime.root.join("sessions").join(&first.execution.id);
    fs::create_dir_all(&session_dir).unwrap();
    let file = session_dir.join(format!("test_{}.jsonl", first.execution.session_id));
    let entries = [
        serde_json::json!({"type":"session", "version":3, "piNFormat":1, "piNRunId":runtime.state.run_id, "id":first.execution.session_id, "cwd":first.execution.worktree}),
        serde_json::json!({"type":"message", "id":"opening", "parentId":null, "message":{"role":"user", "content":first.task, "timestamp":time}}),
        serde_json::json!({"type":"message", "id":"answer", "parentId":"opening", "message":{"role":"assistant", "content":[]}}),
        serde_json::json!({"type":"message", "id":"steer-one", "parentId":"answer", "message":{"role":"user", "content":"again", "timestamp":time}}),
        serde_json::json!({"type":"message", "id":"reply-one", "parentId":"steer-one", "message":{"role":"assistant", "content":[]}}),
        serde_json::json!({"type":"message", "id":"steer-two", "parentId":"reply-one", "message":{"role":"user", "content":"again", "timestamp":time}}),
    ];
    fs::write(
        &file,
        entries
            .iter()
            .map(|entry| format!("{entry}\n"))
            .collect::<String>(),
    )
    .unwrap();
    let line = |kind: &str, role: &str, text: &str| {
        format!(
            "{}\n",
            serde_json::json!({"type":kind,
        "message":{"role":role,"content":[{"type":"text","text":text}],"timestamp":time}})
        )
    };
    let mut output =
        line("message_end", "user", &first.task) + &line("message_end", "assistant", "answer");
    let earlier = output.len();
    output += &line("message_end", "user", "again");
    let later = output.len();
    output += &line("message_end", "user", "again");
    runtime
        .emit(EventKind::Output {
            execution_id: first.execution.id.clone(),
            text: output,
        })
        .unwrap();
    // The first edit keeps only the prefix before the second identical turn.
    runtime
        .edit_node_message_at(
            "task",
            &first.execution.id,
            "again",
            "edited later",
            None,
            None,
            Some(later),
        )
        .unwrap();
    runtime
        .emit(EventKind::Failed {
            node: "task".into(),
            execution_id: Some(first.execution.id.clone()),
            error: "stopped".into(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
    runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
    // A text-only edit must see the first turn once (the second is abandoned and
    // must not be read), resolving instead of reporting an ambiguous match.
    runtime
        .edit_node_message("task", &first.execution.id, "again", "edited earlier", None)
        .unwrap();
    assert!(
        matches!(&runtime.store.load(&runtime.state.run_id).unwrap().events.last().unwrap().kind,
        EventKind::ConversationEdited { from_output_offset: Some(end), .. } if *end == earlier)
    );
}

#[test]
fn editing_a_consumed_steer_keeps_the_opening_task_and_branches_at_the_steer() {
    for route in ["serial", "graph"] {
        for running in [true, false] {
            let (_temp, _source, mut runtime) = setup(true, single());
            runtime.set_route(route).unwrap();
            runtime.approve().unwrap();
            let mut first = runtime.jobs().unwrap().remove(0);
            prepare_edit_job(&mut runtime, &mut first);
            for instruction in ["earlier steer", "steer this work"] {
                runtime
                    .emit(EventKind::Steered {
                        execution_id: first.execution.id.clone(),
                        node: "task".into(),
                        instruction: instruction.into(),
                        request_id: None,
                        images: None,
                    })
                    .unwrap();
            }
            let steer_sequence = runtime.state.events.last().unwrap().sequence;
            let session_dir = runtime.root.join("sessions").join(&first.execution.id);
            fs::create_dir_all(&session_dir).unwrap();
            let file = session_dir.join(format!("test_{}.jsonl", first.execution.session_id));
            let entries = [
                serde_json::json!({"type":"session", "version":3, "piNFormat":1, "piNRunId":runtime.state.run_id, "id":first.execution.session_id, "cwd":first.execution.worktree}),
                serde_json::json!({"type":"message", "id":"opening", "parentId":null, "message":{"role":"user", "content":first.task, "timestamp":first.execution.started_at}}),
                serde_json::json!({"type":"message", "id":"answer", "parentId":"opening", "message":{"role":"assistant", "content":[]}}),
                serde_json::json!({"type":"message", "id":"earlier-steer", "parentId":"answer", "message":{"role":"user", "content":"earlier steer", "timestamp":first.execution.started_at}}),
                serde_json::json!({"type":"message", "id":"steer", "parentId":"earlier-steer", "message":{"role":"user", "content":"steer this work", "timestamp":first.execution.started_at}}),
            ];
            let history = entries
                .iter()
                .map(|entry| format!("{entry}\n"))
                .collect::<String>();
            fs::write(&file, &history).unwrap();
            if !running {
                runtime
                    .finish(
                        &first.execution,
                        Ok((runtime.latest_source_head().to_string(), "done".into())),
                    )
                    .unwrap();
            }
            let original_goal = runtime.state.original_goal.clone();
            let original_task = runtime.state.graph.nodes[0].task.clone();
            runtime
                .edit_node_message(
                    "task",
                    &first.execution.id,
                    "steer this work",
                    "edited steer",
                    None,
                )
                .unwrap();
            let replayed = runtime.store.load(&runtime.state.run_id).unwrap();
            assert_eq!(
                replayed.original_goal, original_goal,
                "{route}, running={running}"
            );
            assert_eq!(replayed.graph.nodes[0].task, original_task);
            assert!(matches!(&replayed.events.last().unwrap().kind,
                EventKind::ConversationEdited { first_turn: false, from_event_sequence, .. } if *from_event_sequence == steer_sequence));
            let branched = fs::read_to_string(&file).unwrap();
            assert!(
                branched.starts_with(&history),
                "the abandoned branch is retained"
            );
            let marker: serde_json::Value =
                serde_json::from_str(branched.lines().last().unwrap()).unwrap();
            assert_eq!(marker["parentId"], "earlier-steer");
            if running {
                assert!(runtime
                    .state
                    .execution_stop_requests
                    .contains(&first.execution.id));
                runtime
                    .emit(EventKind::Failed {
                        node: "task".into(),
                        execution_id: Some(first.execution.id.clone()),
                        error: "stopped for edit".into(),
                        output_bytes: 0,
                        metrics: None,
                    })
                    .unwrap();
                assert_eq!(runtime.state.nodes["task"].status, "dirty");
            }
            // Reload the authoritative state before dispatching the replacement.
            runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
            let edited = runtime.jobs().unwrap().remove(0);
            assert_eq!(edited.task, "edited steer");
            assert_eq!(edited.execution.session_id, first.execution.session_id);
            assert!(runtime
                .state
                .superseded_execution_ids
                .contains(&first.execution.id));
        }
    }
}

#[cfg(not(feature = "fixture"))]
#[test]
fn editing_a_node_turn_retires_the_runs_parked_serial_shell() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.set_route("serial").unwrap();
    runtime.approve().unwrap();
    let first = runtime.jobs().unwrap().remove(0);
    let session_dir = runtime.root.join("sessions").join(&first.execution.id);
    fs::create_dir_all(&session_dir).unwrap();
    let file = session_dir.join(format!("test_{}.jsonl", first.execution.session_id));
    fs::write(&file, [
        serde_json::json!({"type":"session", "version":3, "piNFormat":1, "piNRunId":runtime.state.run_id, "id":first.execution.session_id, "cwd":first.execution.worktree}),
        serde_json::json!({"type":"message", "id":"opening", "parentId":null, "message":{"role":"user", "content":first.task, "timestamp":first.execution.started_at}}),
        serde_json::json!({"type":"message", "id":"answer", "parentId":"opening", "message":{"role":"assistant", "content":[]}}),
    ].iter().map(|entry| format!("{entry}\n")).collect::<String>()).unwrap();
    runtime
        .finish(&first.execution, Ok((String::new(), "answer".into())))
        .unwrap();
    let tree = crate::engine::park_test_shell(&runtime.state.run_id, &first.execution.session_id);
    assert!(tree.has_live_members());
    runtime
        .edit_node_message(
            "task",
            &first.execution.id,
            &first.task,
            "edited opening",
            None,
        )
        .unwrap();
    // A parked shell holds the pre-edit conversation in memory, so the next turn
    // must cold-launch and re-read the branched Pi session file.
    assert!(
        !tree.has_live_members(),
        "a history edit must drain the parked shell"
    );
    crate::engine::stop_lingering_for_run(&runtime.state.run_id);
}

#[test]
fn editing_an_execution_opened_by_queued_node_messaged_replaces_that_claimed_event() {
    let (_temp, _source, mut runtime) = setup(
        true,
        Graph {
            nodes: vec![
                Node {
                    isolated_workspace: None,
                    id: "upstream".into(),
                    task: "u".into(),
                },
                Node {
                    isolated_workspace: None,
                    id: "worker".into(),
                    task: "w".into(),
                },
            ],
            edges: vec![Edge {
                from: "upstream".into(),
                to: "worker".into(),
                feedback: false,
            }],
        },
    );
    runtime.approve().unwrap();
    let mut u1 = runtime.jobs().unwrap().remove(0);
    assert_eq!(u1.execution.node, "upstream");
    prepare_edit_job(&mut runtime, &mut u1);
    // Queue a NodeMessaged turn on `worker` while it waits on `upstream`.
    assert!(runtime
        .queue_waiting_node_message("worker", "queued follow-up", None, None, false)
        .unwrap());
    let queued_seq = runtime.state.events.last().unwrap().sequence;
    runtime
        .finish(&u1.execution, Ok((u1.execution.before.clone(), "u1".into())))
        .unwrap();
    let w1 = runtime.jobs().unwrap().remove(0);
    assert_eq!(w1.execution.node, "worker");
    let session_dir = runtime.root.join("sessions").join(&w1.execution.id);
    fs::create_dir_all(&session_dir).unwrap();
    let file = session_dir.join(format!("test_{}.jsonl", w1.execution.session_id));
    let history = [
        serde_json::json!({"type":"session", "version":3, "piNFormat":1, "piNRunId":runtime.state.run_id, "id":w1.execution.session_id, "cwd":w1.execution.worktree}),
        serde_json::json!({"type":"message", "id":"m1", "parentId":null, "message":{"role":"user", "content":"w\n\nqueued follow-up", "timestamp":w1.execution.started_at}}),
        serde_json::json!({"type":"message", "id":"a1", "parentId":"m1", "message":{"role":"assistant", "content":[]}}),
    ]
    .iter()
    .map(|entry| format!("{entry}\n"))
    .collect::<String>();
    fs::write(&file, &history).unwrap();
    // Edit the active (running) execution so it branches directly rather than
    // entering post-publication source-direct follow-up mode.
    runtime
        .edit_node_message(
            "worker",
            &w1.execution.id,
            "w\n\nqueued follow-up",
            "edited queued",
            None,
        )
        .unwrap();
    assert!(
        matches!(
            &runtime.state.events.last().unwrap().kind,
            EventKind::ConversationEdited {
                from_event_sequence,
                ..
            } if *from_event_sequence == queued_seq
        ),
        "editing a turn opened by a claimed NodeMessaged must replace that queued sequence"
    );
}

#[test]
fn editing_a_running_node_stops_its_execution_and_branches_from_the_start() {
    let (_temp, source, mut runtime) = setup(true, single());
    runtime.set_route("serial").unwrap();
    runtime.approve().unwrap();
    let first = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(
            &first.execution,
            Ok((runtime.state.base.clone(), "first".into())),
        )
        .unwrap();
    runtime.intervene("task", "second").unwrap();
    let second = runtime.jobs().unwrap().remove(0);
    // The follow-up execution is still running when the opening prompt is edited.
    let session_dir = runtime.root.join("sessions").join(&first.execution.id);
    fs::create_dir_all(&session_dir).unwrap();
    let file = session_dir.join(format!("test_{}.jsonl", first.execution.session_id));
    let entries = [
        serde_json::json!({"type":"session", "version":3, "piNFormat":1, "piNRunId":runtime.state.run_id, "id":first.execution.session_id, "cwd":source}),
        serde_json::json!({"type":"message", "id":"root", "parentId":null, "message":{"role":"system", "content":"system"}}),
        serde_json::json!({"type":"message", "id":"one", "parentId":"root", "message":{"role":"user", "content":"self-contained task", "timestamp":first.execution.started_at}}),
        serde_json::json!({"type":"message", "id":"answer1", "parentId":"one", "message":{"role":"assistant", "content":[]}}),
        serde_json::json!({"type":"message", "id":"two", "parentId":"answer1", "message":{"role":"user", "content":"second", "timestamp":second.execution.started_at}}),
    ];
    let original = entries.iter().map(|e| format!("{e}\n")).collect::<String>();
    fs::write(&file, &original).unwrap();
    let edit = |runtime: &mut Runtime| {
        runtime.edit_node_message(
            "task",
            &first.execution.id,
            "self-contained task",
            "new goal",
            None,
        )
    };
    use crate::process_control as processes;
    let session = &first.execution.session_id;
    let access = processes::session_access(session).unwrap();
    let gate = access.lock().unwrap();
    // Setup can be between spawn and registration. An edit must refuse
    // without blocking on the setup guard or changing history or stop intent.
    assert!(edit(&mut runtime).is_err());
    assert_eq!(fs::read_to_string(&file).unwrap(), original);
    assert!(runtime.state.execution_stop_requests.is_empty());
    let spawn = |owner: &str, session: &str| {
        let mut command = std::process::Command::new(crate::native::trusted_node().unwrap());
        command.args(["-e", "setTimeout(()=>{}, 30000)"]);
        processes::configure_command(&mut command);
        processes::with_owner(owner, || {
            processes::spawn_tracked(&mut command, Some(session)).unwrap()
        })
    };
    let owner = processes::execution_owner(&runtime.state.run_id, "task", &second.execution.id);
    let (mut child, tree) = spawn(&owner, session);
    processes::reassign_owner(&tree, &format!("linger:{session}")).unwrap();
    drop(gate);
    let other_session = Uuid::new_v4().to_string();
    let (mut unrelated, other_tree) = spawn(&other_session, &other_session);
    let edited = edit(&mut runtime);
    let writer_stopped = !tree.has_live_members();
    #[cfg(windows)]
    let writer_stopped = writer_stopped && child.try_wait().unwrap().is_some();
    let unrelated_running = unrelated.try_wait().unwrap().is_none();
    tree.terminate();
    other_tree.terminate();
    child.wait().unwrap();
    unrelated.wait().unwrap();
    edited.unwrap();
    assert!(writer_stopped && unrelated_running);
    // The live execution is stopped (recorded request) and superseded, and the
    // node waits to rerun from the branched opening turn.
    assert!(runtime
        .state
        .execution_stop_requests
        .contains(&second.execution.id));
    assert!(runtime
        .state
        .superseded_execution_ids
        .contains(&second.execution.id));
    assert_eq!(runtime.state.nodes["task"].status, "dirty");
    assert_eq!(runtime.state.graph.nodes[0].task, "new goal");
    let marker: serde_json::Value =
        serde_json::from_str(fs::read_to_string(&file).unwrap().lines().last().unwrap()).unwrap();
    assert_eq!(marker["parentId"], "root");
    assert!(
        runtime.jobs().unwrap().is_empty(),
        "wait for the backend worker too"
    );
    // The persisted stop must defeat a result already queued by the old worker.
    runtime
        .finish(&second.execution, Ok((String::new(), "old response".into())))
        .unwrap();
    assert_eq!(runtime.state.nodes["task"].status, "dirty");
    let edited = runtime.jobs().unwrap().remove(0);
    assert_eq!(edited.task, "new goal");
    assert_eq!(edited.execution.session_id, first.execution.session_id);
    assert_eq!(
        edited.resume_execution_id.as_deref(),
        Some(first.execution.id.as_str())
    );
    assert!(!runtime
        .state
        .superseded_execution_ids
        .contains(&edited.execution.id));
}

#[test]
fn editing_serial_slash_turns_uses_the_selected_pi_entry_not_the_command_spelling() {
    for (goal, replacement, literal) in [
        (false, "/goal discuss this again", true),
        (true, "/goal discuss this again", false),
        (true, "/fast on", true),
        (true, "/goal", true),
    ] {
        let text = "/goal discuss this";
        let mut graph = single();
        graph.nodes[0].task = text.into();
        let (_temp, source, mut runtime) = setup(true, graph);
        runtime.set_route("serial").unwrap();
        runtime.approve().unwrap();
        let first = runtime.jobs().unwrap().remove(0);
        runtime.finish(&first.execution, Ok((String::new(), "done".into()))).unwrap();
        let session = runtime.root.join("sessions").join(&first.execution.id);
        fs::create_dir_all(&session).unwrap();
        let header = serde_json::json!({"type":"session", "version":3, "piNFormat":1, "piNRunId":runtime.state.run_id,
            "id":first.execution.session_id, "cwd":source});
        let user = serde_json::json!({"type":"message", "id":"turn", "parentId":null, "message":{
            "role":"user", "content":text, "timestamp":first.execution.started_at, "piNGoal":goal}});
        fs::write(session.join(format!("test_{}.jsonl", first.execution.session_id)), format!("{header}\n{user}\n")).unwrap();
        runtime.edit_node_message("task", &first.execution.id, text, replacement, None).unwrap();
        let next = runtime.jobs().unwrap().remove(0);
        assert_eq!(next.task, replacement);
        assert_eq!(next.literal_slash, literal, "goal={goal}, replacement={replacement}");
    }
}

#[test]
fn editing_serial_initial_turn_updates_goal_without_replacing_the_run() {
    let (_temp, source, mut runtime) = setup(true, single());
    runtime.set_route("serial").unwrap();
    runtime.approve().unwrap();
    let first = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(
            &first.execution,
            Ok((runtime.state.base.clone(), "completed".into())),
        )
        .unwrap();
    let session_dir = runtime.root.join("sessions").join(&first.execution.id);
    fs::create_dir_all(&session_dir).unwrap();
    let file = session_dir.join(format!("test_{}.jsonl", first.execution.session_id));
    fs::write(&file, [
        serde_json::json!({"type":"session", "version":3, "piNFormat":1, "piNRunId":runtime.state.run_id, "id":first.execution.session_id, "cwd":source}),
        serde_json::json!({"type":"message", "id":"root", "parentId":null, "message":{"role":"system", "content":"system"}}),
        serde_json::json!({"type":"message", "id":"first", "parentId":"root", "message":{"role":"user", "content":"self-contained task", "timestamp":first.execution.started_at}}),
    ].iter().map(|e| format!("{e}\n")).collect::<String>()).unwrap();
    let run_id = runtime.state.run_id.clone();
    runtime
        .edit_node_message(
            "task",
            &first.execution.id,
            "self-contained task",
            "new goal",
            None,
        )
        .unwrap();
    assert_eq!(runtime.state.run_id, run_id);
    assert_eq!(runtime.state.original_goal, "new goal");
    assert_eq!(runtime.state.graph.nodes[0].task, "new goal");
    let next = runtime.jobs().unwrap().remove(0);
    assert_eq!(next.task, "new goal");
    assert_eq!(next.execution.session_id, first.execution.session_id);
}

#[test]
fn editing_graph_node_uses_earlier_checkpoint_and_propagates_change() {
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
    let mut first = runtime.jobs().unwrap().remove(0);
    prepare_edit_job(&mut runtime, &mut first);
    runtime
        .finish(
            &first.execution,
            Ok((first.execution.before.clone(), "first".into())),
        )
        .unwrap();
    let child = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(
            &child.execution,
            Ok((first.execution.before.clone(), "child".into())),
        )
        .unwrap();
    runtime.intervene("parent", "later").unwrap();
    let later = runtime.jobs().unwrap().remove(0);
    runtime
        .finish(
            &later.execution,
            Ok((first.execution.before.clone(), "later".into())),
        )
        .unwrap();
    // The follow-up returned the same result, so the descendant stays valid.
    assert_eq!(runtime.state.nodes["child"].status, "completed");
    let session_dir = runtime.root.join("sessions").join(&first.execution.id);
    fs::create_dir_all(&session_dir).unwrap();
    fs::create_dir_all(&first.execution.worktree).unwrap();
    let file = session_dir.join(format!("test_{}.jsonl", first.execution.session_id));
    fs::write(&file, [
        serde_json::json!({"type":"session", "version":3, "piNFormat":1, "piNRunId":runtime.state.run_id, "id":first.execution.session_id, "cwd":first.execution.worktree}),
        serde_json::json!({"type":"message", "id":"start", "parentId":null, "message":{"role":"user", "content":"parent", "timestamp":first.execution.started_at}}),
        serde_json::json!({"type":"message", "id":"answer", "parentId":"start", "message":{"role":"assistant", "content":[]}}),
        serde_json::json!({"type":"message", "id":"next", "parentId":"answer", "message":{"role":"user", "content":"later", "timestamp":later.execution.started_at}}),
    ].iter().map(|e| format!("{e}\n")).collect::<String>()).unwrap();
    let held_batch = runtime.state.private_batch.clone();
    runtime
        .edit_node_message(
            "parent",
            &first.execution.id,
            "parent",
            "edited parent",
            None,
        )
        .unwrap();
    assert_eq!(runtime.state.private_batch, held_batch);
    assert_eq!(
        runtime
            .store
            .load(&runtime.state.run_id)
            .unwrap()
            .private_batch,
        held_batch
    );
    assert_eq!(runtime.state.graph.nodes[0].task, "edited parent");
    assert_eq!(
        runtime.state.nodes["parent"].head.as_deref(),
        Some(first.execution.before.as_str())
    );
    // The edited run has not finished, so the descendant is still valid.
    assert_eq!(runtime.state.nodes["child"].status, "completed");
    assert!(runtime
        .state
        .superseded_execution_ids
        .contains(&first.execution.id));
    assert!(!runtime
        .state
        .superseded_execution_ids
        .contains(&child.execution.id));
    assert!(runtime
        .state
        .superseded_execution_ids
        .contains(&later.execution.id));
    let new_job = runtime.jobs().unwrap().remove(0);
    assert!(
        runtime.state.publication.is_none(),
        "history edits must not publish an unedited subset first"
    );
    assert_ne!(
        new_job.execution.worktree, first.execution.worktree,
        "a history edit cannot overwrite the unedited descendant's unpublished view"
    );
    assert_eq!(
        new_job.session_fork.as_ref().unwrap().id,
        first.execution.id
    );
    assert_eq!(new_job.execution.before, first.execution.before);
    assert_eq!(new_job.task, "edited parent");
    // The edited run changed the result, so the descendant recomputes.
    runtime
        .finish(
            &new_job.execution,
            Ok(("changed-parent".into(), "edited".into())),
        )
        .unwrap();
    assert_eq!(
        runtime.state.nodes["parent"].head.as_deref(),
        Some("changed-parent")
    );
    assert_eq!(runtime.state.nodes["child"].status, "dirty");
}
