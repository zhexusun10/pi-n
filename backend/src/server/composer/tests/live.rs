//! Real dispatcher and RPC reader, no model. Each fixture checks the entire
//! input stream, including catalog probes and late dialog cancellations.
use super::*;
use std::{sync::mpsc, time::Duration};

const RPC: &str = r#"import json, os, sys, threading
timer = threading.Timer(15, lambda: os._exit(99))
timer.daemon = True
timer.start()
def emit(**event): print(json.dumps(event), flush=True)
def expect(kind):
    cmd = json.loads(sys.stdin.readline())
    assert cmd['type'] == kind, cmd
    return cmd
def reply(cmd, **data):
    emit(type='response', command=cmd['type'], id=cmd['id'], success=True, data=data)
def catalog(expire=False):
    cmd = expect('get_commands')
    if expire: emit(type='tool_execution_start', toolCallId='expire')
    reply(cmd, commands=[dict(name='probe',description=role,source='extension',path='private'),dict(name='quit')])
role = expect('prompt')['message']
emit(type='tool_execution_start', toolCallId='ready')
catalog()
if role == 'NodeAgent':
    catalog()
    cmd = expect('prompt')
    assert cmd['message'] == '/probe args'
    emit(type='extension_ui_request', method='input', id='dialog', title='Answer')
    emit(type='tool_execution_start', toolCallId='dialog-ready')
    assert expect('extension_ui_response') == dict(type='extension_ui_response',id='dialog',cancelled=True)
    reply(cmd, disposition='handled')
elif role == 'Merger':
    reply(expect('clear_queue'), messages=[])
else:
    assert role == 'Planner'
    catalog(expire=True)
emit(type='message_end', message=dict(role='assistant',content=[dict(type='text',text=role)]))
emit(type='agent_settled')
for line in sys.stdin: raise AssertionError(line)
"#;

fn start(
    service: &Arc<Service>,
    role: PiRole,
    id: &str,
) -> (thread::JoinHandle<String>, mpsc::Receiver<()>) {
    start_rpc(service, role, id, RPC)
}

fn start_rpc(
    service: &Arc<Service>,
    role: PiRole,
    id: &str,
    script: &'static str,
) -> (thread::JoinHandle<String>, mpsc::Receiver<()>) {
    let (ready, events) = mpsc::channel();
    let (service, id) = (service.clone(), id.to_owned());
    let worker = thread::spawn(move || {
        let (root, run) = {
            let runtime = service.runtime.lock().unwrap();
            (runtime.root.clone(), runtime.state.run_id.clone())
        };
        let config: Config = serde_json::from_value(json!({
            "repository":root, "model":"mock/model", "piArgs":["-u","-c",script],
            "piCommand": if cfg!(windows) { "python" } else { "python3" },
        })).unwrap();
        let mut environment = vec![("PI_N_TEST_NODE_RPC", "1".into()), ("PI_N_ACTIVE_RUN_ID", run)];
        if role != PiRole::Planner {
            environment.push(("PI_N_NODE_EXECUTION_ID", id.clone()));
        }
        let request = PiRequest {
            role, config: &config, cwd: &root, task: role.name().into(),
            session_dir: &root.join(&id), extension: None, tools: None, session_id: None,
            extra_args: vec![], environment, system_prompt: None, images: None,
        };
        let observe = |line: String| {
            if line.contains("response") && line.contains("queued") {
                service.runtime.lock().unwrap().emit(EventKind::Output {
                    execution_id: id.clone(), text: format!("{line}\n"),
                }).unwrap();
            }
            if !line.contains("tool_execution_start") {
                return;
            }
            if line.contains("expire") {
                // The reader must acquire the Run before acknowledging get_commands.
                let mut runtime = service.runtime.lock().unwrap();
                let mut planning = runtime.state.planning.clone().unwrap();
                planning.status = Some("failed".into());
                runtime.emit(EventKind::PlanningFailed { planning }).unwrap();
            } else {
                ready.send(()).unwrap();
            }
        };
        if role == PiRole::Planner {
            crate::engine::run_planner_turn(request, &id, observe).map_err(|error| error.into_message())
        } else {
            crate::engine::run_pi(request, observe)
        }.unwrap()
    });
    events.recv_timeout(Duration::from_secs(10)).unwrap();
    (worker, events)
}

