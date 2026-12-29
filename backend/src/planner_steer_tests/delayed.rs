//! Exercise the actual control route against a failed revision and its
//! continuation: same Run, same Pi session on disk, different RPC owners.
use super::*;
use serde_json::{json, Value};
use std::{cell::Cell, path::Path, sync::mpsc};

const TIMEOUT: Duration = Duration::from_secs(15);
const ACTIONS: [&str; 2] = ["steer_planner", "interrupt_steer_planner"];

// Only the dispatch thread being delayed sees a gate. Pause outside the Run
// and RPC locks, once before registration or once after binding the handle.
struct Gate {
    registered: bool,
    reached: mpsc::Sender<()>,
    release: mpsc::Receiver<()>,
}

thread_local! {
    static GATE: Cell<Option<Gate>> = const { Cell::new(None) };
}

pub(in crate::server) fn checkpoint(registered: bool) {
    if let Some(gate) = GATE.take() {
        if gate.registered == registered {
            gate.reached.send(()).unwrap();
            gate.release.recv_timeout(TIMEOUT).unwrap();
        } else {
            GATE.set(Some(gate));
        }
    }
}

fn post(service: &Arc<Service>, command: &str, body: Value) -> ApiResult<Value> {
    let target = api_service(service, command, &body)?;
    dispatch(&target, command, body)
}

fn control(run: &str, plan: &str, action: &str, text: &str) -> Value {
    json!({"action":action, "runId":run, "planningId":plan, "requestId":Uuid::new_v4(),
        "instruction":text, "streamingBehavior":"followUp", "detail":"metadata"})
}

fn stale(run: &str, plan: &str, action: &str) -> Value {
    let mut body = control(run, plan, action, "only for A");
    body["images"] = json!([{"mimeType":"image/png","data":"eA=="}]);
    body
}

fn conflict(error: ApiError) {
    let (status, body) = api_transport::error_response(error, "delayed");
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["errorInfo"]["code"], "CONFLICT", "{body}");
}

fn pause_send(
    service: &Arc<Service>,
    body: Value,
    registered: bool,
) -> impl FnOnce() -> ApiResult<Value> {
    let service = service.clone();
    let (reached, waiting) = mpsc::channel();
    let (resume, release) = mpsc::channel();
    let (done, result) = mpsc::channel();
    let worker = thread::spawn(move || {
        GATE.set(Some(Gate {
            registered,
            reached,
            release,
        }));
        done.send(post(&service, "control", body)).unwrap();
    });
    waiting.recv_timeout(TIMEOUT).unwrap();
    move || {
        resume.send(()).unwrap();
        let reply = result
            .recv_timeout(TIMEOUT)
            .expect("control blocked on the Run or RPC reader");
        worker.join().unwrap();
        reply
    }
}

// A dies after reading an input without replying. B records *every* command,
// including aborts, independently of the event log. Force the output reader
// to acquire Runtime for a queued user turn before acknowledging B's abort.
const RPC: &str = r#"import json, os, pathlib, sys, threading
threading.Timer(15, lambda: os._exit(99)).start()
def emit(**frame): print(json.dumps(frame), flush=True)
def arg(name): return sys.argv[sys.argv.index(name)+1]
def user(id):
    emit(type='message_start', piNRequestId=id,
         message={'role':'user','content':'transformed','piNPlannerSteerId':id})
opening = json.loads(sys.stdin.readline())
resume = os.environ['PI_N_CONTINUE_INTERRUPTED'] == 'true'
if not resume:
    sid = arg('--session-id')
    header = dict(type='session', version=3, piNFormat=1, piNRunId=os.environ['PI_N_ACTIVE_RUN_ID'], id=sid, cwd=os.getcwd())
    frame = json.loads(opening['message'].removeprefix('\0pi-n-v1:'))
    assert frame['kind'] == 'plannerTurn'
    message = dict(role='user', content=frame['text'], piNTurnId=frame['turnId'])
    if frame['note']: message['piNPlannerContext'] = dict(kind='rework', note=frame['note'])
    turn = dict(type='message', id='revision', parentId=None, message=message)
    pathlib.Path(arg('--session-dir'), 'test_'+sid+'.jsonl').write_text(json.dumps(header)+'\n'+json.dumps(turn)+'\n')
