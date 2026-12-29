use super::*;
use crate::model::Config;

fn workbench(selected: &Value, opening: Option<&str>) -> WorkbenchTurn {
    WorkbenchTurn {
        session: WorkbenchSessionRef {
            workbench_session_id: selected["workbenchSessionId"].as_str().unwrap().into(),
            session_binding: selected["sessionBinding"].as_str().unwrap().into(),
        },
        opening_ticket: opening.map(str::to_owned),
    }
}

fn select(request: &mut Value) {
    let next = dispatch(request).unwrap();
    assert_eq!(next["workbenchSessionId"], request["workbenchSessionId"]);
    assert_ne!(next["sessionBinding"], request["sessionBinding"]);
    request["sessionBinding"] = next["sessionBinding"].clone();
    request["refresh"] = json!(false);
}

fn catalog(selected: &Value) -> Value {
    dispatch(&json!({
        "operation":"catalog", "repository":selected["repository"], "mode":selected["mode"],
        "workbenchSessionId":selected["workbenchSessionId"], "sessionBinding":selected["sessionBinding"]
    })).unwrap()
}

#[test]
fn quiet_home_survives_until_release_and_old_handles_cannot_recreate_it() {
    let repository = std::env::current_dir().unwrap();
    let mut home = dispatch(&json!({"operation":"open","repository":repository,"leaseId":Uuid::new_v4()})).unwrap();
    let id = home["workbenchSessionId"].as_str().unwrap();
    let slot = Slot::lookup(id, &repository).unwrap();
    reap();
    let view = display(id, &repository).unwrap();
    assert!(view.serial.is_empty() && view.graph.is_empty());
    let binding = home["sessionBinding"].clone();
    home["operation"] = json!("catalog");
    home["mode"] = json!("serial");
    home["repository"] = json!(repository);
    assert_eq!(dispatch(&home).unwrap_err().code, ErrorCode::SessionBindingStale);
    assert!(matches!(slot.inner.lock().unwrap().direct, RoleSession::Cold));
    home["operation"] = json!("release");
    home["sessionBinding"] = json!(Uuid::new_v4());
    assert_eq!(dispatch(&home).unwrap_err().code, ErrorCode::SessionBindingStale);
    home["sessionBinding"] = binding;
    dispatch(&home).unwrap();
    assert_eq!(dispatch(&home).unwrap_err().code, ErrorCode::SessionNotFound);
    assert!(matches!(slot.lock(home["sessionBinding"].as_str().unwrap()),
        Err(error) if error.code == ErrorCode::SessionNotFound));
}

#[test]
fn an_unconfirmed_spawn_cannot_authorize_a_second_initialization() {
    let temp = tempfile::tempdir().unwrap();
    let slot = Slot::new(temp.path().into(), temp.path().into(), Uuid::new_v4());
    let mut role = RoleSession::Cold;
    let launch_once = |role: &mut RoleSession| launch(role, &slot, PiRole::NodeAgent,
        Default::default(), std::process::Command::new(temp.path().join("missing-executable")), None);
    assert!(launch_once(&mut role).is_err());
    assert!(matches!(role, RoleSession::Lost));
    assert_eq!(launch_once(&mut role).unwrap_err(), lost().message);
    assert!(matches!(role.current(), Err(error) if error.code == ErrorCode::SessionContinuityLost));
    assert!(matches!(slot.inner.lock().unwrap().compile, RoleSession::Cold));
}

#[test]
fn a_lost_open_response_can_leave_only_a_bounded_empty_allocation() {
    let repository = std::env::current_dir().unwrap();
    let open = json!({"operation":"open","repository":repository,"leaseId":Uuid::new_v4()});
    let home = dispatch(&open).unwrap();
    assert_eq!(dispatch(&open).unwrap_err().code, ErrorCode::SessionInUse);
    let id = home["workbenchSessionId"].as_str().unwrap();
    let slot = Slot::lookup(id, &repository).unwrap();
    slot.inner.lock().unwrap().allocated = Instant::now() - UNATTACHED;
    reap();
    assert!(!slots().lock().unwrap().contains_key(id));
    assert!(matches!(slot.lock(home["sessionBinding"].as_str().unwrap()),
        Err(error) if error.code == ErrorCode::SessionNotFound));
}

