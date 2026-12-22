use super::*;

#[test]
fn expired_home_handles_do_not_silently_create_new_sessions() {
    let id = format!("home:{}", Uuid::new_v4());
    let session = Uuid::new_v4().to_string();
    slots().lock().unwrap().insert(
        id.clone(),
        Arc::new(Slot {
            root: std::env::temp_dir(),
            repository: std::env::current_dir().unwrap(),
            role: PiRole::NodeAgent,
            write_tools: false,
            session: session.clone(),
            first_execution: Some(Uuid::new_v4().to_string()),
            inner: Mutex::new(Draft {
                phase: Phase::Home,
                touched: Instant::now() - DRAFT_IDLE_TTL,
                host: None,
                commands: vec![],
                fast_mode: None,
                job: None,
            }),
        }),
    );
    reap();
    assert!(bound_execution(&session).is_none());
    let catalog = dispatch(&json!({"operation":"catalog", "home":true, "draftId":id,
        "repository":std::env::current_dir().unwrap()}))
    .unwrap();
    assert_eq!(catalog["draftExpired"], true);
}

// Exercise the real CLI against a loopback-only provider. Check both the
// live extension closure and the setup entries that Pi eventually flushes.
#[test]
fn same_live_session_reaches_direct_and_planner_first_requests() {
    for (role, retry) in [
        (PiRole::NodeAgent, true),
        (PiRole::NodeAgent, false),
        (PiRole::Planner, false),
    ] {
        let temp = tempfile::tempdir().unwrap();
        let repository = temp.path().join("project");
        let agent = temp.path().join("agent");
        let global = temp.path().join("global");
        for path in [&repository, &global, &agent.join("extensions")] {
            fs::create_dir_all(path).unwrap();
        }
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1", server.server_addr());
        fs::write(
            agent.join("models.json"),
            json!({"providers":{"probe":{
                "api":"openai-completions","apiKey":"loopback-only","baseUrl":url,
                "models":[{"id":"first"},{"id":"second"}]
            }}})
            .to_string(),
        )
        .unwrap();
        fs::write(
            agent.join("extensions.json"),
            r#"{"overrides":{"pi-n:fast":true}}"#,
        )
        .unwrap();
        fs::write(agent.join("extensions/home.ts"), r#"export default function(pi) {
          if (process.env.PI_SESSION_ID || process.env.PI_MODEL || process.env.PI_N_ACTIVE_RUN_ID) {
            throw new Error('Parent session leaked into home plugin');
          }
          let manager, sessionFile, sessionDir;
          let count = 0;
          let starts = 0;
          pi.on('session_start', (_, ctx) => {
            starts++;
            manager = ctx.sessionManager;
            sessionFile = manager.getSessionFile.bind(manager);
            sessionDir = manager.getSessionDir.bind(manager);
          });
          const identity = ctx => [process.pid, ctx.sessionManager.getSessionId(), starts, count, ctx.model.id].join(':');
          pi.registerCommand('ask-home', {handler: async (_,ctx) => {
            await ctx.ui.input('Ask');
          }});
          pi.registerCommand('probe-home', {handler: async (args,ctx) => {
            if (ctx.sessionManager !== manager || sessionFile() || sessionDir()) {
              throw new Error('Draft leaked a file or lost its session');
            }
            count++;
            pi.appendEntry('home-counter', { count });
            ctx.ui.notify(identity(ctx));
            if (args === 'switch') await pi.setModel(ctx.modelRegistry.find('probe','first'));
            if (args === 'trigger') {
              pi.sendMessage({ customType:'premature', content:'not a turn', display:false }, { triggerTurn:true });
              pi.sendUserMessage('/probe-home');
            }
          }});
          pi.on('before_provider_request', (event,ctx) => ({
            ...event.payload, probe: identity(ctx),
            sameManager: manager === ctx.sessionManager,
            file: ctx.sessionManager.getSessionFile(),
            savedFile: sessionFile(), savedDir: sessionDir(),
            execution: process.env.PI_N_NODE_EXECUTION_ID
          }));
        }"#).unwrap();
        let planner = role == PiRole::Planner;
        let mode = if planner { "graph" } else { "serial" };
        let config: Config =
            serde_json::from_value(json!({"repository":repository,"model":"probe/second",
            "thinkingLevel":"off","plannerWriteTools":false,"maxParallel":2,"maxFeedback":0}))
            .unwrap();
        let id = format!("home:{}", Uuid::new_v4());
        let session = Uuid::new_v4().to_string();
        let execution = (!planner).then(|| Uuid::new_v4().to_string());
        let slot = Arc::new(Slot {
            root: temp.path().to_owned(),
            repository: repository.clone(),
            role,
            write_tools: false,
            session: session.clone(),
            first_execution: execution.clone(),
            inner: Mutex::new(Draft {
                phase: Phase::Home,
                touched: Instant::now(),
                host: None,
                commands: vec![],
                fast_mode: None,
                job: None,
            }),
        });
        let mut command = crate::native::command(role, &repository, &repository).unwrap();
        command
            .env("PI_CODING_AGENT_DIR", &agent)
            .env("PI_TIMEOUT_SETTINGS", agent.join("pi-timeout.json"))
            .env("PI_N_GLOBAL_PI_AGENT_DIR", &global)
            .env("PI_SESSION_ID", "outer-session")
            .env("PI_MODEL", "outer-model")
            .env("PI_N_ACTIVE_RUN_ID", "outer-run")
            .env("PI_N_COMMAND_PROJECT", "1")
            .env("PI_N_COMMAND_RUN_ID", "outer-command")
            .env("PI_N_TIMEOUT_RUN_ID", "outer-command")
            .env("PI_N_TIMEOUT_NODE_SESSION_ID", "outer-node")
            .env("PI_N_ISOLATED_PI_MODELS", "1")
            .env("PI_N_ISOLATED_PI_SEARCH", "1")
            .env("PI_OFFLINE", "1");
        let mut catalog = json!({"operation":"catalog","home":true,"mode":mode,"draftId":id,
            "repository":repository,"model":"probe/first","thinkingLevel":"off","plannerWriteTools":false});
        let session_dir = slot.directory().unwrap();
        fs::create_dir_all(&session_dir).unwrap();
        let unused = std::process::Command::new("must-not-launch");
        assert!(matches!(launch(&slot, &catalog, unused),
            Err(error) if error.contains("unused home session directory")));
        fs::remove_dir(&session_dir).unwrap();
        let host = launch(&slot, &catalog, command).unwrap();
        let pid = host.child.id();
        slot.inner.lock().unwrap().host = Some(host);
        slots().lock().unwrap().insert(id.clone(), slot);
        assert!(bound_execution(&session).is_none());
        if !planner {
            assert_eq!(dispatch(&catalog).unwrap()["instance"], id);
            fs::write(
                agent.join("extensions/extra.ts"),
                "export default pi => { pi.registerCommand('extra-home', {handler: async () => {}}); }",
            )
            .unwrap();
            catalog["refresh"] = json!(true);
            let updated = dispatch(&catalog).unwrap();
            assert!(updated["commands"]
                .as_array()
                .unwrap()
                .iter()
                .any(|cmd| cmd["name"] == "extra-home"));
            catalog["refresh"] = json!(false);
        }
        for (index, model) in ["first", "second"].iter().enumerate() {
            if index == 1 {
                // A refresh with unchanged resources must not reset plugin memory.
                catalog["refresh"] = json!(true);
            }
            catalog["model"] = json!(format!("probe/{model}"));
            assert_eq!(dispatch(&catalog).unwrap()["instance"], id);
            if index == 1 {
                let dialog = Uuid::new_v4().to_string();
                let ask = |op: &str| {
                    json!({"operation":op,"instance":id,"repository":repository,
                    "commandId":dialog,"text":"/ask-home"})
                };
                dispatch(&ask("execute")).unwrap();
                let deadline = Instant::now() + Duration::from_secs(5);
                loop {
                    let reply = dispatch(&ask("poll")).unwrap();
                    if reply["events"][0]["method"] == "input" {
                        break;
                    }
                    assert!(Instant::now() < deadline, "{reply}");
                    thread::sleep(Duration::from_millis(10));
                }
                dispatch(&ask("cancel")).unwrap();
            }
            let text = match (index, planner) {
                (0, _) => "/probe-home",
                (_, true) => "/probe-home trigger",
                (_, false) => "/probe-home switch",
            };
            let command = Uuid::new_v4().to_string();
            let fields = |op: &str| {
                json!({"operation":op,"instance":id,"repository":repository,
                "commandId":command,"text":text})
            };
            dispatch(&fields("execute")).unwrap();
            assert!(reserve(&id, &config, Some(mode)).is_err());
            let mut messages = Vec::new();
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                let poll = dispatch(&fields("poll")).unwrap();
                messages.extend(
                    poll["events"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .filter_map(|e| e["message"].as_str().map(str::to_owned)),
                );
                if poll["status"] == "complete" {
                    break;
                }
                assert!(Instant::now() < deadline, "{poll}");
                thread::sleep(Duration::from_millis(10));
            }
            let expected = format!("{pid}:{session}:1:{}:{model}", index + 1);
            if text.ends_with("trigger") {
                assert_eq!(messages[0], expected);
                assert!(messages[1..]
                    .iter()
                    .any(|message| message.contains("failed")));
            } else {
                assert_eq!(messages, [expected]);
            }
            dispatch(&fields("cancel")).unwrap();
        }
        let speed = Uuid::new_v4().to_string();
        let fast = |op: &str| {
            json!({"operation":op, "instance":id, "repository":repository,
            "commandId":speed, "text":"/fast on"})
        };
        dispatch(&fast("execute")).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let poll = dispatch(&fast("poll")).unwrap();
            assert!(!poll["events"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["statusKey"] == "pi-n:fast"));
            if poll["status"] == "complete" {
                break;
            }
            assert!(Instant::now() < deadline, "{poll}");
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(fast_mode(Some(&id), None).as_deref(), Some("fast"));
        assert!(!agent.join("fast-sessions").exists());
        assert!(!agent.join("timeout-sessions").exists());
        assert!(!session_dir.exists() && !agent.join("sessions").exists());
        assert!(server.try_recv().unwrap().is_none());
        let mut foreign = catalog.clone();
        foreign["repository"] = json!(global);
        assert!(dispatch(&foreign).is_err());
        assert!(dispatch(
            &json!({"operation":"execute", "repository":repository, "instance":id,
            "commandId":Uuid::new_v4().to_string(),"text":"do not infer"})
        )
        .is_err());
        assert!(reserve(&id, &config, Some(if planner { "serial" } else { "graph" })).is_err());
        drop(reserve(&id, &config, Some(mode)).unwrap()); // rejected admission
        let reservation = reserve(&id, &config, Some(mode)).unwrap();
        assert_eq!(reservation.run_id(), session);
        assert!(bound_execution(&session).is_none());
        reservation.commit();
        assert_eq!(bound_execution(&session), execution);
        assert_eq!(fast_mode(None, Some(&session)).as_deref(), Some("fast"));
        assert!(reserve(&id, &config, Some(mode)).is_err());
        let incoming = thread::spawn(move || {
            let mut req = server
                .recv_timeout(Duration::from_secs(20))
                .unwrap()
                .unwrap();
            let mut body = String::new();
            req.as_reader().read_to_string(&mut body).unwrap();
            let event = json!({"id":"probe","object":"chat.completion.chunk","created":1,"model":"second",
                "choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]});
            req.respond(
                tiny_http::Response::from_string(format!("data: {event}\n\ndata: [DONE]\n\n"))
                    .with_header(
                        tiny_http::Header::from_bytes("Content-Type", "text/event-stream").unwrap(),
                    ),
            )
            .unwrap();
            serde_json::from_str::<Value>(&body).unwrap()
        });
        let mut environment = vec![
            ("PI_N_ACTIVE_RUN_ID", session.clone()),
            ("PI_CODING_AGENT_DIR", agent.to_string_lossy().into()),
        ];
        let mut current_execution = execution.clone();
        if planner {
            environment.push((
                "PI_N_GRAPH_PATH",
                session_dir.join("graph.json").to_string_lossy().into(),
            ));
        } else {
            // As in production, admission records the owner before the
            // worker may write under sessions/<first execution>.
            let id = execution.unwrap();
            let mut state = crate::model::Snapshot {
                run_id: session.clone(),
                ..Default::default()
            };
            state.nodes.insert("task".into(), Default::default());
            let store = crate::store::Store::open(&temp.path().join("events.sqlite")).unwrap();
            let start = |id: &str, attempt: u32| crate::model::EventKind::Started {
                execution: serde_json::from_value(json!({
                    "id":id, "node":"task", "revision":1, "attempt":attempt, "sessionId":session,
                    "worktree":repository, "before":"", "status":"running", "startedAt":attempt
                })).unwrap(),
                message_sequences: None,
                fresh_restart: attempt == 1,
            };
            store.append(&mut state, start(&id, 1)).unwrap();
            if retry {
                // Stopped after Started but before the worker could adopt the draft.
                // RecoverInitial keeps the first directory and uses a new RPC owner.
                store.append(&mut state, crate::model::EventKind::Failed {
                    node: "task".into(),
                    execution_id: Some(id),
                    error: crate::model::ExecutionFailure::new(
                        crate::model::FailureKind::UserStopped,
                        "Stopped before Pi startup",
                    ),
                    output_bytes: 0,
                    metrics: None,
                }).unwrap();
                let next = Uuid::new_v4().to_string();
                store.append(&mut state, start(&next, 2)).unwrap();
                current_execution = Some(next);
            }
            environment.push(("PI_N_AGENT_KIND", "serial".into()));
            environment.push(("PI_N_NODE_EXECUTION_ID", current_execution.clone().unwrap()));
        }
        let extension = crate::native::installation_root().join("backend/resources/planner.ts");
        let mut request = PiRequest {
            role,
            config: &config,
            cwd: &repository,
            session_dir: &session_dir,
            session_id: Some(&session),
            extension: planner.then_some(extension.as_path()),
            tools: None,
            extra_args: vec!["--thinking", "off"],
            environment,
            task: "Hello".into(),
            system_prompt: planner.then_some("HOME PLANNER POLICY"),
            images: None,
        };
        let mut started = None;
        let attempt = Uuid::new_v4().to_string();
        assert!(planner_registration(&session).unwrap().is_none());
        let owner = match &current_execution {
            Some(id) => process_control::execution_owner(&session, "task", id),
            None => process_control::planning_owner(&session),
        };
        let foreign = session_dir.with_file_name(Uuid::new_v4().to_string());
        let result = process_control::with_owner(&owner, || {
            // Neither a different worker nor a different session directory
            // may consume the still live draft, even within the same Run.
            let rejected = |request: &PiRequest<'_>| {
                assert!(matches!(claim(request, &std::process::Command::new("must-not-launch")),
                    Err(error) if error.contains("does not belong to this execution")));
            };
            for key in ["PI_N_ACTIVE_RUN_ID", "PI_N_NODE_EXECUTION_ID"] {
                request.environment.insert(0, (key, Uuid::new_v4().to_string()));
                rejected(&request);
                request.environment.remove(0);
            }
            request.session_dir = &foreign;
            rejected(&request);
            request.session_dir = &session_dir;
            run_pi_inner(
                request,
                |line| {
                    if line.contains("pi_n_process_started") {
                        let registration = planner_registration(&session).unwrap();
                        assert_eq!(registration.and_then(|r| r.planning_id), planner.then(|| attempt.clone()));
                        started = Some(serde_json::from_str::<Value>(&line).unwrap());
                    }
                },
                Some(Duration::from_secs(20)),
                None,
                planner.then_some(attempt.as_str()),
            )
        });
        assert!(planner_registration(&session).unwrap().is_none());
        stop_lingering_for_run(&session);
        assert_eq!(result.unwrap(), "ok");
        let started = started.unwrap();
        assert_eq!(started["prewarmStage"], "home");
        assert_eq!(started["pid"], pid);
        assert_eq!(started["sessionId"], session);
        let body = incoming.join().unwrap();
        assert_eq!(body["probe"], format!("{pid}:{session}:1:2:second"));
        assert_eq!(body["model"], "second");
        assert_eq!(body["sameManager"], true);
        assert_eq!(body["execution"].as_str(), current_execution.as_deref());
        assert_eq!(body["savedFile"], body["file"]);
        assert!(crate::path_identity::same_path(
            Path::new(body["savedDir"].as_str().unwrap()), &session_dir
        ));
        assert!(crate::path_identity::same_path(
            Path::new(body["file"].as_str().unwrap()).parent().unwrap(),
            &session_dir
        ));
        assert_eq!(body["service_tier"], "priority");
        let timer = agent
            .join("timeout-sessions")
            .join(format!("{session}.json"));
        let saved_timeout: Value = serde_json::from_slice(&fs::read(timer).unwrap()).unwrap();
        assert_eq!(saved_timeout["defaultTimeoutSeconds"], 120);
        let bash = body["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["function"]["name"] == "bash")
            .unwrap();
        let timeout = bash["function"]["parameters"]["properties"]["timeout"]["description"]
            .as_str()
            .unwrap();
        assert!(timeout.contains("session"), "{bash}");
        assert!(!timeout.contains("120s"), "{bash}");
        if planner {
            assert!(!body.to_string().contains(&attempt));
            assert!(!body["messages"].to_string().contains("not a turn"));
            assert!(body["messages"].to_string().contains("HOME PLANNER POLICY"));
            assert!(body["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|tool| tool["function"]["name"] == "edit_graph"));
            assert!(!body["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|tool| matches!(tool["function"]["name"].as_str(), Some("write" | "edit"))));
        }
        let (file, _, _) = crate::session_branch::open_session(&session_dir, &session, &repository).unwrap();
        let saved = fs::read_to_string(file).unwrap();
        let header: Value = serde_json::from_str(saved.lines().next().unwrap()).unwrap();
        assert_eq!(header["id"], session);
        assert_eq!(header["piNRunId"], session);
        assert!(!saved.contains("/probe-home"));
        assert_eq!(saved.matches("home-counter").count(), 2);
        assert!(bound_execution(&session).is_none());
    }
}
