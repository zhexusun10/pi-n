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
if role.startswith('\0pi-n-v1:'):
    frame = json.loads(role.removeprefix('\0pi-n-v1:'))
    assert frame['kind'] == 'plannerTurn' and frame['turnId']
    role = frame['text']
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
    script: &str,
) -> (thread::JoinHandle<String>, mpsc::Receiver<()>) {
    let (ready, events) = mpsc::channel();
    let (service, id, script) = (service.clone(), id.to_owned(), script.to_owned());
    let worker = thread::spawn(move || {
        let (root, run) = {
            let runtime = service.runtime.lock().unwrap();
            (runtime.root.clone(), runtime.state.run_id.clone())
        };
        let config: Config = serde_json::from_value(json!({
            "repository":root, "model":"mock/model", "piArgs":["-u","-c",script],
            "piCommand": if cfg!(windows) { "python" } else { "python3" },
        })).unwrap();
        let turn_id = Uuid::new_v4().to_string();
        let task = if role == PiRole::Planner {
            crate::engine::ExecutionInput::PlannerTurn {
                text: role.name(), literal_slash: false, note: None, turn_id: &turn_id,
            }
        } else {
            role.name().into()
        };
        let request = PiRequest {
            role, config: &config, cwd: &root, task,
            session_dir: &root.join(&id), extension: None, tools: None, session_id: None,
            thinking: None, system_prompt: None, images: None,
            binding: crate::engine::ExecutionBinding {
                run_id: Some(run), execution_id: (role != PiRole::Planner).then(|| id.clone()),
                test_environment: vec![("PI_N_TEST_NODE_RPC", "1".into())],
                ..Default::default()
            },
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
                let mut planning = runtime.state.mode.compile_view().planning.clone().unwrap();
                planning.status = Some("failed".into());
                runtime.emit(EventKind::PlanningFailed { planning }).unwrap();
            } else {
                ready.send(()).unwrap();
            }
        };
        if role == PiRole::Planner {
            let planner = crate::engine::PlannerLaunch { id: &id, review: false, dispatched: &mut false };
            crate::engine::run_planner_turn(request, planner, observe).map_err(|error| error.into_message())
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
    let (_temp, service, previous, _) = recovery_fixture("merger", false);
    let node = Execution { id: Uuid::new_v4().to_string(), attempt: previous.attempt + 1, ..previous.clone() };
    let merger = Execution {
        id: Uuid::new_v4().to_string(), merger_target: Some(crate::model::MergerTarget::Publication),
        ..node.clone()
    };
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
    let answer = json!({"type":"extension_ui_response","id":"dialog","cancelled":true});
    for op in ["catalog", "execute", "poll", "respond", "withdraw", "send_queued"] {
        // Each stale address must reach the owner check with a valid envelope.
        let mut stale = catalog(&node.id);
        stale["instance"] = a["instance"].clone();
        stale["operation"] = json!(op);
        if matches!(op, "withdraw" | "send_queued") {
            stale["requestId"] = json!(Uuid::new_v4());
        } else if op != "catalog" {
            stale["commandId"] = body["commandId"].clone();
        }
        match op {
            "poll" => stale["cursor"] = json!(0),
            "execute" => stale["text"] = json!("/probe args"),
            "respond" => stale["response"] = answer.clone(),
            _ => {}
        }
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
    body["text"] = json!("/probe args");
    for (key, value) in [("commandId", json!("bad")), ("text", Value::Null), ("instance", Value::Null)] {
        let mut malformed = body.clone();
        malformed[key] = value;
        rejected(&service, malformed, 400);
    }
    thread::scope(|scope| {
        let execute = body.clone();
        let running = scope.spawn(move || send(execute));
        dialog.recv_timeout(Duration::from_secs(10)).unwrap();
        body.as_object_mut().unwrap().remove("text");
        body["operation"] = json!("poll");
        body["cursor"] = json!(0);
        let mut old = body.clone();
        old["commandId"] = json!(Uuid::new_v4());
        assert_eq!(send(old.clone()), json!([]));
        let mut previous_dialog = body.clone();
        previous_dialog["executionId"] = json!(previous.id);
        rejected(&service, previous_dialog.clone(), 409);
        let respond = |value: &mut Value| {
            value.as_object_mut().unwrap().remove("cursor");
            value["operation"] = json!("respond");
            value["response"] = answer.clone();
        };
        respond(&mut previous_dialog);
        rejected(&service, previous_dialog, 409);
        assert_eq!(send(body.clone())[0]["id"], "dialog");
        assert_eq!(send(body.clone())[0]["id"], "dialog", "lost reply must be replayable");
        respond(&mut old);
        rejected(&service, old, 409);
        respond(&mut body);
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
            "operation":"poll", "commandId":Uuid::new_v4(), "cursor":0,
        }), 409);
        assert_eq!(worker.join().unwrap(), "Planner");
    }
}

#[test]
fn withdrawal_requires_current_owner_even_for_replay() {
    let (_temp, service, _, mut body) = recovery_fixture("worker", false);
    body["operation"] = json!("withdraw");
    body.as_object_mut().unwrap().remove("executionId");
    rejected(&service, body.clone(), 400);
    body["node"] = Value::Null;
    rejected(&service, body, 400);
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Fault {
    Commit, Restart, Save, LostRpc, LostHttp, WrongCommand, Duplicate, NoInventory, OtherRun,
    ChangedBody, Consumed, Expired, ChangedBoundary, Copied, Malformed, Unbound, ExpiredAtCommit,
    ReplacedAtCommit, MisleadingDiagnostic,
}

pub(super) fn exercise_withdrawal_fault(selected: bool, fault: Fault) {
    use Fault::*;
    let recoverable = matches!(fault, Commit | Restart | LostHttp | OtherRun | Copied
        | ExpiredAtCommit | ReplacedAtCommit | MisleadingDiagnostic);
    let reopen = fault != Commit;
    let save_proof = !matches!(fault, Save | LostRpc | WrongCommand | Duplicate | NoInventory);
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
fault = 'FAULT'
def removed_reply(cmd, **data):
    if fault == 'LostRpc':
        emit(type='tool_execution_start', toolCallId='removed')
        return
    if fault == 'WrongCommand': cmd['type'] = 'get_commands'
    if fault == 'Duplicate': data['messages'] *= 2
    if fault == 'NoInventory': data = dict(steering=[], followUp=[])
    reply(cmd, **data)
queue, cleared = [], []
for line in sys.stdin:
    cmd = json.loads(line)
    if cmd['type'] == 'prompt':
        frame = json.loads(cmd['message'].removeprefix('\0pi-n-v1:'))
        if frame['kind'] == 'queue':
            queue.append(dict(requestId=cmd['id'], text=frame['text']))
            reply(cmd, disposition='queued')
            if frame['text'] == 'A': emit(type='tool_execution_start', toolCallId='queued-a')
            if fault == 'LostRpc' and frame['text'] == 'B': break
        else:
            assert frame['kind'] == 'withdraw', frame
            item = next(x for x in queue if x['requestId'] == frame['requestId'])
            queue.remove(item)
            cleared.append(item['text'])
            removed_reply(cmd, disposition='handled')
    elif cmd['type'] == 'clear_queue':
        removed, queue = queue, []
        cleared.append(''.join(msg['text'] for msg in removed))
        removed_reply(cmd, messages=removed)
    elif cmd['type'] == 'get_commands':
        reply(cmd, commands=[])
        break
    else:
        raise AssertionError(cmd)
trace = json.dumps(dict(cleared=cleared, queue=queue))
emit(type='message_end', message=dict(role='assistant',content=[dict(type='text',text=trace)]))
emit(type='agent_settled')
if fault != 'LostRpc': sys.stdin.read()
"#;
    let (temp, service, execution, mut request) = recovery_fixture("task", true);
    request["operation"] = json!("withdraw");
    assert!(!commands::lookup("composer_command")
        .unwrap()
        .needs_receipt(&request));
    let original = Uuid::new_v4().to_string();
    if selected {
        request["queuedMessageId"] = json!(original);
    }
    let script = RPC.replace("FAULT", &format!("{fault:?}"));
    let (worker, events) = start_rpc(&service, PiRole::NodeAgent, &execution.id, &script);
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
    events.recv_timeout(Duration::from_secs(5)).unwrap();
    // A lookup can reach the server before its original HTTP write. Invalid
    // owners and selectors do not consume an ID. A valid missing result
    // must prevent the delayed write from clearing the next queue.
    let mut delayed = lookup.clone();
    delayed["requestId"] = json!(Uuid::new_v4());
    for (field, value) in [
        ("node", json!("foreign")),
        ("executionId", json!(Uuid::new_v4())),
        ("queuedMessageId", json!(Uuid::new_v4())),
        ("queuedMessageId", Value::Null),
        ("queued_message_id", json!(original)),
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
    let run = request["runId"].as_str().unwrap();
    let id = request["requestId"].as_str().unwrap();
    let target = DeliveryTarget::Execution(execution.id.as_str());
    let a = service.runtime.lock().unwrap().state.events.iter().find_map(|event| {
        matches!(&event.kind, EventKind::Steered { request_id: key, .. } if key == &original)
            .then_some(event.sequence)
    }).unwrap();
    if fault == OtherRun {
        // A separate database can legitimately contain a copy of the same
        // history. Its Run must not control the first Run's registered pipe.
        let other = tempfile::tempdir().unwrap();
        let foreign = crate::server::service_responsiveness_tests::primary(other.path());
        let mut changed = request.clone();
        {
            let mut rt = foreign.runtime.lock().unwrap();
            rt.replace_state(Snapshot { run_id: Uuid::new_v4().to_string(), ..Default::default() }).unwrap();
            changed["runId"] = json!(rt.state.run_id);
            let events = service.runtime.lock().unwrap().state.events.iter()
                .map(|e| e.kind.clone()).collect();
            rt.emit_outputs(events).unwrap();
        }
        rejected(&foreign, changed.clone(), 409);
        // The same execution ID must not authorize an abort, an ordinary
        // steer or even a catalog probe on the original Run's live pipe.
        let before = foreign.runtime.lock().unwrap().state.event_cursor();
        for action in ["steer", "interrupt_steer", "intervene"] {
            let body = json!({
                "action":action, "node":"task", "executionId":execution.id,
                "runId":changed["runId"], "instruction":"foreign", "requestId":Uuid::new_v4(),
            });
            assert_eq!(dispatch(&foreign, "control", body).unwrap_err().code, ErrorCode::Conflict);
        }
        changed["operation"] = json!("catalog");
        for field in ["requestId", "queuedMessageId"] {
            changed.as_object_mut().unwrap().remove(field);
        }
        rejected(&foreign, changed, 409);
        let rt = foreign.runtime.lock().unwrap();
        assert_eq!(rt.state.event_cursor(), before);
        assert!(rt.store.pending_withdrawal(&rt.state.run_id, id).unwrap().is_none());
        assert!(rt.state.withdrawn_steer_sequences().is_empty());
    }

    let later = Uuid::new_v4().to_string();
    eprintln!("withdrawal {selected}/{fault:?} run={run} attempt={} request={id} A={original} B={later}",
        execution.id);
    let sent_b = fault == LostRpc;
    let assert_state = |service: &Arc<Service>, phase: &str, done: bool| {
        let rt = service.runtime.lock().unwrap();
        let replay = rt.store.load(run).unwrap();
        let mut batch = Vec::new();
        for state in [&rt.state, &replay] {
            batch.clear();
            for event in &state.events {
                match &event.kind {
                    EventKind::QueueWithdrawalRecorded { request_id, node, scope, messages } => {
                        assert_eq!(request_id, id);
                        assert_eq!(node.as_deref(), Some("task"));
                        assert!(matches!(scope, WithdrawalScope::Withdraw { owner_id, queued_message_id }
                            if owner_id == &execution.id && queued_message_id.as_ref() == selected.then_some(&original)));
                        assert_eq!(json!(messages), json!([{"text":"A"}]));
                        batch.push((event.sequence, "receipt"));
                    }
                    EventKind::NodeSteerStatus { request_id, status: DeliveryStatus::Withdrawn, .. } => {
                        assert_eq!(request_id, &original);
                        batch.push((event.sequence, "withdrawn"));
                    }
                    EventKind::SteersWithdrawn { message_sequences, .. } => {
                        assert_eq!(message_sequences, &[a]);
                        batch.push((event.sequence, "references"));
                    }
                    _ => {}
                }
            }
            if done {
                assert_eq!(batch.iter().map(|(_, kind)| *kind).collect::<Vec<_>>(),
                    ["withdrawn", "references", "receipt"], "{phase}");
            } else {
                assert!(batch.is_empty(), "{phase}: {batch:?}");
            }
            if phase == "final" {
                assert_eq!(target.request(&later).status(state), Some(DeliveryStatus::Queued));
                let expected = if done { DeliveryStatus::Withdrawn }
                    else if fault == Consumed { DeliveryStatus::Consumed }
                    else { DeliveryStatus::Queued };
                assert_eq!(target.request(&original).status(state), Some(expected));
            }
        }
        let pending = rt.store.pending_withdrawal(run, id).unwrap();
        assert_eq!(pending.is_none(), done);
        let through = pending.as_ref().map(|p| p.through_sequence);
        let proof = pending.is_some_and(|p| p.has_proof());
        if phase == "effect" {
            assert_eq!(proof, save_proof && !done);
        }
        eprintln!("withdrawal {selected}/{fault:?} {phase} A#{a}={:?} B={:?} through={through:?} proof={proof} batch={batch:?}",
            target.request(&original).status(&replay), target.request(&later).status(&replay));
    };
    if fault == LostHttp {
        queue_http(&service, &request, true);
    } else if sent_b {
        // Pi drops just this response. It accepts B on the same pipe before
        // EOF releases the waiting RPC lease. No sleep or simulated timeout.
        thread::scope(|scope| {
            let waiter = scope.spawn(withdraw);
            events.recv_timeout(Duration::from_secs(5)).unwrap();
            send("B", &later);
            assert_eq!(waiter.join().unwrap().unwrap_err().code, ErrorCode::OperationOutcomeUnknown);
        });
    } else if matches!(fault, WrongCommand | Duplicate | NoInventory) {
        assert_eq!(withdraw().unwrap_err().code, ErrorCode::OperationOutcomeUnknown);
    } else if matches!(fault, ExpiredAtCommit | ReplacedAtCommit | MisleadingDiagnostic) {
        // Change evidence after verification, inside the business transaction.
        // Rollback restores the original proof. An unrelated SQL error with
        // identical display text is still a storage failure.
        let injection = match fault {
            ExpiredAtCommit => "UPDATE pending_queue_withdrawals SET expires=1 WHERE removed IS NOT NULL",
            ReplacedAtCommit => "UPDATE pending_queue_withdrawals SET removed='[]' WHERE removed IS NOT NULL",
            _ => "SELECT RAISE(ABORT,'Withdrawal proof expired or no longer pending')",
        };
        db.execute_batch(&format!(
            "CREATE TRIGGER expire_before_retirement AFTER INSERT ON events
             WHEN NEW.kind='queue_withdrawal_recorded' BEGIN {injection}; END;",
        )).unwrap();
        let expected = if fault == MisleadingDiagnostic { ErrorCode::InternalError } else { ErrorCode::OperationOutcomeUnknown };
        assert_eq!(withdraw().unwrap_err().code, expected);
        db.execute_batch("DROP TRIGGER expire_before_retirement").unwrap();
    } else {
        let trigger = if save_proof {
            "BEFORE INSERT ON events WHEN NEW.kind='queue_withdrawal_recorded'"
        } else {
            "BEFORE UPDATE OF removed ON pending_queue_withdrawals WHEN NEW.removed IS NOT NULL"
        };
        db.execute_batch(&format!(
            "CREATE TRIGGER fail_receipt {trigger}
                 BEGIN SELECT RAISE(ABORT, 'withdrawal receipt unavailable'); END;"
        )).unwrap();
        let error = withdraw().unwrap_err();
        assert_eq!(error.code, if save_proof { ErrorCode::InternalError } else { ErrorCode::OperationOutcomeUnknown });
        assert!(error.message.contains("withdrawal receipt unavailable"), "{error}");
        db.execute_batch("DROP TRIGGER fail_receipt").unwrap();
    }
    assert_state(&service, "effect", fault == LostHttp);
    if !sent_b {
        send("B", &later);
    }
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
            if recoverable {
                assert_eq!(result.unwrap()["messages"], json!([{"text":"A"}]));
            } else {
                assert_eq!(result.unwrap_err().code, ErrorCode::OperationOutcomeUnknown);
            }
        }
    };
    if !reopen || !save_proof {
        check(&service);
    }
    if !sent_b {
        dispatch(&service, "composer_command", json!({
            "operation":"catalog", "node":"task", "executionId":execution.id, "runId":run,
        })).unwrap();
    }
    let actual: Value = serde_json::from_str(&worker.join().unwrap()).unwrap();
    eprintln!("withdrawal {selected}/{fault:?} external {actual}");
    assert_eq!(actual, json!({"cleared":["A"], "queue":[{"text":"B","requestId":later}]}),
        "the same withdrawal must not remove later input B");

    // Damage one piece of the saved evidence, not the live projection.
    match fault {
        ChangedBody => {
            assert_eq!(db.execute(
                "UPDATE events SET payload=json_set(payload,'$.instruction','changed') WHERE sequence=?1",
                [a],
            ).unwrap(), 1);
        }
        Consumed => service.runtime.lock().unwrap().emit(EventKind::NodeSteerStatus {
            execution_id: execution.id.clone(), request_id: original.clone(),
            status: DeliveryStatus::Consumed, error: None,
        }).unwrap(),
        Expired | ChangedBoundary | Copied | Malformed | Unbound => {
            let change = match fault {
                Expired => "expires=1",
                ChangedBoundary => "through_sequence=(SELECT max(sequence) FROM events)",
                Copied => "removed=(SELECT removed FROM pending_queue_withdrawals WHERE request_id=?1)",
                Malformed => "removed='{'",
                Unbound => "removed='[]'",
                _ => unreachable!(),
            };
            let destination = if fault == Copied { delayed["requestId"].as_str().unwrap() } else { id };
            assert_eq!(db.execute(&format!(
                "UPDATE pending_queue_withdrawals SET {change} WHERE request_id=?2"
            ), [id, destination]).unwrap(), 1);
        }
        _ => {}
    }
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
    assert_state(&service, "retry", matches!(fault, Commit | LostHttp));
    // Try the copy before settling A: terminal status cannot mask a missing
    // action-ID binding on otherwise identical admissions.
    assert_eq!(dispatch(&service, "composer_command", delayed.clone()).unwrap_err().code,
        ErrorCode::OperationOutcomeUnknown);
    check(&service);
    let cursor = service.runtime.lock().unwrap().state.event_cursor();
    check(&service);
    if fault == LostHttp {
        assert_eq!(queue_http(&service, &lookup, false).unwrap()["messages"], json!([{"text":"A"}]));
    }
    assert_eq!(dispatch(&service, "composer_command", delayed).unwrap_err().code,
        ErrorCode::OperationOutcomeUnknown);
    assert_eq!(service.runtime.lock().unwrap().state.event_cursor(), cursor);
    assert_state(&service, "final", recoverable);
    eprintln!("withdrawal {selected}/{fault:?} replay={}", if recoverable { "A" } else { "OperationOutcomeUnknown" });
}
