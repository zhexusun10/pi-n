use super::*;

#[test]
fn node_message_delivery_batches_only_marked_rpc_rows_before_the_terminal_barrier() {
    use crate::engine::mailbox::with_delivery_evidence;
    use serde_json::json;
    use DeliveryStatus::*;
    let mut state = Snapshot::default();
    let ids = [
        "before", "after", "missing", "failed", "handled", "queued", "recalled",
    ];
    for (i, id) in ids.iter().enumerate() {
        state.events.push(Event {
            sequence: (i + 1) as i64,
            timestamp: 1,
            kind: EventKind::Steered {
                identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
                execution_id: "same".into(),
                node: "task".into(),
                instruction: "same".into(),
                request_id: (*id).into(),
                images: None,
            },
        });
    }
    state.events.push(Event {
        sequence: 8,
        timestamp: 1,
        kind: EventKind::NodeSteerStatus {
            execution_id: "same".into(), request_id: "recalled".into(),
            status: Withdrawn, error: None,
        },
    });
    let start = |id| json!({"type":"message_start","message":{"role":"user"},"piNRequestId":id});
    let ack = |id, disposition| {
        json!({"type":"response","command":"prompt","success":true,
        "data":{"disposition":disposition},"id":id})
    };
    let output = |text| EventKind::Output {
        execution_id: "same".into(),
        text,
    };
    let mut planner = start("missing");
    planner["message"]["piNPlannerSteerId"] = json!("missing");
    let spoof = start("missing");
    let delta =
        json!({"type":"message_update","assistantMessageEvent":{"delta":spoof.to_string()}});
    let malformed = json!({"type":"response","id":"missing","command":"prompt"});
    let rejected = json!({"type":"response","id":"failed","command":"prompt",
        "success":false,"error":"rejected"});
    let terminal = EventKind::Finished {
        execution_id: "same".into(),
        head: String::new(),
        output: String::new(),
        output_bytes: 0,
        metrics: None,
    };
    let batch = with_delivery_evidence(
        &state,
        vec![
            output(format!(
                "not JSON\n{delta}\n{planner}\n{{broken\n {}\r\n{}\n",
                start("before"),
                ack("before", "queued")
            )),
            output(format!(
                "{}\n[stderr] {spoof}\n{}\n{}\n{}\n{}\n{}",
                ack("after", "queued"),
                start("after"),
                ack("handled", "handled"),
                ack("queued", "queued"),
                start("recalled"),
                start("orphan")
            )),
            output(format!("{malformed}\n{rejected}\n")),
            // Runtime::finish appends arbitrary assistant text, not more Pi frames.
            output(format!("\n── Final response ──\n{spoof}\n")),
            terminal,
        ],
    );
    let statuses: Vec<_> = batch
        .iter()
        .filter_map(EventKind::delivery)
        .map(|(key, status)| (key.request_id, status))
        .collect();
    assert_eq!(
        statuses,
        [
            ("before", Consumed),
            ("after", Queued),
            ("after", Consumed),
            ("handled", Handled),
            ("queued", Queued),
            ("failed", Failed),
            ("missing", Unknown),
        ]
    );
    assert!(matches!(batch.last(), Some(EventKind::Finished { .. })));

    // A decision staged by the caller is just as binding as an earlier
    // frame. Neither the terminal scan nor late output may decide it again.
    let target = DeliveryTarget::Execution("same");
    let mut staged = state.deliveries();
    let (mut pending, _) = staged.withdraw(target, 8, [RemovedInput::Request("after".into())]);
    pending.extend(staged.transition(target.request("missing"), DeliveryEvidence::MissingReply));
    pending.push(output(format!("{}\n", start("after"))));
    pending.push(batch.last().unwrap().clone());
    let committed = with_delivery_evidence(&state, pending);
    let receipts: Vec<_> = committed
        .iter()
        .filter_map(EventKind::delivery)
        .filter(|(key, _)| matches!(key.request_id, "after" | "missing"))
        .collect();
    assert_eq!(
        receipts,
        [
            (target.request("after"), Withdrawn),
            (target.request("missing"), Unknown),
        ]
    );
}