fn rejected(service: &Arc<Service>, body: Value, expected: u16) {
    let error = dispatch(service, "composer_command", body.clone()).unwrap_err();
    let (status, reply) = api_transport::error_response(error, "composer");
    assert_eq!(status, expected, "{body}: {reply}");
}

#[test]
fn literal_merger_and_merger_commands_have_distinct_live_owners_and_dialogs() {
    let (_temp, service, previous, _) = recovery_fixture("merger");
    let node = Execution { id: Uuid::new_v4().to_string(), attempt: previous.attempt + 1, ..previous.clone() };
    let merger = Execution { id: Uuid::new_v4().to_string(), ..node.clone() };
    let (run, queued) = {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.emit_outputs(vec![
            EventKind::Finished {
                execution_id: previous.id.clone(), head: String::new(),
                output: String::new(), output_bytes: 0, metrics: None,
            },
            EventKind::Started { execution: node.clone(), message_sequences: None, fresh_restart: false },
            EventKind::MergerStarted { execution: merger.clone() },
        ]).unwrap();
        let (queued, _) = admit(&mut runtime, &node, "image", "queued");
        (runtime.state.run_id.clone(), queued)
    };
    let (task, dialog) = start(&service, PiRole::NodeAgent, &node.id);
    let (repair, _) = start(&service, PiRole::Merger, &merger.id);
    let send = |body| dispatch(&service, "composer_command", body).unwrap();
    let catalog = |id: &str| json!({
        "runId":run, "node":"merger", "executionId":id, "operation":"catalog",
    });
    let count = service.runtime.lock().unwrap().state.events.len();
    for owner in [
        json!({}), json!({"node":"merger"}), json!({"executionId":node.id}),
        json!({"node":"merger","planningId":node.id}),
        json!({"node":"merger","executionId":node.id,"planningId":merger.id}),
        json!({"node":"merger","executionId":false}), json!({"node":"merger","executionId":" "}),
    ] {
        let mut body = owner;
        body["runId"] = json!(run);
        body["operation"] = json!("catalog");
        rejected(&service, body, 400);
    }
    rejected(&service, json!({"runId":run, "planningId":node.id, "operation":"catalog"}), 409);
    for (key, value) in [("runId", "foreign"), ("node", "other"), ("executionId", "expired")] {
        let mut stale = catalog(&node.id);
        stale[key] = json!(value);
        rejected(&service, stale, 409);
    }
    let a = send(catalog(&node.id));
    let b = send(catalog(&merger.id));
    assert_ne!(a["instance"], b["instance"]);
    for (reply, role) in [(&a, "NodeAgent"), (&b, "Merger")] {
        assert_eq!(reply["commands"], json!([{"name":"probe","description":role,"source":"extension"}]));
    }
    let mut body = catalog(&node.id);
    body["instance"] = a["instance"].clone();
    body["commandId"] = json!(Uuid::new_v4());
    body["text"] = json!("/probe args");
    body["response"] = json!({"type":"extension_ui_response","id":"dialog","cancelled":true});
    for op in ["catalog", "execute", "poll", "respond", "withdraw", "send_queued"] {
        let mut stale = body.clone();
        stale["operation"] = json!(op);
        stale["requestId"] = json!(Uuid::new_v4());
        if op == "send_queued" {
            stale["queuedMessageId"] = json!(queued);
        }
        // The Run, physical Pi session and node all survived the retry.
        // Even a valid B instance and queued message cannot authorize A.
        stale["executionId"] = json!(previous.id);
        rejected(&service, stale.clone(), 409);
        stale["executionId"] = json!("expired");
        rejected(&service, stale.clone(), 409);
        stale["executionId"] = json!(node.id);
        stale["instance"] = b["instance"].clone();
        rejected(&service, stale, 409);
    }
    body["operation"] = json!("abort");
    rejected(&service, body.clone(), 400);
    body["operation"] = json!("execute");
    for (key, value) in [("commandId", json!("bad")), ("text", Value::Null), ("instance", Value::Null)] {
        let mut malformed = body.clone();
        malformed[key] = value;
        rejected(&service, malformed, 400);
    }
    thread::scope(|scope| {
        let execute = body.clone();
        let running = scope.spawn(move || send(execute));
        dialog.recv_timeout(Duration::from_secs(10)).unwrap();
        body["operation"] = json!("poll");
        let mut old = body.clone();
        old["commandId"] = json!(Uuid::new_v4());
        assert_eq!(send(old.clone()), json!([]));
        let mut previous_dialog = body.clone();
        previous_dialog["executionId"] = json!(previous.id);
        rejected(&service, previous_dialog.clone(), 409);
        previous_dialog["operation"] = json!("respond");
        rejected(&service, previous_dialog, 409);
        assert_eq!(send(body.clone())[0]["id"], "dialog");
        old["operation"] = json!("respond");
        rejected(&service, old, 409);
        body["operation"] = json!("respond");
        let mut stale = body.clone();
        stale["instance"] = b["instance"].clone();
        rejected(&service, stale, 409);
        let mut arbitrary = body.clone();
        arbitrary["response"]["type"] = json!("abort");
        rejected(&service, arbitrary, 400);
        assert_eq!(send(body), Value::Null);
        assert_eq!(running.join().unwrap()["disposition"], "handled");
    });
    assert_eq!(task.join().unwrap(), "NodeAgent");
    // Still marked running, but its process exited. Never pick the Merger.
    rejected(&service, catalog(&node.id), 409);
    assert_eq!(service.runtime.lock().unwrap().state.events.len(), count);
    let withdraw = json!({"operation":"withdraw", "runId":run, "node":"merger",
        "executionId":merger.id, "instance":b["instance"], "requestId":Uuid::new_v4()});
    assert_eq!(send(withdraw.clone())["executionId"], merger.id);
    assert_eq!(repair.join().unwrap(), "Merger");
    assert_eq!(send(withdraw)["executionId"], merger.id, "receipt precedes liveness");
}

