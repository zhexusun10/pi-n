use super::*;

#[test]
fn node_edit_reserves_the_marker_before_touching_pi_and_recovers_the_same_writer() {
    for route in ["serial", "graph"] {
        let (_temp, _, mut runtime) = setup(true, single());
        runtime.set_route(route).unwrap();
        runtime.approve().unwrap();
        let mut first = runtime.jobs().unwrap().remove(0);
        prepare_edit_job(&mut runtime, &mut first);
        finish_retained_turn(&mut runtime, &first);
        let e = &first.execution;
        let dir = runtime.node_session_directory(e).unwrap();
        let file = crate::session_branch::find_session_path(&dir, &e.session_id).unwrap().unwrap();
        let before = fs::read(&file).unwrap();
        let root = runtime.root.clone();
        let db = rusqlite::Connection::open(root.join("events.sqlite")).unwrap();
        db.execute_batch(
            "CREATE TRIGGER block_edit BEFORE INSERT ON events WHEN NEW.kind='conversation_edited'
             BEGIN SELECT RAISE(ABORT,'edit denied'); END;"
        ).unwrap();
        let interrupt = |rt: &mut Runtime| {
            rt.prepare_node_edit("task", &e.id, &first.task, "replacement", None, None, None)?
                .apply_exclusive(rt, |rt, events| -> Result<(), String> {
                    assert_eq!(fs::read(&file).unwrap(), before, "marker visible before COMMIT");
                    rt.emit_outputs(events)?;
                    // Simulate loss of the publishing task immediately after COMMIT.
                    Err("publisher stopped".into())
                })
        };
        assert!(interrupt(&mut runtime).unwrap_err().contains("edit denied"));
        assert!(runtime.store.load(&runtime.state.run_id).unwrap().pending_node_edit("task").is_none());
        assert_eq!(fs::read(&file).unwrap(), before);
        db.execute_batch("DROP TRIGGER block_edit").unwrap();
        drop(db);
        assert_eq!(interrupt(&mut runtime).unwrap_err(), "publisher stopped");
        assert_eq!(fs::read(&file).unwrap(), before);
        drop(runtime);

        let mut recovered = Runtime::open(&root).unwrap();
        let Some(EventKind::ConversationEdited { session_cut: Some(cut), .. }) =
            recovered.state.pending_node_edit("task") else { panic!("missing edit") };
        let marker = cut.marker.clone();
        let expected = [before.as_slice(), marker.as_bytes()].concat();
        let seal = cut.writer_seal;
        let view = crate::snapshot_view::snapshot_metadata(&recovered.state).unwrap();
        let projected = view["events"].as_array().unwrap().iter()
            .find(|event| event["type"] == "conversation_edited").unwrap();
        assert!(projected["session_cut"]["writer_bytes"].is_number());
        assert!(projected["session_cut"].get("marker").is_none());
        if route == "graph" {
            fs::write(&file, &expected[..before.len() + marker.len() / 2]).unwrap();
        }
        if recovered.state.paused {
            recovered.pause(false).unwrap();
        }
        let replacement = recovered.jobs().unwrap().remove(0);
        assert_eq!(replacement.task, "replacement");
        assert_eq!(replacement.writer_seal, Some(seal));
        assert_eq!(fs::read(&file).unwrap(), expected);
        assert_eq!(recovered.state.events.iter().filter(|event|
            matches!(event.kind, EventKind::ConversationEdited { .. })).count(), 1);
    }
}