trace = pathlib.Path(__file__).with_name('B' if resume else 'A')
emit(type='tool_execution_start', toolName='bash', toolCallId='ready')
queued = None
for line in sys.stdin:
    with trace.open('a') as log: log.write(line)
    cmd = json.loads(line)
    id = cmd['id']
    if cmd['type'] == 'abort':
        if not queued:
            emit(type='response', command='abort', id=id, success=False, error='busy')
            continue
        user(queued)
        emit(type='response', command='abort', id=id, success=True)
        continue
    data = json.loads(cmd['message'].removeprefix('\0pi-n-v1:'))
    text = data.get('text','')
    if text == 'lost reply': os._exit(1)
    if text == 'reject':
        emit(type='response', command='prompt', id=id, success=False, error='compacting')
        continue
    handled = data['kind'] == 'withdraw' or (text.startswith('/') and not data['literal'])
    emit(type='response', command='prompt', id=id, success=True,
         data=dict(disposition='handled' if handled else 'queued'))
    if resume and not handled:
        if cmd['streamingBehavior'] == 'followUp':
            queued = id
            continue
        user(id)
        emit(type='message_end', message=dict(role='assistant',content=[dict(type='text',text='done')]))
        emit(type='agent_settled')
        sys.stdin.read()
        os._exit(0)
"#;

