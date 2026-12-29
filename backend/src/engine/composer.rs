//! Composer RPC access. Never expose arbitrary Pi session-management RPCs.
use super::*;

#[path = "composer_ui.rs"]
mod ui;
pub(crate) use ui::CommandUi;

const INACTIVE: &str = "Pi session is not active; start or continue this conversation first";

// A resumed host shares both UI and stdin with its predecessor. Never wait
// for the UI under the registry lock; fence the actual read/write after it.
fn with_ui<T>(
    target: RpcTarget<'_>,
    work: impl FnOnce(&mut CommandUi, &mpsc::Sender<String>) -> Result<T, String>,
) -> Result<T, String> {
    let shared = {
        let registry = rpc_registry()?;
        target.lookup(&registry)?.ok_or(INACTIVE)?.ui.clone()
    };
    let mut ui = shared.lock().map_err(|e| e.to_string())?;
    let registry = rpc_registry()?;
    let rpc = target.lookup(&registry)?.ok_or(INACTIVE)?;
    work(&mut ui, &rpc.sender)
}

#[cfg(test)]
pub fn session(id: &str) -> Result<String, String> {
    rpc_registry()?.get(id)
        .filter(|rpc| rpc.is_execution(id) || rpc.is_scoped_planner(id))
        .map(|rpc| rpc.instance.clone())
        .ok_or_else(|| INACTIVE.into())
}

pub struct PendingRequest {
    _lease: RpcLease,
    response: mpsc::Receiver<Result<Value, String>>,
    timeout: u64,
}

impl PendingRequest {
    fn start(
        target: RpcTarget<'_>,
        mut command: Value,
        command_id: Option<&str>,
    ) -> Result<Self, String> {
        let id = uuid::Uuid::new_v4().to_string();
        let (tx, response) = mpsc::channel();
        let lease = target.reserve(&id, Some(tx))?.ok_or(INACTIVE)?;
        let timeout = request_timeout(&command);
        command["id"] = Value::String(id.clone());
        let command = command.to_string();
        // UI ownership is independent of the waiter. Never nest UI and pending locks.
        if let Some(command_id) = command_id {
            with_ui(target, |ui, sender| ui.begin(command_id, &id, sender))?;
        }
        if let Err(error) = lease.enqueue(command) {
            if command_id.is_some() {
                let _ = with_ui(target, |ui, _| {
                    ui.completed(&id);
                    Ok(())
                });
            }
            return Err(error);
        }
        Ok(Self { _lease: lease, response, timeout })
    }

    pub fn wait(self) -> Result<Value, String> {
        self.response
            .recv_timeout(Duration::from_secs(self.timeout))
            .map_err(|_| "Pi command timed out; verify its result before retrying".to_string())?
    }
}

fn request_timeout(command: &Value) -> u64 {
    if matches!(
        command["type"].as_str(),
        Some("prompt" | "compact" | "abort" | "clear_queue")
    ) {
        300
    } else {
        10
    }
}

// Register before writing so callers can serialize pipe order with durable
// acceptance, then release the Run mutex before waiting for the reader.
pub fn start_request(
    id: &str,
    instance: &str,
    command: Value,
) -> Result<PendingRequest, String> {
    PendingRequest::start(RpcTarget::Session { id, instance }, command, None)
}

pub(crate) fn start_queue_action(
    run: &str,
    id: &str,
    instance: &str,
    selected: Option<&str>,
    send_now: bool,
) -> Result<PendingRequest, String> {
    let (command, frame) = match selected {
        Some(id) => ("prompt", mailbox::queue_action(id, send_now)),
        None if !send_now => ("clear_queue", serde_json::json!({"type":"clear_queue"})),
        None => return Err("Missing queued message ID".into()),
    };
    PendingRequest::start(RpcTarget::Queue { run, id, instance, command }, frame, None)
}

/// One UI-capable invocation owns a process until its real RPC acknowledgement.
/// Timeouts remove HTTP waiters, but cannot authorize a concurrent invocation.
/// The reader independently retires ownership when Pi eventually responds.
pub(crate) fn start_owned(
    id: &str,
    instance: &str,
    command_id: &str,
    command: Value,
) -> Result<PendingRequest, String> {
    PendingRequest::start(RpcTarget::Session { id, instance }, command, Some(command_id))
}

