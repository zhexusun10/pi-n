use super::*;
use std::time::{Duration, Instant};

#[path = "planner_steer_tests/delayed.rs"]
pub(super) mod delayed;

/// Windows installs Python as `python`; `python3` is usually the Store stub.
fn python_command() -> &'static str {
    if cfg!(windows) {
        "python"
    } else {
        "python3"
    }
}

pub(super) fn setup() -> (tempfile::TempDir, Arc<Service>, Config, String, String) {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    let root = temp.path().join("runtime");
    let mut runtime = Runtime::open_lazy(&root).unwrap();
    let run_id = Uuid::new_v4().to_string();
    let planning_id = Uuid::new_v4().to_string();
    runtime.state.run_id = run_id.clone();
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": repo, "model": "mock/model", "maxParallel": 1,
        "engine": "pi", "piCommand": python_command()
    }))
    .unwrap();
    let summary = PlanningSummary {
        planning_id: planning_id.clone(),
        status: Some("running".into()),
        worktree: Some(repo.to_string_lossy().into()),
        run_id: Some(run_id.clone()),
        ..Default::default()
    };
    runtime
        .emit(EventKind::PlanningStarted {
            goal: "goal".into(),
            config: config.clone(),
            planning: summary,
            plan_type: Some("graph".into()),
        })
        .unwrap();
    fs::create_dir_all(root.join("planning").join(&planning_id)).unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(true),
        extension: temp.path().join("unused"),
    });
    (temp, service, config, run_id, planning_id)
}