fn service(root: &Path) -> Arc<Service> {
    Arc::new(Service {
        runtime: Mutex::new(Runtime::open(root).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: root.join("unused"),
    })
}

struct Turn {
    plan: String,
    launch: mpsc::Sender<()>,
    ready: mpsc::Receiver<()>,
    worker: thread::JoinHandle<PlanningResult>,
}

fn admit(service: &Arc<Service>, run: &str, config: &Config, previous: Option<String>) -> Turn {
    let (started, admission) = mpsc::channel();
    let (launch, gate) = mpsc::channel();
    let (opened, ready) = mpsc::channel();
    let (service, run, config) = (service.clone(), run.to_owned(), config.clone());
    let worker = thread::spawn(move || {
        fixture_graph("revise".into(), config)
            .revision(Some(run.clone()))
            .continuation(previous.as_deref())
            .observe(
                &service,
                PlannerCallbacks {
                    started: &mut |owner, id| {
                        assert_eq!(owner, run);
                        started.send(id.to_owned()).unwrap();
                        gate.recv_timeout(TIMEOUT).unwrap();
                    },
                    route: &mut |_| {},
                    line: &mut |line| {
                        if line.contains("tool_execution_start") {
                            opened.send(()).unwrap();
                        }
                    },
                    preview: None,
                },
            )
    });
    let plan = admission.recv_timeout(TIMEOUT).unwrap();
    Turn {
        plan,
        launch,
        ready,
        worker,
    }
}

impl Turn {
    fn register(&self, run: &str) -> String {
        self.launch.send(()).unwrap();
        self.ready.recv_timeout(TIMEOUT).unwrap();
        let rpc = crate::engine::planner_registration(run).unwrap().unwrap();
        assert_eq!(rpc.planning_id.as_ref(), Some(&self.plan));
        assert_eq!(rpc.revision_run_id.as_deref(), Some(run));
        rpc.instance
    }
}

fn assert_replays(
    service: &Arc<Service>,
    original: &str,
    current: &str,
    records: &[Value; 4],
    withdrawal: &Value,
) {
    for action in ACTIONS {
        for (body, status) in records
            .iter()
            .zip(["withdrawn", "queued", "failed", "unknown"])
        {
            let mut retry = body.clone();
            retry["action"] = json!(action);
            let result = post(service, "control", retry);
            if body["action"] != action {
                conflict(result.unwrap_err());
                continue;
            }
            let result = result.unwrap();
            assert_eq!(result["planningId"], current);
            let receipts: Vec<_> = result["events"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|e| e["request_id"] == body["requestId"] && e["planning_id"] == original)
                .collect();
            assert_eq!(
                receipts
                    .iter()
                    .filter(|e| e["type"] == "planner_steer_submitted")
                    .count(),
                1
            );
            assert_eq!(receipts.last().unwrap()["status"], status);
        }
        for (key, value) in [
            ("planningId", json!(current)),
            ("instruction", json!("changed")),
            ("images", json!([{"mimeType":"image/png","data":"eA=="}])),
        ] {
            let mut changed = records[1].clone();
            changed["action"] = json!(action);
            changed[key] = value;
            conflict(post(service, "control", changed).unwrap_err());
        }
    }
    let recall = post(service, "composer_command", withdrawal.clone()).unwrap();
    assert_eq!(recall["planningId"], original);
    assert_eq!(recall["messages"], json!([{"text":"recall"}]));
    let mut changed = withdrawal.clone();
    changed["planningId"] = json!(current);
    conflict(post(service, "composer_command", changed).unwrap_err());
}

#[test]
fn delayed_planner_commands_cannot_cross_attempts_or_replay_on_a_new_owner() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("runtime");
    let repo = crate::fixture::repository(temp.path()).unwrap();
    let script = temp.path().join("turn.py");
    fs::write(&script, RPC).unwrap();
    let config: Config = serde_json::from_value(json!({
        "repository":repo, "model":"mock/model", "maxParallel":1, "autoApprove":false,
        "engine":"pi", "piCommand":python_command(), "piArgs":["-u",script,"--pi-n-test-rpc"],
    }))
    .unwrap();
    let s = service(&root);
    let run = {
        let mut rt = s.runtime.lock().unwrap();
        rt.create(
            serde_json::from_value(json!({
                "nodes":[{"id":"work","task":"task"}], "edges":[]
            }))
            .unwrap(),
            config.clone(),
        )
        .unwrap();
        rt.set_route("graph").unwrap();
        rt.state.run_id.clone()
    };

    let a = admit(&s, &run, &config, None);
    let waiting = ACTIONS.map(|action| pause_send(&s, stale(&run, &a.plan, action), false));
    let first = a.register(&run);
    let delayed = ACTIONS.map(|action| stale(&run, &a.plan, action));
    let bound = ACTIONS.map(|action| pause_send(&s, stale(&run, &a.plan, action), true));

    let records = ["recall", "queued", "reject", "lost reply"]
        .map(|text| control(&run, &a.plan, ACTIONS[0], text));
    let withdrawal = json!({"operation":"withdraw","runId":run,"planningId":a.plan,
        "requestId":Uuid::new_v4(),"queuedMessageId":records[0]["requestId"]});
    for body in &records {
        post(&s, "control", body.clone()).unwrap();
        if body == &records[0] {
            // Submission releases the Runtime before Pi confirms queue ownership.
            // Withdraw only after this exact attempt and request have a receipt.
            let request = DeliveryTarget::Planner(a.plan.as_str())
                .request(body["requestId"].as_str().unwrap());
            wait_until(|| request.status(&s.runtime.lock().unwrap().state) == Some(DeliveryStatus::Queued));
            let recall = post(&s, "composer_command", withdrawal.clone()).unwrap();
            assert_eq!(recall["messages"], json!([{"text":"recall"}]));
        }
    }
    let failed = a.worker.join().unwrap().unwrap_err().1.unwrap();
    assert_eq!(failed.planning_id, a.plan);
    let owner = DeliveryTarget::Planner(a.plan.as_str());
    expire_steer_confirmation(
        &s,
        &run,
        owner.request(records[3]["requestId"].as_str().unwrap()),
    );
    {
        // Approve the retained graph, without dispatching work. Continuation
        // does not send a new opening message: B's one-shot note is still due.
        let mut rt = s.runtime.lock().unwrap();
        rt.approve().unwrap();
        rt.pause(true).unwrap();
    }
    let b = admit(&s, &run, &config, Some(a.plan.clone()));
    assert_ne!(a.plan, b.plan);
    // A valid send started in the same startup window must still work.
    let native = control(&run, &b.plan, ACTIONS[0], "/extension");
    let opening_send = pause_send(&s, native.clone(), false);
    assert_ne!(first, b.register(&run));
    let before = {
        let rt = s.runtime.lock().unwrap();
        assert!(planner_rework_note_pending(&rt.state, Some(&run)));
        (
            rt.state.events.len(),
            rt.store.owned_cleanup_targets(&run).unwrap(),
        )
    };

    for body in delayed {
        conflict(post(&s, "control", body.clone()).unwrap_err());
        let mut missing = body;
        missing.as_object_mut().unwrap().remove("planningId");
        assert_eq!(
            post(&s, "control", missing).unwrap_err().code,
            ErrorCode::InvalidRequest
        );
    }
    for release in waiting.into_iter().chain(bound) {
        conflict(release().unwrap_err());
    }

    assert_replays(&s, &a.plan, &b.plan, &records, &withdrawal);
    for op in ["withdraw", "send_queued"] {
        conflict(
            post(
                &s,
                "composer_command",
                json!({"operation":op,"runId":run,"planningId":a.plan,
            "requestId":Uuid::new_v4(),"queuedMessageId":records[1]["requestId"]}),
            )
            .unwrap_err(),
        );
    }
    {
        let rt = s.runtime.lock().unwrap();
        let persisted = rt.store.load(&run).unwrap();
        assert_eq!(rt.state.events.len(), before.0);
        assert_eq!(persisted.events.len(), before.0);
        assert!(planner_rework_note_pending(&persisted, Some(&run)));
        assert_eq!(rt.store.owned_cleanup_targets(&run).unwrap(), before.1);
        assert!(!root
            .join(crate::attachment_inputs::BUCKET)
            .join(&run)
            .exists());
    }
    let trace = temp.path().join("B");
    assert!(!trace.exists(), "even an abort must not reach B");

    let mut refused = stale(&run, &b.plan, ACTIONS[1]);
    for action in [ACTIONS[1], ACTIONS[1], ACTIONS[0]] {
        refused["action"] = json!(action);
        let outcome = post(&s, "control", refused.clone());
        if action == ACTIONS[1] {
            outcome.unwrap();
        } else {
            conflict(outcome.unwrap_err());
        }
    }
    {
        let rt = s.runtime.lock().unwrap();
        let key = DeliveryTarget::Planner(b.plan.as_str()).request(refused["requestId"].as_str().unwrap());
        assert_eq!(key.failure(&rt.state), Some("busy"));
        assert!(planner_rework_note_pending(&rt.state, Some(&run)));
        assert!(!root.join(crate::attachment_inputs::BUCKET).join(&run).exists());
    }
    opening_send().unwrap();
    let follow = control(&run, &b.plan, ACTIONS[0], "for B");
    post(&s, "control", follow.clone()).unwrap();
    let interrupt = control(&run, &b.plan, ACTIONS[1], "finish B");
    let finish = pause_send(&s, interrupt.clone(), true);
    finish().unwrap();
    let final_state = b.worker.join().unwrap().unwrap();
    assert_eq!(final_state.mode.compile_view().planning_id.as_ref(), Some(&b.plan));
    for (body, status) in [
        (&native, DeliveryStatus::Handled),
        (&follow, DeliveryStatus::Consumed),
        (&interrupt, DeliveryStatus::Consumed),
    ] {
        let key =
            DeliveryTarget::Planner(b.plan.as_str()).request(body["requestId"].as_str().unwrap());
        assert_eq!(key.status(&final_state), Some(status));
    }
    let commands: Vec<Value> = fs::read_to_string(trace)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(commands[0]["type"], "abort", "only the first refusal reaches B");
    let commands = &commands[1..];
    assert_eq!(commands.len(), 4);
    let envelope = |command: &Value| {
        let data = command["message"]
            .as_str()
            .unwrap()
            .strip_prefix("\0pi-n-v1:")
            .unwrap();
        serde_json::from_str::<Value>(data).unwrap()
    };
    assert_eq!(commands[0]["id"], native["requestId"]);
    assert_eq!(
        envelope(&commands[0]),
        json!({
            "kind":"queue", "text":"/extension", "literal":false, "planner":true, "requestId":native["requestId"]
        })
    );
    assert_eq!(commands[1]["id"], follow["requestId"]);
    assert_eq!(commands[1]["streamingBehavior"], "followUp");
    let rework = envelope(&commands[1]);
    assert_eq!(rework["kind"], "plannerRework");
    assert_eq!(rework["text"], follow["instruction"]);
    assert_eq!(rework["requestId"], follow["requestId"]);
    assert_eq!(rework["note"], SHARED_REWORK_NOTE);
    assert_eq!(commands[2]["type"], "abort");
    assert_eq!(commands[3]["id"], interrupt["requestId"]);
    assert_eq!(commands[3]["streamingBehavior"], "steer");
    let log = fs::read(root.join("planning").join(&b.plan).join("planner.jsonl")).unwrap();
    let frames =
        crate::session_branch::planner_user_frames(log.as_slice()).unwrap();
    assert_eq!(
        frames
            .iter()
            .map(|row| row.user.request_id.as_deref())
            .collect::<Vec<_>>(),
        [
            follow["requestId"].as_str(),
            interrupt["requestId"].as_str()
        ]
    );

    invalidate_service_cache(&root, None);
    drop(s);
    let reopened = service(&root);
    assert_replays(&reopened, &a.plan, &b.plan, &records, &withdrawal);
    assert_eq!(
        reopened
            .runtime
            .lock()
            .unwrap()
            .store
            .load(&run)
            .unwrap()
            .events
            .len(),
        final_state.events.len()
    );
}

#[test]
fn refused_planner_slot_precedes_attachment_writes() {
    // Even a valid snapshot and matching handle cannot guarantee the slot
    // will be granted. Reserve it first, without a durable submission.
    let (_tmp, service, _, run, plan) = setup();
    let _rpc = crate::engine::mailbox::closed_input(plan.clone(), Some(run.clone()));
    let bound = crate::engine::planner_registration(&run).unwrap().unwrap();
    let body = stale(&run, &plan, ACTIONS[0]);
    let _slot =
        crate::engine::mailbox::InputSlot::planner(&bound, body["requestId"].as_str().unwrap())
            .unwrap()
            .unwrap();
    let before = service.runtime.lock().unwrap().state.events.len();
    conflict(post(&service, "control", body).unwrap_err());
    let rt = service.runtime.lock().unwrap();
    assert_eq!(rt.store.load(&run).unwrap().events.len(), before);
    assert!(!rt
        .root
        .join(crate::attachment_inputs::BUCKET)
        .join(run)
        .exists());
}