#[test]
fn planner_catalog_and_delayed_slash_command_require_the_same_live_attempt() {
    for operation in ["catalog", "execute"] {
        let (_temp, service, _, run, plan) = crate::server::planner_steer_tests::setup();
        let (worker, _) = start(&service, PiRole::Planner, &plan);
        let mut body = json!({"runId":run, "operation":"catalog"});
        rejected(&service, body.clone(), 400);
        body["planningId"] = json!(Uuid::new_v4());
        rejected(&service, body.clone(), 409);
        body["planningId"] = json!(plan);
        let catalog = dispatch(&service, "composer_command", body.clone()).unwrap();
        assert_eq!(catalog["commands"][0]["description"], "Planner");
        if operation == "execute" {
            body["operation"] = json!(operation);
            body["instance"] = catalog["instance"].clone();
            body["commandId"] = json!(Uuid::new_v4());
            body["text"] = json!("/probe");
            let mut stale = body.clone();
            stale["planningId"] = json!(Uuid::new_v4());
            rejected(&service, stale, 409);
        }
        // The second get_commands settles this attempt before its reply arrives.
        rejected(&service, body, 409);
        assert_eq!(service.runtime.lock().unwrap().state.phase, "planning_failed");
        rejected(&service, json!({
            "runId":run, "planningId":plan, "instance":catalog["instance"],
            "operation":"poll", "commandId":Uuid::new_v4(),
        }), 409);
        assert_eq!(worker.join().unwrap(), "Planner");
    }
}

#[test]
fn legacy_batch_withdrawal_is_replay_only() {
    let (_temp, service, node, mut body) = recovery_fixture("worker");
    body["operation"] = json!("withdraw");
    body.as_object_mut().unwrap().remove("executionId");
    rejected(&service, body.clone(), 400);
    service.runtime.lock().unwrap().emit(EventKind::QueueWithdrawalRecorded {
        request_id: body["requestId"].as_str().unwrap().into(),
        node: Some(node.node),
        scope: None,
        messages: vec![RecalledMessage { text: "draft".into(), images: None }],
    }).unwrap();
    let reply = dispatch(&service, "composer_command", body.clone()).unwrap();
    assert_eq!(reply["messages"][0]["text"], "draft");
    assert!(reply.get("executionId").is_none());
    for (key, value, status) in [
        ("queuedMessageId", json!(Uuid::new_v4()), 400),
        ("requestId", json!(Uuid::new_v4()), 400),
        ("executionId", json!(node.id), 409),
        ("node", json!("other"), 409),
        ("operation", json!("recover_stopped"), 400),
    ] {
        let mut other = body.clone();
        other[key] = value;
        rejected(&service, other, status);
    }
}