fn wait_until(mut check: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !check() {
        assert!(
            Instant::now() < deadline,
            "fixture did not reach the expected state"
        );
        thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn planner_steer_tracks_rpc_and_consumption_by_identity_across_replay() {
    let (_temp, service, _, run_id, planning_id) = setup();
    let first = Uuid::new_v4().to_string();
    let second = Uuid::new_v4().to_string();
    {
        let mut runtime = service.runtime.lock().unwrap();
        for id in [&first, &second] {
            runtime
                .emit(EventKind::PlannerSteerSubmitted {
                    identity: crate::model::InputIdentity::fixture(crate::model::InputAction::SteerPlanner),
                    receipt_in_metadata: true,
                    planning_id: planning_id.clone(),
                    request_id: id.clone(),
                    instruction: "same instruction".into(),
                    images: None,
                })
                .unwrap();
        }
    }
    let response = |id: &str| {
        serde_json::json!({"type":"response", "command":"prompt", "id":id,
        "success":true, "data":{"disposition":"queued"}})
        .to_string()
    };
    observe_planner_steer_line(&service, &run_id, &planning_id, &response(&first));
    observe_planner_steer_line(&service, &run_id, &planning_id, &response(&second));
    let user = |text: String| {
        serde_json::json!({"type":"message_start", "message":{"role":"user",
        "content":[{"type":"text", "text":text}]}})
        .to_string()
    };
    observe_planner_steer_line(
        &service,
        &run_id,
        &planning_id,
        &user("same instruction".into()),
    );
    assert_eq!(
        DeliveryTarget::Planner(planning_id.as_str())
            .request(&first)
            .status(&service.runtime.lock().unwrap().state),
        Some(DeliveryStatus::Queued),
        "plain repeated text is not evidence of which request was consumed"
    );
    observe_planner_steer_line(
        &service,
        &run_id,
        &planning_id,
        &user(format!("quoted\n\n<pi-n-steer-id>{first}</pi-n-steer-id>")),
    );
    let mismatched = serde_json::json!({
        "type":"message_start", "piNRequestId":second,
        "message":{"role":"user", "piNPlannerSteerId":first, "content":"same instruction"}
    });
    observe_planner_steer_line(&service, &run_id, &planning_id, &mismatched.to_string());
    let actual = serde_json::json!({
        "type":"message_start", "piNRequestId":second,
        "message":{"role":"user", "piNPlannerSteerId":second,
            "content":[{"type":"text", "text":"same instruction\n\n[Image: original 3000x2000, displayed at 1500x1000. Multiply coordinates by 2.00 to map to original image.]"}]}
    });
    observe_planner_steer_value(&service, &run_id, &planning_id, &actual, Some(145));
    // A late RPC response must not regress a consumed turn back to queued.
    observe_planner_steer_line(&service, &run_id, &planning_id, &response(&second));
    let runtime = service.runtime.lock().unwrap();
    let replay = runtime.store.load(&run_id).unwrap();
    let cursors: Vec<_> = replay
        .events
        .iter()
        .filter_map(|event| match &event.kind {
            EventKind::PlannerSteerStatus {
                request_id,
                user_turn_offset: Some(offset),
                ..
            } => Some((request_id, *offset)),
            _ => None,
        })
        .collect();
    assert_eq!(cursors, [(&second, 145)]);
    assert_eq!(
        DeliveryTarget::Planner(planning_id.as_str())
            .request(&first)
            .status(&replay),
        Some(DeliveryStatus::Queued)
    );
    assert_eq!(
        DeliveryTarget::Planner(planning_id.as_str())
            .request(&second)
            .status(&replay),
        Some(DeliveryStatus::Consumed)
    );
}

#[test]
fn closed_input_persists_role_scoped_failures_before_answering_and_replaying_retries() {
    use crate::engine::mailbox::closed_input;
    use serde_json::json;

    // Deliberately collide both the owner string and the request across roles.
    let (_temp, service, _, run, owner) = setup();
    let request = Uuid::new_v4().to_string();
    let planner = DeliveryTarget::Planner(owner.as_str()).request(&request);
    let execution = DeliveryTarget::Execution(owner.as_str()).request(&request);
    service
        .runtime
        .lock()
        .unwrap()
        .emit(EventKind::MergerStarted {
            execution: serde_json::from_value(json!({
                "id":owner, "node":"merger", "mergerTarget": crate::model::MergerTarget::Publication, "sessionId":owner, "worktree":"", "startedAt":1,
                "revision":1, "attempt":1, "before":"", "status":"running", "output":""
            }))
            .unwrap(),
        })
        .unwrap();
    let send = |action: &str| {
        let mut body = json!({
            "action":action, "runId":run, "requestId":request, "instruction":"same",
        });
        if action.ends_with("_planner") {
            body["planningId"] = json!(owner);
        } else {
            body["node"] = json!("merger");
            body["executionId"] = json!(owner);
        }
        dispatch_control(serde_json::from_value(body).unwrap(), &service)
    };
    {
        let _planner = closed_input(owner.clone(), Some(run.clone()));
        let _worker = crate::engine::mailbox::closed_execution_input(owner.clone(), &run);
        let snapshot = send("steer_planner").unwrap();
        assert_eq!(planner.failure(&snapshot), Some("Node RPC input closed"));
        assert_eq!(execution.status(&snapshot), None);
        assert_eq!(send("steer").unwrap_err().message, "Node RPC input closed");
    }
    {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.state = runtime.store.load(&run).unwrap();
    }
    // A retry must find the admission before attempting another RPC or abort.
    let snapshot = send("steer_planner").unwrap();
    assert_eq!(send("steer").unwrap_err().message, "Node RPC input closed");
    for action in ["interrupt_steer_planner", "interrupt_steer"] {
        let error = send(action).unwrap_err();
        assert_eq!(error.code, ErrorCode::Conflict);
        assert!(error.message.contains("already used"));
    }
    for key in [planner, execution] {
        let receipts: Vec<_> = snapshot
            .events
            .iter()
            .filter_map(|e| e.kind.delivery())
            .filter_map(|(id, status)| (id == key).then_some(status))
            .collect();
        assert_eq!(
            receipts,
            [DeliveryStatus::Submitted, DeliveryStatus::Failed]
        );
    }
    let user = json!({"type":"message_start","piNRequestId":request,
        "message":{"role":"user","piNPlannerSteerId":request}});
    observe_planner_steer_value(&service, "other-run", &owner, &user, Some(7));
    observe_planner_steer_value(&service, &run, "other-plan", &user, Some(8));
    assert_eq!(
        service.runtime.lock().unwrap().state.events.len(),
        snapshot.events.len()
    );
    observe_planner_steer_value(&service, &run, &owner, &user, Some(9));
    let runtime = service.runtime.lock().unwrap();
    let replay = runtime.store.load(&run).unwrap();
    assert_eq!(execution.failure(&replay), Some("Node RPC input closed"));
    assert_eq!(planner.status(&replay), Some(DeliveryStatus::Consumed));
    assert!(matches!(
        replay.events.last().unwrap().kind,
        EventKind::PlannerSteerStatus {
            user_turn_offset: Some(9),
            ..
        }
    ));
}

#[test]
fn planner_steer_submits_during_tool_and_duplicate_http_request_is_idempotent() {
    check_steer_submission("steer_planner", "inspect", false);
}

#[test]
fn planner_literal_slash_keeps_queue_identity_without_changing_the_receipt() {
    check_steer_submission("steer_planner", "/goal what does this mean?", true);
}

#[test]
fn planner_interrupt_retries_abort_once_and_override_follow_up() {
    check_steer_submission("interrupt_steer_planner", "inspect", false);
}

fn check_steer_submission(action: &str, text: &str, literal: bool) {
    let interrupt = action == "interrupt_steer_planner";
    let (temp, service, mut config, run_id, planning_id) = setup();
    let script = temp.path().join("pi.py");
    let received = temp.path().join("received.json");
    let release = temp.path().join("release");
    fs::write(&script, format!(r#"import json, pathlib, sys, time
first = json.loads(sys.stdin.readline())
print(json.dumps({{'type':'tool_execution_start','toolCallId':'tool','toolName':'bash'}}), flush=True)
aborts = 0
command = json.loads(sys.stdin.readline())
while command['type'] == 'abort':
    aborts += 1
    print(json.dumps({{'type':'response','command':'abort','id':command['id'],'success':True}}), flush=True)
    command = json.loads(sys.stdin.readline())
pathlib.Path({received:?}).write_text(json.dumps([aborts, command]))
print(json.dumps({{'type':'response','command':'prompt','id':command['id'],'success':True,'data':{{'disposition':'queued'}}}}), flush=True)
while not pathlib.Path({release:?}).exists(): time.sleep(0.01)
print(json.dumps({{'type':'tool_execution_end','toolCallId':'tool','toolName':'bash','isError':False}}), flush=True)
body = json.loads(command['message'].removeprefix('\0pi-n-v1:'))['text']
message = {{'role':'user','piNPlannerSteerId':command['id'],'content':[{{'type':'text','text':body}}]}}
for event in ['message_start', 'message_end']:
    print(json.dumps({{'type':event,'piNRequestId':command['id'],'message':message}}), flush=True)
print(json.dumps({{'type':'message_end','message':{{'role':'assistant','content':[{{'type':'text','text':'done'}}]}}}}), flush=True)
print(json.dumps({{'type':'agent_settled'}}), flush=True)
sys.stdin.read()
"#, received=received.to_string_lossy(), release=release.to_string_lossy())).unwrap();
    config.pi_command = python_command().into();
    config.pi_args = vec!["-u".into(), script.to_string_lossy().into()];
    let (ready_tx, ready_rx) = std::sync::mpsc::channel();
    let worker = {
        let service = service.clone();
        let run = run_id.clone();
        let plan = planning_id.clone();
        let root = temp.path().join("repo");
        let session = temp.path().join("session");
        thread::spawn(move || {
            crate::engine::run_planner_turn(
                crate::engine::PiRequest {
                    role: crate::engine::PiRole::Planner,
                    config: &config,
                    cwd: &root,
                    task: crate::engine::ExecutionInput::PlannerTurn {
                        text: "goal", literal_slash: false, note: None, turn_id: &plan,
                    },
                    session_dir: &session,
                    extension: None,
                    tools: None,
                    session_id: None,
                    thinking: None,
                    binding: crate::engine::ExecutionBinding {
                        run_id: Some(run.clone()),
                        test_environment: vec![("PI_N_TEST_NODE_RPC", "1".into())],
                        ..Default::default()
                    },
                    system_prompt: None,
                    images: None,
                },
                crate::engine::PlannerLaunch { id: &plan, review: false, dispatched: &mut false },
                |line| {
                    if line.contains("tool_execution_start") {
                        let _ = ready_tx.send(());
                    }
                    observe_planner_steer_line(&service, &run, &plan, &line);
                },
            )
        })
    };
    ready_rx.recv_timeout(Duration::from_secs(10)).unwrap();
    let id = Uuid::new_v4().to_string();
    let submit = || {
        let request = serde_json::from_value(serde_json::json!({
            "action": action, "runId": run_id, "planningId": planning_id, "requestId": id,
            "instruction": text, "literalSlash": literal,
            "streamingBehavior": if literal || interrupt { "followUp" } else { "steer" },
        })).unwrap();
        dispatch_control(request, &service).unwrap()
    };
    let start = Instant::now();
    let barrier = std::sync::Barrier::new(2);
    thread::scope(|scope| {
        let retry = || {
            barrier.wait();
            submit()
        };
        let first = scope.spawn(retry);
        let second = scope.spawn(retry);
        first.join().unwrap();
        second.join().unwrap();
    });
    let elapsed = start.elapsed();
    submit(); // The same request ID must not enqueue a second Pi command.
    wait_until(|| {
        received.exists()
            && DeliveryTarget::Planner(planning_id.as_str())
                .request(&id)
                .status(&service.runtime.lock().unwrap().state)
                == Some(DeliveryStatus::Queued)
    });
    let before_release = DeliveryTarget::Planner(planning_id.as_str())
        .request(&id)
        .status(&service.runtime.lock().unwrap().state);
    fs::write(&release, "go").unwrap();
    let result = worker.join().unwrap();
    assert!(
        elapsed < Duration::from_secs(3),
        "HTTP acceptance must not wait for the tool"
    );
    assert_eq!(before_release, Some(DeliveryStatus::Queued));
    assert_eq!(result.unwrap(), "done");
    let (aborts, command): (usize, serde_json::Value) =
        serde_json::from_slice(&fs::read(received).unwrap()).unwrap();
    assert_eq!(aborts, usize::from(interrupt));
    assert_eq!(command["id"], id);
    assert_eq!(command["streamingBehavior"], if literal { "followUp" } else { "steer" });
    let data = command["message"].as_str().unwrap().strip_prefix("\0pi-n-v1:").unwrap();
    assert_eq!(serde_json::from_str::<serde_json::Value>(data).unwrap(), serde_json::json!({
        "kind": "queue", "text": text, "literal": literal, "requestId": id, "planner": true
    }));
    let runtime = service.runtime.lock().unwrap();
    assert_eq!(
        DeliveryTarget::Planner(planning_id.as_str())
            .request(&id)
            .status(&runtime.state),
        Some(DeliveryStatus::Consumed)
    );
    assert_eq!(
        runtime
            .state
            .events
            .iter()
            .filter(|event| matches!(&event.kind,
        EventKind::PlannerSteerSubmitted { request_id, instruction, .. } if request_id == &id && instruction == text))
            .count(),
        1
    );
    drop(runtime);
    // Retrying after settlement still returns the original acceptance, not a new prompt.
    service.planning.store(false, Ordering::SeqCst);
    submit();
}

#[cfg(feature = "fixture")]
#[test]
fn delivery_identity_sdk_branch_contract() {
    use serde_json::{json, Value};
    use std::{path::Path, process::Command};

    let (temp, service, mut config, run, plan) = setup();
    let root = service_data_root(&service).unwrap();
    let attempt = root.join("planning").join(&plan);
    let project = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let script = project.join("scripts/fixtures/delivery-identity.mjs");
    config.pi_command = "node".into();
    config.pi_args = vec![
        project.join("scripts/node-ts.mjs").to_string_lossy().into_owned(),
        script.to_string_lossy().into_owned(),
        "emit".into(),
    ];
    let request = PiRequest {
        role: PiRole::Planner,
        config: &config,
        cwd: Path::new(&config.repository),
        task: crate::engine::ExecutionInput::PlannerTurn {
            text: "goal", literal_slash: false, note: None, turn_id: &plan,
        },
        session_dir: &root.join("planner-sessions").join(&run),
        session_id: Some(&run),
        extension: None,
        tools: None,
        thinking: None,
        binding: crate::engine::ExecutionBinding {
            run_id: Some(run.clone()),
            test_environment: vec![("PI_N_TEST_NODE_RPC", "1".into()), ("PI_OFFLINE", "1".into())],
            ..Default::default()
        },
        system_prompt: None,
        images: None,
    };
    let ids: [String; 5] = std::array::from_fn(|_| Uuid::new_v4().to_string());
    let [follow, recalled, edit, suffix, steer] = &ids;
    let (ready, opened) = std::sync::mpsc::channel();
    thread::scope(|scope| {
        scope.spawn(|| {
            let mut log = fs::File::create(attempt.join("planner.jsonl")).unwrap();
            let mut opening = Some(ready);
            let planner = crate::engine::PlannerLaunch { id: &plan, review: false, dispatched: &mut false };
            crate::engine::run_planner_turn(request, planner, |line| {
                let at = log.stream_position().unwrap();
                log.write_all(line.as_bytes()).unwrap();
                let Ok(event) = serde_json::from_str::<Value>(&line) else { return };
                observe_planner_steer_value(&service, &run, &plan, &event, Some(at));
                if event["type"] == "message_start" && event["message"]["role"] == "user" {
                    if let Some(tx) = opening.take() {
                        tx.send(()).unwrap();
                    }
                }
            })
            .unwrap();
        });
        opened.recv_timeout(Duration::from_secs(30)).unwrap();
        let send = |id: &str, lane: &str, text: &str| {
            dispatch(&service, "control", json!({
                "action":"steer_planner", "runId":run, "planningId":plan, "requestId":id,
                "instruction":text, "streamingBehavior":lane,
            })).unwrap();
        };
        send(follow, "followUp", "repeat");
        send(recalled, "followUp", "recall me");
        send(edit, "followUp", "repeat");
        send(suffix, "followUp", "abandon me");
        // Submission is not queue authority. Wait for Pi's own receipt.
        wait_until(|| DeliveryTarget::Planner(plan.as_str()).request(recalled)
            .status(&service.runtime.lock().unwrap().state) == Some(DeliveryStatus::Queued));
        let removed = dispatch(&service, "composer_command", json!({
            "operation":"withdraw", "runId":run, "planningId":plan,
            "requestId":Uuid::new_v4().to_string(), "queuedMessageId":recalled,
        })).unwrap();
        assert_eq!(removed["messages"], json!([{"text":"recall me"}]));
        // This last admission releases the faux model and overtakes all Follow-ups.
        send(steer, "steer", "keep steer");
    });

    // No graph was submitted. Settle the attempt and serve its actual JSONL.
    service.planning.store(false, Ordering::SeqCst);
    {
        let mut runtime = service.runtime.lock().unwrap();
        let mut planning = runtime.state.mode.compile_view().planning.clone().unwrap();
        planning.status = Some("failed".into());
        planning.goal = Some(runtime.state.original_goal.clone());
        planning.repository = Some(config.repository.clone());
        write_planning_summary(&attempt, &planning).unwrap();
        runtime.emit(EventKind::PlanningFailed { planning }).unwrap();
    }
    let log = fs::read_to_string(attempt.join("planner.jsonl")).unwrap();
    let rows = crate::session_branch::planner_user_frames(log.as_bytes()).unwrap();
    assert_eq!(
        rows.iter().map(|row| row.user.request_id.as_ref()).collect::<Vec<_>>(),
        [None, Some(steer), Some(follow), Some(edit), Some(suffix)]
    );
    let at = rows[3].offset;
    let seen = service.runtime.lock().unwrap().state.event_cursor();
    let edit_at = |id: &str| dispatch(&service, "edit_planner", json!({
        "branchSequence":seen,
        "runId":run, "planningId":plan, "plannerSteerId":id, "userTurnOffset":at,
        "oldText":"same", "instruction":"replacement",
    }));
    // Equal both before and after the input hook, but only one owns this cursor.
    assert!(edit_at(follow).is_err());
    edit_at(edit).unwrap();

    // Read through the same SQLite replay as export, not the command response.
    let replay = history(run, &service).unwrap();
    let branch = replay.planner_branch();
    assert_eq!(branch.end_offset(&plan), Some(at));
    let retained: Vec<_> = replay.events.iter().filter_map(|event| match &event.kind {
        EventKind::PlannerSteerSubmitted { request_id, .. }
            if branch.input_active(event.sequence) => Some(request_id),
        _ => None,
    }).collect();
    assert_eq!(retained, [follow, steer]);
    let (session, _) = session_export::main_session_file(&root, &replay).unwrap().unwrap();
    let page = get_planning_output(plan, "planner".into(), 0, false, None, Some(at), &service).unwrap();
    let view = crate::snapshot_view::snapshot_metadata(&replay).unwrap();
    let payload = json!({"ids":ids, "snapshot":view, "log":log, "session":session, "page":page});
    let path = temp.path().join("replay.json");
    fs::write(&path, payload.to_string()).unwrap();
    let output = Command::new("node")
        .current_dir(project)
        .args(["--import", "tsx"])
        .arg(script).arg("check").arg(path)
        .env("PI_OFFLINE", "1")
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
}

#[test]
fn planner_ack_timeout_is_unknown_and_a_late_ack_can_still_resolve_it() {
    let (_temp, service, _, run_id, planning_id) = setup();
    let id = Uuid::new_v4().to_string();
    service
        .runtime
        .lock()
        .unwrap()
        .emit(EventKind::PlannerSteerSubmitted {
            identity: crate::model::InputIdentity::fixture(crate::model::InputAction::SteerPlanner),
            receipt_in_metadata: true,
            planning_id: planning_id.clone(),
            request_id: id.clone(),
            instruction: "inspect".into(),
            images: None,
        })
        .unwrap();
    expire_steer_confirmation(
        &service,
        &run_id,
        DeliveryTarget::Planner(planning_id.as_str()).request(&id),
    );
    assert_eq!(
        DeliveryTarget::Planner(planning_id.as_str())
            .request(&id)
            .status(&service.runtime.lock().unwrap().state),
        Some(DeliveryStatus::Unknown)
    );
    observe_planner_steer_line(
        &service,
        &run_id,
        &planning_id,
        &serde_json::json!({"type":"response", "command":"prompt", "id":id, "success":true,
            "data":{"disposition":"queued"}})
        .to_string(),
    );
    expire_steer_confirmation(
        &service,
        &run_id,
        DeliveryTarget::Planner(planning_id.as_str()).request(&id),
    );
    assert_eq!(
        DeliveryTarget::Planner(planning_id.as_str())
            .request(&id)
            .status(&service.runtime.lock().unwrap().state),
        Some(DeliveryStatus::Queued)
    );
}

#[test]
fn retrying_without_images_is_idempotent_for_an_empty_image_list() {
    let (_temp, service, _, run_id, planning_id) = setup();
    let id = Uuid::new_v4().to_string();
    service
        .runtime
        .lock()
        .unwrap()
        .emit(EventKind::PlannerSteerSubmitted {
            identity: crate::model::InputIdentity::fixture(crate::model::InputAction::SteerPlanner),
            receipt_in_metadata: true,
            planning_id: planning_id.clone(),
            request_id: id.clone(),
            instruction: "inspect".into(),
            images: None,
        })
        .unwrap();
    for action in ["steer_planner", "interrupt_steer_planner"] {
        let request = serde_json::from_value(serde_json::json!({
            "action":action, "runId":run_id, "planningId":planning_id, "requestId":id,
            "instruction":"inspect", "images":[],
        })).unwrap();
        let result = dispatch_control(request, &service);
        if action == "interrupt_steer_planner" {
            assert_eq!(result.unwrap_err().code, ErrorCode::Conflict);
            continue;
        }
        let retried = result.unwrap();
        assert_eq!(
            retried
                .events
                .iter()
                .filter(|event| matches!(&event.kind,
                    EventKind::PlannerSteerSubmitted { request_id, .. } if request_id == &id))
                .count(),
            1
        );
    }
}

#[test]
fn planner_retries_replay_only_the_original_attempt_and_payload_after_replacement() {
    use serde_json::json;

    let (_temp, service, _, run, first) = setup();
    let request_id = Uuid::new_v4().to_string();
    let next = Uuid::new_v4().to_string();
    let count = {
        let mut rt = service.runtime.lock().unwrap();
        rt.emit(EventKind::PlannerSteerSubmitted {
            identity: crate::model::InputIdentity::fixture(crate::model::InputAction::SteerPlanner),
            receipt_in_metadata: true,
            planning_id: first.clone(),
            request_id: request_id.clone(),
            instruction: "inspect".into(),
            images: Some(vec![]),
        }).unwrap();
        rt.emit(EventKind::PlannerSteerStatus {
            planning_id: first.clone(),
            request_id: request_id.clone(),
            status: DeliveryStatus::Queued,
            user_turn_offset: None,
            error: None,
        }).unwrap();
        let mut summary = rt.state.mode.compile_view().planning.clone().unwrap();
        summary.status = Some("failed".into());
        rt.emit(EventKind::PlanningFailed { planning: summary.clone() }).unwrap();
        summary.planning_id = next.clone();
        summary.status = Some("running".into());
        rt.emit(EventKind::PlannerWorkspaceSelected { planning: summary }).unwrap();
        rt.state = rt.store.load(&run).unwrap();
        rt.state.events.len()
    };
    for action in ["steer_planner", "interrupt_steer_planner"] {
        let original = json!({
            "runId":run, "action":action, "requestId":request_id,
            "planningId":first, "instruction":"  inspect\n",
        });
        let receipt = dispatch_control(serde_json::from_value(original.clone()).unwrap(), &service);
        if action == "steer_planner" {
            let receipt = receipt.unwrap();
            assert_eq!(receipt.mode.compile_view().planning_id.as_deref(), Some(next.as_str()));
            let key = DeliveryTarget::Planner(first.as_str()).request(&request_id);
            assert_eq!(key.status(&receipt), Some(DeliveryStatus::Queued));
        } else {
            assert_eq!(receipt.unwrap_err().code, ErrorCode::Conflict);
        }
        for (field, conflict) in [
            ("planningId", json!(next)),
            ("instruction", json!("another message")),
            ("images", json!([{"mimeType":"image/png","data":"eA=="}])),
            ("requestId", json!(Uuid::new_v4())),
        ] {
            let mut body = original.clone();
            body[field] = conflict;
            let error = dispatch(&service, "control", body).unwrap_err();
            assert_eq!(error.code, ErrorCode::Conflict, "{action} {field}");
            assert_eq!(error.code.status(), 409);
        }
    }
    let rt = service.runtime.lock().unwrap();
    assert_eq!(rt.state.events.len(), count);
    assert_eq!(rt.store.load(&run).unwrap().events.len(), count);
}

#[test]
fn planner_controls_reject_another_registered_attempt_before_storing_images_or_sending() {
    use serde_json::json;

    let (_temp, service, _, run, plan) = setup();
    let _other = crate::engine::mailbox::closed_input(Uuid::new_v4().to_string(), Some(run.clone()));
    let count = service.runtime.lock().unwrap().state.events.len();
    for action in ["steer_planner", "interrupt_steer_planner"] {
        let error = dispatch(&service, "control", json!({
            "action":action, "runId":run, "planningId":plan, "requestId":Uuid::new_v4(),
            "instruction":"inspect", "images":[{"mimeType":"image/png","data":"eA=="}],
        })).unwrap_err();
        assert_eq!(error.code, ErrorCode::Conflict, "{action}");
    }
    let error = dispatch(&service, "composer_command", json!({
        "runId":run, "planningId":plan, "operation":"withdraw", "requestId":Uuid::new_v4(),
    })).unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    let rt = service.runtime.lock().unwrap();
    assert_eq!(rt.state.events.len(), count);
    assert!(!rt.root.join(crate::attachment_inputs::BUCKET).join(&run).exists());
}

#[test]
fn planner_rejection_is_durable_and_is_not_mistaken_for_a_queued_message() {
    let (_temp, service, _, run_id, planning_id) = setup();
    let id = Uuid::new_v4().to_string();
    service
        .runtime
        .lock()
        .unwrap()
        .emit(EventKind::PlannerSteerSubmitted {
            identity: crate::model::InputIdentity::fixture(crate::model::InputAction::SteerPlanner),
            receipt_in_metadata: true,
            planning_id: planning_id.clone(),
            request_id: id.clone(),
            instruction: "inspect".into(),
            images: None,
        })
        .unwrap();
    observe_planner_steer_line(
        &service,
        &run_id,
        &planning_id,
        &serde_json::json!({"type":"response", "command":"prompt", "id":id, "success":false,
            "error":"compaction in progress"})
        .to_string(),
    );
    let runtime = service.runtime.lock().unwrap();
    let replay = runtime.store.load(&run_id).unwrap();
    assert_eq!(
        DeliveryTarget::Planner(planning_id.as_str())
            .request(&id)
            .status(&replay),
        Some(DeliveryStatus::Failed)
    );
    assert!(replay.events.iter().any(|event| matches!(&event.kind, EventKind::PlannerSteerStatus {
        request_id, error: Some(error), .. } if request_id == &id && error == "compaction in progress")));
}

#[test]
fn planner_live_log_append_wakes_reconnected_views_before_tool_finishes() {
    let temp = tempfile::tempdir().unwrap();
    let repo = crate::fixture::repository(temp.path()).unwrap();
    let root = temp.path().join("runtime");
    let script = temp.path().join("planner.sh");
    let start = temp.path().join("start-tool");
    let finish = temp.path().join("finish-tool");
    fs::write(&script, format!(r#"cat >/dev/null
while [ ! -f '{}' ]; do sleep 0.02; done
printf '%s\n' '{{"type":"tool_execution_start","toolCallId":"live","toolName":"bash"}}'
while [ ! -f '{}' ]; do sleep 0.02; done
printf '%s' '{{"nodes":[{{"id":"worker","task":"work"}}],"edges":[]}}' > "$PI_N_GRAPH_PATH"
printf '%s\n' '{{"type":"message_end","message":{{"role":"assistant","content":[{{"type":"text","text":"done"}}]}}}}'
"#, start.display(), finish.display())).unwrap();
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": repo, "model": "mock/model", "maxParallel": 1,
        "engine": "pi", "piCommand": "/bin/sh", "piArgs": [script]
    }))
    .unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open_lazy(&root).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused"),
    });
    let stream = subscribe_runtime_events();
    let (tx, rx) = std::sync::mpsc::channel();
    let worker = {
        let service = service.clone();
        thread::spawn(move || {
            fixture_graph("goal".into(), config).observe(
                &service,
                PlannerCallbacks {
                    started: &mut |_, _| {},
                    route: &mut |_| {},
                    line: &mut |line| {
                        let _ = tx.send(line.to_string());
                    },
                    preview: None,
                },
            )
        })
    };
    loop {
        let line = rx.recv_timeout(Duration::from_secs(15)).unwrap();
        if line.contains("pi_n_process_started") {
            break;
        }
    }
    // Drain startup notifications so the next signal must come from the tool
    // append, not an earlier process-start or the terminal turn notification.
    while stream.rx.recv_timeout(Duration::from_millis(150)).is_ok() {}
    let (run_id, planning_id) = {
        let runtime = service.runtime.lock().unwrap();
        (
            runtime.state.run_id.clone(),
            runtime.state.mode.compile_view().planning_id.clone().unwrap(),
        )
    };
    fs::write(&start, "start").unwrap();
    loop {
        let line = rx.recv_timeout(Duration::from_secs(10)).unwrap();
        if line.contains("tool_execution_start") {
            break;
        }
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut observed = false;
    while Instant::now() < deadline {
        if let Ok(frame) = stream.rx.recv_timeout(Duration::from_millis(300)) {
            let text = String::from_utf8_lossy(&frame);
            if text.contains("event: planning_output_available")
                && text.contains(&run_id)
                && text.contains(&planning_id)
            {
                observed = true;
                break;
            }
        }
    }
    let running_before_release = service.planning.load(Ordering::SeqCst);
    fs::write(&finish, "finish").unwrap();
    let result = worker.join().unwrap();
    assert!(
        observed,
        "an appended tool-start must notify while the tool is still running"
    );
    assert!(running_before_release);
    result.unwrap();
}