#[test]
fn editing_an_earlier_serial_turn_branches_pi_and_supersedes_later_executions() {
    let (_temp, source, mut runtime) = setup(true, single());
    runtime.set_route("serial").unwrap();
    runtime.approve().unwrap();
    let first = runtime.jobs().unwrap().remove(0);
    record_session(&runtime, &first.execution);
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
        edited.session_origin(),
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
        let mut graph = single();
        graph.nodes[0].isolated_workspace = Some(false);
        let (_temp, _source, mut runtime) = setup(true, graph);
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
        for request_id in ["earlier", "later"] {
            runtime
                .emit(EventKind::Steered {
                    execution_id: first.execution.id.clone(),
                    node: "task".into(),
                    instruction: "继续 中文🚀".into(),
                    request_id: request_id.into(),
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
            execution_id: e.id.clone(), node: e.node.clone(), request_id: id.into(),
            instruction: "same".into(), images: None,
        }).unwrap();
        submissions.insert(id, runtime.state.events.last().unwrap().sequence);
    }
    runtime.emit(EventKind::NodeSteerStatus {
        execution_id: e.id.clone(), request_id: "withdrawn".into(),
        status: DeliveryStatus::Withdrawn, error: None,
    }).unwrap();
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

// A transfer copies the full JSONL, not the execution log or its receipt
// index. No Pi entry ID is available in these ordinary RPC frames.
#[cfg(feature = "fixture")]
#[test]
fn inherited_edits_cut_the_delivery_log_and_only_move_the_current_writer() {
    use crate::process_control::session_access;
    use serde_json::{json, Value};
    use std::io::Write;

    let mut plan = single();
    plan.nodes[0].isolated_workspace = Some(false);
    let (_temp, source, mut rt) = setup(true, plan);
    rt.approve().unwrap();
    let first = rt.jobs().unwrap().remove(0);
    let original = &first.execution;
    let start = rt.state.events.last().unwrap().sequence;
    let origin = feedback_workspace::history(&rt, &first, &first.task);
    let append = |path: &Path, row: Value| {
        writeln!(
            fs::OpenOptions::new().append(true).open(path).unwrap(),
            "{row}"
        )
        .unwrap();
    };
    let mut submissions = BTreeMap::new();
    for id in ["later", "selected", "kept"] {
        rt.emit(EventKind::Steered {
            execution_id: original.id.clone(),
            node: "task".into(),
            request_id: id.into(),
            instruction: "again".into(),
            images: None,
        })
        .unwrap();
        submissions.insert(id, rt.state.events.last().unwrap().sequence);
    }
    let message = json!({"role":"user","content":"again","timestamp":original.started_at});
    let mut log = format!(
        "启动🚀\r\n{}\n",
        json!({"type":"message_end",
        "message":{"role":"user","content":first.task,"timestamp":original.started_at}})
    );
    let mut offsets = BTreeMap::new();
    let mut parent = "user";
    for id in ["kept", "selected", "later"] {
        offsets.insert(id, log.len());
        log += &format!(
            "{}\r\n",
            json!({"type":"message_end","piNRequestId":id,"message":message})
        );
        append(
            &origin,
            json!({"type":"message","id":id,"parentId":parent,"message":message}),
        );
        parent = id;
    }
    rt.emit(EventKind::Output {
        execution_id: original.id.clone(),
        text: log.clone(),
    })
    .unwrap();
    rt.finish(original, Ok((String::new(), "done".into())))
        .unwrap();

    // Two own-history transfers, both appending another indistinguishable
    // user. The selected entry must be resolved in the first file only.
    let mut previous = original.clone();
    let mut sealed = Vec::new();
    let mut file = origin;
    for id in ["middle", "writer"] {
        sealed.push((file.clone(), fs::read(&file).unwrap()));
        let mut next = original.clone();
        next.id = Uuid::new_v4().to_string();
        next.session_id = Uuid::new_v4().to_string();
        rt.emit(EventKind::Started {
            execution: next.clone(),
            message_sequences: None,
            fresh_restart: false,
        })
        .unwrap();
        let dir = rt.node_session_directory(&next).unwrap();
        crate::session_branch::fork_session(
            &rt.node_session_directory(&previous).unwrap(),
            &previous.session_id,
            &source,
            &dir,
            &next.session_id,
            &source,
        )
        .unwrap();
        file = dir.join(format!("pi_n_{}.jsonl", next.session_id));
        append(
            &file,
            json!({"type":"message","id":id,"parentId":parent,"message":message}),
        );
        if id == "middle" {
            rt.finish(&next, Ok((String::new(), "done".into())))
                .unwrap();
        }
        previous = next;
        parent = id;
    }
    let writer = previous;
    let assert_sealed = || {
        for (path, bytes) in &sealed {
            assert_eq!(&fs::read(path).unwrap(), bytes);
        }
    };
    let edit = |rt: &mut Runtime, id: &str| {
        rt.edit_node_message_at(
            "task",
            &original.id,
            "again",
            id,
            None,
            None,
            Some(offsets[id]),
        )
    };
    let before = fs::read_to_string(&file).unwrap();
    // The middle session still contains the selected ID. A forged boundary
    // or a later branch that bypasses it is not evidence of inheritance.
    let (header, body) = before.split_once('\n').unwrap();
    let mut header: Value = serde_json::from_str(header).unwrap();
    header["piNInheritedEntries"] = json!(1);
    for foreign in [
        format!("{header}\n{body}"),
        before.replace(r#""parentId":"middle""#, r#""parentId":"kept""#),
    ] {
        assert_ne!(foreign, before);
        fs::write(&file, &foreign).unwrap();
        assert!(edit(&mut rt, "selected").is_err());
        assert!(rt.state.execution_stop_requests.is_empty());
        assert_eq!(fs::read_to_string(&file).unwrap(), foreign);
        assert_sealed();
    }
    fs::write(&file, &before).unwrap();
    let source_access = session_access(&original.session_id).unwrap();
    let _source_gate = source_access.lock().unwrap();
    let writer_access = session_access(&writer.session_id).unwrap();
    let gate = writer_access.lock().unwrap();
    assert!(edit(&mut rt, "selected").unwrap_err().contains("starting"));
    assert!(rt.state.execution_stop_requests.is_empty());
    assert_eq!(fs::read_to_string(&file).unwrap(), before);
    drop(gate);

    edit(&mut rt, "selected").unwrap();
    assert!(rt.state.execution_stop_requests.contains(&writer.id));
    assert_eq!(rt.state.execution_stop_requests.len(), 1);
    rt.finish(&writer, Err("stopped".into())).unwrap();
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    let check_cut = |rt: &Runtime, id: &str, writer_id: &str, kept: &[i64]| {
        assert!(matches!(rt.state.pending_node_edit("task"),
            Some(EventKind::ConversationEdited {from_execution_id, writer_execution_id:Some(w),
                from_event_sequence, from_output_offset:Some(end),retained_steer_sequences:ids,first_turn:false,..})
                if from_execution_id == &original.id && w == writer_id && *from_event_sequence == start
                    && *end == offsets[id] && ids == kept));
        let branch = rt.state.execution_branch();
        assert_eq!(branch.retained_end(&original.id), Some(offsets[id]));
        assert_eq!(branch.retained_end(writer_id), None);
        let view = crate::snapshot_view::snapshot_metadata(&rt.state).unwrap();
        let history = &view["executionHistory"];
        let window = &history["prefixes"][0];
        assert_eq!(window["executionId"], original.id);
        assert_eq!(window["endOffset"], offsets[id]);
        assert_eq!(window["editable"], false, "pending edits never grant a new writer");
        for seq in submissions.values() {
            assert_eq!(history["removedInputSequences"].as_array().unwrap().contains(&json!(seq)), !kept.contains(seq));
        }
        assert_sealed();
    };
    check_cut(&rt, "selected", &writer.id, &[submissions["kept"]]);
    let branched = fs::read_to_string(&file).unwrap();
    let marker: Value = serde_json::from_str(branched.strip_prefix(&before).unwrap()).unwrap();
    assert_eq!(marker["data"]["fromId"], "writer");
    assert_eq!(marker["parentId"], "kept");
    let replacement = rt.jobs().unwrap().remove(0);
    assert_eq!(replacement.task, "selected");
    assert_eq!(replacement.session_origin(), Some(writer.id.as_str()));
    assert_eq!(replacement.execution.session_id, writer.session_id);
    let view = crate::snapshot_view::snapshot_metadata(&rt.state).unwrap();
    assert_eq!(view["executionHistory"]["prefixes"][0]["editable"], true);
    let active = &replacement.execution;
    append(
        &file,
        json!({"type":"message","id":"replacement","parentId":marker["id"],
        "message":{"role":"user","content":"selected","timestamp":active.started_at}}),
    );
    let updated = fs::read_to_string(&file).unwrap();
    for (text, version, cursor) in [
        ("again", None, Some(offsets["selected"])),
        ("again", Some(0), None),
        (first.task.as_str(), Some(0), None),
    ] {
        assert!(
            rt.edit_node_message_at(
                "task",
                &original.id,
                text,
                "discarded",
                None,
                version,
                cursor
            )
            .is_err(),
            "accepted {text:?} version={version:?} cursor={cursor:?}"
        );
        assert!(!rt.state.execution_stop_requests.contains(&active.id));
        assert_eq!(fs::read_to_string(&file).unwrap(), updated);
    }

    // The second cut shortens the same byte/receipt prefix. Persistence
    // failure must keep the first marker and all subsequent writer progress.
    let db = rusqlite::Connection::open(rt.root.join("events.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_edit BEFORE INSERT ON events WHEN NEW.kind='conversation_edited'
        BEGIN SELECT RAISE(ABORT, 'rejected edit'); END;",
    )
    .unwrap();
    assert!(edit(&mut rt, "kept").unwrap_err().contains("rejected edit"));
    assert_eq!(fs::read_to_string(&file).unwrap(), updated);
    assert_sealed();
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    assert_eq!(
        rt.state.execution_branch().retained_end(&original.id),
        Some(offsets["selected"])
    );
    db.execute_batch("DROP TRIGGER reject_edit").unwrap();
    edit(&mut rt, "kept").unwrap();
    rt.finish(active, Err("stopped".into())).unwrap();
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    check_cut(&rt, "kept", &active.id, &[]);
    let current = fs::read_to_string(&file).unwrap();
    let marker: Value = serde_json::from_str(current.strip_prefix(&updated).unwrap()).unwrap();
    assert_eq!(marker["data"]["fromId"], "replacement");
    assert_eq!(marker["parentId"], "user");
    let next = rt.jobs().unwrap().remove(0);
    assert_eq!(next.session_origin(), Some(writer.id.as_str()));
    assert_eq!(next.task, "kept");
    assert!(rt
        .store
        .execution_log_page(&rt.state.run_id, &original.id, 0, usize::MAX)
        .unwrap()
        .content
        .starts_with(&log));
}

#[cfg(feature = "fixture")]
#[test]
fn previous_node_version_is_owned_by_its_edit_not_the_next_fresh_start() {
    use serde_json::{json, Value};
    let (_temp, _, mut rt) = setup(true, single());
    rt.set_route("serial").unwrap();
    rt.approve().unwrap();
    let job = rt.jobs().unwrap().remove(0);
    let first = &job.execution;
    let file = feedback_workspace::history(&rt, &job, &job.task);
    rt.finish(first, Ok((String::new(), "first".into())))
        .unwrap();
    rt.edit_node_message("task", &first.id, &job.task, "second", None)
        .unwrap();
    let second = rt.jobs().unwrap().remove(0);
    let history = fs::read_to_string(&file).unwrap();
    let marker: Value = serde_json::from_str(history.lines().last().unwrap()).unwrap();
    let turn = json!({"type":"message","id":"second","parentId":marker["id"],
        "message":{"role":"user","content":second.task,"timestamp":second.execution.started_at}});
    fs::write(&file, format!("{history}{turn}\n")).unwrap();
    rt.finish(&second.execution, Ok((String::new(), "done".into())))
        .unwrap();
    let restore = |rt: &mut Runtime| {
        rt.edit_node_message_with_version("task", &first.id, &job.task, &job.task, None, Some(0))
    };
    restore(&mut rt).unwrap();
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    let restored = rt.jobs().unwrap().remove(0);
    assert_eq!(restored.task, job.task);
    assert_eq!(restored.execution.session_id, first.session_id);
    rt.finish(&restored.execution, Ok((String::new(), "restored".into())))
        .unwrap();

    // A subsequent revision starts an independent chain, even if its
    // opening has the same timestamp and body as this saved version.
    let mut fresh = job.clone();
    fresh.execution.id = Uuid::new_v4().to_string();
    fresh.execution.session_id = Uuid::new_v4().to_string();
    rt.emit(EventKind::Started {
        execution: fresh.execution.clone(),
        message_sequences: None,
        fresh_restart: true,
    })
    .unwrap();
    let current = feedback_workspace::history(&rt, &fresh, &job.task);
    let bytes = || [&file, &current].map(|p| fs::read(p).unwrap());
    let before = bytes();
    assert!(restore(&mut rt).is_err());
    assert!(rt.state.execution_stop_requests.is_empty());
    assert_eq!(bytes(), before);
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
            let mut graph = single();
            graph.nodes[0].isolated_workspace = Some(false);
            let (_temp, _source, mut runtime) = setup(true, graph);
            runtime.set_route(route).unwrap();
            runtime.approve().unwrap();
            let mut first = runtime.jobs().unwrap().remove(0);
            prepare_edit_job(&mut runtime, &mut first);
            let mut retained = Vec::new();
            let mut output = String::new();
            for (i, instruction) in ["earlier steer", "steer this work"].into_iter().enumerate() {
                let request = Uuid::new_v4().to_string();
                runtime
                    .emit(EventKind::Steered {
                        execution_id: first.execution.id.clone(),
                        node: "task".into(),
                        instruction: instruction.into(),
                        request_id: request.clone(),
                        images: None,
                    })
                    .unwrap();
                if i == 0 { retained.push(runtime.state.events.last().unwrap().sequence); }
                output.push_str(&format!("{}\n", serde_json::json!({
                    "type":"message_start", "piNRequestId":request, "message":{
                        "role":"user", "content":instruction,"timestamp":first.execution.started_at
                    }
                })));
            }
            runtime.emit(EventKind::Output { execution_id:first.execution.id.clone(), text:output }).unwrap();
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
                EventKind::ConversationEdited { first_turn: false, retained_steer_sequences, .. }
                    if retained_steer_sequences == &retained));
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
    finish_retained_turn(&mut runtime, &u1);
    let w1 = runtime.jobs().unwrap().remove(0);
    assert_eq!(w1.execution.node, "worker");
    prepare_edit_job(&mut runtime, &w1);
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
    record_session(&runtime, &first.execution);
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
        edited.session_origin(),
        Some(first.execution.id.as_str())
    );
    assert!(!runtime
        .state
        .superseded_execution_ids
        .contains(&edited.execution.id));
}

