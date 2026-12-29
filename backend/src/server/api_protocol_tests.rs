use super::*;
use crate::api_contract::browser_api_media_type;
use serde_json::json;

#[test]
fn browser_api_bindings_match_the_rust_dtos() {
    let checked_in = include_str!("../../../src/services/apiContract.generated.ts").replace("\r\n", "\n");
    assert_eq!(crate::api_contract::typescript(), checked_in, "Run npm run api:generate after changing browser DTOs");
    assert!(crate::api_contract::is_read("composer_command", &json!({"operation":"poll"})));
    assert!(!crate::api_contract::is_read("composer_command", &json!({"operation":"withdraw"})));
    assert!(!crate::api_contract::is_read("unknown", &json!({})));
}

fn service(root: &std::path::Path) -> Arc<Service> {
    Arc::new(Service {
        runtime: Mutex::new(Runtime::open_lazy(root).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: root.join("unused"),
    })
}

#[test]
fn browser_protocol_checks_each_request_before_dispatch() {
    use std::{io::{Read, Write}, net::TcpStream, time::Duration};
    let temp = tempfile::tempdir().unwrap();
    let service = service(temp.path());
    let run = Uuid::new_v4().to_string();
    service.runtime.lock().unwrap().state.run_id = run.clone();
    let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
    let address = server.server_addr().to_ip().unwrap();
    let listener = server.clone();
    let target = service.clone();
    let root = temp.path().to_path_buf();
    let worker = thread::spawn(move || {
        while let Ok(request) = listener.recv() {
            handle_http_request_with_options(request, &target, &root, address.port(), true);
        }
    });
    let post = |command: &str, media: &str, extra: &str| {
        let mut socket = TcpStream::connect(address).unwrap();
        socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let body = match command {
            "operation_epoch" => json!({}),
            "snapshot" => json!({"runId":run}),
            "provider_auth" => json!({"version":1,"operation":"configure_radius","enabled":true}),
            _ => json!({"runId":run, "title":format!("New title: {media}")}),
        }.to_string();
        write!(socket, "POST /api/{command} HTTP/1.1\r\nHost: {address}\r\nContent-Type: {media}\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        let mut response = String::new();
        socket.read_to_string(&mut response).unwrap();
        response
    };
    let browser = format!("Origin: http://{address}\r\n");
    let desktop = "Origin: tauri://localhost\r\n";
    let mut socket = TcpStream::connect(address).unwrap();
    socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    write!(socket, "OPTIONS /api/snapshot HTTP/1.1\r\nHost: {address}\r\n{desktop}Access-Control-Request-Method: POST\r\nConnection: close\r\n\r\n").unwrap();
    let mut preflight = String::new();
    socket.read_to_string(&mut preflight).unwrap();
    assert!(preflight.starts_with("HTTP/1.1 204"));
    assert!(preflight.contains("Access-Control-Max-Age: 300\r\n"));
    assert!(!preflight.contains("X-Pi-N-Instance:"));
    let proxy = format!("X-Pi-N-Request-Id: {}\r\n", Uuid::new_v4());
    let count = || service.runtime.lock().unwrap().state.events.len();
    let before = count();
    let stale = browser_api_media_type().replace(".v1.", ".v0.");
    assert_ne!(stale, browser_api_media_type());
    let other = format!("application/vnd.pi-n.v1.{}+json", "0".repeat(64));
    for (command, media, extra) in [
        ("composer_rename", other.as_str(), ""),
        ("operation_epoch", other.as_str(), desktop),
        ("composer_rename", stale.as_str(), ""),
        ("plan_goal_stream", stale.as_str(), &proxy),
        ("start_direct", stale.as_str(), &proxy),
        ("operation_epoch", stale.as_str(), desktop),
        ("snapshot", "application/json", ""),
        ("composer_rename", "application/json", ""),
        ("plan_goal_stream", "application/json", ""),
        ("composer_rename", "application/json", browser.as_str()),
        ("composer_rename", "application/json; charset=UTF-8", desktop),
        ("composer_rename", "application/json", &proxy),
        ("composer_rename", "application/json", "X-Pi-N-Operation: expired\r\n"),
        ("composer_rename", "application/json", "Sec-Fetch-Site: same-origin\r\n"),
        ("plan_goal_stream", "application/json", desktop),
        ("bootstrap", "application/vnd.pi-n.v0+json", desktop),
        ("edit_node", "application/vnd.pi-n.v0+json", ""),
    ] {
        let response = post(command, media, extra);
        let (headers, body) = response.split_once("\r\n\r\n").unwrap();
        assert!(headers.starts_with("HTTP/1.1 415"), "{response}");
        assert!(!headers.contains("X-Pi-N-Instance:"));
        if extra == desktop {
            assert!(headers.contains("Access-Control-Allow-Origin: tauri://localhost"));
        }
        let body: serde_json::Value = serde_json::from_str(body).unwrap();
        assert_eq!(body["errorInfo"]["code"], "PROTOCOL_MISMATCH");
        assert_eq!(body["errorInfo"]["retryable"], false);
        assert_eq!(count(), before);
    }
    // Both POST paths reject an unbound UI write before service selection.
    for command in ["composer_rename", "plan_goal_stream", "start_direct", "terminal_write", "delete_run"] {
        for extra in ["", browser.as_str(), desktop, &proxy] {
            let response = post(command, browser_api_media_type(), extra);
            assert!(response.starts_with("HTTP/1.1 400"), "{response}");
            assert!(response.contains("Missing operation identity"), "{response}");
            assert!(!response.contains("X-Pi-N-Instance:"));
            assert_eq!(count(), before);
        }
    }
    assert!(indexed(temp.path(), &run).unwrap().is_none(), "unbound writes attached the Run registry");
    let handshake = post("operation_epoch", browser_api_media_type(), &proxy);
    assert!(indexed(temp.path(), &run).unwrap().is_some());
    assert!(handshake.starts_with("HTTP/1.1 200"), "{handshake}");
    let epoch = handshake.lines().find_map(|h| h.strip_prefix("X-Pi-N-Instance: ")).unwrap();
    let token = format!("X-Pi-N-Operation: {epoch}:{}:{}\r\n", crate::model::now(), Uuid::new_v4());
    let relayed = format!("{browser}{proxy}{token}X-Pi-N-Relay: radius\r\n");
    assert!(post("provider_auth", browser_api_media_type(), &relayed).starts_with("HTTP/1.1 403"));
    for extra in [token.clone(), format!("{desktop}{token}X-Pi-N-Request-Id: invalid\r\n"),
        format!("{proxy}{proxy}{token}"), format!("{proxy}{token}{token}")]
    {
        let response = post("composer_rename", browser_api_media_type(), &extra);
        assert!(response.starts_with("HTTP/1.1 400"), "{response}");
        assert_eq!(count(), before);
    }
    for invalid in [
        format!("{epoch}:0:{}", Uuid::new_v4()),
        format!("{epoch}:0{}:{}", crate::model::now(), Uuid::new_v4()),
        format!("{epoch}:{}:{}", crate::model::now(), Uuid::new_v4().simple()),
    ] {
        let headers = format!("{proxy}X-Pi-N-Operation: {invalid}\r\n");
        let response = post("composer_rename", browser_api_media_type(), &headers);
        assert!(response.contains("OPERATION_OUTCOME_UNKNOWN"), "{response}");
        assert_eq!(count(), before);
    }
    let admitted = format!("{desktop}{proxy}{token}");
    // A non-callable default cannot consume an otherwise valid token.
    let invalid = post("extension_command", browser_api_media_type(), &admitted);
    assert!(invalid.starts_with("HTTP/1.1 400"), "{invalid}");
    assert!(invalid.contains("Missing operation") && !invalid.contains("X-Pi-N-Instance:"));
    // Not even a valid current token can reserve a stale request or replay
    // a completed one. Check before parsing the (invalid Planner) payload.
    for command in ["plan_goal_stream", "start_direct", "composer_rename"] {
        assert!(post(command, &stale, &admitted).starts_with("HTTP/1.1 415"));
    }
    assert!(post("composer_rename", browser_api_media_type(), &admitted).starts_with("HTTP/1.1 200"));
    assert_eq!(count(), before + 1);
    assert!(post("composer_rename", &stale, &admitted).starts_with("HTTP/1.1 415"));
    assert!(post("snapshot", browser_api_media_type(), "").starts_with("HTTP/1.1 200"));
    assert_eq!(count(), before + 1);
    server.unblock();
    worker.join().unwrap();
}

#[cfg(unix)]
#[test]
fn browser_terminal_http_runs_in_workspace_replays_output_and_checks_origin() {
    use std::io::{Read, Write};
    use std::net::TcpStream;
    use std::time::{Duration, Instant};
    let temp = tempfile::tempdir().unwrap();
    let media_type = browser_api_media_type();
    let service = service(temp.path());
    let receipts = receipt_owner(&service).unwrap();
    let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
    let address = server.server_addr().to_ip().unwrap();
    let worker_server = Arc::clone(&server);
    let web_root = temp.path().to_path_buf();
    let worker = std::thread::spawn(move || {
        while let Ok(request) = worker_server.recv() {
            handle_http_request(request, &service, &web_root, address.port());
        }
    });
    let post = |command: &str, body: serde_json::Value, origin: &str| {
        let mut socket = TcpStream::connect(address).unwrap();
        socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let identity = if crate::api_contract::is_read(command, &body) {
            String::new()
        } else {
            format!("X-Pi-N-Request-Id: {}\r\nX-Pi-N-Operation: {}:{}:{}\r\n",
                Uuid::new_v4(), receipts.epoch(), crate::model::now(), Uuid::new_v4())
        };
        let body = body.to_string();
        write!(socket, "POST /api/{command} HTTP/1.1\r\nHost: {address}\r\nOrigin: {origin}\r\nContent-Type: {media_type}\r\n{identity}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        let mut response = String::new();
        socket.read_to_string(&mut response).unwrap();
        response
    };
    let create = json!({"workspacePath":temp.path(),"cols":90,"rows":28});
    assert!(post("terminal_create", create.clone(), "https://untrusted.invalid").starts_with("HTTP/1.1 403"));
    let origin = format!("http://{address}");
    let result = post("terminal_create", create, &origin);
    assert!(result.starts_with("HTTP/1.1 200"), "{result}");
    let created: serde_json::Value = serde_json::from_str(result.split_once("\r\n\r\n").unwrap().1).unwrap();
    let id = created["result"]["sessionId"].as_str().unwrap();
    assert!(post("terminal_resize", json!({"sessionId":id,"cols":100,"rows":32}), &origin).starts_with("HTTP/1.1 200"));
    let subscriptions = json!({"sessions":[{"sessionId":id,"cursor":0},{"sessionId":"expired","cursor":0}]});
    assert!(post("terminal_stream", subscriptions.clone(), "https://untrusted.invalid").starts_with("HTTP/1.1 403"));
    assert!(post("terminal_stream", json!({"sessions":[]}), &origin).starts_with("HTTP/1.1 400"));
    // HTTP/1.0 gives us the raw SSE body without HTTP chunk delimiters. Wait
    // for the first frame before writing so the test exercises live wakeups.
    let mut socket = TcpStream::connect(address).unwrap();
    socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let body = subscriptions.to_string();
    write!(socket, "POST /api/terminal_stream HTTP/1.0\r\nHost: {address}\r\nOrigin: {origin}\r\nContent-Type: {media_type}\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
    let mut stream = BufReader::new(socket);
    let mut response = String::new();
    while !response.contains("\"missing\":true") {
        assert!(stream.read_line(&mut response).unwrap() > 0, "{response}");
    }
    assert!(response.contains("Content-Type: text/event-stream"));
    assert!(post("terminal_write", json!({"sessionId":id,"data":"printf 'web-%s\\n' terminal-ready > pty-proof.txt; exit\r"}), &origin).starts_with("HTTP/1.1 200"));
    stream.read_to_string(&mut response).unwrap();
    let mut pushed = Vec::new();
    let mut exited = false;
    for data in response.lines().filter_map(|line| line.strip_prefix("data: ")) {
        let frame: serde_json::Value = serde_json::from_str(data).unwrap();
        if frame["sessionId"] == "expired" { continue; }
        assert!(!exited);
        assert_eq!(frame["sessionId"], id);
        pushed.extend(frame["chunks"].as_array().unwrap().iter().cloned());
        assert_eq!(frame["cursor"], pushed.len());
        exited = frame["exited"] == true;
        if exited { assert_eq!(frame["exitCode"], 0); }
    }
    assert!(exited);
    // A shell may echo typed input one character at a time, so output can span
    // many 32-chunk pages. Follow the cursor as the browser does; `exited` is
    // only reported on the page that reaches the end of the output.
    let deadline = Instant::now() + Duration::from_secs(8);
    let mut cursor = 0u64;
    let mut total_chunks = 0usize;
    let (final_page, final_cursor) = loop {
        let response = post("terminal_read", json!({"sessionId":id,"cursor":cursor}), &origin);
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
        let page: serde_json::Value = serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap();
        let chunks = page["result"]["chunks"].as_array().unwrap();
        assert_eq!(&pushed[total_chunks..total_chunks + chunks.len()], chunks);
        total_chunks += chunks.len();
        if page["result"]["exited"] == true { break (page, cursor); }
        assert!(Instant::now() < deadline, "shell did not exit: {page}");
        let next = page["result"]["cursor"].as_u64().unwrap();
        if page["result"]["more"] != true { std::thread::sleep(Duration::from_millis(20)); }
        cursor = next;
    };
    assert_eq!(final_page["result"]["exitCode"], 0);
    assert!(total_chunks > 0);
    assert_eq!(total_chunks, pushed.len());
    assert_eq!(fs::read_to_string(temp.path().join("pty-proof.txt")).unwrap(), "web-terminal-ready\n");
    let replay = post("terminal_read", json!({"sessionId":id,"cursor":final_cursor}), &origin);
    let replay: serde_json::Value = serde_json::from_str(replay.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(replay, final_page);
    assert!(post("terminal_kill", json!({"sessionId":id}), &origin).starts_with("HTTP/1.1 200"));
    assert!(post("terminal_read", json!({"sessionId":id}), &origin).starts_with("HTTP/1.1 404"));
    server.unblock();
    worker.join().unwrap();
}

#[test]
fn api_contract_dispatch_preserves_typed_errors_and_operation_policy() {
    let temp = tempfile::tempdir().unwrap();
    let service = service(temp.path());
    for (command, body, expected) in [
        ("unknown", json!({}), ErrorCode::UnknownCommand),
        ("history", json!({"runId":"missing"}), ErrorCode::RunNotFound),
        ("snapshot", json!({"detail":"metadata", "runId":"missing"}), ErrorCode::RunNotFound),
        ("terminal_read", json!({"sessionId":"missing"}), ErrorCode::NotFound),
        ("launch_result", json!({"args":[]}), ErrorCode::InvalidRequest),
        ("launch_result", json!({"runId":"other","args":[]}), ErrorCode::Conflict),
        ("control", json!({"action":"steer_planner", "runId":"", "instruction":"continue"}), ErrorCode::InvalidRequest),
        ("edit_planner", json!({"runId":"run", "branchSequence":1, "oldText":"a", "instruction":"b", "versionIndex":0}), ErrorCode::InvalidRequest),
        ("edit_node", json!({"runId":"run", "branchSequence":1, "node":"task", "executionId":"exec",
            "oldText":"a", "instruction":"b", "versionIndex":0}), ErrorCode::InvalidRequest),
        ("list_plannings", json!({"repository":["/repo"]}), ErrorCode::InvalidRequest),
        ("composer_rename", json!({"runId":"changed", "title":"test"}), ErrorCode::Conflict),
        ("composer_rename", json!({"runId":"changed", "title":true}), ErrorCode::InvalidRequest),
    ] {
        assert_eq!(dispatch(&service, command, body).unwrap_err().code, expected, "{command}");
    }
    let cmd = commands::lookup("composer_command").unwrap();
    assert!(!cmd.needs_receipt(&json!({"operation":"poll"})));
    assert!(cmd.identity(&json!({"operation":["poll"]})).is_err());
    assert!(!crate::api_contract::is_read("snapshot", &json!({"operation":null})));
    for operation in ["withdraw", "recover_withdrawal", "recover_stopped"] {
        assert!(cmd.identity(&json!({"operation":operation})).is_err());
        for id in [json!(null), json!("invalid"), json!([Uuid::new_v4()]), json!("AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA")] {
            assert!(cmd.identity(&json!({"operation":operation,"requestId":id})).is_err());
        }
        let body = json!({"operation":operation, "requestId":Uuid::new_v4().to_string()});
        assert_eq!(cmd.identity(&body), Ok(crate::api_contract::RequestIdentity::BusinessRequestId));
        assert!(cmd.contract(&body).unwrap().policy.mutates_snapshot);
        assert!(!cmd.needs_receipt(&body), "do not cache pending replies for {operation}");
    }
    assert!(cmd.needs_receipt(&json!({"operation":"send_queued", "requestId":Uuid::new_v4().to_string()})));
    assert!(commands::lookup("unknown").is_err());
}

#[test]
fn malformed_maintenance_requests_cannot_broaden_their_target() {
    let temp = tempfile::tempdir().unwrap();
    let service = service(temp.path());
    let run = Uuid::new_v4().to_string();
    {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.state.run_id = run.clone();
        runtime.emit(EventKind::ConversationRenamed { title: "keep".into() }).unwrap();
    }
    for (command, body) in [
        ("clear_history", json!({"runId":run})),
        ("clear_history", json!({"operation":"one"})),
        ("clear_history", json!([])),
        ("reset_workspace", json!({"repository":"elsewhere"})),
        ("delete_workspace", json!({"repository":"project","runId":run})),
        ("delete_run", json!({"runId":run,"executionId":"worker"})),
        ("release_resident_processes", json!({"runId":null})),
        ("release_resident_processes", json!({"runId":""})),
        ("release_resident_processes", json!({"runID":run})),
        ("release_resident_processes", json!({"runId":[run],"scope":"agents"})),
        ("release_resident_processes", json!({"runId":run,"scope":false})),
    ] {
        assert_eq!(dispatch(&service, command, body).unwrap_err().code, ErrorCode::InvalidRequest, "{command}");
        let runtime = service.runtime.lock().unwrap();
        assert_eq!(runtime.state.run_id, run);
        assert!(runtime.store.contains_run(&run).unwrap());
    }
}

#[test]
fn invalid_addresses_never_select_a_run_or_a_broader_view() {
    for (command, body) in [
        ("snapshot", json!({"runId":null})),
        ("snapshot", json!({"runID":"foreign"})),
        ("snapshot_if_changed", json!({"runId":["foreign"]})),
        ("history", json!({"runId":"run","view":"preview"})),
        ("history", json!({"runId":"run","view":"sidebar"})),
        ("history", json!({"runId":"run","detail":false})),
        ("load_run", json!({"runId":"run","executionId":"attempt"})),
        ("get_file_diff", json!({"runId":"","path":"file"})),
        ("get_attachment_image", json!({"readImageId":"image"})),
        ("control", json!({"runId":"run","action":"stop","instruction":"not a stop"})),
        ("control", json!({"runId":"run","action":"pause","node":"one"})),
        ("control", json!({"runId":"run","action":"approve","draftSequence":9007199254740992u64})),
        ("branch_conversation", json!({"runId":"run","checkPoint":{}})),
        ("save_graph", json!({"graph":{},"config":{},"runId":"run"})),
    ] {
        assert!(commands::lookup(command).unwrap().validate_request(&body, |_| Ok(())).is_err(),
            "{command}: {body}");
    }
}

#[test]
fn direct_and_compile_have_disjoint_creation_requests() {
    let pending = commands::lookup("start_direct").unwrap();
    let body = json!({"goal":"message","config":{}});
    assert!(pending.needs_receipt(&body));
    pending.validate_request(&body, |_| Ok(())).unwrap();
    for name in ["plan_goal", "plan_goal_stream"] {
        let command = commands::lookup(name).unwrap();
        let mut request = body.clone();
        request["mode"] = json!("serial");
        assert!(command.validate_request(&request, |_| Ok(())).is_err());
        request["mode"] = json!("graph");
        command.validate_request(&request, |_| Ok(())).unwrap();
    }
    for (key, value) in [
        ("mode", json!("serial")),
        ("revisionRunId", json!("other")),
        ("planningId", json!("attempt")),
        ("continuePlanningId", json!("attempt")),
        ("openingTicket", json!(Uuid::new_v4())),
        ("workbenchSessionId", json!(format!("home:{}", Uuid::new_v4()))),
        ("sessionBinding", json!(Uuid::new_v4())),
    ] {
        let mut invalid = body.clone();
        invalid[key] = value;
        assert!(pending.validate_request(&invalid, |_| Ok(())).is_err(), "{invalid}");
    }
    let bound = json!({
        "goal":"command", "config":{}, "workbenchSessionId":format!("home:{}", Uuid::new_v4()),
        "sessionBinding":Uuid::new_v4(), "openingTicket":Uuid::new_v4(),
    });
    pending.validate_request(&bound, |_| Ok(())).unwrap();
}

#[test]
fn cross_mode_commands_cannot_recover_a_cold_interrupted_direct_or_compile_writer() {
    let temp = tempfile::tempdir().unwrap();
    let primary = service(temp.path());
    register_primary(&primary).unwrap();
    let config: Config = serde_json::from_value(json!({
        "repository":temp.path(), "model":"test/model",
    })).unwrap();
    for direct in [true, false] {
        let run = Uuid::new_v4().to_string();
        let writer = Uuid::new_v4().to_string();
        let mut state = Snapshot { run_id: run.clone(), ..Default::default() };
        let graph = crate::model::direct_graph("work");
        let seen = {
            let runtime = primary.runtime.lock().unwrap();
            let store = &runtime.store;
            if direct {
                store.append(&mut state, EventKind::DirectOpened {
                    goal: "work".into(), config: (&config).into(), images: None,
                    literal_slash: false, origin: crate::model::DirectOrigin::Standalone,
                }).unwrap();
            } else {
                store.append(&mut state, EventKind::Created {
                    goal: "work".into(), config: config.clone(), graph: graph.clone(),
                    planning_id: None, planning: None,
                }).unwrap();
                store.append(&mut state, EventKind::Approved { base: String::new() }).unwrap();
            }
            store.append(&mut state, EventKind::Started {
                execution: poll_execution(&writer, "task", "running"),
                message_sequences: None, fresh_restart: false,
            }).unwrap();
            state.event_cursor()
        };
        // A malformed request is refused by the wire contract in both modes.
        let removed = json!({"runId":run,"action":"message_node","node":"task","instruction":"old"});
        assert!(commands::lookup("control").unwrap().validate_request(&removed, |_| Ok(())).is_err());
        let err = api_service(&primary, "control", &removed).and_then(|target|
            dispatch(&target, "control", removed)).unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidRequest);
        assert_eq!(primary.runtime.lock().unwrap().store.load(&run).unwrap().event_cursor(), seen);
        // All read shapes, including an initial cold poll and later owner
        // resolution, must leave the journal and the active selection alone.
        let selected = primary.runtime.lock().unwrap().store.selected_run().unwrap();
        for (command, body) in [
            ("snapshot", json!({"runId":run,"detail":"metadata","withVersion":true})),
            ("snapshot", json!({"runId":run})),
            ("snapshot_if_changed", json!({"runId":run,"detail":"metadata","delta":true})),
            ("history", json!({"runId":run})),
        ] {
            let endpoint = commands::lookup(command).unwrap();
            let reply = endpoint.cold_read(&primary, &body).unwrap().map(Ok).unwrap_or_else(||
                endpoint.service(&primary, &body).and_then(|owner| dispatch(&owner, command, body))).unwrap();
            let view = reply.get("snapshot").unwrap_or(&reply);
            assert_eq!(view["runId"], run);
            assert!(!view["events"].as_array().unwrap().iter().any(|event|
                matches!(event["type"].as_str(), Some("failed" | "paused" | "recovery_queued"))));
            let runtime = primary.runtime.lock().unwrap();
            assert_eq!(runtime.store.selected_run().unwrap(), selected);
            assert_eq!(runtime.store.load(&run).unwrap().event_cursor(), seen);
        }
        let mut requests = if direct {
            vec![
                ("control", json!({"runId":run,"action":"approve","draftSequence":seen})),
                ("control", json!({"runId":run,"action":"reject","draftSequence":seen})),
                ("control", json!({"runId":run,"action":"resolve","node":"task","recoverySequence":seen})),
                ("control", json!({"runId":run,"action":"retry_publication","recoverySequence":seen})),
                ("save_graph", json!({"runId":run,"draftSequence":seen,"graph":graph,"config":config})),
                ("control", json!({"runId":run,"action":"stop","node":"task","executionId":writer})),
            ]
        } else {
            vec![("control", json!({"runId":run,"action":"stop","executionId":writer}))]
        };
        requests.extend([
            ("control", json!({"runId":run, "action":"resume_node","node":"unknown","recoverySequence":seen})),
            ("control", json!({"runId":run, "action":"resume_node","node":"task","recoverySequence":seen+100})),
            ("control", json!({"runId":run, "action":"resume","recoverySequence":seen+100})),
            ("control", json!({"runId":run, "action":"steer","node":"task","executionId":"retired",
                "requestId":Uuid::new_v4(),"instruction":"stale"})),
            ("control", json!({"runId":run, "action":"intervene","node":"task","branchSequence":seen+100,
                "requestId":Uuid::new_v4(),"instruction":"stale"})),
        ]);
        for (command, body) in requests {
            commands::lookup(command).unwrap().validate_request(&body, |_| Ok(())).unwrap();
            let result = api_service(&primary, command, &body)
                .and_then(|target| dispatch(&target, command, body.clone()));
            assert_eq!(result.unwrap_err().code, ErrorCode::Conflict, "{command} {body}");
            let replay = primary.runtime.lock().unwrap().store.load(&run).unwrap();
            assert_eq!(replay.event_cursor(), seen, "{command} {body}");
            assert_eq!(replay.executions[0].status, "running");
            assert!(!replay.paused && !replay.stop_requested);
        }
        let owner = service_for_run(&primary, &run, false).unwrap();
        assert_eq!(owner.runtime.lock().unwrap().state.event_cursor(), seen);
        let selected = load_run(run.clone(), &owner).unwrap();
        assert_eq!(selected.run_id, run);
        let runtime = owner.runtime.lock().unwrap();
        assert!(runtime.state.event_cursor() > seen);
        assert_eq!(runtime.state.executions[0].status, "failed");
        assert!(runtime.state.paused);
    }
}

#[test]
fn controls_never_route_or_dispatch_against_an_implicit_owner() {
    let temp = tempfile::tempdir().unwrap();
    let service = service(temp.path());
    let run = Uuid::new_v4().to_string();
    {
        let mut rt = service.runtime.lock().unwrap();
        rt.state.run_id = run.clone();
        rt.emit(EventKind::ConversationRenamed { title: "selected".into() }).unwrap();
        rt.store.select_run(Some(&run)).unwrap();
    }
    service.planning.store(true, Ordering::SeqCst);
    for action in ["stop", "stop_planner", "cancel", "intervene", "pause", "approve", "resume"] {
        let mut body = json!({"action":action, "node":"task", "instruction":"must not be sent"});
        for id in [None, Some(json!(null)), Some(json!("")), Some(json!(" ")), Some(json!([run]))] {
            if let Some(id) = id {
                body["runId"] = id;
            }
            assert_eq!(api_service(&service, "control", &body).err().unwrap().code, ErrorCode::InvalidRequest);
            assert_eq!(dispatch(&service, "control", body.clone()).unwrap_err().code, ErrorCode::InvalidRequest);
        }
    }
    for name in ["load_run", "launch_result", "open_workspace_file"] {
        assert_eq!(api_service(&service, name, &json!({})).err().unwrap().code, ErrorCode::InvalidRequest);
    }
    let rt = service.runtime.lock().unwrap();
    assert_eq!(rt.store.load(&run).unwrap().events.len(), 1);
    assert_eq!(rt.store.selected_run().unwrap().as_deref(), Some(run.as_str()));
}

#[test]
fn planner_controls_require_explicit_owner_and_canonical_request_id() {
    let temp = tempfile::tempdir().unwrap();
    let service = service(temp.path());
    let run = Uuid::new_v4().to_string();
    let plan = Uuid::new_v4().to_string();
    {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.state.run_id = run.clone();
        runtime.state.mode.compile_mut().planning_id = Some(plan.clone());
        runtime.state.mode.compile_mut().planning = Some(PlanningSummary {
            planning_id: plan.clone(),
            run_id: Some(run.clone()),
            status: Some("completed".into()),
            ..Default::default()
        });
    }
    for action in ["steer_planner", "interrupt_steer_planner"] {
        let valid = json!({
            "action":action, "runId":run, "planningId":plan, "instruction":"inspect",
            "requestId":"12345678-1234-4123-8123-123456789abc",
        });
        let error = |body| {
            api_service(&service, "control", &body)
                .and_then(|target| dispatch(&target, "control", body))
                .unwrap_err().code
        };
        assert_eq!(error(valid.clone()), ErrorCode::PlannerInactive);
        let mut malformed = valid.clone();
        malformed["images"] = json!([false]);
        assert_eq!(error(malformed), ErrorCode::InvalidRequest);
        for field in ["executionId", "node"] {
            let mut body = valid.clone();
            body[field] = json!("other");
            assert_eq!(error(body), ErrorCode::InvalidRequest, "{action} {field}");
        }
        for field in ["runId", "planningId", "requestId"] {
            let mut body = valid.clone();
            body.as_object_mut().unwrap().remove(field);
            assert_eq!(error(body.clone()), ErrorCode::InvalidRequest, "{action} {field}");
            for invalid in [json!(null), json!(42), json!(""), json!("  ")] {
                body[field] = invalid;
                assert_eq!(error(body.clone()), ErrorCode::InvalidRequest, "{action} {field}");
            }
        }
        for id in ["bad", "12345678123441238123123456789abc", "12345678-1234-4123-8123-123456789ABC"] {
            let mut body = valid.clone();
            body["requestId"] = json!(id);
            assert_eq!(error(body), ErrorCode::InvalidRequest, "{action} {id}");
        }
    }
    assert!(service.runtime.lock().unwrap().state.events.is_empty());
}

#[cfg(feature = "fixture")]
#[test]
fn even_the_sole_active_planner_cannot_supply_a_missing_stop_identity() {
    let (_temp, service, _, run, plan) = planner_steer_tests::setup();
    let control = |body| {
        let target = api_service(&service, "control", &body)?;
        dispatch(&target, "control", body)
    };
    for action in ["steer_planner", "interrupt_steer_planner"] {
        let error = control(json!({
            "action":action, "planningId":plan, "requestId":Uuid::new_v4(), "instruction":"inspect",
        })).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidRequest);
    }
    for body in [
        json!({"action":"stop_planner"}),
        json!({"action":"stop_planner","runId":run}),
        json!({"action":"stop"}),
        json!({"action":"cancel"}),
    ] {
        assert_eq!(control(body).unwrap_err().code, ErrorCode::InvalidRequest);
    }
    assert!(!service.runtime.lock().unwrap().state.stop_requested);
}

#[test]
fn cold_history_and_controls_never_borrow_the_selected_runs_cursor() {
    use service_responsiveness_tests::{primary, stored_run};
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    stored_run(&service, "cold");
    let original = history("cold".into(), &service).unwrap();
    let seen = original.event_cursor();
    stored_run(&service, "other");
    let other = history("other".into(), &service).unwrap().event_cursor();
    assert!(other > seen);
    service.runtime.lock().unwrap().store.select_run(Some("other")).unwrap();
    let query = |poll, body| run_queries::cold_snapshot(&service, poll, &body).unwrap().unwrap();
    let metadata = json!({"runId":"cold","detail":"metadata","withVersion":true});
    let first = query(false, metadata.clone());
    assert_eq!(first, query(true, metadata.clone()));
    let snapshot = &first["snapshot"];
    assert_eq!(snapshot["runId"], "cold");
    assert_eq!(snapshot["eventCursor"], seen);
    assert_eq!(snapshot["approvalSequence"], seen);
    assert_eq!(snapshot["turnOutcome"]["sequence"], seen);
    assert_eq!(*snapshot, dispatch(&service, "history", json!({"runId":"cold","detail":"metadata"})).unwrap());
    let full = query(false, json!({"runId":"cold"}));
    for key in ["eventCursor", "activityFacts", "capabilities", "turnOutcome"] {
        assert_eq!(full[key], snapshot[key]);
    }
    assert!(indexed(temp.path(), "cold").unwrap().is_none());
    let command = commands::lookup("control").unwrap();
    let decide = |version| {
        let body = json!({"action":"reject","runId":"cold","draftSequence":version,"detail":"metadata"});
        command.dispatch(&command.service(&service, &body)?, body)
    };
    assert_eq!(decide(other).unwrap_err().code, ErrorCode::Conflict);
    let mut rejected = decide(seen).unwrap();
    let owner = service_for_run(&service, "cold", false).unwrap();
    // A write receipt also carries the live cursor, not part of the snapshot base.
    let observation = rejected.as_object_mut().unwrap().remove("observation").unwrap();
    assert_eq!(observation["version"], owner.runtime.lock().unwrap().snapshot_version());
    assert_eq!(observation["activity"], json!(run_activity("cold")));
    let fresh = dispatch(&owner, "snapshot", json!({"runId":"cold","detail":"metadata"})).unwrap();
    assert_eq!(rejected, fresh);
    assert_eq!(fresh["capabilities"]["version"], fresh["eventCursor"]);
    assert_eq!(fresh["capabilities"]["approve"]["allowed"], false);
    assert_eq!(history("other".into(), &service).unwrap().event_cursor(), other);
    assert_eq!(service.runtime.lock().unwrap().store.selected_run().unwrap().as_deref(), Some("other"));
}

#[test]
fn browser_poll_command_cursor_is_only_for_exact_metadata_and_seeds_conditional_reads() {
    let temp = tempfile::tempdir().unwrap();
    let service = service(temp.path());
    let run = Uuid::new_v4().to_string();
    {
        let mut rt = service.runtime.lock().unwrap();
        rt.state.run_id = run.clone();
        rt.state.original_goal = "large graph".repeat(1000);
    }
    let capture = service.runtime.lock().unwrap().capture_snapshot();
    let reply = run_queries::captured_metadata(&capture).unwrap();
    let (_, projected) = capture.metadata().unwrap();
    let shared = service.runtime.lock().unwrap().browser_metadata().unwrap();
    assert!(Arc::ptr_eq(&shared, &projected), "the writer and poll must project once");
    let version = reply["observation"]["version"].as_str().unwrap();
    assert!(reply["observation"]["activity"].is_array());
    let unchanged = dispatch(&service, "snapshot_if_changed", json!({
        "runId":run, "detail":"metadata", "version":version, "delta":true,
    })).unwrap();
    assert!(unchanged["snapshot"].is_null() && unchanged["delta"].is_null());
    {
        let mut rt = service.runtime.lock().unwrap();
        rt.state.executions.push(poll_execution("e", "n", "running"));
        rt.touch();
    }
    // Same eventCursor, different live facts. The old reply cannot be redated.
    let late = run_queries::captured_metadata(&capture).unwrap();
    assert_eq!(late, reply);
    assert_ne!(service.runtime.lock().unwrap().snapshot_version(), version);
    let next = dispatch(&service, "snapshot_if_changed", json!({
        "runId":run, "detail":"metadata", "version":version, "delta":true,
    })).unwrap();
    assert_eq!(next["delta"]["baseVersion"], version);
    assert!(next["delta"]["set"].get("observation").is_none());
}

#[test]
fn browser_poll_uses_deltas_for_matching_versions_and_full_projection_after_a_missed_base() {
    let temp = tempfile::tempdir().unwrap();
    let service = service(temp.path());
    {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.state.run_id = Uuid::new_v4().to_string();
        runtime.state.original_goal = "large unchanged graph".repeat(1000);
    }
    let first = dispatch(
        &service,
        "snapshot_if_changed",
        json!({"detail":"metadata","delta":true}),
    )
    .unwrap();
    let navigation = dispatch(&service, "snapshot", json!({
        "runId":first["snapshot"]["runId"], "detail":"metadata", "withVersion":true,
    })).unwrap();
    assert_eq!(navigation, first);
    service.runtime.lock().unwrap().state.phase = "running".into();
    service.runtime.lock().unwrap().touch();
    let next = dispatch(
        &service,
        "snapshot_if_changed",
        json!({"detail":"metadata","delta":true,"version":first["version"]}),
    )
    .unwrap();
    assert!(next["snapshot"].is_null());
    assert_eq!(next["delta"]["set"]["phase"], "running");
    assert!(next["delta"]["set"]["graph"].is_null());
    assert_eq!(next["delta"]["baseVersion"], first["version"]);
    assert!(next.to_string().len() * 10 < first.to_string().len());
    service.runtime.lock().unwrap().touch();
    let missed = dispatch(
        &service,
        "snapshot_if_changed",
        json!({"detail":"metadata","delta":true,"version":first["version"]}),
    )
    .unwrap();
    assert!(missed["delta"].is_null());
    assert_eq!(missed["snapshot"]["phase"], "running");
    let unchanged = dispatch(
        &service,
        "snapshot_if_changed",
        json!({"detail":"metadata","delta":true,"version":missed["version"]}),
    )
    .unwrap();
    assert!(unchanged["snapshot"].is_null());
    assert!(unchanged["delta"].is_null());
    assert!(unchanged["busy"].is_null());
}

fn poll_execution(id: &str, node: &str, status: &str) -> Execution {
    serde_json::from_value(json!({
        "id":id, "node":node, "revision":1, "attempt":1, "sessionId":"s",
        "startedAt":1, "worktree":"", "before":"", "status":status
    })).unwrap()
}

fn poll_merger(target: crate::model::MergerTarget) -> Execution {
    let mut writer = poll_execution("merge", &target.display_name(), "running");
    writer.merger_target = Some(target);
    writer
}

fn apply_output_delta(expected: &mut serde_json::Value, patch: &serde_json::Value) {
    for update in patch["executionUpdates"].as_array().unwrap() {
        let key = if update["merger"] == true { "mergers" } else { "executions" };
        let row = &mut expected[key][update["index"].as_u64().unwrap() as usize];
        assert_eq!(row["id"], update["id"]);
        for field in ["pid", "metrics", "outputBytes"] {
            if let Some(value) = update.get(field) { row[field] = value.clone(); }
        }
    }
    for (key, value) in patch["set"].as_object().unwrap() {
        assert_eq!(key, "runMetrics");
        expected[key] = value.clone();
    }
}

#[test]
fn browser_poll_output_cursor_matches_full_metadata_and_expires_on_business_events() {
    let temp = tempfile::tempdir().unwrap();
    let service = service(temp.path());
    let id = Uuid::new_v4().to_string();
    {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.state.run_id = id.clone();
        runtime.state.original_goal = "large unchanged graph".repeat(1000);
        runtime.state.nodes.insert("task".into(), Default::default());
        runtime.emit(EventKind::Started {
            execution: poll_execution("exec", "task", "running"),
            message_sequences: None, fresh_restart: false,
        }).unwrap();
        runtime.emit(EventKind::MergerStarted {
            execution: poll_merger(crate::model::MergerTarget::Publication),
        }).unwrap();
    }
    let poll = |version: serde_json::Value| dispatch(&service, "snapshot_if_changed",
        json!({"runId":id, "detail":"metadata", "delta":true, "version":version})).unwrap();
    let first = poll(json!(null));
    // A slow reader can still hold the original full projection. Alternating
    // collections must preserve both patches, not just the latest one.
    let original = service.runtime.lock().unwrap().browser_metadata().unwrap();
    let mut expected = first["snapshot"].clone();
    let mut version = first["version"].clone();
    for (execution_id, text) in [("exec", "hello"), ("merge", "merge log"), ("exec", " world")] {
        service.runtime.lock().unwrap().emit(EventKind::Output {
            execution_id: execution_id.into(), text: text.into(),
        }).unwrap();
        let next = poll(version.clone());
        assert_eq!(next["delta"]["baseVersion"], version);
        assert_eq!(next["delta"]["events"], json!([]));
        assert_eq!(next["delta"]["afterSequence"], expected["events"][1]["sequence"]);
        apply_output_delta(&mut expected, &next["delta"]);
        let runtime = service.runtime.lock().unwrap();
        assert_eq!(expected, snapshot_metadata(&runtime.state).unwrap());
        version = next["version"].clone();
        let base = runtime.browser_delta_base(version.as_str().unwrap()).unwrap();
        assert!(Arc::ptr_eq(&base.metadata, &original));
        assert_eq!(*original, first["snapshot"]);
    }
    service.runtime.lock().unwrap().emit(EventKind::ConversationRenamed { title: "changed".into() }).unwrap();
    let next = poll(version.clone());
    assert!(next["snapshot"].is_null());
    assert_eq!(next["delta"]["set"]["title"], "changed");
    assert!(next.to_string().len() * 10 < first.to_string().len());
    let full = snapshot_metadata(&service.runtime.lock().unwrap().state).unwrap();
    let base = crate::snapshot_view::BrowserBase::new(Arc::new(expected));
    let exact = snapshot_delta::between(version.as_str().unwrap(), next["version"].as_str().unwrap(),
        &base, &full).unwrap();
    assert_eq!(next["delta"], json!(exact));
}

#[test]
fn browser_poll_sparse_output_coalesces_rows_and_keeps_general_base_exact() {
    let temp = tempfile::tempdir().unwrap();
    let service = service(temp.path());
    {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.state.run_id = Uuid::new_v4().to_string();
        runtime.state.nodes.insert("task".into(), Default::default());
        // Use the reducer so the execution positions and the turn index agree.
        runtime.emit_outputs((0..100).map(|i| {
            let mut execution = poll_execution(&format!("old-{i}"), "task", "completed");
            execution.session_id = format!("session-{i}");
            EventKind::Started { execution, message_sequences: None, fresh_restart: false }
        }).collect()).unwrap();
        runtime.emit(EventKind::Started {
            execution: poll_execution("live", "task", "running"),
            message_sequences: None, fresh_restart: false,
        }).unwrap();
        runtime.emit(EventKind::MergerStarted { execution: poll_merger(crate::model::MergerTarget::Publication) }).unwrap();
        // The first Pi progress commits NodeInputObserved. Establish the
        // sparse-output base after that business event, not before it.
        runtime.emit(EventKind::Output {
            execution_id: "live".into(),
            text: "{\"type\":\"message_start\",\"message\":{\"role\":\"assistant\"}}\n".into(),
        }).unwrap();
        assert!(!runtime.state.indexes.node_turns.awaiting_progress("live"));
    }
    let poll = |version: &serde_json::Value| dispatch(&service, "snapshot_if_changed",
        json!({"detail":"metadata", "delta":true, "version":version})).unwrap();
    let first = poll(&json!(null));
    let emit = |id: &str, text: &str| service.runtime.lock().unwrap().emit(EventKind::Output {
        execution_id: id.into(), text: text.into(),
    }).unwrap();
    emit("live", "{\"type\":\"tool_execution_start\",\"toolName\":\"read\",\"toolCallId\":\"call\"}\n");
    emit("merge", "merge text");
    emit("live", "second");
    let sparse = poll(&first["version"]);
    let patches = sparse["delta"]["executionUpdates"].as_array().unwrap();
    assert_eq!(patches.len(), 2);
    assert_eq!(patches[0]["index"], 100);
    assert_eq!(patches[0]["id"], "live");
    assert_eq!(patches[0]["metrics"]["tools"], 1);
    assert_eq!(patches[1]["merger"], true);
    assert_eq!(patches[1]["outputBytes"], 10);
    assert!(sparse["delta"]["set"]["executions"].is_null());
    assert!(sparse.to_string().len() * 5 < first.to_string().len());
    let mut expected = first["snapshot"].clone();
    apply_output_delta(&mut expected, &sparse["delta"]);
    assert_eq!(expected, snapshot_metadata(&service.runtime.lock().unwrap().state).unwrap());
    emit("merge", "!");
    let second = poll(&sparse["version"]);
    assert_eq!(second["delta"]["executionUpdates"][0]["outputBytes"], 11);
    assert!(second["delta"]["set"].get("mergers").is_none());
    service.runtime.lock().unwrap().emit(EventKind::ConversationRenamed { title: "changed".into() }).unwrap();
    let general = poll(&second["version"]);
    assert_eq!(general["delta"]["set"]["title"], "changed");
    assert!(general["delta"]["set"].get("executions").is_none());
    assert!(general["delta"]["set"].get("mergers").is_none());
}

#[test]
fn hidden_receipt_advances_decisions_not_the_visible_output_prefix() {
    let temp = tempfile::tempdir().unwrap();
    let service = service(temp.path());
    let run = Uuid::new_v4().to_string();
    {
        let mut rt = service.runtime.lock().unwrap();
        rt.state.run_id = run.clone();
        rt.state.nodes.insert("task".into(), Default::default());
        rt.emit(EventKind::Started {
            execution: poll_execution("old", "task", "failed"),
            message_sequences: None, fresh_restart: false,
        }).unwrap();
        rt.emit(EventKind::Started {
            execution: poll_execution("live", "task", "running"),
            message_sequences: None, fresh_restart: false,
        }).unwrap();
    }
    let poll = |base: &serde_json::Value| dispatch(&service, "snapshot_if_changed",
        json!({"runId":run,"detail":"metadata","delta":true,"version":base})).unwrap();
    let first = poll(&json!(null));
    let visible = &first["snapshot"]["eventCursor"];
    let cursor = {
        let mut rt = service.runtime.lock().unwrap();
        // No matching submission: retained for replay, omitted from the UI.
        rt.emit(EventKind::NodeSteerStatus {
            execution_id: "live".into(), request_id: Uuid::new_v4().to_string(),
            status: DeliveryStatus::Accepted, error: None,
        }).unwrap();
        rt.state.event_cursor()
    };
    assert!(cursor > visible.as_i64().unwrap());
    let hidden = poll(&first["version"]);
    let patch = &hidden["delta"];
    assert_eq!(patch["afterSequence"], *visible);
    assert_eq!(patch["events"], json!([]));
    assert_eq!(patch["set"]["eventCursor"], cursor);
    assert_eq!(patch["set"]["capabilities"]["version"], cursor);
    let mut version = hidden["version"].clone();
    for _ in 0..2 {
        service.runtime.lock().unwrap().emit(EventKind::Output {
            execution_id: "live".into(), text: "log".into(),
        }).unwrap();
        let result = poll(&version);
        let delta = &result["delta"];
        assert_eq!(delta["afterSequence"], *visible);
        assert!(delta["set"].get("capabilities").is_none());
        assert!(delta["set"].get("eventCursor").is_none());
        assert_eq!(delta["executionUpdates"][0]["id"], "live");
        assert!(delta["set"].get("executions").is_none());
        version = result["version"].clone();
    }
    let full = dispatch(&service, "snapshot", json!({"runId":run})).unwrap();
    assert_eq!(full["eventCursor"], cursor);
    assert_eq!(full["capabilities"], patch["set"]["capabilities"]);
    assert_eq!(full["activityFacts"], first["snapshot"]["activityFacts"]);
    assert_eq!(full["turnOutcome"], first["snapshot"]["turnOutcome"]);
    assert_eq!(full["executions"][0]["failureKind"], "unknown");
}

#[test]
fn browser_delta_and_every_sqlite_checkpoint_reconstruct_the_same_turn() {
    check_delivery_delta(false);
    check_delivery_delta(true);
}

fn check_delivery_delta(review: bool) {
    use crate::model::EventKind as E;
    let root = tempfile::tempdir().unwrap();
    let service = service(root.path());
    let run = Uuid::new_v4().to_string();
    let poll = |base: &serde_json::Value| dispatch(&service, "snapshot_if_changed",
        json!({"runId":run,"detail":"metadata","delta":true,"version":base})).unwrap();
    {
        let mut rt = service.runtime.lock().unwrap();
        rt.state.run_id = run.clone();
        rt.emit(E::Created {
            graph: serde_json::from_value(json!({"nodes":[{"id":"task","task":"work"}],"edges":[]})).unwrap(),
            config: serde_json::from_value(json!({
                "repository":root.path(),"model":"test/model","autoApprove":false,"postTaskReview":review
            })).unwrap(),
            goal: "deliver".into(), planning_id: None, planning: None,
        }).unwrap();
    }
    let first = poll(&json!(null));
    let mut applied = first["snapshot"].clone();
    let mut version = first["version"].clone();
    let mut log = String::new();
    let mut step = |event: E| {
        let output = matches!(event, E::Output { .. });
        let hidden = matches!(event, E::NodeSteerStatus { .. });
        service.runtime.lock().unwrap().emit(event).unwrap();
        let reply = poll(&version);
        let patch = &reply["delta"];
        assert!(reply["snapshot"].is_null());
        assert_eq!(patch["baseVersion"], version);
        assert_eq!(patch["version"], reply["version"]);
        version = reply["version"].clone();
        assert_eq!(patch["afterSequence"], applied["events"].as_array().unwrap().last().unwrap()["sequence"]);
        assert_eq!(patch["events"].as_array().unwrap().is_empty(), output || hidden);
        assert_eq!(patch["set"]["eventCursor"].is_number(), !output);
        assert_eq!(patch["executionUpdates"].is_array(), output);
        for key in patch["removed"].as_array().unwrap() {
            applied.as_object_mut().unwrap().remove(key.as_str().unwrap()).unwrap();
        }
        for (key, value) in patch["set"].as_object().unwrap() {
            applied[key] = value.clone();
        }
        for update in patch["executionUpdates"].as_array().into_iter().flatten() {
            let row = &mut applied["executions"][update["index"].as_u64().unwrap() as usize];
            assert_eq!(row["id"], update["id"]);
            for key in ["outputBytes", "metrics", "pid"] {
                if let Some(value) = update.get(key) { row[key] = value.clone(); }
            }
        }
        applied["events"].as_array_mut().unwrap().extend(patch["events"].as_array().unwrap().iter().cloned());
        assert_eq!(applied, snapshot_metadata(&service.runtime.lock().unwrap().state).unwrap());
    };
    step(E::Routed { plan_type: "graph".into(), images: None });
    step(E::Approved { base: String::new() });
    step(E::Started {
        execution: poll_execution("live", "task", "running"), message_sequences: None, fresh_restart: false,
    });
    for (index, text) in ["first\n", "中\n", "last\n"].into_iter().enumerate() {
        if index == 1 {
            step(E::NodeSteerStatus {
                execution_id:"live".into(), request_id:Uuid::new_v4().to_string(),
                status:DeliveryStatus::Accepted, error:None,
            });
        }
        log.push_str(text);
        step(E::Output { execution_id:"live".into(), text:text.into() });
    }
    step(E::Finished {
        execution_id:"live".into(), head:String::new(), output:String::new(),
        output_bytes:log.len(), metrics:None,
    });
    step(E::Settled);
    step(E::ConversationRenamed { title:"after settlement".into() });
    if review {
        let mut planning = PlanningSummary {
            planning_id: "audit".into(),
            run_id: Some(run.clone()),
            plan_type: Some("graph".into()),
            status: Some("running".into()),
            review: Some(crate::model::ReviewDelivery { execution_id: "live".into() }),
            ..Default::default()
        };
        step(E::SharedWorkspaceReviewRequested { execution_id: "live".into() });
        step(E::PlannerReviewStarted { planning: planning.clone() });
        planning.fail("private diagnostics");
        step(E::PlannerReviewFinished { planning, approval_required: false });
        assert_eq!(applied["canContinuePlanner"], false);
    }
    assert_eq!(applied["turnOutcome"]["status"], "completed");
    assert_eq!(applied["turnOutcome"]["notification"]["source"]["executionId"], "live");
    let rt = service.runtime.lock().unwrap();
    rt.store.check_replay_cuts(&rt.state, |i, replay| {
        assert_eq!(snapshot_metadata(replay).unwrap(), applied, "checkpoint {i}");
    });
    let reader = history_reader(root.path()).unwrap();
    assert_eq!(reader.execution_log_page(&run, "live", 0, 4096).unwrap().content, log);
    assert_eq!(snapshot_metadata(&reader.load(&run).unwrap()).unwrap(), applied);
}

#[test]
fn browser_poll_late_output_recomputes_run_and_node_recovery_hints() {
    let temp = tempfile::tempdir().unwrap();
    let service = service(temp.path());
    {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.state.run_id = Uuid::new_v4().to_string();
        runtime.state.entry = crate::model::RunEntry::Compile { approved: true };
        runtime.state.phase = "needs_attention".into();
        runtime.state.mode.compile_mut().graph.nodes.push(Node { isolated_workspace: None, id: "task".into(), task: "test".into() });
        runtime.state.nodes.insert("task".into(), NodeState {
            status: "failed".into(),
            ..Default::default()
        });
        runtime.state.executions.push(poll_execution("exec", "task", "failed"));
        runtime.state.mode.compile_mut().mergers.push(poll_merger(crate::model::MergerTarget::Node("task".into())));
        runtime.emit(EventKind::MergerFailed {
            execution_id: "merge".into(),
            error: "conflict".into(),
            output_bytes: 0,
            metrics: None,
        }).unwrap();
    }
    let poll = |version: &serde_json::Value| dispatch(&service, "snapshot_if_changed",
        json!({"detail":"metadata", "delta":true, "version":version})).unwrap();
    let first = poll(&json!(null));
    let mut merged = first["snapshot"].clone();
    assert_eq!(merged["canResume"], true);
    assert_eq!(merged["nodes"]["task"]["canResume"], true);
    service.runtime.lock().unwrap().emit(EventKind::Output {
        execution_id: "exec".into(), text: "late".into(),
    }).unwrap();
    let next = poll(&first["version"]);
    assert_eq!(next["delta"]["baseVersion"], first["version"]);
    for (key, value) in next["delta"]["set"].as_object().unwrap() {
        merged[key] = value.clone();
    }
    assert_eq!(merged["canResume"], false);
    assert_eq!(merged["nodes"]["task"]["canResume"], false);
    assert_eq!(merged, snapshot_metadata(&service.runtime.lock().unwrap().state).unwrap());
}

#[test]
fn planner_frames_send_either_parsed_data_or_raw_diagnostics() {
    let parsed = serde_json::to_value(crate::api_contract::PlannerOutputFrame::from_line(
        r#"{"type":"message_update","delta":"中文🚀"}"#,
    ))
    .unwrap();
    assert!(parsed.get("raw").is_none());
    assert_eq!(parsed["event"]["delta"], "中文🚀");
    let raw = serde_json::to_value(crate::api_contract::PlannerOutputFrame::from_line(
        "diagnostic text",
    ))
    .unwrap();
    assert_eq!(raw, json!({"raw":"diagnostic text"}));
}

#[test]
fn http_receipts_prevent_repeated_writes_before_service_creation_and_expose_machine_errors() {
    use std::{
        io::{Read, Write},
        net::TcpStream,
        time::{Duration, SystemTime, UNIX_EPOCH},
    };
    let temp = tempfile::tempdir().unwrap();
    let service = service(temp.path());
    let run = Uuid::new_v4().to_string();
    service.runtime.lock().unwrap().state.run_id = run.clone();
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let address = server.server_addr().to_ip().unwrap();
    let worker_service = service.clone();
    let root = temp.path().to_path_buf();
    let worker = thread::spawn(move || {
        for _ in 0..14 {
            handle_http_request(
                server.recv().unwrap(),
                &worker_service,
                &root,
                address.port(),
            );
        }
    });
    let post = |command: &str, body: serde_json::Value, token: Option<&str>| {
        let mut socket = TcpStream::connect(address).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let body = body.to_string();
        let token = token.map(|token| format!("X-Pi-N-Operation: {token}\r\n")).unwrap_or_default();
        let media = browser_api_media_type();
        let id = Uuid::new_v4();
        write!(socket,"POST /api/{command} HTTP/1.1\r\nHost: {address}\r\nContent-Type: {media}\r\nX-Pi-N-Request-Id: {id}\r\n{token}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
        let mut response = String::new();
        socket.read_to_string(&mut response).unwrap();
        let (headers, body) = response.split_once("\r\n\r\n").unwrap();
        (
            headers.to_owned(),
            serde_json::from_str::<serde_json::Value>(body).unwrap(),
        )
    };
    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis();
    let receipts = receipt_owner(&service).unwrap();
    let token = format!("{}:{time}:{}", receipts.epoch(), Uuid::new_v4());
    let body = json!({"runId":run,"title":"First title","detail":"metadata"});
    let (headers, first) = post("composer_rename", body.clone(), Some(&token));
    assert!(headers.starts_with("HTTP/1.1 200"), "{first}");
    assert!(headers.contains(&format!("X-Pi-N-Instance: {}", receipts.epoch())));
    let count = service.runtime.lock().unwrap().state.events.len();
    let (headers, second) = post("composer_rename", body, Some(&token));
    assert!(headers.contains("X-Pi-N-Replayed: 1"));
    assert_eq!(second, first);
    assert_eq!(service.runtime.lock().unwrap().state.events.len(), count);
    let (headers, conflict) = post(
        "composer_rename",
        json!({"runId":run,"title":"Different title"}),
        Some(&token),
    );
    assert!(headers.starts_with("HTTP/1.1 409 Conflict"));
    assert_eq!(conflict["errorInfo"]["code"], "IDEMPOTENCY_CONFLICT");
    let (_, receipt) = post("operation_status", json!({"operationId":token}), None);
    assert_eq!(receipt["result"]["state"], "completed");
    // A malformed target must never turn a revision into a fresh conversation.
    let (headers, invalid) = post("plan_goal_stream", json!({
        "goal":"revise", "config":{"repository":".", "model":"fake/model"},
        "mode":"graph", "revisionRunId":[run]
    }), Some(&format!("{}:{time}:{}", receipts.epoch(), Uuid::new_v4())));
    assert!(headers.starts_with("HTTP/1.1 400"), "{invalid}");
    assert_eq!(invalid["errorInfo"]["code"], "INVALID_REQUEST");
    assert!(invalid["errorInfo"]["message"].as_str().unwrap().contains("revisionRunId"));
    let (headers, missing) = post("snapshot", json!({"runId":Uuid::new_v4()}), None);
    assert!(headers.starts_with("HTTP/1.1 404 Not Found"));
    assert_eq!(missing["errorInfo"]["code"], "RUN_NOT_FOUND");
    let withdrawal_id = Uuid::new_v4().to_string();
    let large_message = "recovered draft ".repeat(80_000);
    {
        let mut runtime = service.runtime.lock().unwrap();
        let intent = runtime.store.reserve_withdrawal(
            &run, &withdrawal_id, None, "plan", None, runtime.state.event_cursor(),
        ).unwrap();
        let draft = RecalledMessage { text: large_message.clone(), images: None };
        let (_, seal) = runtime.store.confirm_withdrawal(
            intent, &runtime.state, vec![crate::model::RemovedInput::Anonymous(draft.clone())],
        ).unwrap();
        runtime.emit_withdrawal(vec![EventKind::QueueWithdrawalRecorded {
            request_id: withdrawal_id.clone(),
            node: None,
            scope: crate::model::WithdrawalScope::Withdraw { owner_id: "plan".into(), queued_message_id: None },
            messages: vec![draft],
        }], &seal).unwrap();
    }
    let count = service.runtime.lock().unwrap().state.events.len();
    let withdrawal = json!({
        "runId":run,"planningId":"plan","operation":"withdraw","requestId":withdrawal_id,"detail":"metadata"
    });
    let (headers, invalid) = post("composer_command", withdrawal.clone(), Some("expired-backend-token"));
    assert!(headers.starts_with("HTTP/1.1 400"), "{invalid}");
    assert_eq!(service.runtime.lock().unwrap().state.events.len(), count);
    for _ in 0..2 {
        let (headers, reply) = post("composer_command", withdrawal.clone(), None);
        assert!(
            headers.starts_with("HTTP/1.1 200"),
            "{}",
            &reply.to_string()[..200]
        );
        assert_eq!(reply["result"]["messages"][0]["text"], large_message);
        assert_eq!(service.runtime.lock().unwrap().state.events.len(), count);
    }
    // Cold routing during a workspace clear fails BEFORE dispatch. An explicit
    // retry with the same fingerprint may proceed exactly once after release.
    let cold = Uuid::new_v4().to_string();
    let mut stored = Snapshot { run_id: cold.clone(), ..Default::default() };
    service.runtime.lock().unwrap().store.append(&mut stored, EventKind::ConversationRenamed { title: "before".into() }).unwrap();
    let token = format!("{}:{time}:{}", receipts.epoch(), Uuid::new_v4());
    let gate = construction_gate(&service).unwrap();
    let clear = gate.write().unwrap();
    let rename = json!({"runId":cold,"title":"after"});
    let (headers, busy) = post("composer_rename", rename.clone(), Some(&token));
    assert!(headers.starts_with("HTTP/1.1 503"));
    assert_eq!(busy["errorInfo"]["code"], "RUN_LOOKUP_BUSY");
    drop(clear);
    let (_, status) = post("operation_status", json!({"operationId":token}), None);
    assert_eq!(status["result"]["state"], "not_dispatched");
    let (_, conflict) = post("composer_rename", json!({"runId":cold,"title":"different"}), Some(&token));
    assert_eq!(conflict["errorInfo"]["code"], "IDEMPOTENCY_CONFLICT");
    let (headers, done) = post("composer_rename", rename.clone(), Some(&token));
    assert!(headers.starts_with("HTTP/1.1 200"));
    assert!(!headers.contains("X-Pi-N-Replayed: 1"));
    let (headers, replay) = post("composer_rename", rename, Some(&token));
    assert!(headers.contains("X-Pi-N-Replayed: 1"));
    assert_eq!(replay, done);
    assert_eq!(done["result"]["capabilities"]["runId"], cold);
    assert_eq!(done["result"]["capabilities"]["version"], done["result"]["eventCursor"]);
    worker.join().unwrap();
    invalidate_service_cache(temp.path(), None);
}

#[test]
fn ambient_hook_artifacts_list_only_the_writers_registered_files() {
    let data = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let service = service(data.path());
    let draft = ambient_hooks::draft(&json!({"repository":project.path()}), &service).unwrap();
    let manifest = PathBuf::from(draft["definitionPath"].as_str().unwrap());
    let dir = manifest.parent().unwrap();
    let id = dir.file_name().unwrap().to_str().unwrap();
    let list = |repo: &std::path::Path| {
        ambient_hooks::artifacts::list(
            &json!({"repository":repo, "hookIds":[id, "../other", Uuid::new_v4().to_string()]}),
            &service,
        )
        .unwrap()
    };
    assert_eq!(list(project.path())[0]["files"], json!([]));
    let nested = dir.join("scripts").join("lib");
    fs::create_dir(&nested).unwrap();
    let helper = nested.join("检查 CI.py");
    let listener = dir.join("scripts").join("watch.cjs");
    for file in [
        &helper,
        &listener,
        &dir.join("localData/state"),
        &dir.join("connection.json"),
        &dir.join("hook-status.json"),
        &other.path().join("private.py"),
    ] {
        fs::write(file, "private").unwrap();
    }
    let link = nested.join("outside");
    crate::path_safety::directory_link(other.path(), &link);
    assert_eq!(list(project.path())[0]["files"], json!([helper, listener]));
    fs::write(&manifest, "{}").unwrap();
    assert_eq!(
        list(project.path()),
        json!([{"directory":dir, "files":[manifest, helper, listener], "truncated":false,
            "checkCommand":draft["checkCommand"],
            "id":id, "status":"pending", "name":null, "error":null, "activity":[],
            "listenerRuntime":[]}])
    );
    assert_eq!(list(other.path()), json!([]));
    crate::path_safety::remove_directory_link(&link);
}

#[test]
fn ambient_hook_project_list_scopes_registrations_and_redacts_details() {
    let data = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let service = service(data.path());
    let draft = |repo: &std::path::Path| {
        let draft = ambient_hooks::draft(&json!({"repository":repo}), &service).unwrap();
        PathBuf::from(draft["definitionPath"].as_str().unwrap())
    };
    let list = || ambient_hooks::artifacts::project_list(
        &json!({"repository":project.path()}), &service,
    ).unwrap();
    assert_eq!(list(), json!([]));
    let path = draft(project.path());
    let id = path.parent().unwrap().file_name().unwrap().to_str().unwrap();
    draft(project.path()); // No definition yet.
    fs::write(draft(other.path()), "{}").unwrap();
    assert_eq!(list(), json!([]));
    fs::write(&path, "{}").unwrap();
    assert_eq!(list()[0]["status"], "pending");
    let db = rusqlite::Connection::open(data.path().join("ambient-hooks.sqlite")).unwrap();
    db.execute("INSERT INTO hook_state(id,name,status) VALUES(?1,'CI','invalid')", [id]).unwrap();
    db.execute("INSERT INTO deliveries(hook,event,body,run_id,status,received_at)
        VALUES(?1,'event','{\"type\":\"build\",\"payload\":{\"private\":true}}','private-run','completed',10)", [id]).unwrap();
    assert_eq!(list(), json!([{
        "id":id, "name":"CI", "status":"invalid", "authorRunId":null, "error":null,
        "listenerRuntime":[], "activity":[{"event":"build","at":10,"status":"completed","runId":null}]
    }]));
    ambient_hooks::artifacts::set_paused(
        &json!({"repository":project.path(), "hookId":id, "paused":true}), &service,
    ).unwrap();
    assert_eq!(list()[0]["status"], "paused");
}

#[test]
fn ambient_hook_delete_removes_only_its_owned_directory_and_keeps_later_drafts() {
    let data = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let service = service(data.path());
    let repo = project.path();
    let sidebar = || ambient_hooks::runs(
        &json!({"repository":repo}), &service,
    ).unwrap();
    let draft = || {
        let draft = ambient_hooks::draft(&json!({"repository":repo}), &service).unwrap();
        PathBuf::from(draft["definitionPath"].as_str().unwrap())
    };
    let path = draft();
    let dir = path.parent().unwrap();
    let id = dir.file_name().unwrap().to_str().unwrap();
    let script = dir.join("scripts/watch.py");
    fs::write(&script, "pass").unwrap();
    fs::write(dir.join("localData/state"), "private").unwrap();
    fs::create_dir_all(dir.join("outputs/nested")).unwrap();
    fs::write(dir.join("outputs/nested/result.txt"), "ok").unwrap();
    let external = other.path().join("keep.py");
    fs::write(&external, "keep").unwrap();
    crate::path_safety::directory_link(other.path(), &dir.join("scripts/external"));
    assert_eq!(sidebar(), json!({"runs":[], "hasHooks":false}));
    let stop = Arc::new(AtomicBool::new(false));
    ambient_hooks::watch(&service, data.path(), 1234, stop.clone()).unwrap();
    let manifest = json!({"name":"Watch CI","on":"build","prompt":"Check the build"}).to_string();
    let activate = |path: &std::path::Path| {
        fs::write(path, &manifest).unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while ambient_hooks::artifacts::project_list(&json!({"repository":repo}), &service)
            .unwrap()[0]["status"] != "active" {
            assert!(std::time::Instant::now() < deadline);
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
    };
    activate(&path);
    let delete = |repository: &std::path::Path| ambient_hooks::artifacts::delete(
        &json!({"repository":repository,"hookId":id}), &service,
    );
    assert!(delete(other.path()).is_err());
    assert_eq!(fs::read_to_string(&script).unwrap(), "pass");
    assert_eq!(sidebar(), json!({"runs":[], "hasHooks":true}));
    let db = rusqlite::Connection::open(data.path().join("ambient-hooks.sqlite")).unwrap();
    db.execute("INSERT INTO deliveries(hook,event,body,run_id,status,received_at) VALUES(?1,'busy','{}','',?2,unixepoch())",
        rusqlite::params![id, api_transport::instance()]).unwrap();
    assert_eq!(delete(repo).unwrap(), json!({"deleted":false, "busy":true}));
    assert!(path.is_file());
    assert!(db.query_row("SELECT active_definition IS NOT NULL FROM file_hooks WHERE id=?1",
        [id], |row| row.get::<_,bool>(0)).unwrap());
    db.execute("UPDATE deliveries SET status='completed' WHERE hook=?1", [id]).unwrap();
    assert_eq!(delete(repo).unwrap(), json!({"deleted":true}));
    assert!(!dir.exists());
    assert_eq!(fs::read_to_string(&external).unwrap(), "keep");
    assert_eq!(sidebar(), json!({"runs":[], "hasHooks":false}));
    assert!(ambient_hooks::artifacts::set_paused(
        &json!({"repository":repo,"hookId":id,"paused":false}), &service,
    ).is_err());
    assert_eq!(ambient_hooks::artifacts::list(
        &json!({"repository":repo,"hookIds":[id]}), &service,
    ).unwrap(), json!([]));
    // Recreating a directory at the old path must not bring its registration
    // back, and delayed watcher cleanup must not remove the replacement.
    fs::create_dir(dir).unwrap();
    fs::write(&path, &manifest).unwrap();
    activate(&draft());
    let list = ambient_hooks::artifacts::project_list(&json!({"repository":repo}), &service).unwrap();
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_ne!(list[0]["id"], id);
    assert_eq!(list[0]["status"], "active");
    assert_eq!(fs::read_to_string(&path).unwrap(), manifest);
    assert!(!dir.join("connection.json").exists());
    assert!(!db.query_row("SELECT active_definition IS NOT NULL FROM file_hooks WHERE id=?1",
        [id], |row| row.get::<_,bool>(0)).unwrap());
    stop.store(true, Ordering::Release);
}

#[test]
fn ambient_hook_delete_refuses_redirected_roots_and_can_retry_a_paused_hook() {
    let data = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let service = service(data.path());
    let repo = project.path();
    let draft = ambient_hooks::draft(&json!({"repository":repo}), &service).unwrap();
    let path = PathBuf::from(draft["definitionPath"].as_str().unwrap());
    let dir = path.parent().unwrap();
    let id = dir.file_name().unwrap().to_str().unwrap();
    let body = json!({"repository":repo, "hookId":id, "paused":true});
    fs::write(&path, "{}").unwrap();
    ambient_hooks::artifacts::set_paused(&body, &service).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "{}");
    let saved = dir.with_file_name("saved");
    fs::rename(dir, &saved).unwrap();
    fs::write(repo.join("keep"), "untouched").unwrap();
    crate::path_safety::directory_link(repo, dir);
    assert!(ambient_hooks::artifacts::delete(&body, &service).is_err());
    assert_eq!(fs::read_to_string(repo.join("keep")).unwrap(), "untouched");
    crate::path_safety::remove_directory_link(dir);
    fs::rename(&saved, dir).unwrap();
    assert_eq!(ambient_hooks::artifacts::delete(&body, &service).unwrap(), json!({"deleted":true}));
    assert!(!dir.exists());
}

#[test]
fn ambient_hook_artifacts_track_activation_pause_and_scoped_receipts() {
    let data = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let service = service(data.path());
    let draft = ambient_hooks::draft(&json!({"repository":project.path()}), &service).unwrap();
    let path = PathBuf::from(draft["definitionPath"].as_str().unwrap());
    let id = path.parent().unwrap().file_name().unwrap().to_str().unwrap();
    let read = || ambient_hooks::artifacts::list(
        &json!({"repository":project.path(),"hookIds":[id]}), &service,
    ).unwrap()[0].clone();
    let pause = |repo: &std::path::Path, paused: bool| ambient_hooks::artifacts::set_paused(
        &json!({"repository":repo,"hookId":id,"paused":paused}), &service,
    );
    // Pausing and resuming must work even before the watcher has written a hook_state row.
    assert!(pause(other.path(), true).is_err());
    pause(project.path(), true).unwrap();
    assert_eq!(read()["status"], "paused");
    pause(project.path(), false).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    ambient_hooks::watch(&service, data.path(), 1234, stop.clone()).unwrap();
    let wait = |status: &str| {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let card = read();
            if card["status"] == status { return card; }
            assert!(std::time::Instant::now() < deadline, "expected {status}: {card}");
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
    };
    let manifest = json!({"name":"CI", "on":"build", "prompt":"Review changes"}).to_string();
    fs::write(&path, &manifest).unwrap();
    assert_eq!(wait("active")["name"], "CI");
    let db = rusqlite::Connection::open(data.path().join("ambient-hooks.sqlite")).unwrap();
    assert!(db.execute("INSERT INTO deliveries(hook,event,body,run_id,status)
        VALUES(?1,'undated','{}','','completed')", [id]).is_err());
    for n in 0..8 {
        db.execute("INSERT INTO deliveries(hook,event,body,run_id,status,error,received_at)
            VALUES(?1,?2,?3,'private-run',?4,'private-error',?2)", rusqlite::params![id, n,
            json!({"type":"build", "payload":{"private":true}}).to_string(),
            if n == 7 { api_transport::instance() } else { "completed" }]).unwrap();
    }
    let card = read();
    assert_eq!(card["activity"].as_array().unwrap().len(), 6);
    assert_eq!(card["activity"][0], json!({"event":"build","at":7,"status":"accepted","runId":null}));
    assert!(!card["activity"].to_string().contains("private"));
    db.execute("UPDATE deliveries SET status='failed', error='Script failed: PRIVATE_DETAIL'
        WHERE hook=?1 AND received_at=7", [id]).unwrap();
    let failed = read();
    assert_eq!(failed["activity"][0]["error"], "Script failed");
    assert!(!failed.to_string().contains("PRIVATE_DETAIL"));
    assert!(pause(other.path(), true).is_err());
    pause(project.path(), true).unwrap();
    wait("paused");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while db.query_row("SELECT active_definition IS NOT NULL FROM file_hooks WHERE id=?1", [id], |r| r.get::<_,bool>(0)).unwrap() {
        assert!(std::time::Instant::now() < deadline);
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    assert_eq!(fs::read_to_string(&path).unwrap(), manifest);
    fs::write(&path, "{}").unwrap();
    assert_eq!(read()["status"], "paused");
    pause(project.path(), false).unwrap();
    assert!(wait("invalid")["error"].is_string());
    fs::write(&path, manifest).unwrap();
    wait("active");
    stop.store(true, Ordering::Release);
}

#[test]
fn ambient_hook_sidebar_includes_writers_without_granting_delivery_access() {
    let data = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let service = service(data.path());
    let repo = project.path();
    let list = |path: &std::path::Path| {
        ambient_hooks::runs(&json!({"repository":path}), &service).unwrap()["runs"].clone()
    };
    let store = crate::store::Store::open(&data.path().join("events.sqlite")).unwrap();
    let create = |id: &str, path: &std::path::Path, goal: &str| {
        let mut state = Snapshot { run_id: id.into(), ..Default::default() };
        store.append(&mut state, EventKind::DirectOpened {
            goal: goal.into(), images: None, literal_slash: false,
            origin: crate::model::DirectOrigin::Standalone,
            config: serde_json::from_value(json!({"repository":path,"model":"test/model"})).unwrap(),
        }).unwrap();
        state
    };
    let mut existing = create("earlier-direct", repo, "Investigate an issue");
    let draft = ambient_hooks::draft(&json!({"repository":repo}), &service).unwrap();
    let path = draft["definitionPath"].as_str().unwrap();
    let guide = format!("hook.json：{path}\nState: PI_N_LOCAL_DATA");
    create("ordinary", repo, &format!("Please explain {path}"));
    create("foreign", other.path(), &guide);
    assert_eq!(list(repo), json!([]));
    // The writer can be a new Direct or an instruction in an existing one.
    // A program-only definition has no static or dynamic delivery target.
    let prompt = format!("Ambient Hook · update a log\n\n---\n\n{guide}");
    create("new-direct", repo, &prompt);
    for _ in 0..2 {
        store.append(&mut existing, EventKind::NodeMessaged {
            identity: None,
            node:"task".into(), instruction: prompt.clone(),
            images: None, queued: true, request_id: None, literal_slash: false,
        }).unwrap();
    }
    assert_eq!(list(repo), json!([{"runId":"earlier-direct","name":"Ambient Hook"},
                                  {"runId":"new-direct","name":"Ambient Hook"}]));
    assert_eq!(list(other.path()), json!([]));
    let db = rusqlite::Connection::open(data.path().join("ambient-hooks.sqlite")).unwrap();
    assert_eq!(db.query_row("SELECT count(*) FROM hook_runs", [], |r| r.get::<_,i64>(0)).unwrap(),0);
    db.execute("INSERT INTO hook_runs(project,run_id,name) VALUES (?1,'new-direct','CI')",
        [crate::path_identity::path_key(repo)]).unwrap();
    let sidebar = || ambient_hooks::runs(
        &json!({"repository":repo}), &service,
    ).unwrap()["runs"].clone();
    // Binding alone doesn't move the author. Once woken it has one dated card.
    assert_eq!(sidebar(), json!([{"runId":"earlier-direct","name":"Ambient Hook"},
                                 {"runId":"new-direct","name":"Ambient Hook"}]));
    db.execute("UPDATE hook_runs SET last_wake_at=12345 WHERE run_id='new-direct'", []).unwrap();
    assert_eq!(sidebar(), json!([{"runId":"earlier-direct","name":"Ambient Hook"},
                                 {"runId":"new-direct","name":"CI","lastWakeAt":12345}]));
    store.delete_run("earlier-direct").unwrap();
    assert_eq!(list(repo),json!([{"runId":"new-direct","name":"CI","lastWakeAt":12345}]));
    fs::write(path, "{}").unwrap();
    let hooks = ambient_hooks::artifacts::project_list(&json!({"repository":repo}), &service).unwrap();
    assert_eq!(hooks[0]["authorRunId"], "new-direct");
    store.delete_run("new-direct").unwrap();
    let hooks = ambient_hooks::artifacts::project_list(&json!({"repository":repo}), &service).unwrap();
    assert_eq!(hooks.as_array().unwrap().len(), 1);
    assert!(hooks[0]["authorRunId"].is_null());
}

#[test]
fn ambient_hook_draft_shows_only_the_selected_projects_existing_main_log() {
    let data = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let service = service(data.path());
    let id = {
        let mut rt = service.runtime.lock().unwrap();
        let config: Config =
            serde_json::from_value(json!({"repository":project.path(),"model":"test/model"})).unwrap();
        rt.create_with_goal(
            "plan".into(),
            Graph {
                nodes: vec![Node { isolated_workspace: None, id: "first".into(), task: "review".into() }],
                edges: vec![],
            },
            config,
        )
        .unwrap();
        rt.set_route("graph").unwrap();
        rt.state.run_id.clone()
    };
    let draft = |repo: &std::path::Path| {
        ambient_hooks::draft(&json!({"repository":repo,"sourceRunId":id,"language":"zh-CN"}), &service).unwrap()
    };
    assert!(draft(project.path()).get("sourceLogPath").is_none());
    let dir = data.path().join("planner-sessions").join(&id);
    fs::create_dir_all(&dir).unwrap();
    let log = dir.join(format!("test_{id}.jsonl"));
    fs::write(&log, "not included in draft").unwrap();
    let result = draft(project.path());
    assert_eq!(
        result["sourceLogPath"],
        json!(crate::native::host_path(&log.canonicalize().unwrap()))
    );
    assert!(!result.to_string().contains("not included in draft"));
    assert_eq!(result["currentRunId"], id);
    assert_eq!(result["currentMode"], "compile");
    let events = |draft: &serde_json::Value| {
        let dir = PathBuf::from(draft["referenceDirectory"].as_str().unwrap());
        fs::read_to_string(dir.join("events.md")).unwrap()
    };
    let guide = events(&result);
    assert!(guide.contains("事件与监听") && guide.contains(result["sourceLogPath"].as_str().unwrap()));
    assert!(!guide.contains("not included in draft"));
    let unbound = draft(other.path());
    assert!(unbound.get("sourceLogPath").is_none());
    assert!(unbound.get("currentRunId").is_none());
    assert!(unbound.get("currentMode").is_none());
    assert!(!events(&unbound).contains(result["sourceLogPath"].as_str().unwrap()));

    let english = ambient_hooks::draft(&json!({"repository":project.path()}), &service).unwrap();
    for (draft, rule) in [(&result, "不得修改"), (&english, "Do not modify")] {
        let dir = PathBuf::from(draft["referenceDirectory"].as_str().unwrap());
        let page = fs::read_to_string(dir.join("history.md")).unwrap();
        for text in [rule, draft["dataRoot"].as_str().unwrap(), "events.sqlite", "sessions/", "planner-sessions/", "planning/"] {
            assert!(page.contains(text), "missing {text}");
        }
        assert!(!page.contains(&id) && !page.contains("not included in draft"));
    }
}

#[test]
fn ambient_hook_http_validates_project_and_delivers_once_to_a_direct_conversation() {
    use std::net::TcpStream;
    use std::time::{Duration, Instant};
    let data = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let repo = project.path();
    let service = service(data.path());
    let id = {
        let mut rt = service.runtime.lock().unwrap();
        let config: Config =
            serde_json::from_value(json!({"repository":repo, "model":"test/model"})).unwrap();
        rt.open_direct_fixture("test".into(), config, None).unwrap();
        assert!(rt.state.execution_admitted() && !rt.state.approved());
        rt.state.run_id.clone()
    };
    let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
    let addr = server.server_addr().to_ip().unwrap();
    let _port = BoundPortGuard::set(addr.port());
    let http = Arc::clone(&server);
    let backend = service.clone();
    let root = data.path().to_owned();
    let worker = thread::spawn(move || {
        while let Ok(req) = http.recv() {
            handle_http_request(req, &backend, &root, addr.port());
        }
    });
    let post = |url: &str, token: &str, body: &serde_json::Value| {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let headers = if let Some(command) = url.strip_prefix("/api/") {
            let mut headers = format!("Content-Type: {}\r\n", browser_api_media_type());
            if !crate::api_contract::is_read(command, body) {
                let receipts = receipt_owner(&service).unwrap();
                headers.push_str(&format!("X-Pi-N-Request-Id: {}\r\nX-Pi-N-Operation: {}:{}:{}\r\n",
                    Uuid::new_v4(), receipts.epoch(), crate::model::now(), Uuid::new_v4()));
            }
            headers
        } else {
            format!("Authorization: Bearer {token}\r\nContent-Type: application/json\r\n")
        };
        let body = body.to_string();
        write!(stream, "POST {url} HTTP/1.1\r\nHost: {addr}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        let (head, data) = response.split_once("\r\n\r\n").unwrap();
        (
            head.split_whitespace()
                .nth(1)
                .unwrap()
                .parse::<u16>()
                .unwrap(),
            serde_json::from_str::<serde_json::Value>(data).unwrap(),
        )
    };
    let other = tempfile::tempdir().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    ambient_hooks::watch(&service, data.path(), addr.port(), stop.clone()).unwrap();
    let check = |file: &std::path::Path| {
        let hook = file.parent().unwrap().file_name().unwrap().to_str().unwrap();
        check_hook(&[addr.port().to_string(), hook.to_owned()]).unwrap()
    };
    let destination = |path: &std::path::Path| {
        let (status, body) = post("/api/ambient_hook_draft", "", &json!({"repository":path}));
        assert_eq!(status, 200, "{body}");
        let result = body["result"].as_object().unwrap();
        assert_eq!(result.len(), 6);
        let reference = PathBuf::from(result["referenceDirectory"].as_str().unwrap());
        assert!(fs::read_to_string(reference.join("events.md")).unwrap().contains("Events and listeners"));
        assert!(reference.join("inputs.md").is_file() && reference.join("targets.md").is_file());
        assert_eq!(
            result["dataRoot"],
            json!(crate::native::host_path(data.path()))
        );
        let manifest = PathBuf::from(result["definitionPath"].as_str().unwrap());
        let hook_id = manifest.parent().unwrap().file_name().unwrap().to_str().unwrap();
        let command = result["checkCommand"].as_str().unwrap();
        assert!(command.ends_with(&format!(" --check-hook {} {hook_id}", addr.port())));
        assert!(result.get("statusPath").is_none());
        let scripts = PathBuf::from(result["scriptsDirectory"].as_str().unwrap());
        assert_eq!(scripts, manifest.with_file_name("scripts"));
        assert!(scripts.is_dir());
        let local_data = PathBuf::from(result["localData"].as_str().unwrap());
        assert_eq!(local_data, manifest.with_file_name("localData"));
        assert!(local_data.is_dir());
        manifest
    };
    fn wait_for(mut check: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(12);
        while !check() {
            assert!(
                Instant::now() < deadline,
                "Timed out waiting for a Hook file update"
            );
            thread::sleep(Duration::from_millis(40));
        }
    }
    let connection = |file: &std::path::Path| -> serde_json::Value {
        fs::read(file.with_file_name("connection.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    };
    let definition = json!({"name":"CI","on":{"event":"build","status":"failed"},
        "target":id, "handler":"scripts/check build.cjs",
        "prompt":{"inputs":{
            "guide":{"file":"review instructions.txt"},
            "stamp":{"program":"node","args":["-e","const fs=require('fs'); const {id}=JSON.parse(fs.readFileSync(0,'utf8'));fs.appendFileSync('input-calls',id+'\\n');process.stdout.write(id)"]}
        },
        "text":"{{event.id}}: Inspect {{payload.branch}}. Use {{hook.dir}}/scripts/analyze.js.\n{{inputs.guide}} {{inputs.stamp}}/{{inputs.stamp}}\n{{data}}"}});
    // Write in the author's Hook directory and route to a run in a different project.
    let manifest = destination(other.path());
    assert!(manifest.is_absolute() && manifest.starts_with(data.path().join("ambient-hooks")));
    assert!(!manifest.exists());
    assert_ne!(destination(other.path()), manifest);
    let dir = manifest.parent().unwrap();
    let project_key = crate::path_identity::path_key(other.path());
    let key = git2::Oid::hash_object(git2::ObjectType::Blob, project_key.as_bytes()).unwrap();
    assert!(dir.starts_with(data.path().join("ambient-hooks").join(key.to_string())));
    let write_manifest = |body: &serde_json::Value| {
        crate::path_safety::write_file_no_follow(&manifest, &serde_json::to_vec(body).unwrap())
            .unwrap();
    };
    let script = dir.join("scripts").join("check build.cjs");
    fs::write(
        &script,
        r#"const fs = require('node:fs');
const event = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.appendFileSync('calls', event.id + '\n');
fs.writeFileSync('review instructions.txt','guide {{event.id}}');
console.log(JSON.stringify({data:{branch:event.payload.branch + ' {{payload.untouched}}',cwd:process.cwd()}}));
process.exitCode = event.payload.exitCode || 0;"#,
    )
    .unwrap();
    let missing = check(&manifest);
    assert_eq!(missing["format"], "v1");
    assert_eq!(missing["status"], "inactive");
    assert_eq!(missing["code"], "missing_manifest");
    assert_eq!(missing["retryable"], false);
    write_manifest(&json!({"listen":{"stdout":{"program":"node","args":["DO_NOT_ECHO"]}}}));
    let incomplete = check(&manifest);
    assert_eq!(incomplete["code"], "missing_on");
    assert_eq!(incomplete["path"], "$.on");
    assert!(!incomplete.to_string().contains("DO_NOT_ECHO"));
    assert!(!dir.join("hook-status.json").exists());
    write_manifest(&json!({"on":"test","handler":"scripts/DO_NOT_ECHO"}));
    let missing_handler = check(&manifest);
    assert_eq!(missing_handler["code"], "missing_script");
    assert_eq!(missing_handler["path"], "$.handler");
    assert!(!missing_handler.to_string().contains("DO_NOT_ECHO"));
    write_manifest(&json!({"on":"test","listen":[{"program":"node"},{"stdout":"scripts/DO_NOT_ECHO"}],"prompt":"go"}));
    let missing_listener = check(&manifest);
    assert_eq!(missing_listener["path"], "$.listen[1]");
    assert_eq!(missing_listener["code"], "missing_script");
    write_manifest(&json!({"on":["build.*",{"event":"build.*","PRIVATE_KEY":"DO_NOT_ECHO"},
        {"event":"pi:*","status":"failed","runId":"PRIVATE_SOURCE"}],
        "handler":"scripts/check build.cjs","prompt":"DO_NOT_ECHO"}));
    let both = check(&manifest);
    assert_eq!(both["events"], json!(["build.*","build.*","pi:*"]));
    assert_eq!(both["triggerCount"], 3);
    assert_eq!(both["triggerScope"], json!([
        {"event":"build.*","source":"external","filterCount":0,"wildcard":true},
        {"event":"build.*","source":"external","filterCount":1,"wildcard":true},
        {"event":"pi:*","source":"internal","filterCount":2,"wildcard":true}
    ]));
    assert!(both.get("eventsTruncated").is_none());
    assert!(!both.to_string().contains("PRIVATE_"));
    assert_eq!(both["onEmptyHandlerOutput"], "use-default-prompt");
    assert_eq!(both["listenerCount"], 0);
    assert!(both.get("restartDelayMs").is_none());
    assert_eq!(both["hasHandler"], true);
    assert_eq!(both["hasPrompt"], true);
    assert!(!both.to_string().contains("DO_NOT_ECHO"));
    assert!(!repo.join("calls").exists() && !other.path().join("calls").exists());
    write_manifest(&definition);
    let invalid = check(&manifest);
    assert_eq!(invalid["format"], "v1");
    assert_eq!(invalid["status"], "invalid");
    assert_eq!(invalid["code"], "invalid_target");
    assert_eq!(invalid["path"], "$.target");
    assert!(invalid["targetTitle"].is_null() && invalid["targetRunId"].is_null());
    assert!(invalid["error"].is_string());
    assert!(connection(&manifest)["error"].is_string());
    assert_eq!(connection(&manifest)["status"], "invalid");
    let mut disk = definition.clone();
    disk["project"] = json!(repo);
    write_manifest(&disk);
    let checked = check(&manifest);
    assert_eq!(checked["status"], "active");
    assert_eq!(checked["defaultTarget"], "existing");
    assert_eq!(checked["format"], "v1");
    assert_eq!(checked["triggerScope"], json!([
        {"event":"build","source":"external","filterCount":1,"wildcard":false}
    ]));
    assert_eq!(checked["listenerCount"], 0);
    assert_eq!(checked["listenerTransports"], json!([]));
    assert!(checked["externalEventHint"].is_string());
    assert_eq!(checked["hasHandler"], true);
    assert_eq!(checked["hasPrompt"], true);
    assert_eq!(checked["targetRunId"], id);
    assert_eq!(checked["targetMode"], "direct");
    assert!(checked.get("token").is_none() && checked.get("url").is_none());
    assert!(!checked.to_string().contains("input-calls"));
    wait_for(|| connection(&manifest)["status"] == "active");
    let saved = connection(&manifest);
    assert_eq!(saved["status"], "active");
    fs::remove_file(dir.join("connection.json")).unwrap();
    wait_for(|| connection(&manifest)["status"] == "active");
    assert_eq!(connection(&manifest)["token"], saved["token"]);
    assert_eq!(saved["definitionPath"], json!(manifest));
    assert_eq!(
        saved["projectPath"],
        json!(crate::native::host_path(
            &crate::path_identity::actual_path(repo).unwrap()
        ))
    );
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&fs::read(&manifest).unwrap()).unwrap(),
        disk
    );
    let token = saved["token"].as_str().unwrap();
    let events = saved["url"]
        .as_str()
        .unwrap()
        .strip_prefix(&format!("http://{addr}"))
        .unwrap();
    let event = json!({"id":"one","type":"build","payload":{"status":"failed","branch":"main"}});
    assert_eq!(post(events, "wrong", &event).0, 403);
    let pause = |paused| post("/api/ambient_hook_pause", "", &json!({
        "repository":other.path(), "hookId":dir.file_name().unwrap().to_str().unwrap(), "paused":paused,
    }));
    assert_eq!(pause(true).0, 200);
    // Even before the managed listener is torn down, claims must be blocked.
    assert_eq!(post(events, token, &event).0, 409);
    let paused = check(&manifest);
    assert_eq!(paused["format"], "v1");
    assert_eq!(paused["status"], "paused");
    assert_eq!(paused["code"], "paused");
    assert_eq!(paused["retryable"], false);
    assert_eq!(paused["validation"], "valid");
    assert_eq!(paused["scope"], "definition-and-scripts");
    assert_eq!(paused["triggerScope"], checked["triggerScope"]);
    wait_for(|| connection(&manifest)["status"] == "paused");
    write_manifest(&json!({"listen":{"stdout":"scripts/paused.cjs"}}));
    let invalid_paused = check(&manifest);
    assert_eq!(invalid_paused["status"],"paused");
    assert_eq!(invalid_paused["validation"],"invalid");
    assert!(invalid_paused.get("triggerScope").is_none());
    assert_eq!(invalid_paused["path"],"$.on");
    write_manifest(&json!({"on":"task","listen":{"stdout":"scripts/paused.cjs"},"prompt":"test"}));
    assert_eq!(check(&manifest)["code"],"missing_script");
    fs::write(dir.join("scripts/paused.cjs"),"require('node:fs').writeFileSync('unexpected-start','1')").unwrap();
    let validated = check(&manifest);
    assert_eq!(validated["status"],"paused");
    assert_eq!(validated["restartDelayMs"], 2000);
    assert_eq!(validated["triggerScope"], json!([
        {"event":"task","source":"external","filterCount":0,"wildcard":false}
    ]));
    assert_eq!(validated["validation"],"valid");
    assert!(validated.get("listenerRuntime").is_none());
    assert!(!dir.join("unexpected-start").exists());
    assert_eq!(connection(&manifest)["status"],"paused");
    write_manifest(&disk);
    assert_eq!(post(events, token, &event).0, 409);
    assert_eq!(pause(false).0, 200);
    wait_for(|| connection(&manifest)["status"] == "active");
    let mut skipped = event.clone();
    skipped["type"] = json!("other");
    assert_eq!(post(events, token, &skipped).1["status"], "ignored");
    let mut mismatch = event.clone();
    mismatch["payload"]["status"] = json!("ok");
    assert_eq!(post(events, token, &mismatch).1["status"], "ignored");
    assert!(!repo.join("calls").exists());
    let (status, receipt) = post(events, token, &event);
    assert_eq!(status, 202, "{receipt}");
    assert!(receipt["runId"].is_null());
    wait_for(|| post(events, token, &event).1["status"] == "submitted");
    assert_eq!(post(events, token, &skipped).0, 409);
    let script_result = |event_id: &str| {
        let rt = service.runtime.lock().unwrap();
        let prefix = format!(
            "{event_id}: Inspect main. Use {}/scripts/analyze.js.\nguide {{{{event.id}}}} {event_id}/{event_id}\n",
            crate::native::host_path(dir).display()
        );
        let mut reports = rt.state.events.iter().filter_map(|e| {
            let EventKind::NodeMessaged { instruction, .. } = &e.kind else {
                return None;
            };
            instruction.strip_prefix(&prefix)
        });
        let report = reports
            .next()
            .expect("delivered the authored prompt verbatim");
        assert!(reports.next().is_none());
        serde_json::from_str::<serde_json::Value>(report).unwrap()
    };
    let report = script_result("one");
    assert_eq!(report["branch"], "main {{payload.untouched}}");
    assert!(crate::path_identity::same_repository_binding(
        report["cwd"].as_str().unwrap(), repo.to_str().unwrap()
    ));
    let mut failing = event.clone();
    failing["id"] = json!("two");
    failing["payload"]["exitCode"] = json!(7);
    assert_eq!(post(events, token, &failing).0, 202);
    wait_for(|| post(events, token, &failing).1["status"] == "failed");
    fs::remove_file(&script).unwrap();
    wait_for(|| connection(&manifest)["status"] == "invalid");
    let mut missing = event.clone();
    missing["id"] = json!("three");
    assert_eq!(post(events, token, &missing).0, 409);
    assert_eq!(
        fs::read_to_string(repo.join("calls")).unwrap(),
        "one\ntwo\n"
    );
    assert_eq!(fs::read_to_string(repo.join("input-calls")).unwrap(), "one\n");
    let runs =
        |repo| post("/api/ambient_hook_runs", "", &json!({"repository":repo})).1["result"]["runs"].clone();
    let delivered = runs(repo);
    assert_eq!(delivered.as_array().unwrap().len(), 1);
    assert_eq!(delivered[0]["runId"], id);
    assert_eq!(delivered[0]["name"], "CI");
    assert!(delivered[0]["lastWakeAt"].as_u64().unwrap() > 0);
    assert_eq!(runs(other.path()), json!([]));

    // Script-only deliveries use the same receipts, but do not allocate/continue a Run.
    let script_manifest = destination(repo);
    let script_dir = script_manifest.parent().unwrap();
    fs::write(script_dir.join("scripts/log.cjs"), r#"const fs = require('node:fs');
const {id,payload} = JSON.parse(fs.readFileSync(0,'utf8'));
if (!JSON.parse(fs.readFileSync('enabled.json','utf8'))) console.log('{"wake":false}');
else { fs.appendFileSync('script-only.calls',id+'\n'); process.exitCode = payload.exitCode || 0; }"#).unwrap();
    let script_def = json!({"name":"Log","on":{"event":"build","status":"failed"},"handler":"scripts/log.cjs"});
    fs::write(repo.join("enabled.json"), "false").unwrap();
    let script_path = script_dir.join("scripts/log.cjs");
    let log_script = fs::read(&script_path).unwrap();
    fs::remove_file(&script_path).unwrap();
    fs::write(&script_manifest, script_def.to_string()).unwrap();
    wait_for(|| connection(&script_manifest)["status"] == "invalid");
    assert!(connection(&script_manifest).get("token").is_none());
    fs::write(&script_path, log_script).unwrap();
    wait_for(|| connection(&script_manifest)["status"] == "active");
    let credentials = connection(&script_manifest);
    let script_url = credentials["url"].as_str().unwrap().strip_prefix(&format!("http://{addr}")).unwrap();
    let script_token = credentials["token"].as_str().unwrap();
    assert_eq!(post(script_url, script_token, &mismatch).1["status"], "ignored");
    let disabled = json!({"id":"off", "type":"build", "payload":{"status":"failed"}});
    assert_eq!(post(script_url, script_token, &disabled).0, 202);
    wait_for(|| post(script_url, script_token, &disabled).1["status"] == "ignored");
    fs::write(repo.join("enabled.json"), "true").unwrap();
    assert_eq!(post(script_url, script_token, &disabled).1["status"], "ignored");
    assert!(!repo.join("script-only.calls").exists());
    for (body, expected) in [(&event, "completed"), (&failing, "failed")] {
        let (status, receipt) = post(script_url, script_token, body);
        assert_eq!(status, 202, "{receipt}");
        assert_eq!(receipt.get("runId"), Some(&serde_json::Value::Null));
        wait_for(|| post(script_url, script_token, body).1["status"] == expected);
        let replay = post(script_url, script_token, body).1;
        assert_eq!(replay.get("runId"), Some(&serde_json::Value::Null));
        assert_eq!(replay["error"].is_string(), expected == "failed");
    }
    assert_eq!(fs::read_to_string(repo.join("script-only.calls")).unwrap(), "one\ntwo\n");
    assert_eq!(runs(repo), delivered);
    #[cfg(all(
        not(feature = "fixture"),
        any(target_os = "linux", target_os = "macos")
    ))]
    {
        let granted =
            crate::hook_resources::run_script_directories(data.path(), &id, repo.to_str().unwrap())
                .unwrap();
        assert_eq!(granted, vec![dir.join("scripts").canonicalize().unwrap()]);
        assert!(crate::native::validate_read_only_data_directory(data.path(), &granted[0]).is_ok());
        assert!(crate::hook_resources::run_script_directories(
            data.path(),
            &id,
            other.path().to_str().unwrap()
        )
        .unwrap()
        .is_empty());
    }
    // A conditional wake claims its event first. Replays must never re-run the
    // predicate, pre-script or prompt inputs, even while the decision is pending.
    let gated = destination(repo);
    let gate_dir = gated.parent().unwrap();
    fs::write(gate_dir.join("scripts/check.cjs"), r#"
const fs = require('node:fs');
const event = JSON.parse(fs.readFileSync(0,'utf8'));
fs.appendFileSync('decisions',event.id+'\n');
if (event.id==='bad') {console.log('not json');}
else if (event.payload.stats.count <= 3) console.log('{"wake":false}');
else {
    fs.appendFileSync('actions-log','!');
    console.log(JSON.stringify({data:{details:{note:'result {{event.id}}'}}}));
}
"#).unwrap();
    let gated_def = json!({"name":"Gate","on":["ci.*","job"],"handler":"scripts/check.cjs","target":id,
        "prompt":{"inputs":{"proof":{"program":"node","args":["-e","require('fs').appendFileSync('input-log','!');process.stdout.write('ready')"]}},
        "text":"{{payload.label}}: {{data.details.note}} / {{inputs.proof}}"}});
    fs::write(&gated,gated_def.to_string()).unwrap();
    wait_for(|| connection(&gated)["status"] == "active");
    let gate_conn = connection(&gated);
    let gate_url = gate_conn["url"].as_str().unwrap().strip_prefix(&format!("http://{addr}")).unwrap();
    let send = |body: &serde_json::Value| post(gate_url, gate_conn["token"].as_str().unwrap(), body);
    assert_eq!(send(&event).1["status"], "ignored");
    assert!(!repo.join("decisions").exists());
    for (key, expected) in [("low", "ignored"), ("bad", "failed")] {
        // No label: a rejected event must not even expand the dynamic prompt.
        let body = json!({"id":key,"type":"ci.done","payload":{"stats":{"count":2}}});
        let (code, accepted) = send(&body);
        assert_eq!(code, 202);
        assert!(accepted["runId"].is_null());
        wait_for(|| send(&body).1["status"] == expected);
        let receipt = send(&body).1;
        assert!(receipt["runId"].is_null());
        assert_eq!(receipt["error"].is_string(), expected == "failed");
    }
    assert!(!repo.join("actions-log").exists() && !repo.join("input-log").exists());
    let positive = json!({"id":"high","type":"job","payload":{"stats":{"count":9},"label":"deliver"}});
    assert_eq!(send(&positive).0, 202);
    wait_for(|| send(&positive).1["status"] == "submitted");
    assert_eq!(send(&positive).1["runId"],id);
    assert_eq!(fs::read_to_string(repo.join("decisions")).unwrap(),"low\nbad\nhigh\n");
    for path in ["actions-log", "input-log"] { assert_eq!(fs::read_to_string(repo.join(path)).unwrap(),"!"); }
    let count = service.runtime.lock().unwrap().state.events.iter().filter(|e| {
        matches!(&e.kind, EventKind::NodeMessaged { instruction, .. }
            if instruction == "deliver: result {{event.id}} / ready")
    }).count();
    assert_eq!(count, 1);

    // One compact Hook, two supervised producers, an external sender and a
    // trusted turn subscription. No internal source or ID can be spoofed by POST.
    let mixed = ambient_hooks::draft(&json!({"repository":repo,"sourceRunId":id}), &service).unwrap();
    let path = PathBuf::from(mixed["definitionPath"].as_str().unwrap());
    let state_dir = PathBuf::from(mixed["localData"].as_str().unwrap());
    let scripts = PathBuf::from(mixed["scriptsDirectory"].as_str().unwrap());
    fs::write(scripts.join("listen.cjs"), r#"
const {PI_N_HOOK_URL:url, PI_N_HOOK_TOKEN:token, PI_N_LOCAL_DATA:dir}=process.env;
const id=process.argv[2] || 'a';
// Existing producers can log event-shaped JSON without causing a delivery.
console.log(JSON.stringify({id:'unintended',type:'watch.log',payload:{}}));
require('fs').writeFileSync(require('path').join(dir,'producer-'+id),id);
fetch(url,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
  body:JSON.stringify({id,type:'watch.'+id,payload:{}})});
setInterval(()=>{},1000);"#).unwrap();
    fs::write(scripts.join("route.cjs"), r#"
const fs=require('fs'), path=require('path');
const {id,type}=JSON.parse(fs.readFileSync(0,'utf8'));
if (process.env.PI_N_SOURCE_LOG || process.env.PI_N_HOOK_TOKEN) throw Error('leaked process context');
fs.appendFileSync(path.join(process.env.PI_N_LOCAL_DATA,id+'.txt'),type+'\n');
if (id==='go') console.log(JSON.stringify({target:'current',prompt:'literal {{event.id}}'}));
if (id==='big') console.log(JSON.stringify({target:'current',prompt:'查'.repeat(22000)+'final'}));
if (id==='skip') console.log(JSON.stringify({wake:false}));"#).unwrap();
    // The pipe transport is opt-in. It has no bearer credentials, must not
    // accept reserved events, and shares its idempotency keys with HTTP.
    assert_eq!(mixed["currentMode"], "direct");
    fs::write(scripts.join("pipe.cjs"), r#"
if (process.env.PI_N_HOOK_URL || process.env.PI_N_HOOK_TOKEN) throw Error('unexpected HTTP credentials');
const emit = (id,type) => console.log(JSON.stringify({id,type,payload:{}}));
console.log('malformed');
console.log('x'.repeat(70000));
emit('fake','pi:conversation.turn.ended'); emit('pi:fake','watch.c');
console.log(JSON.stringify(['positional','pi:conversation.turn.ended',{}]));
emit('c','watch.c'); emit('c','watch.c');
"#).unwrap();
    let manifest_body = json!({"name":"Mixed", "on":["pi:*", "watch.*", "request"],
        "restartDelayMs": 400,
        "listen":["scripts/listen.cjs", {"program":"node", "args":["scripts/listen.cjs","b"]},
                  {"stdout":"scripts/pipe.cjs"}],
        "handler":"scripts/route.cjs"});
    fs::write(&path, manifest_body.to_string()).unwrap();
    wait_for(|| connection(&path)["status"] == "active");
    let mixed_conn = connection(&path);
    let checked = check(&path);
    assert_eq!(checked["events"], manifest_body["on"]);
    assert_eq!(checked["listenerCount"], 3);
    assert_eq!(checked["restartDelayMs"], 400);
    assert!(checked["listenerExitHint"].as_str().unwrap().contains("normal exit"));
    assert_eq!(checked["listenerTransports"],json!(["http","http","stdout"]));
    assert_eq!(checked["scope"],"configuration");
    assert_eq!(checked["hasHandler"],true);
    assert_eq!(checked["hasPrompt"],false);
    assert_eq!(checked["onEmptyHandlerOutput"], "finish");
    assert!(checked["httpListenerHint"].is_string());
    assert!(!checked.to_string().contains("scripts/"));
    assert_eq!(checked["handlerCanOverrideTarget"], true);
    assert_eq!(checked["defaultTarget"], "new-direct");
    assert!(!checked.to_string().contains(mixed_conn["token"].as_str().unwrap()));
    assert!(!path.with_file_name("hook-status.json").exists());
    let mixed_url = mixed_conn["url"].as_str().unwrap().strip_prefix(&format!("http://{addr}")).unwrap();
    let send_mixed = |key:&str, kind:&str| post(mixed_url, mixed_conn["token"].as_str().unwrap(),&json!({"id":key,"type":kind,"payload":{}}));
    assert_eq!(send_mixed("spoof", "pi:conversation.turn.ended").0,403);
    assert_eq!(send_mixed("pi:turn:spoof", "request").0,403);
    assert_eq!(post(mixed_url, mixed_conn["token"].as_str().unwrap(), &json!(["positional", "pi:conversation.turn.ended", {}])).0, 400);
    for key in ["a", "b", "c"] {
        let kind = format!("watch.{key}");
        let record = state_dir.join(format!("{key}.txt"));
        wait_for(|| record.is_file()); // Wait for the listener, don't generate the event by polling.
        wait_for(|| send_mixed(key,&kind).1["status"] == "completed");
        assert_eq!(fs::read_to_string(record).unwrap(), format!("{kind}\n"));
        if key != "c" {
            assert_eq!(fs::read_to_string(state_dir.join(format!("producer-{key}"))).unwrap(), key);
        }
    }
    assert!(!state_dir.join("fake.txt").exists());
    // Framing failures and rejected reserved events are transport diagnostics,
    // not delivery failures. The listener's next good event still ran once.
    let pipe_health = check(&path);
    let observed = &pipe_health["listenerRuntime"][2];
    assert_eq!(observed["index"], 2);
    assert!(observed["invalidLines"].as_u64().unwrap() >= 3);
    assert!(observed["rejectedEvents"].as_u64().unwrap() >= 2);
    assert!(pipe_health["listenerRuntime"][0].get("invalidLines").is_none());
    assert!(!observed.to_string().contains("malformed"));
    let mixed_id = path.parent().unwrap().file_name().unwrap().to_str().unwrap();
    let mixed_card = || ambient_hooks::artifacts::list(&json!({"repository":repo,"hookIds":[mixed_id]}),&service).unwrap();
    let card = mixed_card();
    assert!(card[0]["listenerRuntime"][2]["invalidLines"].as_u64().unwrap() >= 3);
    assert!(!card.to_string().contains(mixed_conn["token"].as_str().unwrap()));
    assert_eq!(send_mixed("c", "watch.other").0, 409);
    for (key, status) in [("skip","ignored"),("go","submitted"),("big","submitted")] {
        let (code, receipt) = send_mixed(key,"request");
        assert_eq!(code,202);
        assert!(receipt["runId"].is_null());
        wait_for(|| send_mixed(key,"request").1["status"] == status);
        let receipt = send_mixed(key,"request").1;
        if status == "submitted" { assert_eq!(receipt["runId"],id); } else { assert!(receipt["runId"].is_null()); }
        assert_eq!(fs::read_to_string(state_dir.join(format!("{key}.txt"))).unwrap(),"request\n");
    }
    {
        let rt = service.runtime.lock().unwrap();
        let messages:Vec<_> = rt.state.events.iter().filter_map(|e| match &e.kind {
            EventKind::NodeMessaged { instruction, .. } => Some(instruction.as_str()), _ => None,
        }).collect();
        assert!(messages.contains(&"literal {{event.id}}"));
        let preview = messages.iter().find(|s|s.starts_with('查')).unwrap();
        assert!(preview.len() <= 50 * 1024 && !preview.contains('�'));
        let full = preview.split_once("grep: ").unwrap().1.strip_suffix(']').unwrap();
        assert_eq!(fs::read_to_string(full).unwrap(), "查".repeat(22000)+"final");
        let outputs = path.with_file_name("outputs");
        assert!(std::path::Path::new(full).starts_with(&outputs));
        assert!(crate::native::validate_read_only_data_directory(data.path(), &outputs).is_ok());
        assert!(crate::native::validate_read_only_data_directory(data.path(), &state_dir).is_err());
        assert!(crate::native::validate_read_only_data_directory(data.path(), path.parent().unwrap()).is_err());
    }
    // A long-running producer must not buffer until exit, and replacing just
    // the watched script must replace the pipe without losing its first line.
    wait_for(|| mixed_card()[0]["listenerRuntime"][2]["restarts"].as_u64().is_some_and(|n| n > 0));
    let invalid = r#"console.log('PRIVATE_BAD_LINE');setInterval(()=>{},1000);"#;
    crate::path_safety::write_file_no_follow(&scripts.join("pipe.cjs"), invalid.as_bytes()).unwrap();
    // A restarted copy of the preceding script also prints malformed lines.
    // Reconcile first and require counters from the replacement group.
    assert_eq!(check(&path)["status"], "active");
    wait_for(|| {
        let card = mixed_card();
        let listener = &card[0]["listenerRuntime"][2];
        listener["restarts"] == 0 && listener["invalidLines"] == 1 && listener["issue"] == "invalid-line"
    });
    let unhealthy = check(&path);
    assert_eq!(unhealthy["status"], "active");
    assert_eq!(unhealthy["listenerRuntime"][2]["issue"], "invalid-line");
    assert!(unhealthy["listenerRuntime"][2]["hint"].is_string());
    assert!(!unhealthy.to_string().contains("PRIVATE_BAD_LINE"));
    let updated = r#"process.stdout.write(JSON.stringify({id:'reloaded',type:'watch.c',payload:{}})+'\r\n');setInterval(()=>{},1000);"#;
    crate::path_safety::write_file_no_follow(&scripts.join("pipe.cjs"), updated.as_bytes()).unwrap();
    wait_for(|| state_dir.join("reloaded.txt").is_file());
    wait_for(|| send_mixed("reloaded","watch.c").1["status"] == "completed");
    let reset = check(&path);
    assert_eq!(reset["listenerRuntime"][2]["state"],"running");
    assert_eq!(reset["listenerRuntime"][2]["invalidLines"],0);
    assert_eq!(reset["listenerRuntime"][2]["rejectedEvents"],0);
    assert!(reset["listenerRuntime"][2].get("issue").is_none());
    assert_eq!(fs::read_to_string(state_dir.join("c.txt")).unwrap(),"watch.c\n");
    for key in ["fake", "positional", "unintended"] {
        assert!(!state_dir.join(format!("{key}.txt")).exists());
    }
    fs::remove_file(&path).unwrap();
    wait_for(|| !path.with_file_name("connection.json").exists());
    assert_eq!(fs::read_to_string(state_dir.join("go.txt")).unwrap(),"request\n");
    fs::write(&path, r#"{"on":"pi:*","handler":"scripts/route.cjs"}"#).unwrap();
    wait_for(|| connection(&path)["status"] == "active");
    assert!(connection(&path).get("token").is_none());
    assert_eq!(send_mixed("old-token","request").0,403);
    assert_eq!(fs::read_to_string(state_dir.join("go.txt")).unwrap(),"request\n");
    fs::remove_file(&path).unwrap();

    // A final handoff must succeed before the registration is closed. Two
    // parallel handlers can elect to finish, but only one can deliver it.
    let once = destination(repo);
    let once_dir = once.parent().unwrap();
    let once_id = once_dir.file_name().unwrap().to_str().unwrap();
    let unknown = uuid::Uuid::new_v4().to_string();
    fs::write(once_dir.join("scripts/end.cjs"),format!(r#"
const fs = require('node:fs'), path = require('node:path');
const {{id}} = JSON.parse(fs.readFileSync(0, 'utf8'));
if (id === 'bad') console.log(JSON.stringify({{finished:true,prompt:'bad',target:'{unknown}'}}));
else if (id === 'data') console.log(JSON.stringify({{wake:false}}));
else {{
  const dir = process.env.PI_N_LOCAL_DATA;
  fs.writeFileSync(path.join(dir,id), 'started');
  const timer = setInterval(() => {{
    if (!fs.existsSync(path.join(dir,'go'))) return;
    clearInterval(timer);
    console.log(JSON.stringify({{finished:true,prompt:'one last wake'}}));
  }}, 20);
  setTimeout(() => process.exit(1), 8000).unref();
}}
"#)).unwrap();
    fs::write(&once,json!({"name":"Once","on":["once","pi:*"],"handler":"scripts/end.cjs","target":id}).to_string()).unwrap();
    wait_for(|| connection(&once)["status"] == "active");
    let one_conn = connection(&once);
    let send_one = |key: &str| post(&format!("/ambient/{once_id}/events"),one_conn["token"].as_str().unwrap(),
                                    &json!({"id":key,"type":"once","payload":{"finished":true}}));
    assert_eq!(post(&format!("/ambient/{once_id}/events"),one_conn["token"].as_str().unwrap(),
                    &json!({"finished":true})).0,400);
    for (key,status) in [("data","ignored"),("bad","failed")] {
        assert_eq!(send_one(key).0,202);
        wait_for(|| send_one(key).1["status"] == status);
        assert_eq!(check(&once)["status"],"active");
    }
    for key in ["alpha","beta"] {
        assert_eq!(send_one(key).0,202);
    }
    wait_for(|| ["alpha","beta"].iter().all(|key|once_dir.join("localData").join(key).exists()));
    fs::write(once_dir.join("localData/go"),"").unwrap();
    wait_for(|| connection(&once)["status"] == "finished");
    let terminal = check(&once);
    assert_eq!(terminal["format"], "v1");
    assert_eq!(terminal["status"],"finished");
    assert_eq!(terminal["retryable"],false);
    assert!(connection(&once).get("token").is_none());
    assert_eq!(send_one("later").0,409);
    wait_for(|| ["alpha","beta"].iter().all(|key|send_one(key).1["status"] != "accepted"));
    let receipts = [send_one("alpha"),send_one("beta")];
    assert!(receipts.iter().all(|(code,_)| *code == 200));
    assert_eq!(receipts.iter().filter(|(_,r)|r["status"]=="submitted" && r["runId"]==id).count(),1);
    assert_eq!(receipts.iter().filter(|(_,r)|r["status"]=="ignored").count(),1);
    assert_eq!(service.runtime.lock().unwrap().state.events.iter().filter(|e|
        matches!(&e.kind, EventKind::NodeMessaged { instruction, .. } if instruction=="one last wake")).count(),1);
    assert_eq!(ambient_hooks::artifacts::list(&json!({"repository":repo,"hookIds":[once_id]}),&service)
        .unwrap()[0]["status"],"finished");
    for paused in [true,false] {
        assert!(ambient_hooks::artifacts::set_paused(&json!({"repository":repo,"hookId":once_id,"paused":paused}),&service).is_err());
    }
    fs::write(&once,"{}").unwrap();
    assert_eq!(check(&once)["status"],"finished");

    // A managed producer may end silently or tie the end to one matched
    // event. Ignore a nonmatching final event and never restart on success.
    for silent in [false,true] {
        let once = destination(repo);
        let dir = once.parent().unwrap();
        let line = if silent { json!({"finished":true}) }
            else { json!({"finished":true,"event":{"id":"last","type":"found","payload":{}}}) };
        fs::write(dir.join("scripts/watch.cjs"),format!(r#"
const fs = require('node:fs');
fs.appendFileSync('starts','x');
console.log(JSON.stringify({{finished:true,event:{{id:'early',type:'other',payload:{{}}}}}}));
console.log(JSON.stringify({line}));
"#)).unwrap();
        let mut body = json!({"on":"found","listen":{"stdout":"scripts/watch.cjs"},"restartDelayMs":100,
            "target":id,"prompt":"found it"});
        if silent {
            // The whole group must stop even when another listener is already
            // waiting for a day-long restart delay.
            body["restartDelayMs"] = json!(86400000);
            body["listen"] = json!([
                {"stdout":{"program":"node","args":["-e","require('node:fs').writeFileSync('exited','ok')"]}},
                {"stdout":{"program":"node","args":["-e",
                    "const t=setInterval(()=>{if(require('fs').existsSync('exited')){clearInterval(t);setTimeout(()=>require('./scripts/watch.cjs'),300)}},25)"]}}
            ]);
        } else {
            // The producer exits immediately. Its final handoff must outlive
            // both the two-second pipe join and the 100 ms restart delay.
            body["handler"] = json!({"program":"node","args":["-e",
                "require('node:fs').readFileSync(0); setTimeout(()=>{}, 3000)"]});
        }
        fs::write(&once,body.to_string()).unwrap();
        wait_for(|| connection(&once)["status"]=="finished");
        assert_eq!(check(&once)["status"],"finished");
        thread::sleep(Duration::from_millis(200));
        assert_eq!(fs::read_to_string(dir.join("starts")).unwrap(),"x");
        assert_eq!(service.runtime.lock().unwrap().state.events.iter().filter(|e|
            matches!(&e.kind, EventKind::NodeMessaged { instruction, .. } if instruction=="found it")).count(),1);
    }

    // The managed script stays in the user's project, outside local data.
    let listener = repo.join("watch.cjs");
    fs::write(
        &listener,
        r#"const fs = require('node:fs');
const n = fs.existsSync('starts') ? Number(fs.readFileSync('starts','utf8'))+1 : 1;
fs.writeFileSync('starts', String(n)); fs.writeFileSync('seen-'+n,process.env.PI_N_PROJECT);
if (n > 1) setInterval(()=>{},1000);"#,
    )
    .unwrap();
    disk["listen"] = json!(listener);
    disk.as_object_mut().unwrap().remove("handler");
    disk["prompt"] = json!("Review");
    write_manifest(&disk);
    wait_for(|| dir.join("seen-2").is_file());
    assert_eq!(
        fs::read_to_string(dir.join("seen-2")).unwrap(),
        saved["projectPath"]
    );
    assert_eq!(connection(&manifest)["token"], token);
    // An atomic update can preserve both the script's mtime and its size.
    let stamp = fs::metadata(&listener).unwrap().modified().unwrap();
    let changed = listener.with_extension("new");
    fs::write(&changed, fs::read_to_string(&listener).unwrap().replace("seen-", "edit-")).unwrap();
    fs::OpenOptions::new().write(true).open(&changed).unwrap().set_modified(stamp).unwrap();
    fs::rename(&changed, &listener).unwrap();
    wait_for(|| dir.join("edit-3").is_file());
    // Deleting just the manifest stops the listener and disables event admission.
    fs::remove_file(&manifest).unwrap();
    wait_for(|| !dir.join("connection.json").exists());
    assert_eq!(post(events, token, &event).0, 409);
    // Restart never restores a deleted manifest or imports an obsolete definition.
    ambient_hooks::restore(data.path(), addr.port()).unwrap();
    assert!(!manifest.exists());
    let retired = json!({"name":"Legacy","wakeEvent":"ready","dynamicPrompt":"Review"});
    write_manifest(&retired);
    assert_eq!(check(&manifest)["status"], "invalid");
    assert_eq!(fs::read(&manifest).unwrap(), serde_json::to_vec(&retired).unwrap());
    let current = json!({"name":"Current","on":"ready","prompt":"Review"});
    write_manifest(&current);
    wait_for(|| connection(&manifest)["status"] == "active");
    assert_eq!(connection(&manifest)["token"], token);
    assert_eq!(
        connection(&manifest)["projectPath"],
        json!(crate::native::host_path(
            &crate::path_identity::actual_path(other.path()).unwrap()
        ))
    );
    assert_eq!(fs::read_dir(other.path()).unwrap().count(), 0);
    // Removing the containing directory must stop admission. A replacement at
    // the same path and its subsequent edits must be picked up without a sweep.
    fs::rename(dir, dir.with_file_name("moved")).unwrap();
    wait_for(|| post(events, token, &event).0 == 409);
    fs::create_dir(dir).unwrap();
    write_manifest(&current);
    wait_for(|| connection(&manifest)["status"] == "active");
    let mut invalid = current.clone();
    invalid["on"] = json!("");
    write_manifest(&invalid);
    wait_for(|| connection(&manifest)["status"] == "invalid");
    stop.store(true, Ordering::SeqCst);
    ambient_hooks::shutdown(data.path());
    server.unblock();
    worker.join().unwrap();
}

#[test]
fn operation_receipts_follow_registered_command_retention() {
    use api_transport::Begin;
    let temp = tempfile::tempdir().unwrap();
    let primary = service(temp.path());
    let owner = receipt_owner(&primary).unwrap();
    let reader = history_reader(temp.path()).unwrap();
    for (name, durable, cleanup) in [
        ("terminal_write", false, false), ("terminal_resize", false, false),
        ("terminal_kill", true, false), ("delete_run", true, true),
        ("clear_history", true, true), ("delete_workspace", true, true),
    ] {
        let token = format!("{}:{}:{}", owner.epoch(), crate::model::now(), Uuid::new_v4());
        let command = commands::lookup(name).unwrap();
        let Begin::New(guard) = owner.begin(&token, command, &json!({}), 1421, "test") else { panic!() };
        if cleanup {
            owner.forget_runs(None, || Ok(())).unwrap();
        }
        guard.finish(200, &json!({"result":true}));
        assert_eq!(owner.status(&token)["state"], "completed", "{name}");
        let evidence = reader.read_receipt(&token, crate::model::now()).unwrap();
        assert_eq!(evidence.is_some(), durable, "{name}");
    }
}

#[test]
fn operation_receipts_forget_deleted_responses_and_keep_admitted_failure_identity() {
    use api_transport::Begin;
    let temp = tempfile::tempdir().unwrap();
    let primary = service(temp.path());
    let root = primary.runtime.lock().unwrap().root.clone();
    let run = Uuid::new_v4().to_string();
    let plan = Uuid::new_v4().to_string();
    let receipts = receipt_owner(&primary).unwrap();
    let next = || format!("{}:{}:{}", receipts.epoch(), crate::model::now(), Uuid::new_v4());
    let open = |token: &str| receipts.begin(token, commands::lookup("plan_goal_stream").unwrap(), &json!({}), 1421, "test");
    let start = |token: &str| {
        let Begin::New(mut guard) = open(token) else { panic!("token not admitted") };
        guard.planner_started(&run, &plan);
        guard
    };
    let (saved, pending, failure) = (next(), next(), next());
    let result = json!({"result": {"snapshot": {
        "runId":run, "planningId":plan, "graph":{}, "nodes":{}, "originalGoal":"private text"
    }}});
    start(&saved).finish(200, &result);
    start(&failure).finish(500, &json!({"error":"response projection failed"}));
    let interrupted = start(&pending);
    assert_eq!(receipts.status(&failure)["response"]["body"]["planningId"], plan);
    let reader = history_reader(&root).unwrap();
    let data = reader.read_receipt(&failure, crate::model::now()).unwrap().unwrap();
    assert!(data.contains(&run) && data.contains(&plan) && !data.contains("projection failed"));
    receipts.forget_runs(Some(&[Uuid::new_v4().to_string()]), || Ok(())).unwrap();
    assert_eq!(receipts.status(&saved)["state"], "completed");
    receipts.forget_runs(Some(std::slice::from_ref(&run)), || Ok(())).unwrap();
    interrupted.finish(200, &result);
    for token in [&saved, &pending, &failure] {
        assert_eq!(receipts.status(token)["state"], "unknown");
        let Begin::Reply(_, error) = open(token) else { panic!("retired token re-executed") };
        assert_eq!(error["errorInfo"]["code"], "OPERATION_OUTCOME_UNKNOWN");
    }
    let cleared = next();
    start(&cleared).finish(200, &result);
    clear_history(&primary).unwrap();
    assert_eq!(receipts.status(&cleared)["state"], "unknown");
    assert_eq!(reader.read_receipt(&cleared, crate::model::now()).unwrap(), None);
}

#[test]
fn operation_receipts_are_private_to_a_registry_and_reopen_as_redacted_evidence_only() {
    use api_transport::Begin;
    use service_responsiveness_tests::{primary, stored_run};
    let first = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let service = primary(first.path());
    let second = primary(other.path());
    let run = Uuid::new_v4().to_string();
    stored_run(&service, &run);
    let child = service_for_run(&service, &run, false).unwrap();
    let owner = receipt_owner(&service).unwrap();
    let foreign = receipt_owner(&second).unwrap();
    assert_ne!(owner.epoch(), foreign.epoch());
    let epoch = owner.epoch().to_owned();
    let token = format!("{epoch}:{}:{}", crate::model::now(), Uuid::new_v4());
    let late = format!("{epoch}:{}:{}", crate::model::now(), Uuid::new_v4());
    let request = json!({"runId":run});
    let response = json!({"result":{"runId":run, "graph":{}, "nodes":{}, "goal":"private"}});
    let reject_duplicate = |scope: &api_transport::ReceiptOwner, result: Begin| {
        let Begin::Reply(409, error) = result else { panic!("admitted or replayed foreign token") };
        assert_eq!(error["errorInfo"]["code"], "OPERATION_OUTCOME_UNKNOWN");
        assert!(!scope.status(&token).to_string().contains("private"));
    };
    {
        // Both the primary and its child are busy. No receipt path may
        // acquire either Runtime to discover its root, including admission.
        let _primary = service.runtime.lock().unwrap();
        let _child = child.runtime.lock().unwrap();
        let child_owner = receipt_owner(&child).unwrap();
        assert!(Arc::ptr_eq(&owner, &child_owner));
        let Begin::New(guard) = child_owner.begin(&token, commands::lookup("control").unwrap(), &request, 1421, "test") else { panic!() };
        assert_eq!(receipt_owner(&service).unwrap().status(&token)["state"], "pending");
        assert_eq!(foreign.status(&token)["state"], "unknown");
        guard.finish(200, &response);
    }
    assert_eq!(foreign.status(&token)["state"], "unknown");
    reject_duplicate(&foreign, foreign.begin(&token, commands::lookup("control").unwrap(), &request, 1421, "test"));
    clear_history(&second).unwrap();
    assert_eq!(owner.status(&token)["response"]["body"], response);
    let Begin::New(guard) = owner.begin(&late, commands::lookup("control").unwrap(), &request, 1421, "late") else { panic!() };
    let weak = Arc::downgrade(&owner);
    drop((owner, child, service));
    assert!(weak.upgrade().is_none(), "a pending guard pinned the retired registry");

    let reopened = primary(first.path());
    let fresh = receipt_owner(&reopened).unwrap();
    assert_ne!(epoch, fresh.epoch());
    guard.finish(200, &response);
    assert_eq!(fresh.status(&late)["state"], "unknown");
    let evidence = fresh.status(&token);
    assert_eq!(evidence["state"], "completed");
    assert_eq!(evidence["outcome"]["runId"], run);
    assert!(evidence["response"].is_null());
    reject_duplicate(&fresh, fresh.begin(&token, commands::lookup("control").unwrap(), &request, 1421, "test"));
}

#[test]
fn operation_receipts_fence_late_run_binding_after_delete_and_clear() {
    use api_transport::Begin;
    use service_responsiveness_tests::{primary, stored_run};
    for cleanup in ["delete_run", "clear_history"] {
        let temp = tempfile::tempdir().unwrap();
        let service = primary(temp.path());
        let owner = receipt_owner(&service).unwrap();
        let run = Uuid::new_v4().to_string();
        stored_run(&service, &run);
        let child = service_for_run(&service, &run, false).unwrap();
        let start = |command: &str, body: serde_json::Value| {
            let token = format!("{}:{}:{}", owner.epoch(), crate::model::now(), Uuid::new_v4());
            let Begin::New(guard) = owner.begin(&token, commands::lookup(command).unwrap(), &body, 1421, "test") else { panic!() };
            (token, guard)
        };
        let (old, saved) = start("save_graph", json!({}));
        let (pending, late) = start("save_graph", json!({}));
        let (attempt, mut planner) = start("plan_goal_stream", json!({}));
        let (failed, error) = start("control", json!({"runId":run}));
        let (deletion, ack) = start(cleanup, json!({"runId":run}));
        let result = json!({"result":{"runId":run, "goal":"private"}});
        saved.finish(200, &result);
        error.finish(500, &json!({"error":"private failure"}));
        assert!(owner.forget_runs(None, || Err("rollback".into())).is_err());
        assert_eq!(owner.status(&old)["state"], "completed");
        if cleanup == "delete_run" {
            delete_run(run.clone(), &child).unwrap();
        } else {
            clear_history(&service).unwrap();
        }
        ack.finish(200, &json!({"result":null}));
        assert_eq!(owner.status(&deletion)["state"], "completed");
        late.finish(200, &result);
        planner.planner_started(&run, &Uuid::new_v4().to_string());
        assert_eq!(owner.status(&attempt)["state"], "unknown");
        planner.finish(200, &result);
        let reader = history_reader(temp.path()).unwrap();
        assert_eq!(owner.status(&failed)["state"], "unknown");
        assert_eq!(reader.read_receipt(&failed, crate::model::now()).unwrap(), None);
        for (token, command) in [(old, "save_graph"), (pending, "save_graph"), (attempt, "plan_goal_stream")] {
            assert_eq!(owner.status(&token)["state"], "unknown");
            assert_eq!(reader.read_receipt(&token, crate::model::now()).unwrap(), None);
            let Begin::Reply(409, error) = owner.begin(&token, commands::lookup(command).unwrap(), &json!({}), 1421, "retry") else { panic!() };
            assert_eq!(error["errorInfo"]["code"], "OPERATION_OUTCOME_UNKNOWN");
        }
    }
}