#[test]
fn node_message_delivery_waiting_input_only_queues_even_during_planning() {
    let temp = tempfile::tempdir().unwrap();
    let repository = crate::fixture::repository(temp.path()).unwrap();
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": repository, "model": "mock/model", "engine": "pi", "postTaskReview": false,
    }))
    .unwrap();
    let mut runtime = Runtime::open(&temp.path().join("runtime")).unwrap();
    runtime.state.run_id = Uuid::new_v4().to_string();
    runtime
        .emit(EventKind::Created {
            goal: "original".into(),
            graph: Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "task".into(),
                    task: "original".into(),
                }],
                edges: vec![],
            },
            config,
            planning_id: None,
            planning: None,
        })
        .unwrap();
    runtime.approve().unwrap();
    runtime.pause(true).unwrap();
    let run_id = runtime.state.run_id.clone();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(true),
        extension: temp.path().join("unused.ts"),
    });
    assert!(control(
        "intervene".into(),
        Some("task".into()),
        Some("wrong Run".into()),
        Some("stale".into()),
        None,
        None,
        &service
    )
    .is_err());
    for planning in [true, false] {
        service.planning.store(planning, Ordering::SeqCst);
        let snapshot = control(
            "intervene".into(),
            Some("task".into()),
            Some("extra input".into()),
            Some(run_id.clone()),
            None,
            None,
            &service,
        )
        .unwrap();
        assert!(snapshot.paused && snapshot.executions.is_empty());
        assert_eq!(snapshot.nodes["task"].status, "waiting");
        assert_eq!(snapshot.nodes["task"].instruction, "");
        assert!(matches!(
            snapshot.events.last().unwrap().kind,
            EventKind::NodeMessaged { queued: true, .. }
        ));
        assert!(!service.driving.load(Ordering::SeqCst));
        assert_eq!(*service.drive_signal.0.lock().unwrap(), 0);
    }
    assert_eq!(
        service.runtime.lock().unwrap().state.nodes["task"]
            .pending_messages
            .len(),
        2
    );

    // A lost HTTP response may be retried before or after dispatch/restart.
    // Request identity, not equal text, distinguishes a retry from a new turn.
    let id = Uuid::new_v4().to_string();
    let send = |id: &str, text: &str, images| {
        control_with_request_id(
            "intervene".into(),
            Some("task".into()),
            Some(text.into()),
            Some(run_id.clone()),
            None,
            images,
            Some(id.into()),
            &service,
        )
    };
    assert!(send("invalid-id", "extra input", None).is_err());
    let accepted = send(&id, "extra input", Some(vec![])).unwrap();
    let replay = send(&id, "extra input", None).unwrap();
    assert_eq!(replay.events.len(), accepted.events.len());
    assert_eq!(replay.nodes["task"].pending_messages.len(), 3);
    assert!(send(&id, "changed payload", None).is_err());
    let distinct = send(&Uuid::new_v4().to_string(), "extra input", None).unwrap();
    assert_eq!(distinct.nodes["task"].pending_messages.len(), 4);
    let dispatched_count = {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.pause(false).unwrap();
        let job = runtime.jobs().unwrap().remove(0);
        assert_eq!(job.task.matches("extra input").count(), 4);
        runtime.pause(true).unwrap();
        runtime.state = runtime.store.load(&run_id).unwrap();
        runtime.state.events.len()
    };
    // No live Pi is registered: a duplicate must return the durable receipt,
    // not attempt an RPC or wake this paused Run after another event was added.
    let replay = send(&id, "extra input", None).unwrap();
    assert_eq!(replay.events.len(), dispatched_count);
    assert!(replay.paused);
    assert!(replay.nodes["task"].pending_messages.is_empty());
    // Started is proof of the dispatch, not permission to turn a passive
    // submission into a different action after the worker has claimed it.
    let interrupt = |text: &str, execution: &str| {
        control_with_request_id(
            "interrupt_steer".into(),
            Some("task".into()),
            Some(text.into()),
            Some(run_id.clone()),
            Some(execution.to_owned()),
            None,
            Some(id.clone()),
            &service,
        )
    };
    assert_eq!(interrupt("extra input", &replay.executions[0].id).unwrap_err().code, ErrorCode::Conflict);
    assert_eq!(service.runtime.lock().unwrap().state.events.len(), dispatched_count);
    assert!(interrupt("extra input", "unrelated-attempt").is_err());
    assert!(interrupt("changed payload", &replay.executions[0].id)
        .unwrap_err()
        .message
        .contains("already used"));
    let at_claim = |execution: &str| {
        control_with_request_id(
            "intervene".into(), Some("task".into()), Some("extra input".into()), Some(run_id.clone()),
            Some(execution.to_owned()), None, Some(id.clone()), &service,
        )
    };
    let first = &replay.executions[0];
    assert_eq!(at_claim(&first.id).unwrap().events.len(), dispatched_count);
    let (later, after) = {
        let mut rt = service.runtime.lock().unwrap();
        rt.finish(first, Err("failed before creating Pi session".into())).unwrap();
        rt.resume_node("task").unwrap();
        let attempt = rt.jobs().unwrap().remove(0).execution;
        assert_ne!(attempt.id, first.id);
        (attempt.id, rt.state.event_cursor())
    };
    assert_eq!(at_claim(&later).unwrap_err().code, ErrorCode::Conflict);
    assert_eq!(at_claim(&first.id).unwrap().event_cursor(), after);
    assert_eq!(service.runtime.lock().unwrap().store.load(&run_id).unwrap().event_cursor(), after);
    assert!(!service.driving.load(Ordering::SeqCst));
    assert_eq!(*service.drive_signal.0.lock().unwrap(), 0);
}