#[test]
fn editing_serial_slash_turns_uses_the_selected_pi_entry_not_the_command_spelling() {
    for (text, goal, replacement, literal) in [
        ("/goal discuss this", false, "/goal discuss this again", true),
        ("/goal discuss this", true, "/goal discuss this again", false),
        ("/goal discuss this", true, "/fast on", true),
        ("/goal discuss this", true, "/goal", true),
        ("/goal:2 discuss this", true, "/goal:2 revised", false),
        ("/goal:2 discuss this", true, "/goal:1 revised", true),
    ] {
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
    // A concurrent export can own the setup gate while reading this
    // already-complete marker. Admission only needs the verified seal.
    let access = crate::process_control::session_access(&first.execution.session_id).unwrap();
    let _export = access.lock().unwrap();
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
    // Preserve the unchanged checkpoint, including the required private
    // environment evidence. An unsealed success is a failed worker.
    let unchanged = |rt: &mut Runtime, job: &Job, answer: &str| {
        record_pi_turn(rt, job, answer);
        let e = &job.execution;
        let input = rt.state.executions.iter().find(|attempt| attempt.id == e.id).unwrap().before.clone();
        if let Some(store) = rt.environments().unwrap() {
            let recorded = store.load_record_metadata(&e.id, "before").unwrap();
            store.seal(Path::new(&e.worktree), &recorded, &input).unwrap();
        }
        rt.finish(e, Ok((input, answer.into()))).unwrap();
        assert_eq!(rt.state.nodes[&e.node].status, "completed");
    };
    unchanged(&mut runtime, &first, "first");
    let child = runtime.jobs().unwrap().remove(0);
    prepare_edit_job(&mut runtime, &child);
    unchanged(&mut runtime, &child, "child");
    runtime.intervene("parent", "later").unwrap();
    let mut later = runtime.jobs().unwrap().remove(0);
    prepare_edit_job(&mut runtime, &mut later);
    if let Some(source) = later.fork_source() {
        let dir = runtime.node_session_directory(&later.execution).unwrap();
        if crate::session_branch::find_session_path(&dir, &later.execution.session_id).unwrap().is_none() {
            crate::session_branch::fork_session(
                &runtime.node_session_directory(source).unwrap(), &source.session_id, Path::new(&source.worktree),
                &dir, &later.execution.session_id, Path::new(&later.execution.worktree),
            ).unwrap();
        }
    }
    unchanged(&mut runtime, &later, "later");
    // The follow-up returned the same result, so the descendant stays valid.
    assert_eq!(runtime.state.nodes["child"].status, "completed");
    let placement = runtime.state.graph.nodes[0].isolated_workspace;
    runtime
        .edit_node_message(
            "parent",
            &first.execution.id,
            "parent",
            "edited parent",
            None,
        )
        .unwrap();
    assert_eq!(runtime.state.graph.nodes[0].isolated_workspace, placement);
    assert_eq!(
        runtime.store.load(&runtime.state.run_id).unwrap().graph.nodes[0].isolated_workspace,
        placement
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
    assert!(new_job.fork_source().is_some_and(|writer| writer.id == later.execution.id)
        || new_job.execution.session_id == later.execution.session_id,
        "the replacement must descend from the active Pi writer");
    assert_eq!(new_job.execution.before, first.execution.before);
    assert_eq!(new_job.task, "edited parent");
    // The edited run changed the result, so the descendant recomputes.
    prepare_edit_job(&mut runtime, &new_job);
    let changed = finish_prepared_turn(&mut runtime, &new_job, "edited");
    assert_ne!(changed, first.execution.before);
    assert_eq!(runtime.state.nodes["parent"].head.as_deref(), Some(changed.as_str()));
    assert_eq!(runtime.state.nodes["child"].status, "dirty");
}
