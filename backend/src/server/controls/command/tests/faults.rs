//! Synthetic projects and real tracked children. Only this test binary can
//! interrupt dispatch or reject a particular native boundary's signal.
use super::*;
use crate::process_control as process;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

struct Worker {
    child: Child,
    tree: process::ProcessTree,
}

impl Worker {
    fn spawn(owner: &str) -> Self {
        let mut command = Command::new("node");
        command.args(["-e", "process.stdin.resume(); process.stdin.on('end',()=>process.exit(0))"])
            .stdin(Stdio::piped());
        process::configure_command(&mut command);
        let (child, tree) = process::with_owner(owner, || process::spawn_tracked(&mut command, None)).unwrap();
        Self { child, tree }
    }

    fn alive(&mut self) {
        assert!(self.child.try_wait().unwrap().is_none());
        assert!(self.tree.has_live_members());
    }

    fn wait(&mut self) -> ExitStatus {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if let Some(status) = self.child.try_wait().unwrap() {
                self.tree.ensure_drained().unwrap();
                return status;
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!("child did not exit");
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.tree.terminate();
        let _ = self.child.wait();
    }
}

fn read_status(service: &Arc<Service>, token: &str) -> Value {
    use std::net::TcpStream;
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let addr = server.server_addr().to_ip().unwrap();
    let mut socket = TcpStream::connect(addr).unwrap();
    socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let media = crate::api_contract::browser_api_media_type();
    let body = json!({"operationId":token}).to_string();
    write!(socket, "POST /api/operation_status HTTP/1.1\r\nHost: {addr}\r\nContent-Type: {media}\r\nX-Pi-N-Request-Id: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", Uuid::new_v4(), body.len()).unwrap();
    let root = service.runtime.lock().unwrap().root.clone();
    let request = server.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
    handle_http_request(request, service, &root, addr.port());
    let mut response = String::new();
    socket.read_to_string(&mut response).unwrap();
    let (headers, body) = response.split_once("\r\n\r\n").unwrap();
    assert!(headers.starts_with("HTTP/1.1 200"), "{response}");
    serde_json::from_str::<Value>(body).unwrap()["result"].take()
}

#[test]
fn two_windows_resume_exactly_once_across_a_foreign_selection_and_cursor_gap() {
    let root = tempfile::tempdir().unwrap();
    let service = primary(root.path());
    let repo = crate::fixture::repository(root.path()).unwrap();
    let (run, seen) = {
        let mut rt = service.runtime.lock().unwrap();
        rt.create(
            serde_json::from_value(json!({"nodes":[{"id":"task","task":"only once"}],"edges":[]})).unwrap(),
            serde_json::from_value(json!({
                "repository":repo,"model":"test/model","engine":crate::fixture::ENGINE,"postTaskReview":false
            })).unwrap(),
        ).unwrap();
        rt.set_route("graph").unwrap();
        rt.approve().unwrap();
        rt.pause(true).unwrap();
        (rt.state.run_id.clone(), rt.state.event_cursor())
    };
    crate::server::service_responsiveness_tests::stored_run(&service, "other");
    let gap = {
        let mut rt = service.runtime.lock().unwrap();
        rt.store.select_run(Some("other")).unwrap();
        let gap = rt.store.load("other").unwrap().event_cursor();
        rt.emit(EventKind::ConversationRenamed { title: "unchanged pause".into() }).unwrap();
        assert!(seen < gap && gap < rt.state.event_cursor());
        gap
    };
    let endpoint = commands::lookup("control").unwrap();
    let resume = |version| {
        let body = json!({"action":"resume","runId":run,"recoverySequence":version});
        let (token, mut guard) = admit(&service, "control", &body);
        let owner = endpoint.service(&service, &body)?;
        let result = dispatch(&owner, "control", body, &mut guard);
        drop(guard); // simulate loss before HTTP finish
        if result.is_ok() {
            assert_eq!(read_status(&service, &token)["outcome"]["runId"], run);
        }
        result
    };
    assert_eq!(resume(gap).unwrap_err().code, ErrorCode::Conflict);
    assert!(!service.driving.load(Ordering::SeqCst));
    let gate = std::sync::Barrier::new(2);
    let click = || { gate.wait(); resume(seen) };
    let answers = thread::scope(|s| {
        let other = s.spawn(click);
        [click(), other.join().unwrap()]
    });
    assert_eq!(answers.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(answers.into_iter().find_map(Result::err).unwrap().code, ErrorCode::Conflict);
    let deadline = Instant::now() + Duration::from_secs(30);
    while service.driving.load(Ordering::SeqCst) {
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(resume(seen).unwrap_err().code, ErrorCode::Conflict);
    let reader = history_reader(root.path()).unwrap();
    let state = reader.load(&run).unwrap();
    assert_eq!(reader.selected_run().unwrap().as_deref(), Some("other"));
    assert_eq!(reader.load("other").unwrap().event_cursor(), gap);
    assert_eq!(state.events.iter().filter(|e| matches!(e.kind, EventKind::Paused { paused:false })).count(), 1);
    assert_eq!(state.executions.len(), 1);
    let worker = &state.executions[0];
    assert_eq!(worker.status, "completed");
    let page = reader.execution_log_page(&run, &worker.id, 0, 4096).unwrap();
    assert_eq!(page.content.matches("[fixture] Fresh execution").count(), 1);
    assert!(fs::read_to_string(repo.join("task.md")).unwrap().contains("only once"));
}

#[test]
fn committed_stop_before_signal_lost_http_restart_and_new_attempt() {
    let (root, service, run) = draft();
    let first = {
        let mut rt = service.runtime.lock().unwrap();
        rt.set_route("serial").unwrap();
        rt.approve().unwrap();
        rt.jobs().unwrap().remove(0).execution
    };
    let owner = process::execution_owner(&run, "task", &first.id);
    let mut old = Worker::spawn(&owner);
    service.runtime.lock().unwrap().emit(EventKind::Output {
        execution_id: first.id.clone(),
        text: format!("{}\n", json!({"type":"pi_n_process_started","pid":old.child.id()})),
    }).unwrap();
    let body = json!({"runId":run,"action":"stop","executionId":first.id});
    let db = rusqlite::Connection::open(root.path().join("events.sqlite")).unwrap();
    db.execute_batch("CREATE TRIGGER rollback_stop BEFORE INSERT ON operation_receipts
        WHEN NEW.sealed=1 BEGIN SELECT RAISE(ABORT,'abort before signal'); END;").unwrap();
    let (_, mut rejected) = admit(&service, "control", &body);
    assert!(dispatch(&service, "control", body.clone(), &mut rejected).unwrap_err()
        .message.contains("abort before signal"));
    drop(rejected);
    old.alive();
    process::with_owner(&owner, process::check_current_owner_stop).unwrap();
    db.execute_batch("DROP TRIGGER rollback_stop").unwrap();
    drop(db);
    let (token, mut guard) = admit(&service, "control", &body);
    stop::INTERRUPT_BEFORE_SIGNALS.set(true);
    dispatch(&service, "control", body.clone(), &mut guard).unwrap();
    assert!(!stop::INTERRUPT_BEFORE_SIGNALS.get());
    drop(guard); // no HTTP finish
    let stored = history_reader(root.path()).unwrap().load(&run).unwrap();
    assert!(stored.stop_requested && stored.paused);
    assert_eq!(stored.execution_stop_requests, [first.id.clone()]);
    assert_eq!(stored.executions[0].status, "running");
    // History can omit the live PID preview. Check the execution's durable
    // stream, not a convenience field on a metadata-only projection.
    let reader = history_reader(root.path()).unwrap();
    let page = reader.execution_log_page(&run, &first.id, 0, 4096).unwrap();
    let started: Value = serde_json::from_str(&page.content).unwrap();
    assert_eq!(started["pid"], old.child.id());
    assert_eq!(started["type"], "pi_n_process_started");
    assert_eq!(service.runtime.lock().unwrap().state.executions[0].pid, Some(u64::from(old.child.id())));
    drop(reader);
    assert_eq!(old.tree.stop_signal_sent(), None);
    old.alive();
    assert_eq!(receipt_owner(&service).unwrap().status(&token)["outcome"]["status"], 200);
    drop(service);

    // Reopen SQLite and replace the HTTP epoch. Keep the old native child
    // alive as a tripwire: recovery must not re-signal even a matching PID.
    let reopened = primary(root.path());
    let receipts = receipt_owner(&reopened).unwrap();
    let outcome = read_status(&reopened, &token);
    assert_eq!(outcome["outcome"]["status"], 200);
    assert_eq!(outcome["outcome"]["runId"], run);
    assert!(outcome["response"].is_null());
    let next = {
        let mut rt = reopened.runtime.lock().unwrap();
        rt.load_run(&run).unwrap();
        let state = rt.store.load(&run).unwrap();
        assert!(state.events.iter().any(|e| matches!(&e.kind, EventKind::Failed {
            execution_id: Some(id), error, ..
        } if id == &first.id && error.kind() == FailureKind::HostInterrupted)));
        assert!(state.stop_boundary("task", &first.id).is_err());
        old.alive();
        drop(old.child.stdin.take());
        assert!(old.wait().success());
        rt.pause(false).unwrap();
        rt.jobs().unwrap().remove(0).execution
    };
    assert_ne!(next.id, first.id);
    let mut current = Worker::spawn(&process::execution_owner(&run, "task", &next.id));
    assert!(matches!(receipts.begin(&token, commands::lookup("control").unwrap(), &body, 1421, "retry"),
        Begin::Reply(409, _)));
    let (_, mut fresh) = admit(&reopened, "control", &body);
    assert_eq!(dispatch(&reopened, "control", body, &mut fresh).unwrap_err().code, ErrorCode::Conflict);
    current.alive();
    let mut rt = reopened.runtime.lock().unwrap();
    assert!(!rt.state.paused && !rt.state.stop_requested);
    assert_eq!(rt.state.events.iter().filter(|e| matches!(e.kind, EventKind::StopRequested)).count(), 1);
    // A duplicate terminal from the old worker cannot replace the new one.
    rt.finish(&first, Ok((String::new(), "obsolete".into()))).unwrap();
    assert_eq!(rt.state.nodes["task"].status, "running");
    assert_eq!(rt.state.latest_attempt("task").unwrap().id, next.id);
    drop(current.child.stdin.take());
    assert!(current.wait().success());
    rt.finish(&next, Ok((String::new(), "next".into()))).unwrap();
    assert_eq!(rt.store.load(&run).unwrap().nodes["task"].status, "completed");
}

#[test]
fn normal_exit_after_stop_is_not_an_observed_kill() {
    use crate::engine::{run_pi_scoped, PiRequest, PiRole};
    let (root, service, run) = draft();
    let (e, mut config) = {
        let mut rt = service.runtime.lock().unwrap();
        rt.set_route("serial").unwrap();
        rt.approve().unwrap();
        (rt.jobs().unwrap().remove(0).execution, rt.state.config.clone().unwrap())
    };
    // The real engine emits process_started before writing stdin. The
    // synthetic provider cannot finish until after our Stop callback.
    let script = root.path().join("normal.cjs");
    fs::write(&script, r#"process.stdin.resume();
process.stdin.on('end', () => console.log(JSON.stringify({
  type:'message_end', message:{role:'assistant',content:[{type:'text',text:'late'}]}
})));
"#).unwrap();
    config.pi_command = "node".into();
    config.pi_args = vec![script.to_string_lossy().into_owned()];
    let body = json!({"runId":run,"action":"stop","executionId":e.id});
    let (token, mut guard) = admit(&service, "control", &body);
    let mut pid = None;
    let mut exit = None;
    let owner = process::execution_owner(&run, "task", &e.id);
    let result = process::with_owner(&owner, || run_pi_scoped(
        PiRequest {
            role: PiRole::NodeAgent, config: &config, cwd: root.path(), task: "work".into(),
            session_dir: &root.path().join("sessions").join(&e.id),
            session_id: Some(&e.session_id), extension: None, tools: Some(""),
            binding: crate::engine::ExecutionBinding {
                run_id: Some(run.clone()),
                execution_id: Some(e.id.clone()),
                ..Default::default()
            },
            thinking: None, system_prompt: None, images: None,
        },
        |line| {
            let frame: Value = serde_json::from_str(&line).unwrap_or_default();
            service.runtime.lock().unwrap().emit(EventKind::Output {
                execution_id: e.id.clone(), text: line,
            }).unwrap();
            match frame["type"].as_str() {
                Some("pi_n_process_started") => {
                    pid = frame["pid"].as_u64();
                    stop::INTERRUPT_BEFORE_SIGNALS.set(true);
                    dispatch(&service, "control", body.clone(), &mut guard).unwrap();
                }
                Some("pi_n_process_exited") => exit = Some(frame),
                _ => (),
            }
        },
        Some(Duration::from_secs(10)), None,
    ));
    assert_eq!(result.as_deref().unwrap(), "late");
    let exit = exit.unwrap();
    assert!(pid.is_some() && exit["pid"].as_u64() == pid);
    assert_eq!(exit["exitObserved"], true);
    assert_eq!(exit["code"], 0);
    assert_eq!(exit["success"], true);
    assert!(exit["stopSignalSent"].is_null());
    drop(guard);
    assert_eq!(receipt_owner(&service).unwrap().status(&token)["outcome"]["status"], 200);
    let mut rt = service.runtime.lock().unwrap();
    rt.finish(&e, result.map(|output| (String::new(), output))).unwrap();
    let replay = rt.store.load(&run).unwrap();
    assert!(replay.paused && replay.nodes["task"].head.is_none());
    assert_ne!(replay.nodes["task"].failure(), Some(FailureKind::UserStopped));
    assert!(replay.stop_boundary("task", &e.id).is_err(), "a normal return cannot prove interrupted input");
}

#[test]
fn cleanup_exit_before_late_cancellation_is_not_a_user_kill() {
    let owner = Uuid::new_v4().to_string();
    let operation = process::with_owner(&owner, process::OperationControl::begin).unwrap();
    let mut worker = Worker::spawn(&owner);
    // Cleanup (e.g. a timeout) won the race. Even a matching native
    // termination code and a cancelled operation are not a Stop signal.
    worker.tree.terminate();
    let status = worker.wait();
    assert!(!status.success());
    process::stop_attempt(&owner).unwrap();
    process::clear_owner_stop(&owner);
    assert!(operation.cancelled());
    assert_eq!(worker.tree.stop_signal_sent(), None);
    assert_ne!(worker.tree.interruption_kind(Some(&operation), status), Some(FailureKind::UserStopped));
}

#[test]
fn one_failed_signal_does_not_skip_a_worker_or_change_acceptance() {
    let (root, service, run) = draft();
    let workers = {
        let mut rt = service.runtime.lock().unwrap();
        let graph = serde_json::from_value(json!({"nodes":[
            {"id":"task","task":"left"},{"id":"peer","task":"right"}
        ],"edges":[]})).unwrap();
        let config = serde_json::from_value(json!({"repository":root.path(),"model":"test/model","maxParallel":2})).unwrap();
        rt.create(graph, config).unwrap();
        rt.approve().unwrap();
        rt.jobs().unwrap().into_iter().map(|j| j.execution).collect::<Vec<_>>()
    };
    assert_eq!(workers.len(), 2);
    let active = service.runtime.lock().unwrap().state.run_id.clone();
    assert_ne!(active, run);
    let owner = |e: &Execution| process::execution_owner(&active, &e.node, &e.id);
    let mut left = Worker::spawn(&owner(&workers[0]));
    let mut right = Worker::spawn(&owner(&workers[1]));
    let mut unrelated = Worker::spawn(&format!("{}:unrelated", owner(&workers[1])));
    left.tree.reject_stop_signal();
    let body = json!({"runId":active,"action":"stop"});
    let (token, mut guard) = admit(&service, "control", &body);
    dispatch(&service, "control", body, &mut guard).unwrap();
    guard.finish(500, &json!({"error":"late projection error"}));
    assert_eq!(receipt_owner(&service).unwrap().status(&token)["outcome"]["status"], 200);
    let mut rt = service.runtime.lock().unwrap();
    let state = rt.store.load(&active).unwrap();
    assert_eq!(state.execution_stop_requests, [workers[0].id.clone(), workers[1].id.clone()]);
    assert!(state.executions.iter().all(|e| e.status == "running"));
    assert_eq!(left.tree.stop_signal_sent(), Some(false));
    assert_eq!(right.tree.stop_signal_sent(), Some(true));
    left.alive();
    unrelated.alive();
    let status = right.wait();
    assert!(!status.success());
    let kind = right.tree.interruption_kind(None, status).unwrap();
    assert_eq!(kind, FailureKind::UserStopped);
    rt.finish(&workers[1], Err(ExecutionFailure::new(kind, "native stop"))).unwrap();
    assert_eq!(rt.state.latest_attempt(&workers[0].node).unwrap().status, "running");
    drop(left.child.stdin.take());
    let status = left.wait();
    assert!(status.success());
    assert!(left.tree.interruption_kind(None, status).is_none());
    rt.finish(&workers[0], Ok((String::new(), "late success".into()))).unwrap();
    let replay = rt.store.load(&active).unwrap();
    assert!(replay.paused && replay.publication.is_none());
    assert!(replay.events.iter().any(|e| matches!(&e.kind, EventKind::Failed {
        execution_id: Some(id), error, ..
    } if id == &workers[1].id && error.kind() == FailureKind::UserStopped)));
    assert!(replay.events.iter().all(|e| !matches!(&e.kind, EventKind::Failed {
        execution_id: Some(id), error, ..
    } if id == &workers[0].id && error.kind() == FailureKind::UserStopped)));
    unrelated.alive();
}