#[test]
fn node_message_delivery_followup_retries_keep_identity_before_and_after_dispatch() {
    for outcome in ["completed", "failed", "published"] {
        let temp = tempfile::tempdir().unwrap();
        let repository = crate::fixture::repository(temp.path()).unwrap();
        let config = serde_json::from_value(serde_json::json!({
            "repository": repository, "model": "mock/model", "postTaskReview": false,
        }))
        .unwrap();
        let mut runtime = Runtime::open(&temp.path().join("runtime")).unwrap();
        runtime.state.run_id = Uuid::new_v4().to_string();
        runtime
            .emit(EventKind::Created {
                goal: "original".into(),
                graph: Graph {
                    nodes: vec![Node {
                        isolated_workspace: None,
                        id: "task".into(),
                        task: "original".into(),
                    }],
                    edges: vec![],
                },
                config,
                planning_id: None,
                planning: None,
            })
            .unwrap();
        runtime.approve().unwrap();
        let first = runtime.jobs().unwrap().remove(0).execution;
        runtime.pause(true).unwrap();
        if outcome == "failed" {
            runtime
                .finish(&first, Err("provider failed".into()))
                .unwrap();
        } else {
            crate::runtime::record_session(&runtime, &first);
            runtime
                .emit(EventKind::Finished {
                    execution_id: first.id,
                    head: runtime.state.mode.compile_view().base.clone(),
                    output: String::new(),
                    output_bytes: 0,
                    metrics: None,
                })
                .unwrap();
            if outcome == "published" {
                runtime
                    .emit(EventKind::PublicationCompleted {
                        head: runtime.state.mode.compile_view().base.clone(),
                    })
                    .unwrap();
            }
        }
        let run = runtime.state.run_id.clone();
        let service = Arc::new(Service {
            runtime: Mutex::new(runtime),
            driving: AtomicBool::new(true),
            drive_signal: (Mutex::new(0), Condvar::new()),
            planning: AtomicBool::new(false),
            extension: temp.path().join("unused"),
        });
        let request = Uuid::new_v4().to_string();
        let send = |id: &str, text: &str, data: &str| {
            control_with_request_id(
                "intervene".into(),
                Some("task".into()),
                Some(text.into()),
                Some(run.clone()),
                None,
                Some(vec![ImageAttachment {
                    r#type: "image".into(),
                    mime_type: "image/png".into(),
                    data: data.into(),
                    name: None,
                    original_path: None,
                }]),
                Some(id.into()),
                &service,
            )
        };
        let accepted = send(&request, "follow-up", "first").unwrap();
        let retried = send(&request, "follow-up", "first").unwrap();
        assert_eq!(
            retried.events.len(),
            accepted.events.len(),
            "{outcome}: retry is not another turn"
        );
        assert_eq!(retried.nodes["task"].pending_messages.len(), 1);
        assert!(send(&request, "different payload", "first").is_err());
        assert!(send(&request, "follow-up", "different image").is_err());
        // A genuinely new submission with identical content remains distinct.
        send(&Uuid::new_v4().to_string(), "follow-up", "first").unwrap();
        let event_count = {
            let mut runtime = service.runtime.lock().unwrap();
            runtime.resume_scheduling().unwrap();
            let job = runtime.jobs().unwrap().remove(0);
            assert_eq!(job.task.matches("follow-up").count(), 2);
            assert_eq!(job.images.unwrap().len(), 2);
            runtime.state = runtime.store.load(&run).unwrap();
            runtime.state.events.len()
        };
        // A durable receipt must work without a live Pi process, even after
        // the accepted input was claimed and the Snapshot was reloaded.
        let replay = send(&request, "follow-up", "first").unwrap();
        assert_eq!(replay.events.len(), event_count, "{outcome}");
        assert!(replay.nodes["task"].pending_messages.is_empty());
    }
}

