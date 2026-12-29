//! No built-in subscription. A managed program can derive its own events from
//! retained history and decide which facts (if any) leave the source.
use super::*;
use std::time::{Duration, Instant};

#[test]
fn ambient_listener_observes_history_and_message_content_across_restarts() {
    let data = tempfile::tempdir().unwrap();
    let root = data.path().canonicalize().unwrap();
    let project = tempfile::tempdir().unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open_lazy(&root).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: root.join("unused"),
    });
    // This writer has no Hook outbox producer. Only the SQLite rows are visible.
    let store = crate::store::Store::open_writer(&root.join("events.sqlite")).unwrap();
    let message = |text: &str| EventKind::NodeMessaged {
        identity: None,
        node: "task".into(),
        instruction: text.into(),
        literal_slash: false,
        images: None,
        queued: true,
        request_id: None,
    };
    let waiting = || {
        let mut state = Snapshot {
            run_id: Uuid::new_v4().to_string(),
            ..Default::default()
        };
        store.append(&mut state, EventKind::DirectOpened {
            goal: "work".into(),
            config: serde_json::from_value(
                json!({"repository":project.path(), "model":"test/model"}),
            ).unwrap(),
            origin: crate::model::DirectOrigin::Standalone,
            literal_slash: false,
            images: None,
        }).unwrap();
        store.append(&mut state, EventKind::Paused { paused: true }).unwrap();
        state
    };
    let mut source = waiting();
    store.append(&mut source, message("旧消息：交接")).unwrap();
    let draft = draft(
        &json!({"repository":project.path(),"sourceRunId":source.run_id}),
        &service,
    )
    .unwrap();
    assert_eq!(draft["currentRunId"], source.run_id);
    let file = PathBuf::from(draft["definitionPath"].as_str().unwrap());
    let dir = file.parent().unwrap();
    let id = dir.file_name().unwrap().to_str().unwrap();
    let history = fs::read_to_string(dir.join("reference/history.md")).unwrap();
    assert!(
        history.contains("events.sqlite") && history.contains(draft["dataRoot"].as_str().unwrap())
    );
    // Exit after every sample, including initialization. The handler advances
    // the cursor; replay before that point uses the same stable delivery ID.
    fs::write(dir.join("scripts/watch.cjs"), r#"
const fs = require('node:fs'), path = require('node:path');
const [root, run] = process.argv.slice(2);
const db = new (require('node:sqlite').DatabaseSync)(path.join(root,'events.sqlite'), {readOnly:true});
const cursor = path.join(process.env.PI_N_LOCAL_DATA, 'cursor');
if (!fs.existsSync(cursor)) {
  fs.writeFileSync(cursor, String(db.prepare('SELECT max(sequence) n FROM events WHERE run_id=?').get(run).n));
} else {
  const rows = db.prepare('SELECT sequence,kind,payload FROM events WHERE run_id=? AND sequence>? ORDER BY sequence');
  for (const {sequence,kind,payload} of rows.all(run, Number(fs.readFileSync(cursor,'utf8')))) {
    const type = kind === 'conversation_renamed' ? 'local.rename' :
      kind === 'node_messaged' && JSON.parse(payload).instruction.includes('交接') ? 'local.hit' : null;
    if (!type) continue;
    const line = JSON.stringify({id:`history:${run}:${sequence}`, type, payload:{sequence}});
    console.log(line); console.log(line);
    break;
  }
}
"#).unwrap();
    fs::write(
        dir.join("scripts/handle.cjs"),
        r#"
const fs = require('node:fs'), path = require('node:path');
const {type,payload} = JSON.parse(fs.readFileSync(0,'utf8'));
fs.appendFileSync('signals', `${type}:${payload.sequence}\n`);
const cursor = path.join(process.env.PI_N_LOCAL_DATA,'cursor');
fs.writeFileSync(cursor + '.next', String(payload.sequence));
fs.renameSync(cursor + '.next', cursor);
if (type === 'local.hit') console.log('{"finished":true}');
"#,
    )
    .unwrap();
    fs::write(&file, json!({
        "on":"local.*", "handler":"scripts/handle.cjs", "restartDelayMs":100,
        "listen":{"stdout":{"program":"node", "args":["scripts/watch.cjs",draft["dataRoot"],draft["currentRunId"]]}}
    }).to_string()).unwrap();
    struct Stop(PathBuf, Arc<AtomicBool>);
    impl Drop for Stop {
        fn drop(&mut self) {
            self.1.store(true, Ordering::Release);
            changes::pending(&self.0);
            shutdown(&self.0);
        }
    }
    let stop = Stop(root.clone(), Arc::new(AtomicBool::new(false)));
    watch(&service, &root, 1234, stop.1.clone()).unwrap();
    let report = check::inspect(&service, &root, id).unwrap();
    assert_eq!(report["status"], "active", "{report}");
    let deadline = Instant::now() + Duration::from_secs(15);
    let wait = |ready: &dyn Fn() -> bool| {
        while !ready() {
            assert!(Instant::now() < deadline, "listener did not advance");
            thread::sleep(Duration::from_millis(20));
        }
    };
    wait(&|| dir.join("localData/cursor").exists());
    let mut other = waiting();
    store.append(&mut other, message("其他对话：交接")).unwrap();
    store
        .append(
            &mut source,
            EventKind::ConversationRenamed {
                title: "new".into(),
            },
        )
        .unwrap();
    let rename = source.events.last().unwrap().sequence;
    store
        .append(&mut source, message("ordinary message"))
        .unwrap();
    store.append(&mut source, message("准备交接")).unwrap();
    let hit = source.events.last().unwrap().sequence;
    let replay = store.load(&source.run_id).unwrap();
    assert!(replay.paused && replay.executions.is_empty());
    assert_eq!(replay.nodes["task"].pending_messages.iter()
        .map(|message| message.instruction.as_str()).collect::<Vec<_>>(),
        ["旧消息：交接", "ordinary message", "准备交接"]);
    let db = database(&root).unwrap();
    wait(&|| completion::finished(&db, id).unwrap());
    assert_eq!(
        fs::read_to_string(project.path().join("signals")).unwrap(),
        format!("local.rename:{rename}\nlocal.hit:{hit}\n")
    );
}
