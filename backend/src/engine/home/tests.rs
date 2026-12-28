use super::*;

#[test]
fn quiet_home_survives_until_release_and_old_handles_cannot_recreate_it() {
    let id = format!("home:{}", Uuid::new_v4());
    let session = Uuid::new_v4().to_string();
    slots().lock().unwrap().insert(
        id.clone(),
        Arc::new(Slot {
            root: std::env::temp_dir(),
            repository: std::env::current_dir().unwrap(),
            session: session.clone(),
            first_execution: Uuid::new_v4().to_string(),
            views: Default::default(),
            inner: Mutex::new(Home {
                touched: Instant::now() - Duration::from_secs(24 * 3600),
                ..Home::new(PiRole::NodeAgent)
            }),
        }),
    );
    reap();
    let slot = slots().lock().unwrap().get(&id).cloned().unwrap();
    let listen = json!({"operation":"pending_opening","mode":"serial","instance":id,
        "repository":std::env::current_dir().unwrap()});
    for phase in [Phase::Reserved, Phase::Bound] {
        slot.inner.lock().unwrap().phase = phase;
        assert!(dispatch(&listen).unwrap().is_null());
    }
    slot.inner.lock().unwrap().phase = Phase::Home;
    drop(slot);
    dispatch(&json!({"operation":"release","instance":id,"repository":std::env::current_dir().unwrap()})).unwrap();
    assert_eq!(dispatch(&listen).unwrap_err().code, crate::api_contract::ErrorCode::NotFound);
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
        fs::write(agent.join("extensions/home.ts"), r#"import { existsSync } from 'node:fs';
        export default function(pi) {
          if (process.env.PI_SESSION_ID || process.env.PI_MODEL || process.env.PI_N_ACTIVE_RUN_ID) {
            throw new Error('Parent session leaked into home plugin');
          }
          let manager, sessionFile, sessionDir;
          let count = 0;
          let starts = 0;
          pi.on('session_start', async (_, ctx) => {
            starts++;
            if (process.env.PI_N_TEST_STARTUP_UI === 'yes' && starts === 1) {
              delete process.env.PI_N_TEST_STARTUP_UI;
              if (ctx.mode !== 'tui' || !ctx.hasUI) throw Error('No interactive Pi context');
              let disposed = 0;
              const view = (title, onKey) => ({
                render: () => [title], invalidate() {}, handleInput: onKey, dispose() { disposed++; },
              });
              ctx.ui.setHeader(() => view('header'));
              ctx.ui.setWidget('box', () => view('dynamic'));
              ctx.ui.setStatus('count', 'footer');
              ctx.ui.setFooter((_, __, data) => view(data.getExtensionStatuses().get('count')));
              const stop = ctx.ui.onTerminalInput(data => ({data: data.toUpperCase()}));
              const answer = await ctx.ui.custom(async (tui, theme, keys, done) =>
                view(theme.fg('accent', 'startup'), key => done(key)));
              stop();
              if (answer !== 'A') throw Error('Lost startup key');
              const second = await ctx.ui.custom((tui, theme, keys, done) =>
                view('overlay', key => done(key)), { overlay: true, overlayOptions: () => ({width: 16}) });
              if (second !== 'b') throw Error('Wrong overlay focus');
              ctx.ui.setWidget('box', ['plain']);
              ctx.ui.setWidget('box', undefined);
              ctx.ui.setHeader(undefined);
              ctx.ui.setFooter(undefined);
              ctx.ui.setStatus('count', undefined);
              if (!await ctx.ui.confirm('Continue?', 'Open this session')) throw Error('Startup cancelled');
              if (disposed !== 5) throw Error('Unexpected disposal count ' + disposed);
            }
            manager = ctx.sessionManager;
            sessionFile = manager.getSessionFile.bind(manager);
            sessionDir = manager.getSessionDir.bind(manager);
            ctx.ui.setStatus('shared', String(process.pid));
            ctx.ui.addAutocompleteProvider(base => ({
              triggerCharacters: ["!"],
              async getSuggestions(lines, row, col, options) {
                if (!lines[row].startsWith('!')) return base.getSuggestions(lines, row, col, options);
                return { prefix: '!', items: [{ value: 'item', label: 'Item', private: 'from original' }] };
              },
              applyCompletion(lines, row, col, item, prefix) {
                if (prefix !== '!') return base.applyCompletion(lines, row, col, item, prefix);
                return { lines: ['one', item.private], cursorLine: 1, cursorCol: 4 };
              }
            }));
          });
          pi.registerShortcut('ctrl+alt+z', { handler: ctx => {
            if (ctx.ui.getEditorText() !== 'aXXb') throw new Error('wrong editor');
            ctx.ui.pasteToEditor('OK');
            const remove = ctx.ui.onTerminalInput(data => {
              if (data === ' ') { remove(); return { consume: true }; }
              return { data: data.toUpperCase() };
            });
          }});
          pi.registerCommand('pick-home', {
            getArgumentCompletions: value => [{ label: 'Choose ' + value, value: 'picked' }],
            handler: () => {}
          });
          const identity = ctx => [process.pid, ctx.sessionManager.getSessionId(), starts, count, ctx.model.id].join(':');
          pi.registerCommand('ask-home', {handler: async (_,ctx) => {
            await ctx.ui.input('Ask');
          }});
          pi.registerCommand('finish-display', {handler: async (_,ctx) => {
            if (ctx.sessionManager !== manager || count !== 2) throw new Error('Lost extension state');
            ctx.ui.setWidget('shared', undefined);
            ctx.ui.setStatus('shared', undefined);
            ctx.ui.notify('Finished');
          }});
          pi.registerCommand('later-direct', {handler: async () => {
            setTimeout(() => pi.sendUserMessage("delayed follow-up"), 100);
          }});
          pi.on('agent_end', () => {
            if (process.env.PI_N_MODE !== 'node') return;
            const watch = setInterval(() => {
              if (!existsSync('request-turn')) return;
              clearInterval(watch);
              pi.sendUserMessage('external input');
            }, 30);
            watch.unref();
          });
          pi.registerCommand('probe-home', {handler: async (args,ctx) => {
            if (ctx.sessionManager !== manager || sessionFile() || sessionDir()) {
              throw new Error('Draft leaked a file or lost its session');
            }
            count++;
            ctx.ui.setWidget('shared', ['starting']);
            setTimeout(() => ctx.ui.setWidget('shared', ['ready ' + count]), 120);
            pi.appendEntry('home-counter', { count });
            ctx.ui.notify(identity(ctx));
            if (args === 'switch') await pi.setModel(ctx.modelRegistry.find('probe','first'));
          }});
          pi.registerCommand('start-home', {handler: async (args,ctx) => {
            pi.appendEntry('native-trigger', {args});
            await Promise.resolve();
            if (args === 'custom') pi.sendMessage({ customType:'probe', content:'hidden request', display:false }, {triggerTurn:true});
            else setTimeout(() => pi.sendUserMessage('native opening'), 75);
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
        if planner {
            let server = crate::native::installation_root().join("pi/packages/mcp/test/fixtures/stdio-server.mjs");
            fs::create_dir(repository.join(".pi")).unwrap();
            fs::write(repository.join(".pi/mcp.json"), json!({"mcpServers": {"home": {
                "command": crate::native::trusted_node().unwrap(), "args": [server], "exposure": "direct"
            }}}).to_string()).unwrap();
        }
        let mode = if planner { "graph" } else { "serial" };
        let config: Config =
            serde_json::from_value(json!({"repository":repository,"model":"probe/second",
            "thinkingLevel":"off","maxParallel":2,"maxFeedback":0}))
            .unwrap();
        let id = format!("home:{}", Uuid::new_v4());
        let session = Uuid::new_v4().to_string();
        let execution = (!planner).then(|| Uuid::new_v4().to_string());
        let slot = Arc::new(Slot {
            root: temp.path().to_owned(),
            repository: repository.clone(),
            session: session.clone(),
            first_execution: execution.clone().unwrap_or_else(|| Uuid::new_v4().to_string()),
            views: Default::default(),
            inner: Mutex::new(Home::new(role)),
        });
        let make_command = |role| {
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
            command
        };
        let mut catalog = json!({"operation":"catalog","home":true,"mode":mode,"draftId":id,
            "repository":repository,"model":"probe/first","thinkingLevel":"off"});
        let session_dir = slot.directory(role).unwrap();
        fs::create_dir_all(&session_dir).unwrap();
        let unused = std::process::Command::new("must-not-launch");
        assert!(matches!(launch(&slot, &slot.inner.lock().unwrap().active, &id, &catalog, unused),
            Err(error) if error.contains("unused home session directory")));
        fs::remove_dir(&session_dir).unwrap();
        let mut initial = make_command(role);
        if retry { initial.env("PI_N_TEST_STARTUP_UI", "yes"); }
        let host = launch(&slot, &slot.inner.lock().unwrap().active, &id, &catalog, initial).unwrap();
        let pid = host.child.id();
        slot.inner.lock().unwrap().active.host = Some(host);
        slots().lock().unwrap().insert(id.clone(), slot.clone());
        assert!(bound_execution(&session).is_none());
        if retry {
            // get_state can be buffered on the same pipe as the answer.
            // Neither a catalog nor a command invocation exists yet.
            let request = catalog.clone();
            let loading = thread::spawn(move || dispatch(&request));
            let deadline = Instant::now() + Duration::from_secs(15);
            // The same early input reader must serve both GUI and native
            // prompts without consuming the pending catalog request.
            let mut prior = Value::Null;
            for (label, data) in [("startup", "a"), ("overlay", "b")] {
                let screen = loop {
                    let view = json!(display(&id, &repository).unwrap());
                    let rows = view["serial"].as_array().unwrap();
                    if let Some(screen) = rows.iter().find(|row| row["kind"] == "tui"
                        && row["area"] == "above" && row["focus"].is_string() && row["focus"] != prior["focus"])
                    {
                        if rows.iter().any(|row| row["area"] == "below") { break screen.clone(); }
                    }
                    assert!(Instant::now() < deadline, "startup component was lost: {view}");
                    thread::sleep(Duration::from_millis(15));
                };
                let mut frames = session_ui::tui::subscribe(&json!({"keys":[screen["key"]]})).unwrap();
                let mut buf = [0u8; 16384];
                let n = std::io::Read::read(&mut frames, &mut buf).unwrap();
                let paint = std::str::from_utf8(&buf[..n]).unwrap();
                assert!(paint.contains(label) && paint.contains("dynamic") && paint.contains("header"), "{paint}");
                if !prior.is_null() { assert!(session_ui::tui::input(&prior).is_err()); }
                prior = json!({"key":screen["key"],"focus":screen["focus"],"data":data});
                session_ui::tui::input(&prior).unwrap();
            }
            let key = loop {
                let view = json!(display(&id, &repository).unwrap());
                if let Some(dialog) = view["serial"].as_array().unwrap().iter()
                    .find(|row| row["request"]["title"] == "Continue?") {
                    break dialog["key"].as_str().unwrap().to_owned();
                }
                assert!(Instant::now() < deadline, "startup question was lost: {view}");
                thread::sleep(Duration::from_millis(15));
            };
            session_ui::respond(&key, &json!({"confirmed":true})).unwrap();
            assert_eq!(loading.join().unwrap().unwrap()["instance"], id);
            assert!(session_ui::respond(&key, &json!({"confirmed":false})).is_err());
        }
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
            if index == 0 {
                let view = json!(display(&id, &repository).unwrap());
                let binding = view[mode].as_array().unwrap().iter().find(|row| row["kind"] == "editor").unwrap();
                let key = binding["key"].as_str().unwrap();
                assert!(binding["shortcuts"].as_array().unwrap().iter().any(|key| key == "ctrl+alt+z"));
                let mut sequence = 0;
                let mut send = |mut request: Value| {
                    sequence += 1;
                    request["client"] = json!("test");
                    request["sequence"] = json!(sequence);
                    request["revision"] = json!("revision");
                    session_ui::editor(key, &request).unwrap()
                };
                let args = send(json!({"kind":"suggest","text":"/pick-home abc","start":14,"end":14}));
                assert_eq!(args["suggestions"]["items"][0]["label"], "Choose abc");
                let list = send(json!({"kind":"suggest","text":"!","start":1,"end":1}));
                assert!(!list.to_string().contains("from original"));
                let result = send(json!({"kind":"apply","text":"!","start":1,"end":1,
                    "token":list["suggestions"]["token"],"index":0}));
                assert_eq!(result["edit"], json!({"text":"one\nfrom original","caret":8}));
                let keypress = |data: &str| json!({"kind":"key","data":data,"text":"aXXb","start":1,"end":3});
                assert_eq!(send(keypress("\x1b[122;7u"))["consumed"], true);
                let view = json!(display(&id, &repository).unwrap());
                let write = view[mode].as_array().unwrap().iter().find(|row| row["request"]["method"] == "set_editor_text").unwrap();
                assert_eq!(write["request"]["text"], "aOKb");
                assert_eq!(write["request"]["caret"], 3);
                session_ui::respond(write["key"].as_str().unwrap(), &json!({})).unwrap();
                assert_eq!(send(keypress("a"))["data"], "A");
                assert_eq!(send(keypress(" "))["consumed"], true);
                assert_eq!(send(keypress(" "))["data"], " ");
            }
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
                (_, true) => "/probe-home",
                (_, false) => "/probe-home switch",
            };
            let command = Uuid::new_v4().to_string();
            let fields = |op: &str| {
                json!({"operation":op,"instance":id,"repository":repository,
                "commandId":command,"text":text})
            };
            dispatch(&fields("execute")).unwrap();
            assert!(reserve(&id, &config, Some(mode), "Hello", None).is_err());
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
            assert_eq!(messages, [expected]);
            dispatch(&fields("cancel")).unwrap();
            let deadline = Instant::now() + Duration::from_secs(4);
            loop {
                let ui = json!(display(&id, &repository).unwrap());
                if ui[mode][1]["lines"][0] == format!("ready {}", index + 1) {
                    assert_eq!(ui[mode][0]["text"], pid.to_string());
                    break;
                }
                assert!(Instant::now() < deadline, "{ui}");
                thread::sleep(Duration::from_millis(15));
            }
            if index == 0 && retry {
                let mut alternate = Draft::new(PiRole::Planner);
                let mut other = catalog.clone();
                other["mode"] = json!("graph");
                alternate.host = Some(launch(&slot, &alternate, &id, &other, make_command(PiRole::Planner)).unwrap());
                let other_pid = alternate.host.as_ref().unwrap().child.id();
                assert_ne!(pid, other_pid);
                slot.inner.lock().unwrap().alternate = Some(alternate);
                assert_eq!(dispatch(&other).unwrap()["draftId"], id);
                let ui = json!(display(&id, &repository).unwrap());
                assert_eq!(ui["serial"][1]["lines"][0], "ready 1");
                assert_eq!(ui["graph"][0]["text"], other_pid.to_string());
                assert!(display(&id, &global).is_err());
                assert_eq!(slot.inner.lock().unwrap().active.host.as_ref().unwrap().child.id(), other_pid);
                let mut stale = fields("execute");
                stale["mode"] = json!("serial");
                assert!(dispatch(&stale).is_err());
                assert!(reserve(&id, &config, Some(mode), "Hello", None).is_err());
                assert_eq!(dispatch(&catalog).unwrap()["draftId"], id);
                assert_eq!(slot.inner.lock().unwrap().active.host.as_ref().unwrap().child.id(), pid);
            }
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
        let goal = if retry { "Hello" } else if planner { "/probe" } else { "native opening" };
        let ticket = if retry { id.clone() } else {
            let command_id = Uuid::new_v4().to_string();
            let send = |operation: &str| json!({"operation":operation,"instance":id,"repository":repository,
                "commandId":command_id,"text":if planner { "/start-home custom" } else { "/start-home" }});
            dispatch(&send("execute")).unwrap();
            let deadline = Instant::now() + Duration::from_secs(8);
            let opening = loop {
                let state = dispatch(&send("poll")).unwrap();
                if state["status"] != "pending" { break state; }
                assert!(Instant::now() < deadline);
                thread::sleep(Duration::from_millis(10));
            };
            let opening = if planner {
                opening["opening"].clone()
            } else {
                assert!(opening.get("opening").is_none(), "the command ends before the deferred turn");
                dispatch(&send("cancel")).unwrap();
                let observe = |mode| json!({"operation":"pending_opening","instance":id,"repository":repository,"mode":mode});
                let late = loop {
                    let result = dispatch(&observe(mode)).unwrap();
                    if !result.is_null() { break result; }
                    assert!(Instant::now() < deadline, "no opening after command acknowledgment");
                    thread::sleep(Duration::from_millis(10));
                };
                assert!(dispatch(&observe("graph")).unwrap().is_null());
                assert_eq!(dispatch(&observe(mode)).unwrap(), late, "reads cannot consume the input");
                late
            };
            assert_eq!(opening["goal"], goal, "{opening}");
            assert!(!opening.to_string().contains("hidden request"));
            assert!(!session_dir.exists() && server.try_recv().unwrap().is_none());
            assert!(reserve(&id, &config, Some(mode), goal, None).is_err());
            let token = opening["ticket"].as_str().unwrap().to_string();
            assert!(reserve(&token, &config, Some(mode), "other", None).is_err());
            token
        };
        assert!(reserve(&ticket, &config, Some(if planner { "serial" } else { "graph" }), goal, None).is_err());
        drop(reserve(&ticket, &config, Some(mode), goal, None).unwrap()); // rejected admission
        let reservation = reserve(&ticket, &config, Some(mode), goal, None).unwrap();
        assert_eq!(reservation.run_id(), session);
        assert!(bound_execution(&session).is_none());
        reservation.commit();
        assert!(display(&id, &repository).unwrap().serial.is_empty());
        assert!(display(&id, &repository).unwrap().graph.is_empty());
        let admitted = json!(session_ui::for_run(&session, (!planner).then_some(session.as_str())));
        assert_eq!(admitted[1]["lines"][0], "ready 2");
        assert!(session_ui::for_run(&session, planner.then_some(session.as_str())).is_empty());
        assert_eq!(bound_execution(&session), execution);
        assert_eq!(fast_mode(None, Some(&session)).as_deref(), Some("fast"));
        assert!(reserve(&ticket, &config, Some(mode), goal, None).is_err());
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
        let mut current_execution = execution.clone();
        let mut state = crate::model::Snapshot {
            run_id: session.clone(), config: Some(config.clone()), ..Default::default()
        };
        if !planner {
            // As in production, admission records the owner before the
            // worker may write under sessions/<first execution>.
            let id = execution.unwrap();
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
            thinking: Some("off"),
            binding: crate::engine::ExecutionBinding {
                run_id: Some(session.clone()),
                execution_id: current_execution.clone(),
                agent_kind: (!planner).then_some(crate::engine::AgentKind::Serial),
                planner: planner.then(|| crate::engine::PlannerBinding {
                    graph_path: session_dir.join("graph.json"),
                    ..Default::default()
                }),
                test_environment: vec![("PI_CODING_AGENT_DIR", agent.to_string_lossy().into())],
                ..Default::default()
            },
            task: goal.into(),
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
            let original = request.binding.clone();
            request.binding.run_id = Some(Uuid::new_v4().to_string());
            rejected(&request);
            request.binding.run_id = original.run_id;
            request.binding.execution_id = Some(Uuid::new_v4().to_string());
            rejected(&request);
            request.binding.execution_id = original.execution_id;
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
        // Surface a failed Home promotion before inspecting its parked display.
        assert_eq!(result.unwrap(), "ok");
        if !planner {
            let parked = json!(session_ui::for_run(&session, Some(&session)));
            assert_eq!(parked[1]["lines"][0], "ready 2");
            // No command, catalog or browser subscription has run since parking.
            let mut probe = json!({"operation":"pending_opening","repository":repository,"mode":"serial",
                "sessionRunId":session,"sessionId":session});
            fs::write(repository.join("request-turn"), "").unwrap();
            let deadline = Instant::now() + Duration::from_secs(6);
            let turn = loop {
                let pending = idle::dispatch(&probe).unwrap().unwrap();
                if !pending.is_null() { break pending; }
                assert!(Instant::now() < deadline, "external event did not reach the idle Pi session");
                thread::sleep(Duration::from_millis(10));
            };
            assert_eq!(turn["goal"], "external input");
            probe["operation"] = json!("cancel");
            probe["commandId"] = turn["ticket"].clone();
            probe["instance"] = turn["instance"].clone();
            assert_eq!(idle::dispatch(&probe).unwrap().unwrap()["status"], "cancelled");
            let mut target = json!({"operation":"catalog","repository":repository,"mode":"serial",
                "sessionRunId":session,"sessionId":session});
            let catalog = idle::dispatch(&target).unwrap().unwrap();
            assert!(catalog["commands"].as_array().unwrap().iter().any(|c| c["action"] == "task"));
            assert!(catalog["commands"].as_array().unwrap().iter().all(|c| c.get("sourceInfo").is_none()));
            assert!(catalog["commands"].as_array().unwrap().iter().any(|c| c["name"] == "finish-display"));
            target["operation"] = json!("execute");
            target["commandId"] = json!(Uuid::new_v4());
            target["text"] = json!("/finish-display");
            target["instance"] = json!("resident:stale");
            assert!(idle::dispatch(&target).is_err());
            target["instance"] = catalog["instance"].clone();
            assert_eq!(idle::dispatch(&target).unwrap().unwrap()["status"], "pending");
            target["operation"] = json!("poll");
            let deadline = Instant::now() + Duration::from_secs(5);
            let mut messages = Vec::new();
            loop {
                let result = idle::dispatch(&target).unwrap().unwrap();
                messages.extend(result["events"].as_array().unwrap().iter().map(|e| e["message"].clone()));
                if result["status"] == "complete" { break; }
                assert!(Instant::now() < deadline, "{result}");
                thread::sleep(Duration::from_millis(10));
            }
            assert_eq!(messages, [json!("Finished")]);
            assert!(session_ui::for_run(&session, Some(&session)).iter()
                .all(|item| matches!(item, crate::api_contract::SessionComponent::Editor { .. })));
            target["operation"] = json!("execute");
            target["text"] = json!("/later-direct");
            target["commandId"] = json!(Uuid::new_v4());
            idle::dispatch(&target).unwrap();
            target["operation"] = json!("poll");
            let deadline = Instant::now() + Duration::from_secs(5);
            while idle::dispatch(&target).unwrap().unwrap()["status"] == "pending" {
                assert!(Instant::now() < deadline);
                thread::sleep(Duration::from_millis(10));
            }
            target["operation"] = json!("cancel");
            idle::dispatch(&target).unwrap();
            let read = json!({"operation":"pending_opening","repository":repository,"mode":"serial",
                "sessionRunId":session,"sessionId":session});
            let opening = loop {
                let reply = idle::dispatch(&read).unwrap().unwrap();
                if !reply.is_null() { break reply; }
                assert!(Instant::now() < deadline, "remount did not find the held Direct input");
                thread::sleep(Duration::from_millis(10));
            };
            assert_eq!(opening["instance"], catalog["instance"]);
            assert_eq!(opening["goal"], "delayed follow-up");
            let mut wrong = read.clone();
            wrong["sessionRunId"] = json!(Uuid::new_v4());
            assert_eq!(idle::dispatch(&wrong).unwrap(), Some(Value::Null));
            let reserve = |instance, goal| idle::reserve(&state, "task", instance,
                opening["ticket"].as_str().unwrap(), goal, None);
            let owner = opening["instance"].as_str();
            assert!(reserve(None, "delayed follow-up").is_err());
            assert!(reserve(Some("resident:other"), "delayed follow-up").is_err());
            assert!(reserve(owner, "a different message").is_err());
            let claim = reserve(owner, "delayed follow-up").unwrap().unwrap();
            assert_eq!(idle::dispatch(&read).unwrap(), Some(Value::Null));
            assert!(reserve(owner, "delayed follow-up").is_err());
            drop(claim);
            assert_eq!(idle::dispatch(&read).unwrap(), Some(opening.clone()));
            target["commandId"] = opening["ticket"].clone();
            assert_eq!(idle::dispatch(&target).unwrap().unwrap()["status"], "cancelled");
            assert_eq!(idle::dispatch(&read).unwrap(), Some(Value::Null));
            stop_lingering_for_run(&session);
            assert!(reserve(owner, "delayed follow-up").is_err());
        }
        stop_lingering_for_run(&session);
        assert!(session_ui::for_run(&session, (!planner).then_some(session.as_str())).is_empty());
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
        assert!(timeout.contains("default 120s for foreground commands, no default for background commands"), "{bash}");
        if planner {
            assert!(!body.to_string().contains(&attempt));
            assert!(body["messages"].to_string().contains("hidden request"));
            assert!(body["messages"].to_string().contains("HOME PLANNER POLICY"));
            assert!(body["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|tool| tool["function"]["name"] == "edit_graph"));
            for name in ["write", "edit", "mcp__home__echo"] {
                assert!(body["tools"].as_array().unwrap().iter()
                    .any(|tool| tool["function"]["name"] == name));
            }
        }
        let (file, _, _) = crate::session_branch::open_session(&session_dir, &session, &repository).unwrap();
        let saved = fs::read_to_string(file).unwrap();
        let header: Value = serde_json::from_str(saved.lines().next().unwrap()).unwrap();
        assert_eq!(header["id"], session);
        assert_eq!(header["piNRunId"], session);
        assert!(!saved.contains("/probe-home"));
        assert_eq!(saved.matches("home-counter").count(), 2);
        assert_eq!(saved.matches("native-trigger").count(), usize::from(!retry));
        if !retry { assert!(!saved.contains("/start-home")); }
        assert!(bound_execution(&session).is_none());
    }
}