pub(super) fn exercise_withdrawal_fault(selected: bool, save_proof: bool, reopen: bool) {
    // Real command routing, input pipe and response reader. The Pi stand-in
    // owns its queue: it removes user inputs before returning clear_queue.
    const RPC: &str = r#"import json, os, sys, threading
timer = threading.Timer(15, lambda: os._exit(99))
timer.daemon = True
timer.start()
def emit(**event): print(json.dumps(event), flush=True)
def reply(cmd, **data):
    emit(type='response', command=cmd['type'], id=cmd['id'], success=True, data=data)
assert json.loads(sys.stdin.readline())['type'] == 'prompt'
emit(type='tool_execution_start', toolCallId='ready')
queue, cleared = [], []
for line in sys.stdin:
    cmd = json.loads(line)
    if cmd['type'] == 'prompt':
        frame = json.loads(cmd['message'].removeprefix('\0pi-n-v1:'))
        if frame['kind'] == 'queue':
            queue.append(dict(requestId=cmd['id'], text=frame['text']))
            reply(cmd, disposition='queued')
        else:
            assert frame['kind'] == 'withdraw', frame
            item = next(x for x in queue if x['requestId'] == frame['requestId'])
            queue.remove(item)
            cleared.append(item['text'])
            reply(cmd, disposition='handled')
    elif cmd['type'] == 'clear_queue':
        removed, queue = queue, []
        cleared.append(''.join(msg['text'] for msg in removed))
        reply(cmd, messages=removed)
    elif cmd['type'] == 'get_commands':
        reply(cmd, commands=[])
        break
    else:
        raise AssertionError(cmd)
emit(type='message_end', message=dict(role='assistant',content=[dict(type='text',text=','.join(cleared))]))
emit(type='agent_settled')
sys.stdin.read()
"#;
    let (temp, service, execution, mut request) = recovery_fixture("task");
    request["operation"] = json!("withdraw");
    assert!(!commands::lookup("composer_command")
        .unwrap()
        .needs_receipt(&request));
    let original = Uuid::new_v4().to_string();
    if selected {
        request["queuedMessageId"] = json!(original);
    }
    let (worker, _events) = start_rpc(&service, PiRole::NodeAgent, &execution.id, RPC);
    let send = |text: &str, id: &str| {
        dispatch(
            &service,
            "control",
            json!({
                "action":"steer", "node":"task", "executionId":execution.id,
                "runId":request["runId"], "instruction":text, "requestId":id,
            }),
        )
        .unwrap();
    };
    let withdraw = || dispatch(&service, "composer_command", request.clone());
    let mut lookup = request.clone();
    lookup["operation"] = json!("recover_withdrawal");
    assert!(!commands::lookup("composer_command").unwrap().needs_receipt(&lookup));
    let db = rusqlite::Connection::open(temp.path().join("events.sqlite")).unwrap();
    send("A", &original);
    // A lookup can reach the server before its original HTTP write. Invalid
    // owners and selectors do not consume an ID. A valid missing result
    // must prevent the delayed write from clearing the next queue.
    let mut delayed = lookup.clone();
    delayed["requestId"] = json!(Uuid::new_v4());
    for (field, value) in [
        ("node", json!("foreign")),
        ("executionId", json!(Uuid::new_v4())),
        ("queuedMessageId", json!(Uuid::new_v4())),
    ] {
        let mut invalid = delayed.clone();
        invalid[field] = value;
        assert!(dispatch(&service, "composer_command", invalid).is_err());
        let runtime = service.runtime.lock().unwrap();
        assert!(runtime.store.pending_withdrawal(
            &runtime.state.run_id, delayed["requestId"].as_str().unwrap(),
        ).unwrap().is_none());
    }
    let missing = dispatch(&service, "composer_command", delayed.clone()).unwrap_err();
    assert_eq!(missing.code, ErrorCode::OperationOutcomeUnknown);
    delayed["operation"] = json!("withdraw");
    db.execute_batch(
        "CREATE TRIGGER fail_reservation BEFORE INSERT ON pending_queue_withdrawals
             BEGIN SELECT RAISE(ABORT, 'intent unavailable'); END;",
    )
    .unwrap();
    let error = withdraw().unwrap_err();
    assert_eq!(error.code, ErrorCode::InternalError);
    assert!(error.message.contains("intent unavailable"), "{error}");
    db.execute_batch("DROP TRIGGER fail_reservation").unwrap();
    let fault = if save_proof {
        "BEFORE INSERT ON events WHEN NEW.kind='queue_withdrawal_recorded'"
    } else {
        "BEFORE UPDATE OF removed ON pending_queue_withdrawals WHEN NEW.removed IS NOT NULL"
    };
    db.execute_batch(&format!(
        "CREATE TRIGGER fail_receipt {fault}
             BEGIN SELECT RAISE(ABORT, 'withdrawal receipt unavailable'); END;"
    ))
    .unwrap();
    let error = withdraw().unwrap_err();
    assert_eq!(
        error.code,
        if save_proof {
            ErrorCode::InternalError
        } else {
            ErrorCode::OperationOutcomeUnknown
        }
    );
    assert!(
        error.message.contains("withdrawal receipt unavailable"),
        "{error}"
    );
    db.execute_batch("DROP TRIGGER fail_receipt").unwrap();
    let later = Uuid::new_v4().to_string();
    send("B", &later);
    assert_eq!(dispatch(&service, "composer_command", delayed.clone()).unwrap_err().code,
        ErrorCode::OperationOutcomeUnknown);
    for (key, value) in [
        ("node", json!("other")),
        ("executionId", json!(Uuid::new_v4())),
        ("queuedMessageId", json!(later)),
        ("operation", json!("recover_stopped")),
    ] {
        let mut wrong = request.clone();
        wrong[key] = value;
        assert!(dispatch(&service, "composer_command", wrong.clone()).is_err());
        if key != "operation" {
            wrong["operation"] = json!("recover_withdrawal");
            assert_eq!(dispatch(&service, "composer_command", wrong).unwrap_err().code, ErrorCode::Conflict);
        }
    }
    let check = |service: &Arc<Service>| {
        for body in [&lookup, &request] {
            let result = dispatch(service, "composer_command", body.clone());
            if save_proof {
                assert_eq!(result.unwrap()["messages"], json!([{"text":"A"}]));
            } else {
                assert_eq!(result.unwrap_err().code, ErrorCode::OperationOutcomeUnknown);
            }
        }
    };
    if !reopen || !save_proof {
        check(&service);
    }
    dispatch(&service, "composer_command", json!({
            "operation":"catalog", "node":"task", "executionId":execution.id, "runId":request["runId"],
        })).unwrap();
    let clears = worker.join().unwrap();
    assert_eq!(
        clears, "A",
        "the same withdrawal must not remove later input B"
    );
    let service = if reopen {
        drop(db);
        drop(service);
        let recovered = crate::server::service_responsiveness_tests::primary(temp.path());
        recovered.runtime.lock().unwrap()
            .load_run(request["runId"].as_str().unwrap()).unwrap();
        recovered
    } else {
        service
    };
    check(&service);
    check(&service);
    assert_eq!(dispatch(&service, "composer_command", delayed).unwrap_err().code,
        ErrorCode::OperationOutcomeUnknown);
    let runtime = service.runtime.lock().unwrap();
    let count = runtime
        .state
        .events
        .iter()
        .filter(|event| matches!(&event.kind, EventKind::QueueWithdrawalRecorded { .. }))
        .count();
    assert_eq!(count, usize::from(save_proof));
    let pending = runtime
        .store
        .pending_withdrawal(
            &runtime.state.run_id,
            request["requestId"].as_str().unwrap(),
        )
        .unwrap();
    assert_eq!(pending.is_none(), save_proof);
    let target = DeliveryTarget::Execution(execution.id.as_str());
    assert_ne!(
        target.request(&later).status(&runtime.state),
        Some(DeliveryStatus::Withdrawn)
    );
}