#[cfg(test)]
pub fn request(id: &str, instance: &str, command: Value) -> Result<Value, String> {
    start_request(id, instance, command)?.wait()
}

#[cfg(test)]
pub fn execute_owned(
    id: &str,
    instance: &str,
    command_id: &str,
    command: Value,
) -> Result<Value, String> {
    start_owned(id, instance, command_id, command)?.wait()
}

#[cfg(test)]
pub fn interrupt_then<T>(id: &str, work: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    execution_registration(id)?.ok_or(INACTIVE)?.interrupt_then(work)
}

// The unsent lease survives the abort acknowledgement through the durable
// send. Both reservations check the same snapshot, never just the Run key.
pub(super) fn interrupt_bound<T>(
    target: RpcTarget<'_>,
    work: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let _lease = target.reserve(&uuid::Uuid::new_v4().to_string(), None)?.ok_or(INACTIVE)?;
    PendingRequest::start(target, serde_json::json!({"type":"abort"}), None)?.wait()?;
    work()
}

pub fn poll(id: &str, instance: &str, command_id: &str, cursor: usize) -> Result<Vec<Value>, String> {
    with_ui(RpcTarget::Session { id, instance }, |ui, _| ui.poll(command_id, cursor))
}

pub fn respond(id: &str, instance: &str, command_id: &str, response: Value) -> Result<(), String> {
    with_ui(RpcTarget::Session { id, instance }, |ui, sender| ui.respond(command_id, response, sender))
}

pub fn blocked(name: &str) -> bool {
    matches!(
        name.split('/')
            .next()
            .unwrap_or(name)
            .to_ascii_lowercase()
            .as_str(),
        "quit"
            | "exit"
            | "new"
            | "tree"
            | "fork"
            | "clone"
            | "resume"
            | "import"
            | "scoped-models"
            | "sessions"
            | "login"
            | "logout"
            | "settings"
            | "model"
            | "thinking"
            | "name"
    )
}

/// Catalog display and dispatch must agree about command ownership.
pub(crate) fn extension_name(item: &Value) -> Option<&str> {
    let name = item.get("name")?.as_str()?;
    (item.get("source")? == "extension" && !name.is_empty() && !blocked(name)).then_some(name)
}

/// All command menus publish the resolved Pi invocation, never the package
/// path or other loader metadata. Only a managed registration has an action.
pub(crate) fn catalog_item(item: &Value) -> Option<Value> {
    let name = extension_name(item)?;
    let mut row = serde_json::json!({"name": name, "source": "extension"});
    if let Some(text) = item["description"].as_str() {
        row["description"] = text.into();
    }
    if let Some(action) = item["sourceInfo"]["piNAction"].as_str() {
        row["action"] = action.into();
    }
    Some(row)
}