#[test]
fn one_sweep_releases_an_old_home_after_its_last_host_exits() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path();
    let slot = Arc::new(Slot::new(repo.into(), repo.into(), Uuid::new_v4()));
    let mut child = std::process::Command::new(crate::native::trusted_node().unwrap());
    child.args(["-e", "process.exit(0)"]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    process_control::configure_command(&mut child);
    let mut host = idle::spawn(child, Default::default(), None, &slot.identity.session, Some(&slot.id), "", None).unwrap();
    host.process.as_mut().wait().unwrap();
    let view = Arc::downgrade(&host.channels.display);
    {
        let mut state = slot.inner.lock().unwrap();
        state.allocated = Instant::now() - UNATTACHED;
        state.direct = RoleSession::Ready(Box::new(host));
        state.compile = RoleSession::Lost;
    }
    slots().lock().unwrap().insert(slot.id.clone(), slot.clone());
    reap();
    assert!(!slots().lock().unwrap().contains_key(&slot.id));
    // The stdout observer may still be clearing the display after EOF.
    let deadline = Instant::now() + Duration::from_secs(2);
    while view.strong_count() != 0 {
        assert!(Instant::now() < deadline, "released Home retained its display");
        thread::yield_now();
    }
}

#[test]
fn abandonment_during_a_reservation_retires_only_an_uncommitted_host() {
    for commit in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path();
        let lease = Uuid::new_v4();
        let slot = Arc::new(Slot::new(repo.into(), repo.into(), lease));
        let mut child = std::process::Command::new(crate::native::trusted_node().unwrap());
        child.args(["-e", r#"
            require('node:readline').createInterface({input: process.stdin}).on('line', line => {
                console.log(JSON.stringify({type:'response', command:'prompt', id:JSON.parse(line).id,
                    success:true, data:{disposition:'handled'}}));
            });
        "#]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        process_control::configure_command(&mut child);
        let host = idle::spawn(child, Default::default(), None, &slot.identity.session, Some(&slot.id), "", None).unwrap();
        let tree = host.tree().clone();
        host.channels.parked.store(true, Ordering::Release);
        let session = {
            let mut state = slot.inner.lock().unwrap();
            state.selected = Some(PiRole::NodeAgent);
            state.direct = RoleSession::Ready(Box::new(host));
            state.allocated = Instant::now() - UNATTACHED;
            slot.reference(&state)
        };
        slots().lock().unwrap().insert(slot.id.clone(), slot.clone());
        let turn = WorkbenchTurn { session, opening_ticket: None };
        let config: Config = serde_json::from_value(json!({"repository":repo,"model":"test/model"})).unwrap();
        let held = reserve(&turn, &config, "serial", "typed", None).unwrap();
        reap(); // The host is in the Reservation; its role slot now looks empty.
        assert!(slots().lock().unwrap().contains_key(&slot.id));
        let leave = json!({"operation":"abandon","leaseIds":[lease]});
        dispatch(&leave).unwrap();
        assert!(!slots().lock().unwrap().contains_key(&slot.id));
        assert!(slot.lock(&turn.session.session_binding).is_err(), "fence copied references");
        assert!(tree.has_live_members());
        drop(slot);
        if commit {
            let first = held.commit();
            dispatch(&leave).unwrap();
            reap();
            assert!(tree.has_live_members(), "a late page release reached a Run-owned binding");
            drop(first);
        } else {
            drop(held);
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        while tree.has_live_members() {
            assert!(Instant::now() < deadline, "unowned Pi host did not exit");
            thread::sleep(Duration::from_millis(10));
        }
    }
}

// The child deliberately withholds get_commands until reserveInput. A
// second stdout consumer would steal one of these out-of-order responses.
#[test]
fn a_stalled_catalog_does_not_own_admission_or_receive_the_next_binding() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path();
    let slot = Arc::new(Slot::new(repo.into(), repo.into(), Uuid::new_v4()));
    let signal = repo.join("catalog-started");
    let mut child = std::process::Command::new(crate::native::trusted_node().unwrap());
    child.args(["-e", r#"
        let held, timer;
        const reply = (req, data) => console.log(JSON.stringify({
            type: 'response', command: req.type, id: req.id, success: true, data
        }));
        require('node:readline').createInterface({input: process.stdin}).on('line', line => {
            const req = JSON.parse(line);
            if (req.type === 'get_commands') {
                held = req;
                require('node:fs').writeFileSync(process.env.SIGNAL, 'waiting');
                timer = setTimeout(() => {
                    require('node:fs').writeFileSync(process.env.SIGNAL, 'blocked');
                    reply(held, {commands: []});
                }, 3000);
            } else {
                clearTimeout(timer);
                reply(req, {disposition: 'handled'});
                if (held) reply(held, {commands: [{name:'obsolete',source:'extension'}]});
                held = undefined;
            }
        });
    "#]).env("SIGNAL", &signal).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    process_control::configure_command(&mut child);
    let host = idle::spawn(child, Default::default(), None, &slot.identity.session, Some(&slot.id), "", None).unwrap();
    host.channels.parked.store(true, Ordering::Release);
    let reference = {
        let mut state = slot.inner.lock().unwrap();
        state.selected = Some(PiRole::NodeAgent);
        state.direct = RoleSession::Ready(Box::new(host));
        slot.reference(&state)
    };
    slots().lock().unwrap().insert(slot.id.clone(), slot.clone());
    slot.inner.lock().unwrap().allocated = Instant::now() - Duration::from_secs(24 * 3600);
    reap(); // A live Home cannot expire even if it was never issued a command.
    let read = json!({"operation":"catalog","mode":"serial","repository":repo,
        "workbenchSessionId":slot.id,"sessionBinding":reference.session_binding});
    let catalog = thread::spawn(move || dispatch(&read));
    let deadline = Instant::now() + Duration::from_secs(5);
    while !signal.exists() {
        assert!(Instant::now() < deadline);
        thread::yield_now();
    }
    let config: Config = serde_json::from_value(json!({"repository":repo,"model":"test/model"})).unwrap();
    let turn = WorkbenchTurn { session: reference, opening_ticket: None };
    let reserved = reserve(&turn, &config, "serial", "typed", None).unwrap();
    let result = catalog.join().unwrap();
    let first = reserved.commit();
    assert_eq!(fs::read_to_string(signal).unwrap(), "waiting", "catalog blocked the first input");
    assert!(result.is_err(), "a retired selection published a stale catalog");
    drop(first);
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
        let slot = Arc::new(Slot::new(temp.path().to_owned(), repository.clone(), Uuid::new_v4()));
        let id = slot.id.clone();
        let session = slot.identity.session.clone();
        let execution = (!planner).then(|| slot.identity.first_execution.clone());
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
        let mut selected = json!({"operation":"select", "mode":mode, "workbenchSessionId":id,
            "sessionBinding": slot.inner.lock().unwrap().binding, "repository":repository,
            "model":"probe/first", "thinkingLevel":"off"});
        let session_dir = slot.identity.directory(role).unwrap();
        fs::create_dir_all(&session_dir).unwrap();
        let unused = std::process::Command::new("must-not-launch");
        let mut candidate = RoleSession::Cold;
        assert!(matches!(launch(&mut candidate, &slot, role, selection(&selected).unwrap(), unused, None),
            Err(error) if error.contains("unused home session directory")));
        assert!(matches!(candidate, RoleSession::Cold), "preflight did not cross spawn");
        fs::remove_dir(&session_dir).unwrap();
        let mut initial = make_command(role);
        if retry { initial.env("PI_N_TEST_STARTUP_UI", "yes"); }
        launch(&mut candidate, &slot, role, selection(&selected).unwrap(), initial, None).unwrap();
        let pid = candidate.current().unwrap().pid();
        *slot.inner.lock().unwrap().role_mut(role) = candidate;
        slots().lock().unwrap().insert(id.clone(), slot.clone());
        if retry {
            // get_state can be buffered on the same pipe as the answer.
            // Neither a catalog nor a command invocation exists yet.
            let mut request = selected.clone();
            let loading = thread::spawn(move || {
                select(&mut request);
                request
            });
            let deadline = Instant::now() + Duration::from_secs(15);
            // The same early input reader must serve both GUI and native
            // prompts without consuming the pending selection request.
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
            selected = loading.join().unwrap();
            assert!(session_ui::respond(&key, &json!({"confirmed":false})).is_err());
        } else {
            select(&mut selected);
        }
        if !planner {
            assert_eq!(catalog(&selected)["instance"], id);
            fs::write(
                agent.join("extensions/extra.ts"),
                "export default pi => { pi.registerCommand('extra-home', {handler: async () => {}}); }",
            )
            .unwrap();
            selected["refresh"] = json!(true);
            select(&mut selected);
            let updated = catalog(&selected);
            assert!(updated["commands"]
                .as_array()
                .unwrap()
                .iter()
                .any(|cmd| cmd["name"] == "extra-home"));

        }
        for (index, model) in ["first", "second"].iter().enumerate() {
            if index == 1 {
                // A refresh with unchanged resources must not reset plugin memory.
                selected["refresh"] = json!(true);
            }
            selected["model"] = json!(format!("probe/{model}"));
            select(&mut selected);
            let binding = selected["sessionBinding"].clone();
            assert_eq!(catalog(&selected)["instance"], id);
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
                    "sessionBinding":binding,"mode":mode,"commandId":dialog,"text":"/ask-home"})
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
                "sessionBinding":binding,"mode":mode,"commandId":command,"text":text})
            };
            dispatch(&fields("execute")).unwrap();
            assert!(reserve(&workbench(&selected, None), &config, mode, "Hello", None).is_err());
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
                let mut other = selected.clone();
                other["mode"] = json!("graph");
                let mut alternate = RoleSession::Cold;
                launch(&mut alternate, &slot, PiRole::Planner, selection(&other).unwrap(), make_command(PiRole::Planner), None).unwrap();
                let other_pid = alternate.current().unwrap().pid();
                assert_ne!(pid, other_pid);
                slot.inner.lock().unwrap().compile = alternate;
                select(&mut other);
                let ui = json!(display(&id, &repository).unwrap());
                assert_eq!(ui["serial"][1]["lines"][0], "ready 1");
                assert_eq!(ui["graph"][0]["text"], other_pid.to_string());
                assert!(display(&id, &global).is_err());
                let stale = fields("execute");
                let first = workbench(&selected, None);
                assert_eq!(fast_mode(&id, &first.session.session_binding).unwrap_err().code,
                    ErrorCode::SessionBindingStale);
                let mut invalid = other.clone();
                invalid["mode"] = json!("serial");
                invalid["model"] = json!("-invalid");
                assert!(dispatch(&invalid).is_err());
                assert_eq!(catalog(&other)["instance"], id, "failed switch keeps the Planner binding");
                assert_eq!(dispatch(&stale).unwrap_err().code, ErrorCode::SessionBindingStale);
                assert!(reserve(&first, &config, mode, "Hello", None).is_err());
                selected["sessionBinding"] = other["sessionBinding"].clone();
                select(&mut selected);
                assert_eq!(dispatch(&stale).unwrap_err().code, ErrorCode::SessionBindingStale);
                assert!(matches!(reserve(&first, &config, mode, "Hello", None),
                    Err(error) if error.code == ErrorCode::SessionBindingStale));
                assert_eq!(slot.inner.lock().unwrap().direct.current().unwrap().pid(), pid);
                assert_eq!(catalog(&selected)["instance"], id);
            }
        }
        let speed = Uuid::new_v4().to_string();
        let fast = |op: &str| {
            json!({"operation":op, "instance":id, "repository":repository,
            "sessionBinding":selected["sessionBinding"],"mode":mode,"commandId":speed, "text":"/fast on"})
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
        let binding = selected["sessionBinding"].as_str().unwrap();
        assert_eq!(fast_mode(&id, binding).unwrap().as_deref(), Some("fast"));
        assert!(!agent.join("fast-sessions").exists());
        assert!(!agent.join("timeout-sessions").exists());
        assert!(!session_dir.exists() && !agent.join("sessions").exists());
        assert!(server.try_recv().unwrap().is_none());
        let mut foreign = selected.clone();
        foreign["repository"] = json!(global);
        assert!(dispatch(&foreign).is_err());
        assert!(dispatch(
            &json!({"operation":"execute", "repository":repository, "instance":id,
            "sessionBinding":binding, "mode":mode, "commandId":Uuid::new_v4().to_string(),"text":"do not infer"})
        )
        .is_err());
        let goal = if retry { "Hello" } else if planner { "/probe" } else { "native opening" };
        let ticket = if retry { None } else {
            let command_id = Uuid::new_v4().to_string();
            let send = |operation: &str| json!({"operation":operation,"instance":id,"repository":repository,
                "sessionBinding":binding, "mode":mode, "commandId":command_id,"text":if planner { "/start-home custom" } else { "/start-home" }});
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
                let observe = |mode| json!({"operation":"pending_opening","workbenchSessionId":id,
                    "sessionBinding":binding,"repository":repository,"mode":mode});
                let late = loop {
                    let result = dispatch(&observe(mode)).unwrap();
                    if !result.is_null() { break result; }
                    assert!(Instant::now() < deadline, "no opening after command acknowledgment");
                    thread::sleep(Duration::from_millis(10));
                };
                assert_eq!(dispatch(&observe("graph")).unwrap_err().code, ErrorCode::SessionBindingStale);
                assert_eq!(dispatch(&observe(mode)).unwrap(), late, "reads cannot consume the input");
                late
            };
            assert_eq!(opening["goal"], goal, "{opening}");
            assert!(!opening.to_string().contains("hidden request"));
            assert!(!session_dir.exists() && server.try_recv().unwrap().is_none());
            assert!(reserve(&workbench(&selected, None), &config, mode, goal, None).is_err());
            let token = opening["ticket"].as_str().unwrap().to_string();
            assert!(Uuid::parse_str(&token).is_ok());
            assert!(reserve(&workbench(&selected, Some(&token)), &config, mode, "other", None).is_err());
            Some(token)
        };
        let target = workbench(&selected, ticket.as_deref());
        assert!(reserve(&target, &config, if planner { "serial" } else { "graph" }, goal, None).is_err());
        let listen = json!({"operation":"pending_opening","workbenchSessionId":id,
            "sessionBinding":binding,"repository":repository,"mode":mode});
        let rejected = reserve(&target, &config, mode, goal, None).unwrap();
        assert!(dispatch(&listen).unwrap().is_null());
        let release = json!({"operation":"release","workbenchSessionId":id,
            "sessionBinding":binding,"repository":repository});
        assert_eq!(dispatch(&release).unwrap_err().code, ErrorCode::SessionInUse);
        assert_eq!(dispatch(&selected).unwrap_err().code, ErrorCode::SessionInUse);
        assert!(matches!(reserve(&target, &config, mode, goal, None),
            Err(error) if error.code == ErrorCode::SessionInUse));
        drop(rejected);
        assert_eq!(dispatch(&listen).unwrap()["ticket"].as_str(), ticket.as_deref());
        let reservation = reserve(&target, &config, mode, goal, None).unwrap();
        assert_eq!(reservation.run_id(), session);
        let kind = if retry { crate::model::WorkbenchInput::Prompt } else { crate::model::WorkbenchInput::Prepared };
        assert_eq!(reservation.input(), kind);
        if !retry {
            // Abandon can arrive after reserving a native opening and before
            // COMMIT. Only the selected Run can release the suspended Pi call.
            dispatch(&json!({"operation":"abandon","leaseIds":[slot.lease]})).unwrap();
        }
        let first = reservation.commit();
        assert_eq!(first.input(), kind);
        assert!(!slots().lock().unwrap().contains_key(&id));
        assert_eq!(dispatch(&release).unwrap_err().code, ErrorCode::SessionNotFound);
        assert!(display(&id, &repository).unwrap().serial.is_empty());
        assert!(display(&id, &repository).unwrap().graph.is_empty());
        let admitted = json!(session_ui::for_run(&session, (!planner).then_some(session.as_str())));
        assert_eq!(admitted[1]["lines"][0], "ready 2");
        assert!(session_ui::for_run(&session, planner.then_some(session.as_str())).is_empty());
        assert_eq!(first.first_execution(), execution.as_deref());
        assert_eq!(first.run_id(), session);
        assert_eq!(session_ui::admitted_fast_mode(&session).as_deref(), Some("fast"));
        assert!(matches!(reserve(&target, &config, mode, goal, None),
            Err(error) if error.code == ErrorCode::SessionNotFound));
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
            run_id: session.clone(),
            mode: if planner {
                crate::model::CompileState { config: Some(config.clone()), ..Default::default() }.into()
            } else {
                crate::model::RunData::Direct(crate::model::DirectState { config: (&config).into() })
            },
            lifecycle: if planner {
                crate::model::RunState::fixture("planning", false)
            } else {
                crate::model::RunState::direct_fixture("running")
            },
            ..Default::default()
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
        let attempt = Uuid::new_v4().to_string();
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
            task: if planner {
                crate::engine::ExecutionInput::PlannerTurn { text: goal, literal_slash: false, note: None, turn_id: &attempt }
            } else {
                crate::engine::ExecutionInput::NodeTurn { text: goal, literal_slash: false, turn_id: &attempt }
            },
            system_prompt: planner.then_some("HOME PLANNER POLICY"),
            images: None,
        };
        let mut started = None;
        let mut dispatched = false;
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
                assert!(matches!(first.validate(request),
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
                planner.then_some(PlannerLaunch { id: &attempt, review: false, dispatched: &mut dispatched }),
                Some(LaunchBinding::Home(first)),
            )
        });
        assert!(planner_registration(&session).unwrap().is_none());
        // Surface a failed Home promotion before inspecting its parked display.
        assert_eq!(result.unwrap(), "ok");
        assert_eq!(dispatched, planner);
        if !planner {
            let parked = json!(session_ui::for_run(&session, Some(&session)));
            assert_eq!(parked[1]["lines"][0], "ready 2");
            let key = lingering::SessionKey {
                repository: crate::path_identity::actual_path(&repository).unwrap(), session_id: session.clone(),
            };
            let resident = lingering_pool().with_parked(&session, &key, |host| {
                (host.pid(), host.alive(), host.commands.retiring(), host.resource_generation)
            }).expect("the original Direct writer must be registered to this Run");
            assert_eq!(resident, (pid, true, false, current_resource_generation()), "Direct writer after promotion (retry={retry})");
            // No command, catalog or browser subscription has run since parking.
            let mut probe = json!({"operation":"pending_opening","repository":repository,"mode":"serial",
                "sessionRunId":session,"sessionId":session});
            fs::write(repository.join("request-turn"), "").unwrap();
            let deadline = Instant::now() + Duration::from_secs(6);
            let turn = loop {
                let pending = idle::dispatch(&probe).unwrap().unwrap();
                if !pending.is_null() { break pending; }
                assert!(Instant::now() < deadline, "external event did not reach the idle Pi session (retry={retry})");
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
            let reserve = |instance: Option<&str>, goal: &str| idle::reserve_node(
                &session, &repository, &session, AgentKind::Serial,
                instance.map(|id| (id, opening["ticket"].as_str().unwrap())), goal, None);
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
        assert!(!slots().lock().unwrap().contains_key(&id));
    }
}