#[test]
fn node_message_delivery_stale_intervene_and_consecutive_steers_use_one_live_writer() {
    let temp = tempfile::tempdir().unwrap();
    let repository = crate::fixture::repository(temp.path()).unwrap();
    let script = temp.path().join("rpc.py");
    fs::write(&script, r#"import json, sys, time
first = json.loads(sys.stdin.readline())
assert first['message'] == 'original'
print(json.dumps({'type':'response','command':'prompt','id':first['id'],'success':True,'data':{'disposition':'started'}}), flush=True)
print(json.dumps({'type':'tool_execution_start'}), flush=True)
for index, expected in enumerate(['stale browser message', 'same', 'same']):
    message = json.loads(sys.stdin.readline())
    assert message['streamingBehavior'] == 'steer'
    frame = json.loads(message['message'].removeprefix('\0pi-n-v1:'))
    assert frame == dict(kind='queue', text=expected, literal=False, requestId=message['id'], planner=False)
    assert message['images'][0]['data'] == str(index)
    # A long tool turn may not acknowledge promptly. Control must return after
    # delivery instead of blocking the HTTP worker on this response.
    time.sleep(1.2)
    print(json.dumps({'type':'response','id':message['id'],'command':'prompt','success':True,'data':{'disposition':'queued'}}), flush=True)
print(json.dumps({'type':'message_end','message':{'role':'assistant','content':[{'type':'text','text':'all received'}]}}), flush=True)
print(json.dumps({'type':'agent_settled'}), flush=True)
sys.stdin.read()
"#).unwrap();
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": repository, "model": "mock/model", "engine": "pi",
        "piCommand": if cfg!(windows) { "python" } else { "python3" },
        "piArgs": ["-u", script.to_str().unwrap()], "maxParallel": 1, "maxFeedback": 0,
        "postTaskReview": false,
    }))
    .unwrap();
    let mut runtime = Runtime::open(&temp.path().join("runtime")).unwrap();
    runtime.state.run_id = Uuid::new_v4().to_string();
    runtime
        .emit(EventKind::Created {
            goal: "original".into(),
            graph: Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "task".into(),
                    task: "original".into(),
                }],
                edges: vec![],
            },
            config: config.clone(),
            planning_id: None,
            planning: None,
        })
        .unwrap();
    runtime.approve().unwrap();
    let job = runtime.jobs().unwrap().remove(0);
    let run_id = runtime.state.run_id.clone();
    let execution_id = job.execution.id.clone();
    let root = runtime.root.clone();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let (ready_tx, ready_rx) = std::sync::mpsc::channel();
    let worker = thread::spawn(move || {
        crate::engine::run_pi(
            crate::engine::PiRequest {
                role: crate::engine::PiRole::NodeAgent,
                config: &config,
                cwd: &repository,
                task: "original".into(),
                session_dir: &root.join("sessions").join(&job.execution.id),
                extension: None,
                tools: None,
                session_id: None,
                thinking: None,
                binding: crate::engine::ExecutionBinding {
                    execution_id: Some(job.execution.id.clone()),
                    test_environment: vec![("PI_N_TEST_NODE_RPC", "1".into())],
                    ..Default::default()
                },
                system_prompt: None,
                images: None,
            },
            |line| {
                if line.contains("tool_execution_start") {
                    let _ = ready_tx.send(());
                }
            },
        )
    });
    ready_rx
        .recv_timeout(std::time::Duration::from_secs(10))
        .unwrap();
    // A rollback must release the RPC lease without writing anything. The fake
    // Pi process above asserts the first live command is the later valid send.
    let db = rusqlite::Connection::open(temp.path().join("runtime/events.sqlite")).unwrap();
    db.execute_batch("CREATE TRIGGER abort_steer BEFORE INSERT ON events WHEN NEW.kind = 'steered'
        BEGIN SELECT RAISE(ABORT, 'receipt rollback'); END;").unwrap();
    let failure = control(
        "steer".into(), Some("task".into()), Some("must not reach Pi".into()),
        Some(run_id.clone()), Some(execution_id.clone()), None, &service,
    ).unwrap_err();
    assert!(failure.contains("receipt rollback"), "{failure}");
    db.execute_batch("DROP TRIGGER abort_steer").unwrap();
    drop(db);
    for (index, text) in ["stale browser message", "same", "same"]
        .into_iter()
        .enumerate()
    {
        let started = std::time::Instant::now();
        let snapshot = control(
            if index == 0 { "intervene" } else { "steer" }.into(),
            Some("task".into()),
            Some(text.into()),
            Some(run_id.clone()),
            (index > 0).then(|| execution_id.clone()),
            Some(vec![crate::model::ImageAttachment {
                r#type: "image".into(),
                mime_type: "image/png".into(),
                data: index.to_string(),
                name: None,
                original_path: None,
            }]),
            &service,
        )
        .unwrap();
        assert!(
            started.elapsed() < std::time::Duration::from_millis(500),
            "control must not wait for Pi's steer acknowledgement"
        );
        assert_eq!(snapshot.executions.len(), 1);
        assert!(snapshot.nodes["task"].pending_messages.is_empty());
        let request_id = snapshot
            .events
            .iter()
            .rev()
            .find_map(|event| match &event.kind {
                EventKind::Steered { request_id, .. } => Some(request_id.clone()),
                _ => None,
            })
            .unwrap();
        Uuid::parse_str(&request_id).unwrap();
        let retry = |action: &str, target| control_with_request_id(
            action.into(),
            Some("task".into()),
            Some(text.into()),
            Some(run_id.clone()),
            target,
            Some(vec![crate::model::ImageAttachment {
                r#type: "image".into(),
                mime_type: "image/png".into(),
                data: index.to_string(),
                name: None,
                original_path: None,
            }]),
            Some(request_id.clone()),
            &service,
        );
        // Changing the action cannot abort a worker even if the message
        // already went to that exact execution through a passive request.
        assert_eq!(retry("interrupt_steer", Some(execution_id.clone())).unwrap_err().code, ErrorCode::Conflict);
        let retried = if index == 0 {
            retry("intervene", None)
        } else {
            retry("steer", Some(execution_id.clone()))
        }.unwrap();
        assert_eq!(
            retried
                .events
                .iter()
                .filter(|event| matches!(event.kind, EventKind::Steered { .. }))
                .count(),
            index + 1
        );
    }
    assert_eq!(worker.join().unwrap().unwrap(), "all received");
    let (first_request_id, event_count) = {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.state.executions[0].status = "completed".into();
        runtime.state.nodes.get_mut("task").unwrap().status = "completed".into();
        runtime.state.paused = true;
        let id = runtime
            .state
            .events
            .iter()
            .find_map(|event| match &event.kind {
                EventKind::Steered { request_id, .. } => Some(request_id.clone()),
                _ => None,
            })
            .unwrap();
        (id, runtime.state.events.len())
    };
    // The original stale-browser action was intervene. Retrying it after the
    // writer settles must replay the receipt, not enqueue a new execution.
    let replay = control_with_request_id(
        "intervene".into(),
        Some("task".into()),
        Some("stale browser message".into()),
        Some(run_id.clone()),
        None,
        Some(vec![crate::model::ImageAttachment {
            r#type: "image".into(),
            mime_type: "image/png".into(),
            data: "0".into(),
            name: None,
            original_path: None,
        }]),
        Some(first_request_id.clone()),
        &service,
    )
    .unwrap();
    assert_eq!(
        replay.events.len(),
        event_count,
        "the original action remains idempotent after settlement"
    );
    assert!(replay.nodes["task"].pending_messages.is_empty());
    assert!(control_with_request_id(
        "intervene".into(),
        Some("task".into()),
        Some("different instruction".into()),
        Some(run_id.clone()),
        None,
        None,
        Some(first_request_id),
        &service
    )
    .is_err());
    let runtime = service.runtime.lock().unwrap();
    let replayed = runtime.store.load(&run_id).unwrap();
    let messages = replayed
        .events
        .iter()
        .filter_map(|event| match &event.kind {
            EventKind::Steered {
                execution_id: id,
                instruction,
                request_id,
                ..
            } => {
                assert_eq!(id, &execution_id);
                assert!(!request_id.is_empty());
                Some(instruction.as_str())
            }
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(messages, ["stale browser message", "same", "same"]);
}

mod live_input {
    use super::*;
    use crate::engine::mailbox::closed_execution_input;
    use serde_json::{json, Value};
    use std::{sync::mpsc, time::Duration};

    const TIMEOUT: Duration = Duration::from_secs(15);

    // A literal node named "merger" and the publication Merger are independent writers.
    fn writers() -> (tempfile::TempDir, Arc<Service>, Value, Execution) {
        let temp = tempfile::tempdir().unwrap();
        let mut rt = Runtime::open(temp.path()).unwrap();
        rt.state.run_id = Uuid::new_v4().to_string();
        let task: Execution = serde_json::from_value(json!({
            "id":Uuid::new_v4(), "node":"merger", "sessionId":"session", "revision":1, "attempt":1,
            "worktree":temp.path(), "before":"", "status":"running", "startedAt":1,
        })).unwrap();
        let merger = Execution {
            id: Uuid::new_v4().to_string(), merger_target: Some(crate::model::MergerTarget::Publication),
            ..task.clone()
        };
        rt.emit_outputs(vec![
            EventKind::Created {
                goal: "test".into(),
                graph: serde_json::from_value(json!({
                    "nodes":[{"id":task.node,"task":"test"}], "edges":[]
                })).unwrap(),
                config: serde_json::from_value(json!({"repository":temp.path(),"model":"test"})).unwrap(),
                planning_id: None,
                planning: None,
            },
            EventKind::Approved { base: String::new() },
            EventKind::Started {
                execution: task.clone(), message_sequences: None, fresh_restart: false,
            },
            EventKind::MergerStarted { execution: merger },
        ]).unwrap();
        let request = json!({
            "action":"interrupt_steer", "runId":rt.state.run_id, "node":task.node, "executionId":task.id,
            "requestId":Uuid::new_v4(), "instruction":"  /literal  ", "literalSlash":true,
            "streamingBehavior":"followUp", "images":[],
        });
        let service = Arc::new(Service {
            runtime: Mutex::new(rt),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), Condvar::new()),
            planning: AtomicBool::new(false),
            extension: temp.path().join("unused"),
        });
        (temp, service, request, task)
    }

    fn replace(service: &Service, task: Execution) -> String {
        let id = Uuid::new_v4().to_string();
        let mut rt = service.runtime.lock().unwrap();
        rt.emit_outputs(vec![
            EventKind::Finished {
                execution_id: task.id.clone(), head: String::new(),
                output: String::new(), output_bytes: 0, metrics: None,
            },
            EventKind::Started {
                execution: Execution { id: id.clone(), attempt: task.attempt + 1, ..task },
                message_sequences: None, fresh_restart: false,
            },
        ]).unwrap();
        rt.state = rt.store.load(&rt.state.run_id).unwrap();
        id
    }

    #[test]
    fn simultaneous_interrupt_steer_and_intervene_share_an_admission_not_an_abort() {
        let (temp, service, mut request, task) = writers();
        let stale = request.clone();
        let b = replace(&service, task);
        request["executionId"] = json!(b);
        let root = temp.path().to_owned();
        let script = root.join("race.py");
        let trace = root.join("trace");
        fs::write(&script, r#"import json, os, pathlib, sys, threading
threading.Timer(15, lambda: os._exit(99)).start()
def emit(**args): print(json.dumps(args), flush=True)
opening = json.loads(sys.stdin.readline())
emit(type='response', id=opening['id'], command='prompt', success=True, data={'disposition':'started'})
emit(type='tool_execution_start', toolCallId='ready')
rejecting = True
for line in sys.stdin:
    with pathlib.Path(__file__).with_name('trace').open('a') as log: log.write(line)
    cmd = json.loads(line)
    if cmd['type'] == 'abort' and rejecting:
        emit(type='response', id=cmd['id'], command='abort', success=False, error='abort refused')
        continue
    rejecting = False
    if cmd['type'] == 'abort': emit(type='tool_execution_start', toolCallId='aborting')
    data = {'disposition':'queued'} if cmd['type'] == 'prompt' else {}
    emit(type='response', id=cmd['id'], command=cmd['type'], success=True, data=data)
    if cmd['type'] == 'prompt' and json.loads(cmd['message'].removeprefix('\0pi-n-v1:'))['text'] == 'finish':
        emit(type='message_end', message=dict(role='assistant',content=[dict(type='text',text='done')]))
        emit(type='agent_settled')
        sys.stdin.read()
        os._exit(0)
"#).unwrap();
        let config: crate::model::Config = serde_json::from_value(json!({
            "repository":root, "model":"mock/model", "piArgs":["-u",script],
            "piCommand":if cfg!(windows) { "python" } else { "python3" },
        })).unwrap();
        let (signal, reached) = mpsc::channel();
        let (resume, wait) = mpsc::channel();
        let run = request["runId"].as_str().unwrap().to_owned();
        let worker = thread::spawn(move || {
            crate::engine::run_pi(crate::engine::PiRequest {
                role: PiRole::NodeAgent, config: &config, cwd: &root, task: "original".into(),
                session_dir: &root.join("session"), extension: None, tools: None, session_id: None,
                thinking: None, system_prompt: None, images: None,
                binding: crate::engine::ExecutionBinding {
                    execution_id: Some(b),
                    run_id: Some(run),
                    test_environment: vec![("PI_N_TEST_NODE_RPC","1".into())],
                    ..Default::default()
                },
            }, |line| {
                if line.contains("tool_execution_start") {
                    signal.send(()).unwrap();
                    if line.contains("aborting") {
                        wait.recv_timeout(TIMEOUT).unwrap();
                    }
                }
            })
        });
        reached.recv_timeout(TIMEOUT).unwrap();
        service.planning.store(true, Ordering::SeqCst);
        for action in ["steer", "intervene", "interrupt_steer"] {
            for (field, wrong) in [
                ("executionId", stale["executionId"].clone()),
                ("node", json!("different")),
                ("runId", json!(Uuid::new_v4())),
            ] {
                let mut old = request.clone();
                old["action"] = json!(action);
                old[field] = wrong;
                let error = dispatch(&service, "control", old).unwrap_err();
                assert_eq!(error.code.status(), 409, "{action}: {field}");
            }
        }
        assert!(!trace.exists(), "stale A must not reach B");
        let post = |body| dispatch(&service, "control", body).unwrap();
        let independent = |text: &str| {
            let mut body = request.clone();
            body["action"] = json!("steer");
            body["instruction"] = json!(text);
            body["requestId"] = json!(Uuid::new_v4());
            post(body)
        };
        // A real abort refusal is also terminal for that input. A retry
        // cannot issue a second abort or bypass it with an ordinary steer.
        let mut refused = request.clone();
        refused["requestId"] = json!(Uuid::new_v4());
        for action in ["interrupt_steer", "interrupt_steer", "steer"] {
            refused["action"] = json!(action);
            let error = dispatch(&service, "control", refused.clone()).unwrap_err();
            assert_eq!(error.code, ErrorCode::Conflict);
            if action == "interrupt_steer" {
                assert_eq!(error.message, "abort refused");
            } else {
                assert!(error.message.contains("already used"));
            }
        }
        let mut ordinary = request.clone();
        ordinary["action"] = json!("steer");
        ordinary["requestId"] = json!(Uuid::new_v4());
        for action in ["steer", "steer", "interrupt_steer"] {
            ordinary["action"] = json!(action);
            if action == "steer" {
                post(ordinary.clone());
            } else {
                assert_eq!(dispatch(&service, "control", ordinary.clone()).unwrap_err().code, ErrorCode::Conflict);
            }
        }
        thread::scope(|s| {
            let first = s.spawn(|| post(request.clone()));
            reached.recv_timeout(TIMEOUT).unwrap();
            // Hold Pi's abort reply until every contender has the same gate.
            let gate = input_gate(
                request["runId"].as_str().unwrap(), false, request["requestId"].as_str().unwrap(),
            ).unwrap();
            assert!(gate.try_lock().is_err());
            let mut mismatch = request.clone();
            mismatch["instruction"] = json!("cannot win");
            let conflict = s.spawn(|| dispatch(&service, "control", mismatch));
            let retries = ["interrupt_steer", "steer", "intervene"].map(|action| {
                let mut body = request.clone();
                body["action"] = json!(action);
                if action == "intervene" {
                    body.as_object_mut().unwrap().remove("executionId");
                }
                let service = &service;
                s.spawn(move || {
                    let result = dispatch(service, "control", body);
                    if action == "interrupt_steer" {
                        result.unwrap();
                    } else {
                        assert_eq!(result.unwrap_err().code, ErrorCode::Conflict);
                    }
                })
            });
            let deadline = std::time::Instant::now() + TIMEOUT;
            // Observer, interrupt, conflicting retry and all queued contenders.
            while Arc::strong_count(&gate) < 3 + retries.len() {
                assert!(std::time::Instant::now() < deadline, "retry bypassed the gate");
                thread::sleep(Duration::from_millis(1));
            }
            independent("unrelated");
            resume.send(()).unwrap();
            first.join().unwrap();
            assert_eq!(conflict.join().unwrap().unwrap_err().code, ErrorCode::Conflict);
            for retry in retries {
                retry.join().unwrap();
            }
        });
        // A different request may bind B, but it cannot submit after B
        // settles while its abort reply is in flight.
        let mut late = request.clone();
        late["requestId"] = json!(Uuid::new_v4());
        thread::scope(|s| {
            let pending = s.spawn(|| dispatch(&service, "control", late.clone()));
            reached.recv_timeout(TIMEOUT).unwrap();
            independent("finish");
            let writer = service.runtime.lock().unwrap().state.executions.last().unwrap().clone();
            let next = replace(&service, writer);
            let _next = closed_execution_input(next, request["runId"].as_str().unwrap());
            resume.send(()).unwrap();
            assert_eq!(pending.join().unwrap().unwrap_err().code, ErrorCode::Conflict);
        });
        assert_eq!(worker.join().unwrap().unwrap(), "done");
        let commands: Vec<Value> = fs::read_to_string(trace).unwrap().lines()
            .map(|line| serde_json::from_str(line).unwrap()).collect();
        assert_eq!(commands[0]["type"], "abort");
        assert_eq!(commands[1]["type"], "prompt");
        assert_eq!(commands[1]["id"], ordinary["requestId"]);
        let commands = &commands[2..];
        let types: Vec<_> = commands.iter().map(|c| c["type"].as_str().unwrap()).collect();
        assert_eq!(types, ["abort", "prompt", "prompt", "abort", "prompt"]);
        assert_eq!(commands[4]["streamingBehavior"], "followUp");
        assert_eq!(commands[1]["streamingBehavior"], "followUp");
        assert_eq!(commands[2]["id"], request["requestId"]);
        assert_eq!(commands[2]["streamingBehavior"], "steer");
        assert!(commands[2].get("images").is_none());
        let frame = commands[2]["message"].as_str().unwrap().strip_prefix("\0pi-n-v1:").unwrap();
        assert_eq!(serde_json::from_str::<Value>(frame).unwrap(), json!({
            "kind":"queue", "requestId":request["requestId"], "text":"/literal",
            "literal":true, "planner":false,
        }));
        let rt = service.runtime.lock().unwrap();
        let replay = rt.store.load(&rt.state.run_id).unwrap();
        let steers: Vec<_> = replay.events.iter().filter_map(|e| match &e.kind {
            EventKind::Steered { execution_id, request_id: id, .. } => {
                assert_eq!(request["executionId"], *execution_id);
                Some(id)
            }
            _ => None,
        }).collect();
        assert_eq!(json!(steers), json!([refused["requestId"], ordinary["requestId"],
            commands[1]["id"], request["requestId"], commands[4]["id"]]));
        let writer = DeliveryTarget::Execution(request["executionId"].as_str().unwrap());
        assert_eq!(writer.request(refused["requestId"].as_str().unwrap()).failure(&replay), Some("abort refused"));
    }

    #[test]
    fn execution_fences_survive_replacement_replay_and_a_same_named_merger() {
        let (_temp, service, a, task) = writers();
        let merger = {
            let mut rt = service.runtime.lock().unwrap();
            rt.emit(EventKind::Steered {
                identity: crate::model::InputIdentity {
                    execution_id: Some(task.id.clone()),
                    literal_slash: true,
                    ..crate::model::InputIdentity::fixture(crate::model::InputAction::InterruptSteer)
                },
                node: task.node.clone(), execution_id: task.id.clone(),
                instruction: "/literal".into(), images: None,
                request_id: a["requestId"].as_str().unwrap().into(),
            }).unwrap();
            rt.state.mode.compile_view().mergers[0].id.clone()
        };
        let b = replace(&service, task);
        let run = a["runId"].as_str().unwrap();
        let _worker = closed_execution_input(b.clone(), run);
        let _merger = closed_execution_input(merger.clone(), run);
        let post = |body| dispatch(&service, "control", body);
        let count = service.runtime.lock().unwrap().state.events.len();
        for action in ["intervene", "steer", "interrupt_steer"] {
            let mut retry = a.clone();
            retry["action"] = json!(action);
            if action == "interrupt_steer" {
                post(retry.clone()).unwrap();
            } else {
                assert_eq!(post(retry.clone()).unwrap_err().code, ErrorCode::Conflict);
            }
            for (key, different) in [
                ("executionId", json!(b)), ("executionId", json!(merger)),
                ("instruction", json!("other")), ("node", json!("other")),
                ("images", json!([{"mimeType":"image/png","data":"eA=="}])),
            ] {
                let mut changed = retry.clone();
                changed[key] = different;
                assert_eq!(post(changed).unwrap_err().code, ErrorCode::Conflict, "{action}: {key}");
            }
            retry["requestId"] = json!(Uuid::new_v4());
            assert_eq!(post(retry.clone()).unwrap_err().code, ErrorCode::Conflict, "{action}: stale A");
            retry["executionId"] = json!(b);
            retry["planningId"] = json!(Uuid::new_v4());
            assert_eq!(post(retry).unwrap_err().code, ErrorCode::InvalidRequest);
        }
        let mut target = a.clone();
        target["action"] = json!("intervene");
        target["requestId"] = json!(Uuid::new_v4());
        target["executionId"] = json!(merger);
        assert_eq!(post(target.clone()).unwrap_err().code, ErrorCode::Conflict);
        target["executionId"] = json!(b);
        {
            let mut rt = service.runtime.lock().unwrap();
            rt.state.superseded_execution_ids.push(b.clone());
        }
        assert_eq!(post(target.clone()).unwrap_err().code, ErrorCode::Conflict);
        {
            let mut rt = service.runtime.lock().unwrap();
            rt.state.superseded_execution_ids.clear();
            rt.state.mode.compile_mut().mergers[0].id = b;
        }
        assert_eq!(post(target).unwrap_err().code, ErrorCode::Conflict);
        {
            let mut rt = service.runtime.lock().unwrap();
            rt.state = rt.store.load(&rt.state.run_id).unwrap();
            rt.state.executions.last_mut().unwrap().status = "completed".into();
            rt.state.nodes.get_mut("merger").unwrap().status = "waiting".into();
        }
        // Even with no live task, a bound intervention cannot become passive.
        let mut expired = a;
        expired["action"] = json!("intervene");
        expired["requestId"] = json!(Uuid::new_v4());
        assert_eq!(post(expired).unwrap_err().code, ErrorCode::Conflict);
        let rt = service.runtime.lock().unwrap();
        assert!(rt.state.nodes["merger"].pending_messages.is_empty());
        assert_eq!(rt.state.events.len(), count);
        assert_eq!(rt.store.load(&rt.state.run_id).unwrap().events.len(), count);
    }

    #[test]
    fn failure_to_record_rejection_after_steer_commit_is_outcome_unknown() {
        let (temp, service, mut request, task) = writers();
        request["action"] = json!("steer");
        let db = rusqlite::Connection::open(temp.path().join("events.sqlite")).unwrap();
        db.execute_batch("CREATE TRIGGER reject_status BEFORE INSERT ON events WHEN NEW.kind = 'node_steer_status'
            BEGIN SELECT RAISE(ABORT, 'lost failure receipt'); END;").unwrap();
        {
            let _worker = closed_execution_input(task.id.clone(), request["runId"].as_str().unwrap());
            let error = dispatch(&service, "control", request.clone()).unwrap_err();
            assert_eq!(error.code, ErrorCode::OperationOutcomeUnknown);
            assert!(error.message.contains("lost failure receipt"));
        }
        let count = {
            let mut rt = service.runtime.lock().unwrap();
            rt.state = rt.store.load(&rt.state.run_id).unwrap();
            let key = DeliveryTarget::Execution(task.id.as_str()).request(request["requestId"].as_str().unwrap());
            assert_eq!(key.status(&rt.state), Some(DeliveryStatus::Submitted));
            rt.state.events.len()
        };
        dispatch(&service, "control", request.clone()).unwrap();
        request["action"] = json!("interrupt_steer");
        assert_eq!(dispatch(&service, "control", request).unwrap_err().code, ErrorCode::Conflict);
        assert_eq!(service.runtime.lock().unwrap().state.events.len(), count);
    }
}