pub fn command_request(text: &str, commands: &Value) -> Result<Value, String> {
    let text = text.trim();
    let (name, args) = text
        .strip_prefix('/')
        .ok_or("Expected a slash command")?
        .split_once(char::is_whitespace)
        .unwrap_or((&text[1..], ""));
    if blocked(name) {
        return Err("This command is managed by Pi^n and is not available here".into());
    }
    match name {
        // /compact is supplied by the trusted adapter extension. Its handler
        // waits for idle; the raw compact RPC would abort the running task.
        "stats" | "session" => Ok(serde_json::json!({"type":"get_session_stats"})),
        "copy" => Ok(serde_json::json!({"type":"get_last_assistant_text"})),
        _ if commands["commands"]
            .as_array()
            .is_some_and(|items| items.iter().any(|item| extension_name(item) == Some(name))) =>
        {
            // Pi splits extension names on a literal space, not arbitrary
            // whitespace. Preserve multiline arguments after that separator.
            let message = if args.is_empty() {
                format!("/{name}")
            } else {
                format!("/{name} {args}")
            };
            Ok(serde_json::json!({"type":"prompt", "message":message, "streamingBehavior":"steer"}))
        }
        _ => Err(format!("Unknown or unavailable Pi command: /{name}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::tests::register_test_rpc;

    #[test]
    fn composer_waiters_fail_when_process_unregisters() {
        let id = uuid::Uuid::new_v4().to_string();
        let pending = PendingRpcReplies::default();
        let (guard, receiver) = register_test_rpc(PiRole::NodeAgent, &id, None, &pending);
        let instance = session(&id).unwrap();
        let waiter = start_request(&id, &instance, serde_json::json!({"type":"get_state"})).unwrap();
        let frame: Value = serde_json::from_str(&receiver.try_recv().unwrap()).unwrap();
        drop(guard);
        assert_eq!(receiver.try_recv(), Err(mpsc::TryRecvError::Disconnected));
        assert!(session(&id).is_err());

        let (_guard, receiver) = register_test_rpc(PiRole::NodeAgent, &id, None, &pending);
        let bound = execution_registration(&id).unwrap().unwrap();
        let slot = mailbox::InputSlot::execution(&bound, frame["id"].as_str().unwrap()).unwrap().unwrap();
        assert!(waiter.response.recv_timeout(Duration::from_secs(1)).unwrap()
            .unwrap_err().contains("process ended"));
        drop(waiter);
        slot.queued("replacement", false, None, Default::default()).send().unwrap();
        assert!(receiver.try_recv().is_ok());
    }

    #[test]
    fn composer_cancelled_waiter_does_not_release_ui_ownership() {
        let id = uuid::Uuid::new_v4().to_string();
        let pending = PendingRpcReplies::default();
        let (_guard, receiver) = register_test_rpc(PiRole::NodeAgent, &id, None, &pending);
        let instance = session(&id).unwrap();
        let start = || start_owned(
            &id, &instance, &uuid::Uuid::new_v4().to_string(),
            serde_json::json!({"type":"prompt", "message":"/probe"}),
        );
        let waiter = start().unwrap();
        let frame: Value = serde_json::from_str(&receiver.try_recv().unwrap()).unwrap();
        drop(waiter);
        assert!(pending.lock().unwrap().is_empty());
        assert!(start().err().unwrap().contains("still running"));
        assert!(pending.lock().unwrap().is_empty());
        assert!(receiver.try_recv().is_err());
        with_ui(RpcTarget::Session { id: &id, instance: &instance }, |ui, _| {
            ui.completed(frame["id"].as_str().unwrap());
            Ok(())
        }).unwrap();
        assert!(start().is_ok());
    }

    #[test]
    fn composer_handoff_cannot_drain_answer_or_cancel_the_next_dialog() {
        use serde_json::json;
        // A resumed Pi session reuses the exact stdin, UI and pending map.
        let (sender, pipe) = mpsc::channel();
        let pending = PendingRpcReplies::default();
        let ui = Arc::new(Mutex::new(CommandUi::default()));
        let config: crate::model::Config = serde_json::from_value(json!({"repository":".", "model":"fake/model"})).unwrap();
        let open = |id: &str| {
            let request = PiRequest {
                role: PiRole::NodeAgent, config: &config, cwd: Path::new("."), task: "start".into(),
                session_dir: Path::new("sessions"), session_id: Some("shared"),
                extension: None, tools: None, thinking: None, system_prompt: None, images: None,
                binding: crate::engine::ExecutionBinding { execution_id: Some(id.into()), ..Default::default() },
            };
            let guard = host::start(&request, None, sender.clone(), pending.clone(), ui.clone(), "open", host::InitialInput::Prompt).unwrap();
            assert_eq!(serde_json::from_str::<Value>(&pipe.try_recv().unwrap()).unwrap()["id"], "open");
            guard
        };
        let id = uuid::Uuid::new_v4().to_string();
        let a = open(&id);
        let instance = session(&id).unwrap();
        let command = uuid::Uuid::new_v4().to_string();
        let mut dialogs = ui.lock().unwrap();
        let cancel = json!({"type":"extension_ui_response","id":"same","cancelled":true});
        thread::scope(|s| {
            let drain = s.spawn(|| poll(&id, &instance, &command, 0));
            let reply = s.spawn(|| respond(&id, &instance, &command, cancel.clone()));
            let deadline = Instant::now() + Duration::from_secs(3);
            // Both requests passed lookup but neither has entered the UI.
            while Arc::strong_count(&ui) < 4 {
                assert!(Instant::now() < deadline);
                thread::yield_now();
            }
            drop(a);
            *dialogs = CommandUi::default();
            let next = uuid::Uuid::new_v4().to_string();
            let _b = open(&next);
            let current = session(&next).unwrap();
            dialogs.begin(&command, "new", &sender).unwrap();
            let request = json!({"type":"extension_ui_request","method":"input","id":"same"});
            dialogs.push(request.clone(), &sender);
            drop(dialogs);
            let stale = (drain.join().unwrap(), reply.join().unwrap());
            assert_eq!(pipe.try_recv(), Err(mpsc::TryRecvError::Empty));
            assert!(stale.0.is_err() && stale.1.is_err());
            assert_eq!(poll(&next, &current, &command, 0).unwrap(), [request]);
            respond(&next, &current, &command, cancel.clone()).unwrap();
            assert_eq!(serde_json::from_str::<Value>(&pipe.try_recv().unwrap()).unwrap(), cancel);
        });
    }

    #[test]
    fn interrupt_failure_never_sends_or_leaks_the_handoff_lease() {
        let id = uuid::Uuid::new_v4().to_string();
        let pending = PendingRpcReplies::default();
        let (_guard, receiver) = register_test_rpc(PiRole::NodeAgent, &id, None, &pending);
        let reader = thread::spawn({
            let pending = pending.clone();
            move || {
                let command: Value = serde_json::from_str(&receiver.recv().unwrap()).unwrap();
                assert_eq!(command["type"], "abort");
                pending
                    .lock()
                    .unwrap()
                    .remove(command["id"].as_str().unwrap())
                    .unwrap()
                    .tx
                    .unwrap()
                    .send(Err("abort rejected".into()))
                    .unwrap();
            }
        });
        let mut sent = false;
        assert!(interrupt_then(&id, || {
            sent = true;
            Ok(())
        })
        .is_err());
        assert!(!sent);
        assert!(pending.lock().unwrap().is_empty());
        reader.join().unwrap();
    }

    #[cfg(feature = "fixture")]
    #[test]
    fn composer_rpc_roundtrips_extension_ui_without_logging_inputs() {
        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("composer.py");
        fs::write(&script, r#"import json, sys
first = json.loads(sys.stdin.readline())
print(json.dumps({'type':'extension_error','extensionPath':'background-extension','event':'before_agent_start','error':'background hook failed'}), flush=True)
print(json.dumps({'type':'tool_execution_start'}), flush=True)
cmd = json.loads(sys.stdin.readline())
assert cmd['type'] == 'get_commands'
print(json.dumps({'type':'response','id':cmd['id'],'command':'get_commands','success':True,'data':{'commands':[{'name':'extension','source':'extension'}]}}), flush=True)
cmd = json.loads(sys.stdin.readline())
assert cmd['message'] == '/extension'
print(json.dumps({'type':'extension_ui_request','id':'dialog','method':'input','title':'Secret'}), flush=True)
reply = json.loads(sys.stdin.readline())
assert reply == {'type':'extension_ui_response','id':'dialog','value':'secret-value'}
print(json.dumps({'type':'extension_error','extensionPath':'command:extension','event':'command','error':'invalid secret-value'}), flush=True)
print(json.dumps({'type':'response','id':cmd['id'],'command':'prompt','success':True,'data':{'disposition':'handled'}}), flush=True)
cmd = json.loads(sys.stdin.readline())
assert cmd['type'] == 'prompt' and cmd['message'] == '/compact keep tests'
# The adapter waits for the original response instead of aborting it. Its
# acknowledgement must also hold the process through the async SDK callback.
print(json.dumps({'type':'message_end','message':{'role':'assistant','content':[{'type':'text','text':'original turn complete'}]}}), flush=True)
print(json.dumps({'type':'agent_settled'}), flush=True)
import time; time.sleep(0.7)
print(json.dumps({'type':'response','id':cmd['id'],'command':'prompt','success':True,'data':{'disposition':'handled'}}), flush=True)
cmd = json.loads(sys.stdin.readline())
assert cmd['message'] == '/mcp'
import time; time.sleep(0.7)
print(json.dumps({'type':'extension_ui_request','id':'mcp-status','method':'notify','message':'demo: connected'}), flush=True)
print(json.dumps({'type':'response','id':cmd['id'],'command':'prompt','success':True,'data':{'disposition':'handled'}}), flush=True)
cmd = json.loads(sys.stdin.readline())
assert cmd['type'] == 'abort'
print(json.dumps({'type':'tool_execution_end','toolCallId':'tool','isError':True,'result':{'content':[{'type':'text','text':'Aborted'}]}}), flush=True)
print(json.dumps({'type':'agent_settled'}), flush=True)
print(json.dumps({'type':'response','id':cmd['id'],'command':'abort','success':True}), flush=True)
cmd = json.loads(sys.stdin.readline())
assert cmd['type'] == 'prompt' and cmd['message'] == 'replacement'
# Both the abort/send lease and then the asynchronous prompt waiter must keep
# the settled process alive beyond its normal 500ms handoff window.
time.sleep(0.8)
print(json.dumps({'type':'response','id':cmd['id'],'command':'prompt','success':True,'data':{'disposition':'started'}}), flush=True)
print(json.dumps({'type':'message_end','message':{'role':'assistant','content':[{'type':'text','text':'replacement complete'}]}}), flush=True)
print(json.dumps({'type':'agent_settled'}), flush=True)
sys.stdin.read()
"#).unwrap();
        let config: crate::model::Config = serde_json::from_value(serde_json::json!({
            "repository":temp.path(), "model":"mock/model", "piCommand":if cfg!(windows) { "python" } else { "python3" },
            "piArgs":["-u", script], "maxParallel":1, "maxFeedback":0
        })).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let session_dir = temp.path().join(&id);
        let root = temp.path().to_path_buf();
        let (ready_tx, ready_rx) = mpsc::channel();
        let worker = thread::spawn(move || {
            let mut output = String::new();
            let result = run_pi(
                PiRequest {
                    role: PiRole::NodeAgent,
                    config: &config,
                    cwd: &root,
                    task: "original".into(),
                    session_dir: &session_dir,
                    extension: None,
                    tools: None,
                    session_id: None,
                    thinking: None,
                    binding: crate::engine::ExecutionBinding {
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
                    output.push_str(&line);
                },
            );
            (result, output)
        });
        ready_rx.recv_timeout(Duration::from_secs(10)).unwrap();
        let instance = session(&id).unwrap();
        assert!(request(
            &id,
            "stale-instance",
            serde_json::json!({"type":"get_commands"})
        )
        .is_err());
        let commands = request(&id, &instance, serde_json::json!({"type":"get_commands"})).unwrap();
        assert_eq!(commands["commands"][0]["name"], "extension");
        let command_id = uuid::Uuid::new_v4().to_string();
        let command = thread::spawn({
            let id = id.clone();
            let instance = instance.clone();
            let command_id = command_id.clone();
            move || {
                execute_owned(
                    &id,
                    &instance,
                    &command_id,
                    serde_json::json!({"type":"prompt","message":"/extension"}),
                )
            }
        });
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let events = poll(&id, &instance, &command_id, 0).unwrap();
            if !events.is_empty() {
                assert_eq!(events[0]["id"], "dialog");
                break;
            }
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(10));
        }
        assert!(execute_owned(
            &id,
            &instance,
            &uuid::Uuid::new_v4().to_string(),
            serde_json::json!({"type":"prompt","message":"/extension"})
        )
        .unwrap_err()
        .contains("still running"));
        respond(&id, &instance, &command_id, serde_json::json!({"type":"extension_ui_response","id":"dialog","value":"secret-value"})).unwrap();
        assert_eq!(command.join().unwrap().unwrap()["disposition"], "handled");
        let errors = poll(&id, &instance, &command_id, 1).unwrap();
        assert_eq!(
            errors[0]["error"], "invalid secret-value",
            "command errors reach their UI owner, not the durable log"
        );
        let compact = command_request(
            "/compact keep tests",
            &serde_json::json!({"commands":[{"name":"compact","source":"extension"}]}),
        )
        .unwrap();
        assert_eq!(
            execute_owned(&id, &instance, &uuid::Uuid::new_v4().to_string(), compact).unwrap()
                ["disposition"],
            "handled"
        );
        let mcp_id = uuid::Uuid::new_v4().to_string();
        execute_owned(
            &id,
            &instance,
            &mcp_id,
            serde_json::json!({"type":"prompt", "message":"/mcp"}),
        )
        .unwrap();
        thread::sleep(Duration::from_millis(100));
        assert!(
            poll(&id, &instance, &command_id, 2).unwrap().is_empty(),
            "the old poll cannot steal MCP notifications"
        );
        let notifications = poll(&id, &instance, &mcp_id, 0).unwrap();
        assert_eq!(
            notifications[0]["message"], "demo: connected",
            "a command-only reply remains readable after a settled turn"
        );
        interrupt_then(&id, || {
            thread::sleep(Duration::from_millis(800));
            assert!(
                session(&id).is_ok(),
                "abort must not release the process before the replacement send"
            );
            super::super::steer_nowait(&id, "replacement", None)
        })
        .unwrap();
        let (result, output) = worker.join().unwrap();
        assert_eq!(
            result.unwrap(),
            "replacement complete",
            "interruption must continue in the same process"
        );
        assert!(
            output.contains("original turn complete"),
            "compaction preserves the original response"
        );
        assert!(output.contains("Aborted"));
        assert!(
            output.contains("background hook failed"),
            "ordinary extension failures survive without a composer poll"
        );
        assert!(output.contains("extension_error"));
        assert!(!output.contains("secret-value"));
        assert!(!output.contains("extension_ui_request"));
        assert!(session(&id).is_err());
    }

    #[test]
    fn composer_commands_are_allowlisted_and_preserve_arguments() {
        let commands = serde_json::json!({"commands":[
            {"name":"extension","source":"extension"}, {"name":"mcp","source":"extension"},
            {"name":"tree","source":"extension"}, {"name":"compact","source":"extension"},
            {"name":"no-source"}, {"name":"null-source","source":null}
        ]});
        for name in [
            "quit", "new", "tree", "fork", "clone", "resume", "model", "thinking", "name", "help",
            "missing", "no-source", "null-source",
        ] {
            assert!(command_request(&format!("/{name}"), &commands).is_err());
        }
        assert!(command_request("/name custom", &commands).is_err());
        // A reload can replace a command with a same-named prompt template.
        for source in ["prompt", "skill"] {
            let changed = serde_json::json!({"commands":[{"name":"extension","source":source}]});
            assert!(command_request("/extension private", &changed).is_err(), "{source}");
        }
        assert_eq!(
            command_request("/extension a b", &commands).unwrap()["message"],
            "/extension a b"
        );
        assert_eq!(
            command_request("/mcp reconnect demo", &commands).unwrap()["message"],
            "/mcp reconnect demo"
        );
        let compact = command_request("/compact keep tests", &commands).unwrap();
        assert_eq!(compact["type"], "prompt");
        assert_eq!(compact["message"], "/compact keep tests");
        assert_eq!(request_timeout(&compact), 300);
        assert_eq!(
            request_timeout(&command_request("/stats", &commands).unwrap()),
            10
        );
        assert_eq!(
            command_request("/compact\nkeep tests", &commands).unwrap()["message"],
            "/compact keep tests"
        );
        assert!(
            command_request("/compact", &serde_json::json!({"commands":[]})).is_err(),
            "an older process must not fall back to the destructive raw RPC"
        );
    }
}
