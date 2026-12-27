use super::*;
use std::path::Path;
use std::time::{Duration, Instant};

fn wait_for_idle(service: &Arc<Service>) -> Snapshot {
    let deadline = Instant::now() + Duration::from_secs(120);
    while service.driving.load(Ordering::SeqCst) {
        assert!(Instant::now() < deadline, "batch driver did not settle");
        thread::sleep(Duration::from_millis(20));
    }
    service.runtime.lock().unwrap().state.clone()
}

fn reopen_service(service: Arc<Service>, run_id: &str) -> Arc<Service> {
    let root = service.runtime.lock().unwrap().root.clone();
    let extension = service.extension.clone();
    let deadline = Instant::now() + Duration::from_secs(10);
    while Arc::strong_count(&service) != 1 {
        assert!(Instant::now() < deadline, "driver did not release its runtime");
        thread::sleep(Duration::from_millis(10));
    }
    drop(service);
    Arc::new(Service {
        runtime: Mutex::new(Runtime::open(&root).unwrap().open_run(run_id).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension,
    })
}

fn write_path_adapter(directory: &Path) {
    fs::create_dir_all(directory.join("contracts")).unwrap();
    fs::write(
        directory.join("contracts/windows-path.ts"),
        include_str!("../../engine/contracts/windows-path.ts"),
    )
    .unwrap();
    fs::write(
        directory.join("path-identity.mjs"),
        include_str!("../../engine/path-identity.mjs"),
    )
    .unwrap();
}

fn compiled_launch_adapter(root: &Path) -> PathBuf {
    // This fixture replaces Pi with Node, but its launch adapter must still
    // match the Rust binary rather than an independently edited live checkout.
    let directory = root.join("compiled-launch-adapter");
    write_path_adapter(&directory);
    let adapter = directory.join("launch-binding.mjs");
    fs::write(&adapter, include_str!("../../engine/launch-binding.mjs")).unwrap();
    adapter
}

fn setup(managed: bool, isolate: bool, fail: bool) -> (tempfile::TempDir, PathBuf, Arc<Service>) {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("source");
    fs::create_dir(&repo).unwrap();
    fs::write(repo.join("base.txt"), "base").unwrap();
    crate::workspace::git(&repo, &["init", "-q"]).unwrap();
    crate::workspace::git(&repo, &["add", "-A"]).unwrap();
    crate::workspace::git(&repo, &["commit", "-q", "-m", "base"]).unwrap();
    let script = temp.path().join("agent.mjs");
    let adapter = compiled_launch_adapter(temp.path());
    let adapter = serde_json::to_string(&crate::native::host_path(&adapter)).unwrap();
    fs::write(&script, format!("import {{pathToFileURL as compiledAdapterUrl}} from 'node:url';\nconst {{applyLaunchBinding}} = await import(compiledAdapterUrl({adapter}));\n") + r#"
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
const managed = !!process.env.PI_N_LAUNCH_BINDING;
applyLaunchBinding();
const control = path.dirname(fileURLToPath(import.meta.url));
let task = ''; for await (const chunk of process.stdin) task += chunk;
if (process.env.PI_N_MODE === 'merger') {
  fs.appendFileSync(path.join(control, 'merger-args.jsonl'), JSON.stringify(process.argv.slice(2))+'\n');
  fs.writeFileSync(path.join(control, 'active-merger'), 'ready');
  const deadline = Date.now() + 120_000;
  while (!fs.existsSync(path.join(control, 'release-merger'))) {
    if (Date.now() > deadline) throw Error('publication test timed out');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  if (fs.existsSync(path.join(control, 'fail-merger'))) throw Error('deliberate publication failure');
  fs.writeFileSync('base.txt', 'merged siblings');
  execFileSync('git', ['add', '-f', '--', 'base.txt']);
  console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'merged'}]}}));
  process.exit(0);
}
const frame = task.startsWith('\0pi-n-v1:') ? JSON.parse(task.slice('\0pi-n-v1:'.length)) : null;
const continuation = frame?.kind === 'continue';
if (frame?.kind === 'feedback') task = frame.text;
const followup = task.trim() === 'finish a';
const resumedNode = fs.existsSync(path.join(control, 'recover-b')) ? 'b' : 'a';
const name = continuation ? resumedNode : followup ? 'a' : task.trim();
const arg = key => process.argv[process.argv.indexOf(key)+1];
const sessionDir = arg('--session-dir'), id = arg('--session-id');
fs.mkdirSync(sessionDir, {recursive:true});
let session = fs.readdirSync(sessionDir).find(file => file.endsWith(`_${id}.jsonl`));
if (!session) {
  session = `fixture_${id}.jsonl`;
  fs.writeFileSync(path.join(sessionDir, session), JSON.stringify({type:'session',version:3,piNFormat:1,piNRunId:process.env.PI_N_ACTIVE_RUN_ID,id,cwd:process.cwd(),timestamp:new Date().toISOString()})+'\n');
}
const sessionFile = path.join(sessionDir, session);
if (continuation || followup) {
  const history = fs.readFileSync(sessionFile, 'utf8');
  if (!history.includes(`"text":"${name}"`)) throw Error('lost the failed node conversation');
  if (JSON.parse(history.split('\n')[0]).cwd !== process.cwd()) throw Error('fork did not rebind cwd');
  if (fs.readFileSync(`partial-${name}.txt`,'utf8') !== 'unfinished work') throw Error('partial work disappeared');
  fs.writeFileSync(`partial-${name}.txt`,'recovered');
}
if (!continuation) {
  fs.appendFileSync(sessionFile, JSON.stringify({type:'message',id:crypto.randomUUID(),parentId:null,timestamp:new Date().toISOString(),message:{role:'user',piNFeedbackId:frame?.deliveryId,content:[{type:'text',text:task.trim()}],timestamp:Date.now()}})+'\n');
}
if (['root','join'].includes(name) && fs.existsSync(path.join(control, 'external-edits'))) {
  if (name === 'root' && fs.readFileSync('base.txt', 'utf8') !== 'before dispatch') throw Error('source edit before dispatch was lost');
  fs.writeFileSync(path.join(control, `active-${name}`), 'ready');
  const deadline = Date.now() + 120_000;
  while (!fs.existsSync(path.join(control, `release-${name}`))) {
    if (Date.now() > deadline) throw Error('external edit test timed out');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  if (fs.readFileSync('base.txt', 'utf8') !== `during ${name}`) throw Error('live source edit was lost');
}
if (['b', 'e'].includes(name) && fs.existsSync(path.join(control, `hold-${name}`))) {
  fs.writeFileSync(path.join(control, `active-${name}`), 'ready');
  const deadline = Date.now() + 120_000;
  while (!fs.existsSync(path.join(control, `release-${name}`))) {
    if (Date.now() > deadline) throw Error('shared replenishment test timed out');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
if (name === 'a' && fs.existsSync(path.join(control, 'hold-source-a'))) {
  fs.writeFileSync(path.join(control, 'active-source-a'), 'ready');
  const deadline = Date.now() + 120_000;
  while (!fs.existsSync(path.join(control, 'release-source-a'))) {
    if (Date.now() > deadline) throw Error('source prerequisite test timed out');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
if (name === 'b' && fs.existsSync(path.join(control, 'fail-b'))) {
  fs.writeFileSync('partial-b.txt', 'unfinished work');
  throw Error('source prerequisite failed');
}
if (name === 'b1' && fs.readFileSync('partial-b.txt', 'utf8') !== 'recovered') throw Error('private consumer missed source recovery');
if (name === 'a' && fs.existsSync(path.join(control, 'fail-a'))) {
  fs.writeFileSync('partial-a.txt', 'unfinished work');
  if (fs.existsSync(path.join(control, 'hold-a'))) {
    fs.writeFileSync(path.join(control, 'active-a'), 'ready');
    const deadline = Date.now() + 120_000;
    while (!fs.existsSync(path.join(control, 'release-a'))) {
      if (Date.now() > deadline) throw Error('pause test timed out');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  throw Error('deliberate provider failure');
}
if (name === 'join') {
  for (const node of ['a','b','c','d']) if (fs.readFileSync(`${node}.txt`, 'utf8') !== node) throw Error(`missing ${node} before shared join`);
}
if (['a','b','c','d'].includes(name) && fs.existsSync(path.join(control, 'chain')) && fs.readFileSync('root.txt','utf8') !== 'root') throw Error('private batch missed shared input');
if (['b', 'c'].includes(name) && fs.existsSync(path.join(control, 'conflict-bc'))) fs.writeFileSync('base.txt', name);
fs.writeFileSync(`${name}.txt`, name);
fs.writeFileSync(path.join(control, `audit-${name}.json`), JSON.stringify({cwd:process.cwd(), managed, continuation, followup, externalFilePresent:fs.existsSync('external.txt')}));
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'done'}]}}));
"#).unwrap();
    let names = if fail {
        vec!["a", "b", "c", "d"]
    } else {
        vec!["root", "a", "b", "c", "d", "join"]
    };
    let edges = if fail {
        vec![]
    } else {
        vec![
            ("root", "a"),
            ("root", "b"),
            ("root", "c"),
            ("root", "d"),
            ("a", "join"),
            ("b", "join"),
            ("c", "join"),
            ("d", "join"),
        ]
    };
    if fail {
        fs::write(temp.path().join("fail-a"), "fail").unwrap();
    } else {
        fs::write(temp.path().join("chain"), "chain").unwrap();
    }
    let mut config: Config = serde_json::from_value(serde_json::json!({
        "repository": repo, "engine":"pi", "piCommand":"node", "piArgs":[script],
        "model":"test/batches", "maxParallel":0, "postTaskReview":false,
        "isolatedWorkspacesEnabled":isolate,
    }))
    .unwrap();
    if managed {
        config.environment = crate::environment_automatic::resolve(&repo, false)
            .unwrap()
            .0;
    }
    let mut runtime = Runtime::open(&temp.path().join("runtime")).unwrap();
    runtime
        .create_with_goal(
            "batch integration".into(),
            Graph {
                nodes: names
                    .into_iter()
                    .map(|name| Node {
                        isolated_workspace: Some(isolate && matches!(name, "a" | "b" | "c" | "d")),
                        id: name.into(),
                        task: name.into(),
                    })
                    .collect(),
                edges: edges
                    .into_iter()
                    .map(|(from, to)| Edge {
                        from: from.into(),
                        to: to.into(),
                        feedback: false,
                    })
                    .collect(),
            },
            config,
        )
        .unwrap();
    runtime.set_route("graph").unwrap();
    runtime.approve().unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    (temp, repo, service)
}

#[test]
fn driver_private_nodes_hand_off_a_managed_workspace_before_delivery() {
    let (_temp, repo, service) = setup(true, true, false);
    {
        let mut runtime = service.runtime.lock().unwrap();
        let mut graph = runtime.state.graph.clone();
        graph.nodes.retain(|node| matches!(node.id.as_str(), "root" | "a"));
        graph.edges.retain(|edge| edge.to == "a");
        let config = runtime.state.config.clone().unwrap();
        for node in &mut graph.nodes {
            node.isolated_workspace = Some(true);
        }
        runtime.create(graph, config).unwrap();
        runtime.set_route("graph").unwrap();
        runtime.approve().unwrap();
    }
    drive(service.clone());
    let state = wait_for_idle(&service);
    assert_eq!(state.phase, "completed", "{:?}", state.nodes);
    let [root, child] = state.executions.as_slice() else {
        panic!("expected one attempt per node");
    };
    assert!(!crate::path_identity::same_path(Path::new(&root.worktree), &repo));
    assert_eq!(root.worktree, child.worktree);
    assert_ne!(root.session_id, child.session_id);
    assert!(root.result.is_some() && child.input.is_some());
    assert_eq!(state.events.iter().filter(|event| {
        matches!(event.kind, EventKind::PublicationCompleted { .. })
    }).count(), 1);
    assert!(repo.join("root.txt").is_file() && repo.join("a.txt").is_file());
}

#[test]
fn driver_delivers_private_batch_before_shared_join_without_leaking_environment() {
    for (managed, isolate) in [(false, true), (true, true), (true, false)] {
        let (temp, repo, service) = setup(managed, isolate, false);
        let head = crate::workspace::git(&repo, &["rev-parse", "HEAD"]).unwrap();
        let index = fs::read(repo.join(".git/index")).unwrap();
        drive(service.clone());
        let state = wait_for_idle(&service);
        assert_eq!(state.phase, "completed", "{:?}", state.nodes);
        assert_eq!(state.executions.len(), 6);
        assert_eq!(state.isolated_workspaces, Some(false));
        for name in ["root", "a", "b", "c", "d", "join"] {
            let audit: serde_json::Value = serde_json::from_slice(
                &fs::read(temp.path().join(format!("audit-{name}.json"))).unwrap(),
            )
            .unwrap();
            let private = isolate && ["a", "b", "c", "d"].contains(&name);
            assert_eq!(
                crate::path_identity::same_path(Path::new(audit["cwd"].as_str().unwrap()), &repo),
                !private
            );
            assert_eq!(audit["managed"], managed && private);
            assert_eq!(
                fs::read_to_string(repo.join(format!("{name}.txt"))).unwrap(),
                name
            );
        }
        assert_eq!(
            state
                .events
                .iter()
                .filter(|event| matches!(event.kind, EventKind::PublicationCompleted { .. }))
                .count(),
            usize::from(isolate)
        );
        assert_eq!(
            crate::workspace::git(&repo, &["rev-parse", "HEAD"]).unwrap(),
            head
        );
        assert_eq!(fs::read(repo.join(".git/index")).unwrap(), index);
        assert!(state.batch_handoff.is_none());
        let runtime = service.runtime.lock().unwrap();
        if !isolate {
            assert!(state.environment_baseline.is_none());
            assert!(
                !runtime
                    .root
                    .join("environments")
                    .join(&state.run_id)
                    .exists(),
                "an unused explicit policy must not initialize a private environment"
            );
        }
        assert_eq!(
            runtime.store.load(&state.run_id).unwrap().phase,
            "completed"
        );
        assert!(state.nodes["join"].result.is_none());
        assert!(state
            .executions
            .iter()
            .find(|execution| execution.node == "join")
            .unwrap()
            .input
            .is_none());
    }
}

#[test]
fn compiled_launch_adapter_survives_an_update_between_parallel_process_starts() {
    use std::process::{Command, Stdio};

    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("source");
    fs::create_dir(&source).unwrap();
    crate::workspace::git(&source, &["init", "-q"]).unwrap();
    let mut launch = crate::environment_automatic::resolve(&source, false)
        .unwrap()
        .0
        .unwrap()
        .launch;
    launch.variables.clear();
    let business_first = temp.path().join("business-first");
    fs::create_dir(&business_first).unwrap();
    launch.path.insert(
        0,
        crate::native::host_path(&business_first)
            .to_string_lossy()
            .into_owned(),
    );
    launch.unbound_path = Some(launch.path.clone());
    let binding = temp.path().join("launch.json");
    fs::write(&binding, serde_json::to_vec(&launch).unwrap()).unwrap();
    let live = temp.path().join("live-adapter.mjs");
    fs::write(&live, include_str!("../../engine/launch-binding.mjs")).unwrap();
    write_path_adapter(temp.path());
    // Spaces/Unicode/URL-special characters exercise the same URL conversion
    // the batch fixture needs, independently of the checkout's spelling.
    let pinned = compiled_launch_adapter(&temp.path().join("pinned 空格#%"));
    let consumer = temp.path().join("consumer.mjs");
    fs::write(
        &consumer,
        r#"
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
const [adapter,ready,release]=process.argv.slice(2);
fs.writeFileSync(ready,'ready');
while(!fs.existsSync(release)) await new Promise(resolve=>setTimeout(resolve,10));
const module=await import(pathToFileURL(adapter));
module.applyLaunchBinding();
if(!module.managedLaunch()) throw Error('managed binding missing');
console.log('managed binding ready');
"#,
    )
    .unwrap();
    let release = temp.path().join("release");
    let mut children = Vec::new();
    for (pinned, adapter) in [(false, &live), (true, &pinned)] {
        for index in 0..4 {
            let ready = temp.path().join(format!("ready-{pinned}-{index}"));
            let mut command = Command::new(crate::native::trusted_node().unwrap());
            command
                .arg(&consumer)
                .arg(adapter)
                .arg(&ready)
                .arg(&release)
                .current_dir(&source)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            crate::environment::clean_command(&mut command, &launch, Some(&binding)).unwrap();
            crate::process_control::configure_command(&mut command);
            let mut child = command.spawn().unwrap();
            let tree = crate::process_control::track(&child).unwrap_or_else(|error| {
                let _ = child.kill();
                let _ = child.wait();
                panic!("cannot track adapter consumer: {error}");
            });
            children.push((pinned, ready, child, tree));
        }
    }
    let deadline = Instant::now() + Duration::from_secs(15);
    while !children.iter().all(|(_, ready, _, _)| ready.is_file()) {
        if Instant::now() >= deadline
            || children
                .iter_mut()
                .any(|(_, _, child, _)| child.try_wait().unwrap().is_some())
        {
            for (_, _, child, tree) in &mut children {
                tree.terminate();
                let _ = child.wait();
            }
            panic!("adapter consumers did not reach the import boundary");
        }
        thread::sleep(Duration::from_millis(10));
    }
    fs::write(&live, r#"
import {readFileSync} from 'node:fs';
import {dirname} from 'node:path';
let launch;
export function applyLaunchBinding(){
  launch=JSON.parse(readFileSync(process.env.PI_N_LAUNCH_BINDING,'utf8'));
  if(launch.path[0]!==dirname(launch.entry)) throw Error('Declared default entry/PATH must be first (older launch policy)');
}
export function managedLaunch(){return launch;}
"#).unwrap();
    fs::write(&release, "go").unwrap();
    let results: Vec<_> = children
        .into_iter()
        .map(|(pinned, _, child, _tree)| (pinned, child.wait_with_output().unwrap()))
        .collect();
    for (pinned, output) in results {
        let stderr = String::from_utf8_lossy(&output.stderr);
        if pinned {
            assert!(output.status.success(), "{stderr}");
            assert_eq!(
                String::from_utf8_lossy(&output.stdout).trim(),
                "managed binding ready"
            );
        } else {
            assert!(!output.status.success());
            assert!(
                stderr.contains("Error: Declared default entry/PATH"),
                "{stderr}"
            );
        }
    }
}

#[test]
fn managed_startup_failure_keeps_its_cause_and_holds_private_delivery() {
    let (temp, repo, service) = setup(true, true, false);
    let script = temp.path().join("agent.mjs");
    let original = fs::read_to_string(&script).unwrap();
    fs::write(&script, original.replacen("applyLaunchBinding();",
        "applyLaunchBinding(); if (managed) throw new Error('managed startup diagnostic sentinel');", 1)).unwrap();
    drive(service.clone());
    let state = wait_for_idle(&service);
    assert_eq!(state.phase, "needs_attention");
    assert_eq!(state.nodes["root"].status, "completed");
    assert_eq!(state.nodes["join"].status, "blocked");
    for name in ["a", "b", "c", "d"] {
        let node = &state.nodes[name];
        assert_eq!(node.status, "failed");
        let error = node.error.as_deref().unwrap();
        assert!(
            error.contains("managed startup diagnostic sentinel"),
            "{name}: {error}"
        );
        let execution = state
            .executions
            .iter()
            .find(|execution| execution.node == name)
            .unwrap();
        assert!(Path::new(&execution.worktree).is_dir());
        assert!(!crate::path_identity::same_path(
            Path::new(&execution.worktree),
            &repo
        ));
        assert!(!repo.join(format!("{name}.txt")).exists());
    }
    assert!(state
        .events
        .iter()
        .all(|event| !matches!(event.kind, EventKind::PublicationStarted { .. })));
}

#[test]
fn source_nodes_accept_external_edits_before_and_during_execution() {
    for (managed, isolate) in [(false, true), (true, true), (true, false)] {
        let (temp, repo, service) = setup(managed, isolate, false);
        fs::write(temp.path().join("external-edits"), "enabled").unwrap();
        fs::write(repo.join("base.txt"), "before dispatch").unwrap();
        fs::write(repo.join("removed.txt"), "remove during execution").unwrap();
        drive(service.clone());
        let mut index = Vec::new();
        for node in ["root", "join"] {
            let deadline = Instant::now() + Duration::from_secs(120);
            while !temp.path().join(format!("active-{node}")).exists() {
                assert!(
                    Instant::now() < deadline && service.driving.load(Ordering::SeqCst),
                    "source writer did not start: {:?}",
                    service.runtime.lock().unwrap().state.nodes
                );
                thread::sleep(Duration::from_millis(20));
            }
            fs::write(repo.join("base.txt"), format!("during {node}")).unwrap();
            fs::write(repo.join("external.txt"), format!("external {node}")).unwrap();
            if node == "root" {
                fs::remove_file(repo.join("removed.txt")).unwrap();
            }
            crate::workspace::git(&repo, &["add", "base.txt"]).unwrap();
            index = fs::read(repo.join(".git/index")).unwrap();
            fs::write(temp.path().join(format!("release-{node}")), "continue").unwrap();
        }
        let state = wait_for_idle(&service);
        assert_eq!(state.phase, "completed", "{:?}", state.nodes);
        assert!(state
            .executions
            .iter()
            .all(|execution| execution.status == "completed"));
        for node in ["root", "join"] {
            let execution = state
                .executions
                .iter()
                .find(|execution| execution.node == node)
                .unwrap();
            assert!(crate::path_identity::same_path(
                Path::new(&execution.worktree),
                &repo
            ));
            assert_eq!(execution.after.as_deref(), Some(""));
            assert!(execution.input.is_none() && execution.result.is_none());
        }
        assert_eq!(
            fs::read_to_string(repo.join("base.txt")).unwrap(),
            "during join"
        );
        assert_eq!(
            fs::read_to_string(repo.join("external.txt")).unwrap(),
            "external join"
        );
        assert!(!repo.join("removed.txt").exists());
        assert_eq!(fs::read(repo.join(".git/index")).unwrap(), index);
    }
}

#[test]
fn driver_dag_shared_chain_completes_during_private_preflight() {
    assert_dag_slow_preflight(false);
}

#[test]
fn driver_dag_pause_discards_pending_preflight_after_shared_progress() {
    assert_dag_slow_preflight(true);
}

fn assert_dag_slow_preflight(pause: bool) {
    let (temp, repo, service) = setup(true, true, true);
    fs::remove_file(temp.path().join("fail-a")).unwrap();
    let started = temp.path().join("probe-started");
    let release = temp.path().join("release-probe");
    {
        let mut rt = service.runtime.lock().unwrap();
        let mut config = rt.state.config.clone().unwrap();
        config.max_parallel = 2;
        config.environment.as_mut().unwrap().baseline = vec![
            crate::native::trusted_node().unwrap().to_string_lossy().into_owned(),
            "-e".into(),
            r#"const fs = require('node:fs');
            fs.writeFileSync(process.argv[1], 'ready');
            const deadline = Date.now() + 30000;
            while (!fs.existsSync(process.argv[2])) {
                if (Date.now() > deadline) process.exit(1);
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
            }"#.into(),
            started.to_string_lossy().into_owned(),
            release.to_string_lossy().into_owned(),
        ];
        let mut graph = rt.state.graph.clone();
        graph.nodes.retain(|n| n.id != "d");
        for node in &mut graph.nodes {
            node.isolated_workspace = Some(node.id == "a");
        }
        graph.edges.push(Edge { from: "b".into(), to: "c".into(), feedback: false });
        rt.create(graph, config).unwrap();
        rt.set_route("graph").unwrap();
        rt.approve().unwrap();
    }
    drive(service.clone());
    let deadline = Instant::now() + Duration::from_secs(20);
    let during = loop {
        let mut rt = service.runtime.lock().unwrap();
        if (started.exists() && rt.state.nodes["c"].status == "completed")
            || Instant::now() >= deadline || !service.driving.load(Ordering::SeqCst)
        {
            if pause {
                rt.pause(true).unwrap();
            }
            break rt.state.clone();
        }
        drop(rt);
        thread::sleep(Duration::from_millis(15));
    };
    // New edits must not leak into A while it waits for its environment.
    fs::write(repo.join("external.txt"), "after snapshot").unwrap();
    fs::write(release, "continue").unwrap();
    let after = wait_for_idle(&service);
    assert!(started.exists());
    assert_eq!(during.nodes["b"].status, "completed");
    assert_eq!(during.nodes["c"].status, "completed");
    assert_eq!(during.nodes["a"].status, "waiting");
    assert!(during.environment_baseline.is_none());
    assert!(during.events.iter().any(|e| matches!(e.kind, EventKind::SourceSnapshotted { .. })));
    if pause {
        assert!(after.paused && after.environment_baseline.is_none());
        assert_eq!(after.nodes["a"].status, "waiting");
        let versions = temp.path().join("runtime/environments").join(&after.run_id).join("files/versions");
        assert!(!versions.exists() || fs::read_dir(versions).unwrap().next().is_none());
    } else {
        assert_eq!(after.phase, "completed", "{:?}", after.nodes);
        assert_eq!(after.events.iter().filter(|e| matches!(e.kind, EventKind::EnvironmentInitialized { .. })).count(), 1);
        let audit: serde_json::Value = serde_json::from_slice(&fs::read(temp.path().join("audit-a.json")).unwrap()).unwrap();
        assert_eq!(audit["externalFilePresent"], false);
        assert!(repo.join("a.txt").exists() && repo.join("b.txt").exists() && repo.join("c.txt").exists());
    }
}

#[test]
fn driver_dag_refills_after_blocking_one_private_candidate_beside_a_shared_writer() {
    let (temp, _repo, service) = setup(true, true, true);
    fs::remove_file(temp.path().join("fail-a")).unwrap();
    fs::write(temp.path().join("hold-b"), "hold").unwrap();
    {
        let mut rt = service.runtime.lock().unwrap();
        let mut config = rt.state.config.clone().unwrap();
        config.max_parallel = 2;
        let env = config.environment.as_mut().unwrap();
        // c requires a private environment from a shared parent and cannot start.
        env.best_effort = false;
        env.authority.insert("c".into(), "a".into());
        let mut graph = rt.state.graph.clone();
        for node in &mut graph.nodes {
            node.isolated_workspace = Some(node.id == "c");
        }
        for name in ["c", "b", "d"] {
            graph.edges.push(Edge {
                from: "a".into(),
                to: name.into(),
                feedback: false,
            });
        }
        rt.create(graph, config).unwrap();
        rt.set_route("graph").unwrap();
        rt.approve().unwrap();
    }
    drive(service.clone());
    // b waits on our marker. Without an immediate refill d would wait for b.
    let deadline = Instant::now() + Duration::from_secs(30);
    while !(temp.path().join("active-b").exists() && temp.path().join("audit-d.json").exists())
        && Instant::now() < deadline
        && service.driving.load(Ordering::SeqCst)
    {
        thread::sleep(Duration::from_millis(20));
    }
    let during = service.runtime.lock().unwrap().state.clone();
    fs::write(temp.path().join("release-b"), "release").unwrap();
    let after = wait_for_idle(&service);
    assert_eq!(during.nodes["c"].status, "blocked");
    assert_eq!(during.nodes["b"].status, "running");
    assert_eq!(after.nodes["d"].status, "completed");
    assert!(matches!(
        during.nodes["d"].status.as_str(),
        "running" | "completed"
    ));
}

#[test]
fn driver_dag_publishes_and_runs_a_shared_consumer_while_an_independent_private_node_is_live() {
    assert_dag_handoff_while_private_node_runs(false);
}

#[test]
fn driver_dag_retry_publication_wakes_the_busy_driver_without_stopping_private_work() {
    assert_dag_handoff_while_private_node_runs(true);
}

fn assert_dag_handoff_while_private_node_runs(fail_once: bool) {
    let (temp, repo, service) = setup(false, true, true);
    fs::remove_file(temp.path().join("fail-a")).unwrap();
    fs::write(temp.path().join("hold-b"), "hold").unwrap();
    {
        let mut runtime = service.runtime.lock().unwrap();
        let mut graph = runtime.state.graph.clone();
        graph.nodes.retain(|n| n.id != "d");
        for node in &mut graph.nodes {
            node.isolated_workspace = Some(node.id != "c");
        }
        graph.edges.push(Edge {
            from: "a".into(),
            to: "c".into(),
            feedback: false,
        });
        runtime
            .revise_graph(graph, PlanningSummary::default())
            .unwrap();
    }
    let (run, obstruction) = {
        let rt = service.runtime.lock().unwrap();
        (
            rt.state.run_id.clone(),
            rt.root
                .join("file-changes")
                .join(&rt.state.run_id)
                .join("changes.json.tmp"),
        )
    };
    if fail_once {
        fs::create_dir_all(&obstruction).unwrap();
    }
    drive(service.clone());
    let mut retry = None;
    let deadline = Instant::now() + Duration::from_secs(30);
    while !(temp.path().join("active-b").exists() && temp.path().join("audit-c.json").exists())
        && Instant::now() < deadline
        && service.driving.load(Ordering::SeqCst)
    {
        if fail_once
            && retry.is_none()
            && service.runtime.lock().unwrap().state.phase == "publication_failed"
        {
            fs::remove_dir(&obstruction).unwrap();
            crate::file_changes::invalidate_run(&run);
            let failed = service
                .runtime
                .lock()
                .unwrap()
                .state
                .events
                .iter()
                .rev()
                .find(|event| matches!(event.kind, EventKind::PublicationFailed { .. }))
                .unwrap()
                .sequence;
            let recover = |seen| {
                let request = serde_json::from_value(serde_json::json!({
                    "action": "retry_publication", "runId": run, "recoverySequence": seen,
                }))
                .unwrap();
                dispatch_control(request, &service)
            };
            assert_eq!(recover(failed - 1).unwrap_err().code, ErrorCode::Conflict);
            retry = Some(recover(failed));
            if retry.as_ref().is_some_and(Result::is_err) {
                break;
            }
        }
        thread::sleep(Duration::from_millis(20));
    }
    let during = service.runtime.lock().unwrap().state.clone();
    let delivered =
        repo.join("a.txt").exists() && repo.join("c.txt").exists() && !repo.join("b.txt").exists();
    fs::write(temp.path().join("release-b"), "release").unwrap();
    let completed = wait_for_idle(&service);
    if fail_once {
        let retried = retry.expect("expected an interrupted write-back").unwrap();
        assert_eq!(retried.nodes["b"].status, "running");
    }
    assert!(
        delivered,
        "shared consumer stalled: {} {:?}",
        during.phase, during.nodes
    );
    assert_eq!(during.nodes["b"].status, "running");
    assert_eq!(completed.phase, "completed", "{:?}", completed.nodes);
    assert!(repo.join("b.txt").exists());
    assert_eq!(
        completed
            .events
            .iter()
            .filter(|event| { matches!(event.kind, EventKind::PublicationCompleted { .. }) })
            .count(),
        2
    );
}

#[test]
fn driver_dispatches_ready_child_before_unrelated_shared_worker_finishes() {
    let (temp, repo, service) = setup(false, true, false);
    fs::write(temp.path().join("hold-b"), "hold").unwrap();
    {
        let mut runtime = service.runtime.lock().unwrap();
        let mut graph = runtime.state.graph.clone();
        graph.edges = [
            ("root", "a"),
            ("root", "b"),
            ("root", "d"),
            ("a", "c"),
            ("b", "join"),
            ("c", "join"),
            ("d", "join"),
        ]
        .into_iter()
        .map(|(from, to)| Edge {
            from: from.into(),
            to: to.into(),
            feedback: false,
        })
        .collect();
        runtime
            .revise_graph(graph, PlanningSummary::default())
            .unwrap();
    }
    drive(service.clone());
    let deadline = Instant::now() + Duration::from_secs(30);
    while !(temp.path().join("audit-c.json").exists() && temp.path().join("active-b").exists())
        && Instant::now() < deadline
        && service.driving.load(Ordering::SeqCst)
    {
        thread::sleep(Duration::from_millis(20));
    }
    let during = service.runtime.lock().unwrap().state.clone();
    let child_ran = temp.path().join("audit-c.json").exists();
    // Release even on a regression so no fixture worker survives the assertion.
    fs::write(temp.path().join("release-b"), "release").unwrap();
    let completed = wait_for_idle(&service);
    assert!(
        child_ran,
        "ready child stalled behind b: {:?}",
        during.nodes
    );
    assert_eq!(during.nodes["b"].status, "running");
    assert_eq!(during.nodes["join"].status, "waiting");
    assert_eq!(completed.phase, "completed", "{:?}", completed.nodes);
    assert_eq!(completed.executions.len(), 6);
    assert!(completed
        .executions
        .iter()
        .all(|execution| execution.status == "completed"
            && crate::path_identity::same_path(Path::new(&execution.worktree), &repo)));
    assert!(!completed
        .events
        .iter()
        .any(|event| matches!(event.kind, EventKind::PublicationStarted { .. })));
}

#[test]
fn driver_drains_active_workers_before_reporting_invalid_source_binding() {
    let (temp, repo, service) = setup(false, true, false);
    fs::write(temp.path().join("hold-b"), "hold").unwrap();
    {
        let mut runtime = service.runtime.lock().unwrap();
        let mut graph = runtime.state.graph.clone();
        graph.edges.retain(|edge| {
            !(edge.from == "root" && edge.to == "c" || edge.from == "a" && edge.to == "join")
        });
        graph.edges.push(Edge {
            from: "a".into(),
            to: "c".into(),
            feedback: false,
        });
        runtime
            .revise_graph(graph, PlanningSummary::default())
            .unwrap();
    }
    drive(service.clone());
    let deadline = Instant::now() + Duration::from_secs(30);
    while !temp.path().join("active-b").exists()
        && Instant::now() < deadline
        && service.driving.load(Ordering::SeqCst)
    {
        thread::sleep(Duration::from_millis(20));
    }
    let active = temp.path().join("active-b").exists();
    if active {
        // Simulate binding loss without renaming a live process's cwd (which
        // Windows forbids). Already-dispatched jobs keep their original cwd.
        service
            .runtime
            .lock()
            .unwrap()
            .state
            .config
            .as_mut()
            .unwrap()
            .repository = temp
            .path()
            .join("missing-source")
            .to_string_lossy()
            .into_owned();
        drive(service.clone());
    }
    fs::write(temp.path().join("release-b"), "release").unwrap();
    let paused = wait_for_idle(&service);
    assert!(active, "shared fixture never started: {:?}", paused.nodes);
    assert!(paused.paused);
    assert!(
        paused
            .executions
            .iter()
            .all(|execution| execution.status == "completed" && execution.output_bytes > 0),
        "admission failure must retain worker completion and logs: {:?}",
        paused.nodes
    );
    assert_eq!(paused.nodes["b"].status, "completed");
    assert!(temp.path().join("audit-b.json").exists());
    assert_eq!(paused.nodes["join"].status, "waiting");
    {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.state.config.as_mut().unwrap().repository = repo.to_string_lossy().into_owned();
        runtime.resume_scheduling().unwrap();
    }
    drive(service.clone());
    let completed = wait_for_idle(&service);
    assert_eq!(completed.phase, "completed", "{:?}", completed.nodes);
    assert_eq!(
        completed.executions.len(),
        6,
        "repair never reruns completed workers"
    );
}

#[test]
fn driver_drains_unrelated_worker_before_reporting_missing_feedback_template() {
    let (temp, _repo, service) = setup(false, false, false);
    fs::write(temp.path().join("hold-b"), "hold").unwrap();
    let script = temp.path().join("agent.mjs");
    let body = fs::read_to_string(&script).unwrap()
        .replace("const name = continuation ?", "const name = task.startsWith('Feedback:') ? 'root' : continuation ?")
        // Keep the durable private delivery envelope in history, not filenames.
        .replace(": task.trim();", ": task.trim().split('\\n')[0];")
        .replace("text:'done'", "text:name==='a' ? (fs.existsSync(path.join(control,'allow-accept')) ? '<ACCEPT>' : 'fix root\\n<FEEDBACK>') : 'done'");
    fs::write(script, body).unwrap();
    {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.state.config.as_mut().unwrap().feedback_enabled = true;
        runtime
            .revise_graph(
                Graph {
                    nodes: ["root", "a", "b"]
                        .into_iter()
                        .map(|name| Node {
                            isolated_workspace: None,
                            id: name.into(),
                            task: name.into(),
                        })
                        .collect(),
                    edges: vec![
                        Edge {
                            from: "root".into(),
                            to: "a".into(),
                            feedback: false,
                        },
                        Edge {
                            from: "a".into(),
                            to: "root".into(),
                            feedback: true,
                        },
                    ],
                },
                PlanningSummary::default(),
            )
            .unwrap();
        // Bundled notices are valid defaults. Explicitly make the override
        // unusable so the test exercises admission failure, not a recheck turn.
        fs::create_dir_all(runtime.root.join("prompts")).unwrap();
        fs::write(runtime.root.join("prompts/feedback-returned.md"), "").unwrap();
    }
    drive(service.clone());
    let deadline = Instant::now() + Duration::from_secs(120);
    let reached = loop {
        let state = service.runtime.lock().unwrap().state.clone();
        if state.executions.iter().any(|execution| {
            execution.node == "root" && execution.attempt == 2 && execution.status == "completed"
        }) {
            break true;
        }
        if Instant::now() > deadline || !service.driving.load(Ordering::SeqCst) {
            break false;
        }
        thread::sleep(Duration::from_millis(20));
    };
    // Always release the fixture before assertions, including on regression.
    fs::write(temp.path().join("release-b"), "release").unwrap();
    let paused = wait_for_idle(&service);
    assert!(
        reached,
        "repair did not reach admission: {:?}",
        paused.nodes
    );
    assert!(paused.paused);
    let unrelated = paused
        .executions
        .iter()
        .find(|execution| execution.node == "b")
        .unwrap();
    assert_eq!(
        unrelated.status, "completed",
        "driver must retain completion despite the missing template"
    );
    assert!(unrelated.output_bytes > 0);
    assert_eq!(paused.nodes["a"].status, "dirty");
    {
        let mut runtime = service.runtime.lock().unwrap();
        fs::create_dir_all(runtime.root.join("prompts")).unwrap();
        fs::write(
            runtime.root.join("prompts/feedback-returned.md"),
            "{{node}}",
        )
        .unwrap();
        fs::write(temp.path().join("allow-accept"), "accept").unwrap();
        runtime.pause(false).unwrap();
    }
    drive(service.clone());
    let completed = wait_for_idle(&service);
    assert_eq!(completed.phase, "completed", "{:?}", completed.nodes);
    assert_eq!(completed.executions.len(), 5);
    assert_eq!(
        completed
            .executions
            .iter()
            .filter(|execution| execution.node == "b")
            .count(),
        1
    );
}

#[test]
fn driver_resumes_paused_private_node_without_recovery_publication() {
    assert_driver_resumes_private_node(true, false);
}

#[test]
fn driver_resumes_stopped_private_node_before_siblings_publish() {
    assert_driver_resumes_private_node(false, false);
}

#[test]
fn driver_follows_up_stopped_private_node_without_recovery_publication() {
    for pause_run in [false, true] {
        assert_driver_resumes_private_node(pause_run, true);
    }
}

fn assert_driver_resumes_private_node(pause_run: bool, followup: bool) {
    for managed in [false, true] {
        let (temp, repo, service) = setup(managed, true, true);
        fs::write(temp.path().join("hold-a"), "hold").unwrap();
        drive(service.clone());
        let deadline = Instant::now() + Duration::from_secs(120);
        loop {
            let state = service.runtime.lock().unwrap().state.clone();
            if temp.path().join("active-a").exists()
                && ["b", "c", "d"]
                    .iter()
                    .all(|node| state.nodes[*node].status == "completed")
            {
                break;
            }
            assert!(
                Instant::now() < deadline && service.driving.load(Ordering::SeqCst),
                "private workers did not reach pause boundary: {:?}",
                state.nodes
            );
            thread::sleep(Duration::from_millis(20));
        }
        {
            let mut runtime = service.runtime.lock().unwrap();
            if pause_run {
                runtime.pause(true).unwrap();
            }
            stop_node_executions(&mut runtime, Some("a")).unwrap();
        }
        let paused = wait_for_idle(&service);
        let original = paused.executions.iter().find(|e| e.node == "a").unwrap();
        assert!(paused.execution_stop_requests.contains(&original.id));
        assert_eq!(original.status, "failed");
        assert!(paused.publication.is_none());
        assert_eq!(paused.paused, pause_run);
        assert!(paused.batch_handoff.is_none());
        if !pause_run {
            assert_eq!(paused.phase, "needs_attention");
            assert!(paused.can_resume_node("a"));
        }
        for name in ["b.txt", "c.txt"] {
            assert!(
                !repo.join(name).exists(),
                "a node stop must not trigger sibling publication"
            );
        }
        assert!(!repo.join("partial-a.txt").exists());
        fs::write(repo.join("external.txt"), "edited while paused").unwrap();
        fs::remove_file(temp.path().join("fail-a")).unwrap();
        {
            let mut runtime = service.runtime.lock().unwrap();
            if followup {
                runtime.intervene("a", "finish a").unwrap();
                runtime.resume_after_intervention().unwrap();
            } else if pause_run {
                runtime.pause(false).unwrap();
            } else {
                runtime.resume_node("a").unwrap();
            }
        }
        drive(service.clone());
        let completed = wait_for_idle(&service);
        assert_eq!(
            completed.phase, "completed",
            "{:?} {:?}",
            completed.nodes, completed.publication
        );
        let resumed = completed.executions.last().unwrap();
        assert_eq!(resumed.node, "a");
        assert_eq!(resumed.worktree, original.worktree);
        assert_eq!(resumed.session_id, original.session_id);
        assert_eq!(resumed.attempt, original.attempt + usize::from(followup));
        assert_eq!(
            fs::read_to_string(repo.join("partial-a.txt")).unwrap(),
            "recovered"
        );
        assert_eq!(
            fs::read_to_string(repo.join("external.txt")).unwrap(),
            "edited while paused"
        );
        assert_eq!(
            completed
                .events
                .iter()
                .filter(|event| matches!(event.kind, EventKind::SourceSnapshotted { .. }))
                .count(),
            paused
                .events
                .iter()
                .filter(|event| matches!(event.kind, EventKind::SourceSnapshotted { .. }))
                .count(),
            "resuming the private batch must not refresh its source baseline"
        );
        let audit: serde_json::Value =
            serde_json::from_slice(&fs::read(temp.path().join("audit-a.json")).unwrap()).unwrap();
        assert_eq!(audit["continuation"], !followup);
        assert_eq!(audit["followup"], followup);
        assert_eq!(audit["managed"], managed);
        assert_eq!(
            audit["externalFilePresent"], false,
            "the resumed agent must keep its original project view"
        );

        assert_eq!(
            completed.executions.len(),
            5,
            "resume must succeed without another failed attempt"
        );
        assert_eq!(
            completed
                .events
                .iter()
                .filter(|event| matches!(event.kind, EventKind::PublicationCompleted { .. }))
                .count(),
            1,
            "publish the batch only after the stopped task finishes"
        );
    }
}

#[test]
fn publication_summary_save_failure_retries_after_reopening() {
    let (temp, repo, service) = setup(false, true, true);
    fs::remove_file(temp.path().join("fail-a")).unwrap();
    let (root, run) = {
        let runtime = service.runtime.lock().unwrap();
        (runtime.root.clone(), runtime.state.run_id.clone())
    };
    let changes = root.join("file-changes").join(&run);
    let obstruction = changes.join("changes.json.tmp");
    fs::create_dir_all(&obstruction).unwrap();
    drive(service.clone());
    let failed = wait_for_idle(&service);
    assert_eq!(failed.phase, "publication_failed");
    assert!(failed.publication.as_ref().unwrap().error.as_deref().unwrap().contains("save the publication change summary"));
    assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "a");
    let shadow = crate::workspace::shadow_repo_dir(&repo).unwrap();
    assert!(shadow.is_dir());

    fs::write(repo.join("a.txt"), "user edit after delivery").unwrap();
    fs::remove_dir(&obstruction).unwrap();
    crate::file_changes::invalidate_run(&run);
    let service = reopen_service(service, &run);
    service.runtime.lock().unwrap().retry_publication().unwrap();
    drive(service.clone());
    let completed = wait_for_idle(&service);
    assert_eq!(completed.phase, "completed", "{:?}", completed.publication);
    assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "user edit after delivery");
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(changes.join("changes.json")).unwrap()).unwrap();
    assert!(saved["publication"]["files"].as_array().unwrap().iter().any(|item| item["path"] == "a.txt"));
    assert!(!shadow.exists());
}

#[test]
fn publication_merger_follows_saved_node_models_and_retry_after_restart() {
    let (temp, repo, service) = setup(false, true, true);
    fs::remove_file(temp.path().join("fail-a")).unwrap();
    for marker in ["hold-b", "conflict-bc", "fail-merger"] {
        fs::write(temp.path().join(marker), "enabled").unwrap();
    }
    drive(service.clone());
    let wait_for = |marker: &str| {
        let deadline = Instant::now() + Duration::from_secs(120);
        while !temp.path().join(marker).exists() {
            assert!(
                Instant::now() < deadline && service.driving.load(Ordering::SeqCst),
                "worker never reached {marker}"
            );
            thread::sleep(Duration::from_millis(20));
        }
    };
    let save = |model: &str, thinking: &str| {
        let mut runtime = service.runtime.lock().unwrap();
        let mut config = runtime.state.effective_config().unwrap();
        config.role_models.insert(
            "nodeAgent".into(),
            crate::model::RoleModelConfig {
                model: model.into(),
                thinking_level: Some(thinking.into()),
            },
        );
        runtime.update_node_models(&config).unwrap();
    };
    let checks = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        wait_for("active-b");
        save("replacement/merger", "high");
        fs::write(temp.path().join("release-b"), "release").unwrap();
        wait_for("active-merger");
        // Saving during a live Merger affects its next attempt, not this process.
        save("replacement/retry", "off");
    }));
    for marker in ["release-b", "release-merger"] {
        fs::write(temp.path().join(marker), "release").unwrap();
    }
    let failed = wait_for_idle(&service);
    if let Err(panic) = checks {
        std::panic::resume_unwind(panic);
    }
    assert_eq!(failed.phase, "publication_failed");
    let selections = || -> Vec<(String, String)> {
        fs::read_to_string(temp.path().join("merger-args.jsonl"))
            .unwrap()
            .lines()
            .map(|line| {
                let args: Vec<String> = serde_json::from_str(line).unwrap();
                let value = |key| args.windows(2).find(|pair| pair[0] == key).unwrap()[1].clone();
                (value("--model"), value("--thinking"))
            })
            .collect()
    };
    assert_eq!(
        selections(),
        vec![("replacement/merger".into(), "high".into())]
    );
    let service = reopen_service(service, &failed.run_id);
    fs::remove_file(temp.path().join("fail-merger")).unwrap();
    control(
        "retry_publication".into(),
        None,
        None,
        Some(failed.run_id),
        None,
        None,
        &service,
    )
    .unwrap();
    let completed = wait_for_idle(&service);
    assert_eq!(completed.phase, "completed", "{:?}", completed.publication);
    assert_eq!(
        selections(),
        vec![
            ("replacement/merger".into(), "high".into()),
            ("replacement/retry".into(), "off".into()),
        ]
    );
    assert_eq!(completed.config.as_ref().unwrap().model, "test/batches");
    assert_eq!(
        completed.executions.len(),
        4,
        "publication retry does not rerun nodes"
    );
    assert_eq!(
        fs::read_to_string(repo.join("base.txt")).unwrap(),
        "merged siblings"
    );
}

#[test]
fn driver_runs_private_followup_while_sibling_publication_merger_is_still_working() {
    for fail_publication in [false, true] {
        assert_private_followup_during_publication(fail_publication);
    }
}

fn assert_private_followup_during_publication(fail_publication: bool) {
    let (temp, repo, service) = setup(false, true, true);
    if fail_publication {
        fs::write(temp.path().join("fail-merger"), "fail").unwrap();
    }
    fs::write(temp.path().join("hold-a"), "hold").unwrap();
    fs::write(temp.path().join("conflict-bc"), "conflict").unwrap();
    drive(service.clone());
    let deadline = Instant::now() + Duration::from_secs(120);
    loop {
        let state = service.runtime.lock().unwrap().state.clone();
        if temp.path().join("active-a").exists()
            && ["b", "c", "d"]
                .iter()
                .all(|node| state.nodes[*node].status == "completed")
        {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "workers never became ready: {:?}",
            state.nodes
        );
        thread::sleep(Duration::from_millis(20));
    }
    {
        let mut runtime = service.runtime.lock().unwrap();
        stop_node_executions(&mut runtime, Some("a")).unwrap();
    }
    let paused = wait_for_idle(&service);
    let original = paused.executions.iter().find(|e| e.node == "a").unwrap();
    {
        let mut runtime = service.runtime.lock().unwrap();
        // Existing Runs may already have entered this handoff before the fix.
        let heads = runtime
            .state
            .executions
            .iter()
            .filter_map(|e| e.after.clone())
            .collect();
        runtime
            .emit_outputs(vec![
                EventKind::BatchHandoffRequested {
                    recovery_execution_ids: vec![],
                    consumers: vec![],
                },
                EventKind::PublicationStarted {
                    repository: repo.to_string_lossy().into(),
                    heads,
                },
            ])
            .unwrap();
    }
    drive(service.clone());
    let deadline = Instant::now() + Duration::from_secs(120);
    while !temp.path().join("active-merger").exists() {
        assert!(
            Instant::now() < deadline && service.driving.load(Ordering::SeqCst),
            "publication did not reach merger"
        );
        thread::sleep(Duration::from_millis(20));
    }
    fs::remove_file(temp.path().join("fail-a")).unwrap();
    let before = service
        .runtime
        .lock()
        .unwrap()
        .state
        .publication
        .clone()
        .unwrap();
    control(
        "intervene".into(),
        Some("a".into()),
        Some("finish a".into()),
        Some(paused.run_id.clone()),
        None,
        None,
        &service,
    )
    .unwrap();
    let deadline = Instant::now() + Duration::from_secs(120);
    loop {
        let state = service.runtime.lock().unwrap().state.clone();
        if state.nodes["a"].status == "completed" {
            break;
        }
        assert!(
            Instant::now() < deadline && service.driving.load(Ordering::SeqCst),
            "private follow-up was blocked by unrelated publication: {:?}",
            state.nodes
        );
        thread::sleep(Duration::from_millis(20));
    }
    {
        let runtime = service.runtime.lock().unwrap();
        assert_eq!(runtime.state.phase, "merging");
        assert_eq!(
            runtime.state.publication.as_ref().unwrap().heads,
            before.heads
        );
        let resumed = runtime.state.executions.last().unwrap();
        assert_eq!(resumed.worktree, original.worktree);
        assert_eq!(resumed.session_id, original.session_id);
        assert!(runtime.state.mergers.iter().any(|e| e.status == "running"));
        assert!(!repo.join("partial-a.txt").exists());
    }
    fs::write(temp.path().join("release-merger"), "release").unwrap();
    let mut completed = wait_for_idle(&service);
    if fail_publication {
        assert_eq!(completed.phase, "publication_failed");
        assert_eq!(
            completed.nodes["a"].status, "completed",
            "publication failure cannot discard the independent result"
        );
        assert!(Path::new(&original.worktree).is_dir());
        let runtime = service.runtime.lock().unwrap();
        let replayed = runtime.store.load(&completed.run_id).unwrap();
        assert_eq!(replayed.phase, "publication_failed");
        assert_eq!(replayed.nodes["a"].head, completed.nodes["a"].head);
        drop(runtime);
        fs::remove_file(temp.path().join("fail-merger")).unwrap();
        control(
            "retry_publication".into(),
            None,
            None,
            Some(completed.run_id.clone()),
            None,
            None,
            &service,
        )
        .unwrap();
        completed = wait_for_idle(&service);
    }
    assert_eq!(completed.phase, "completed", "{:?}", completed.publication);
    assert_eq!(
        completed.executions.len(),
        5,
        "publication retry must not rerun the independent node"
    );
    assert_eq!(
        fs::read_to_string(repo.join("partial-a.txt")).unwrap(),
        "recovered"
    );
    assert_eq!(
        fs::read_to_string(repo.join("base.txt")).unwrap(),
        "merged siblings"
    );
    assert_eq!(
        completed
            .events
            .iter()
            .filter(|e| matches!(e.kind, EventKind::PublicationCompleted { .. }))
            .count(),
        2
    );
}

#[test]
fn driver_retries_private_node_before_its_independent_sibling_finishes() {
    let (temp, repo, service) = setup(false, true, true);
    fs::write(temp.path().join("hold-b"), "hold").unwrap();
    drive(service.clone());
    let deadline = Instant::now() + Duration::from_secs(120);
    let checks = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        loop {
            let state = service.runtime.lock().unwrap().state.clone();
            if state.nodes["a"].status == "failed"
                && state.nodes["c"].status == "completed"
                && temp.path().join("active-b").exists()
            {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "initial private workers did not settle"
            );
            thread::sleep(Duration::from_millis(20));
        }
        fs::remove_file(temp.path().join("fail-a")).unwrap();
        let run_id = service.runtime.lock().unwrap().state.run_id.clone();
        control(
            "resume_node".into(),
            Some("a".into()),
            None,
            Some(run_id),
            None,
            None,
            &service,
        )
        .unwrap();
        loop {
            let state = service.runtime.lock().unwrap().state.clone();
            if state.nodes["a"].status == "completed" {
                assert_eq!(state.nodes["b"].status, "running");
                assert!(state.publication.is_none());
                assert!(!repo.join("partial-a.txt").exists());
                break;
            }
            assert!(
                Instant::now() < deadline,
                "private retry waited for an unrelated writer"
            );
            thread::sleep(Duration::from_millis(20));
        }
    }));
    fs::write(temp.path().join("release-b"), "release").unwrap();
    let completed = wait_for_idle(&service);
    if let Err(error) = checks {
        std::panic::resume_unwind(error);
    }
    assert_eq!(completed.phase, "completed", "{:?}", completed.nodes);
    assert_eq!(
        completed
            .events
            .iter()
            .filter(|e| matches!(e.kind, EventKind::PublicationCompleted { .. }))
            .count(),
        1
    );
}

#[test]
fn planner_reads_the_delivered_private_batch_before_its_turn_ends() {
    assert_planner_reads_delivery(true);
}

#[test]
fn headless_planner_reads_the_delivered_private_batch_before_its_turn_ends() {
    assert_planner_reads_delivery(false);
}

fn assert_planner_reads_delivery(use_rpc: bool) {
    let (temp, repo, service) = setup(false, true, false);
    let _http = use_rpc.then(|| planner_test_server::start(&service, temp.path().join("web")));
    fs::write(temp.path().join("hold-b"), "hold").unwrap();
    let script = temp.path().join("poll-planner.mjs");
    fs::write(&script, format!("const useRpc = {use_rpc};\n") + r#"
import fs from 'node:fs';
for await (const _ of process.stdin) {}
if (Boolean(process.env.PI_N_PLANNER_RPC_URL) !== useRpc) throw Error('unexpected Planner transport');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const deadline = Date.now() + 60000;
async function read() {
  if (useRpc) {
    const response = await fetch(`${process.env.PI_N_PLANNER_RPC_URL}/read_graph`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Authorization: `Bearer ${process.env.PI_N_PLANNER_RPC_TOKEN}`},
      body: '{}',
    });
    const graph = await response.json();
    if (!response.ok || !Array.isArray(graph.nodes)) throw Error(`read_graph HTTP ${response.status}: ${JSON.stringify(graph)}`);
    return Object.fromEntries(graph.nodes.map(n => [n.id, n.status]));
  }
  const path = `${process.env.PI_N_GRAPH_PATH}.impact-f9e6e6ef197c2b25.json`;
  console.log(JSON.stringify({type:'tool_execution_start',toolName:'read_graph',toolCallId:'test'}));
  while (!fs.existsSync(path) && Date.now() < deadline) await sleep(10);
  const {nodeStatuses} = JSON.parse(fs.readFileSync(path, 'utf8'));
  fs.unlinkSync(path);
  console.log(JSON.stringify({type:'tool_execution_end',toolName:'read_graph',toolCallId:'test'}));
  return nodeStatuses;
}
const before = await read();
if (before.a !== 'awaiting_integration' || before.b !== 'running' || fs.existsSync('a.txt')) throw Error(JSON.stringify(before));
fs.writeFileSync('planner.txt', 'source edit');
fs.writeFileSync(new URL('./release-b', import.meta.url), 'release');
for (;;) {
  const statuses = await read();
  if (statuses.join !== 'waiting') throw Error('a new layer started during the draft');
  if (statuses.a === 'completed' && statuses.b === 'completed') break;
  if (Date.now() >= deadline) throw Error(`delivery stalled: ${JSON.stringify(statuses)}`);
  await sleep(100);
}
if (fs.readFileSync('a.txt','utf8') !== 'a' || fs.readFileSync('b.txt','utf8') !== 'b') throw Error('premature completed');
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'verified'}]}}));
"#).unwrap();
    drive(service.clone());
    let deadline = Instant::now() + Duration::from_secs(90);
    let (run, mut config) = loop {
        let runtime = service.runtime.lock().unwrap();
        if temp.path().join("active-b").exists() && runtime.state.nodes["a"].status == "completed" {
            break (runtime.state.run_id.clone(), runtime.state.config.clone().unwrap());
        }
        assert!(Instant::now() < deadline && service.driving.load(Ordering::SeqCst));
        drop(runtime);
        thread::sleep(Duration::from_millis(20));
    };
    config.pi_args = vec![script.to_string_lossy().into_owned()];
    let result = fixture_graph("poll".into(), config)
        .revision(Some(run))
        .run(&service);
    fs::write(temp.path().join("release-b"), "release").unwrap();
    let settled = wait_for_idle(&service);
    let during = result.unwrap();
    assert!(during.published_head.is_some());
    assert_eq!(during.nodes["join"].status, "waiting");
    assert_eq!(settled.phase, "completed");
    assert_eq!(settled.nodes["join"].status, "completed");
    assert_eq!(settled.events.iter().filter(|event| matches!(event.kind, EventKind::PublicationCompleted { .. })).count(), 1);
    assert_eq!(fs::read_to_string(repo.join("planner.txt")).unwrap(), "source edit");
}

#[test]
fn planner_commit_waits_for_a_publication_merger_without_pausing_it() {
    assert_planner_commit_during_merge(false);
}

#[test]
fn planner_commit_preserves_a_failed_publication_for_retry() {
    assert_planner_commit_during_merge(true);
}

fn assert_planner_commit_during_merge(fail: bool) {
    let (temp, repo, service) = setup(false, true, true);
    if fail {
        fs::write(temp.path().join("fail-merger"), "fail").unwrap();
    }
    fs::remove_file(temp.path().join("fail-a")).unwrap();
    for marker in ["hold-b", "conflict-bc"] {
        fs::write(temp.path().join(marker), "enabled").unwrap();
    }
    let script = temp.path().join("finish-during-merge.mjs");
    fs::write(&script, r#"
import fs from 'node:fs';
for await (const _ of process.stdin) {}
fs.writeFileSync(new URL('./release-b',import.meta.url), 'release');
const deadline = Date.now() + 60000;
while (!fs.existsSync(new URL('./active-merger',import.meta.url))) {
  if (Date.now() > deadline) throw Error('Merger did not start during planning');
  await new Promise(resolve => setTimeout(resolve, 20));
}
const graph = JSON.parse(fs.readFileSync(process.env.PI_N_GRAPH_PATH, 'utf8'));
graph.nodes.push({id:'extra', task:'extra'});
fs.writeFileSync(process.env.PI_N_GRAPH_PATH, JSON.stringify(graph));
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'revised'}]}}));
"#).unwrap();
    drive(service.clone());
    let deadline = Instant::now() + Duration::from_secs(90);
    while !temp.path().join("active-b").exists() {
        assert!(Instant::now() < deadline && service.driving.load(Ordering::SeqCst));
        thread::sleep(Duration::from_millis(20));
    }
    let planning_service = service.clone();
    let planner = thread::spawn(move || {
        let runtime = planning_service.runtime.lock().unwrap();
        let run = runtime.state.run_id.clone();
        let mut config = runtime.state.config.clone().unwrap();
        drop(runtime);
        config.pi_args = vec![script.to_string_lossy().into_owned()];
        fixture_graph("revise".into(), config)
            .revision(Some(run))
            .run(&planning_service)
    });
    let waiting = loop {
        let runtime = service.runtime.lock().unwrap();
        if runtime.state.phase == "merging" && runtime.planner_batch_gate.upgrade().is_none() {
            break service.planning.load(Ordering::SeqCst) && !runtime.state.paused;
        }
        if planner.is_finished() || Instant::now() >= deadline { break false; }
        drop(runtime);
        thread::sleep(Duration::from_millis(20));
    };
    fs::write(temp.path().join("release-merger"), "release").unwrap();
    let result = planner.join().unwrap();
    let settled = wait_for_idle(&service);
    assert!(waiting, "Planner must drain publication before revising: {result:?}");
    if fail {
        assert!(result.unwrap_err().0.message.contains("retry publication"));
        assert_eq!(settled.phase, "publication_failed");
        assert_eq!(settled.publication.unwrap().status, "failed");
        assert!(!settled.nodes.contains_key("extra"));
        assert_eq!(fs::read_to_string(repo.join("base.txt")).unwrap(), "base");
        return;
    }
    assert!(result.unwrap().nodes.contains_key("extra"));
    assert_eq!(settled.phase, "completed");
    assert_eq!(fs::read_to_string(repo.join("base.txt")).unwrap(), "merged siblings");
}

#[test]
fn driver_private_pipeline_finishes_independent_child_before_unrelated_retry() {
    let (temp, repo, service) = setup(false, true, true);
    let root = temp.path();
    fs::remove_file(root.join("fail-a")).unwrap();
    fs::write(root.join("hold-source-a"), "hold").unwrap();
    fs::write(root.join("fail-b"), "fail").unwrap();
    {
        let mut runtime = service.runtime.lock().unwrap();
        let mut graph = runtime.state.graph.clone();
        graph.nodes.push(Node { isolated_workspace: None, id: "child".into(), task: "child".into() });
        graph.edges.push(crate::model::Edge {
            from: "a".into(),
            to: "child".into(),
            feedback: false,
        });
        let config = runtime.state.config.clone().unwrap();
        runtime.create(graph, config).unwrap();
        runtime.set_route("graph").unwrap();
        runtime.approve().unwrap();
    }
    // Make b fail before a finishes so the child becomes ready after the failure.
    drive(service.clone());
    let deadline = Instant::now() + Duration::from_secs(60);
    while service.runtime.lock().unwrap().state.nodes["b"].status != "failed"
        && Instant::now() < deadline
    {
        thread::sleep(Duration::from_millis(20));
    }
    fs::write(root.join("release-source-a"), "release").unwrap();
    let held = wait_for_idle(&service);
    assert_eq!(held.phase, "needs_attention");
    assert_eq!(held.nodes["b"].status, "failed");
    assert_eq!(held.nodes["a"].status, "completed");
    assert_eq!(held.nodes["child"].status, "completed");
    assert!(root.join("audit-child.json").exists());
    assert!(held.publication.is_none() && !repo.join("child.txt").exists());
    fs::remove_file(root.join("fail-b")).unwrap();
    fs::write(root.join("recover-b"), "retry").unwrap();
    service.runtime.lock().unwrap().resume_node("b").unwrap();
    drive(service.clone());
    let completed = wait_for_idle(&service);
    assert_eq!(completed.phase, "completed", "{:?}", completed.nodes);
    assert_eq!(completed.executions.iter().filter(|e| e.node == "child").count(), 1);
    assert!(repo.join("child.txt").is_file() && repo.join("b.txt").is_file());
}

#[test]
fn driver_private_pipeline_starts_child_before_slow_peer_and_publishes_once() {
    let (temp, repo, service) = setup(false, true, true);
    fs::remove_file(temp.path().join("fail-a")).unwrap();
    fs::write(temp.path().join("hold-e"), "hold").unwrap();
    {
        let mut runtime = service.runtime.lock().unwrap();
        let mut config = runtime.state.config.clone().unwrap();
        config.max_parallel = 4;
        let graph = Graph {
            nodes: ["a", "b", "c", "d", "e", "child"]
                .into_iter()
                .map(|name| Node {
                    isolated_workspace: None,
                    id: name.into(),
                    task: name.into(),
                })
                .collect(),
            edges: vec![crate::model::Edge {
                from: "a".into(),
                to: "child".into(),
                feedback: false,
            }],
        };
        runtime.create(graph, config).unwrap();
        runtime.set_route("graph").unwrap();
        runtime.approve().unwrap();
    }
    drive(service.clone());
    let deadline = Instant::now() + Duration::from_secs(120);
    let checks = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| loop {
        let state = service.runtime.lock().unwrap().state.clone();
        if temp.path().join("active-e").exists() && state.nodes["child"].status == "completed" {
            assert!(state.graph.nodes.iter().find(|n| n.id == "child").unwrap().isolated_workspace == Some(true));
            assert_eq!(state.nodes["e"].status, "running");
            let child = state.executions.iter().find(|e| e.node == "child").unwrap();
            assert_eq!(fs::read_to_string(Path::new(&child.worktree).join("a.txt")).unwrap(), "a");
            assert!(state.publication.is_none());
            for name in ["a", "b", "c", "d", "child"] {
                assert!(!repo.join(format!("{name}.txt")).exists());
            }
            break;
        }
        assert!(
            Instant::now() < deadline && state.nodes["child"].status != "failed",
            "the capped private batch did not refill: {:?}", state.nodes
        );
        thread::sleep(Duration::from_millis(20));
    }));
    fs::write(temp.path().join("release-e"), "release").unwrap();
    let completed = wait_for_idle(&service);
    if let Err(error) = checks {
        std::panic::resume_unwind(error);
    }
    assert_eq!(completed.phase, "completed", "{:?}", completed.nodes);
    assert_eq!(
        completed
            .events
            .iter()
            .filter(|e| matches!(e.kind, EventKind::PublicationCompleted { .. }))
            .count(),
        1
    );
    for name in ["a", "b", "c", "d", "e", "child"] {
        assert!(repo.join(format!("{name}.txt")).exists());
    }
}

#[test]
fn driver_recovers_source_prerequisite_without_publishing_or_relocating_the_held_private_batch() {
    for managed in [false, true] {
        let (temp, repo, service) = setup(managed, true, true);
        fs::remove_file(temp.path().join("fail-a")).unwrap();
        fs::write(temp.path().join("fail-b"), "fail").unwrap();
        fs::write(temp.path().join("hold-source-a"), "hold").unwrap();
        {
            let mut runtime = service.runtime.lock().unwrap();
            let mut config = runtime.state.config.clone().unwrap();
            config.max_parallel = 4;
            runtime
                .create_with_goal(
                    "source prerequisite recovery".into(),
                    Graph {
                        nodes: ["a", "b", "a1", "a2", "a3", "a4", "b1"]
                            .into_iter()
                            .map(|name| Node {
                                isolated_workspace: None,
                                id: name.into(),
                                task: name.into(),
                            })
                            .collect(),
                        edges: [
                            ("a", "a1"),
                            ("a", "a2"),
                            ("a", "a3"),
                            ("a", "a4"),
                            ("b", "b1"),
                        ]
                        .into_iter()
                        .map(|(from, to)| crate::model::Edge {
                            from: from.into(),
                            to: to.into(),
                            feedback: false,
                        })
                        .collect(),
                    },
                    config,
                )
                .unwrap();
            runtime.set_route("graph").unwrap();
            runtime.approve().unwrap();
        }
        drive(service.clone());
        let deadline = Instant::now() + Duration::from_secs(120);
        let ready = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| loop {
            let state = service.runtime.lock().unwrap().state.clone();
            if state.nodes["b"].status == "failed" && temp.path().join("active-source-a").exists() {
                break;
            }
            assert!(Instant::now() < deadline, "source failure was not recorded");
            thread::sleep(Duration::from_millis(20));
        }));
        fs::write(temp.path().join("release-source-a"), "release").unwrap();
        let held = wait_for_idle(&service);
        if let Err(error) = ready {
            std::panic::resume_unwind(error);
        }
        assert_eq!(held.phase, "needs_attention", "{:?}", held.nodes);
        assert_eq!(held.nodes["a1"].status, "completed");
        assert_eq!(held.nodes["b1"].status, "blocked");
        assert!(held.publication.is_none() && !repo.join("a1.txt").exists());
        let original = held.executions.iter().find(|e| e.node == "b").unwrap();
        fs::remove_file(temp.path().join("fail-b")).unwrap();
        fs::write(temp.path().join("recover-b"), "b").unwrap();
        control(
            "resume_node".into(),
            Some("b".into()),
            None,
            Some(held.run_id.clone()),
            None,
            None,
            &service,
        )
        .unwrap();
        let completed = wait_for_idle(&service);
        assert_eq!(
            completed.phase, "completed",
            "{:?} {:?}",
            completed.nodes, completed.publication
        );
        let retry = completed
            .executions
            .iter()
            .rev()
            .find(|e| e.node == "b")
            .unwrap();
        assert_eq!(retry.worktree, original.worktree);
        assert_eq!(retry.session_id, original.session_id);
        assert_eq!(completed.executions.len(), 8);
        assert_eq!(
            completed
                .events
                .iter()
                .filter(|e| matches!(e.kind, EventKind::PublicationCompleted { .. }))
                .count(),
            1
        );
        let audit: serde_json::Value =
            serde_json::from_slice(&fs::read(temp.path().join("audit-b.json")).unwrap()).unwrap();
        assert_eq!(
            audit["managed"], false,
            "source recovery must not load the held private environment"
        );
        let audit: serde_json::Value =
            serde_json::from_slice(&fs::read(temp.path().join("audit-b1.json")).unwrap()).unwrap();
        assert_eq!(audit["managed"], managed);
        assert_eq!(
            fs::read_to_string(repo.join("partial-b.txt")).unwrap(),
            "recovered"
        );
        assert!(repo.join("a1.txt").exists() && repo.join("b1.txt").exists());
    }
}

#[test]
fn driver_retries_private_failure_in_place_and_delivers_the_complete_batch() {
    for managed in [false, true] {
        let (temp, repo, service) = setup(managed, true, true);
        drive(service.clone());
        let failed = wait_for_idle(&service);
        assert_eq!(failed.phase, "needs_attention", "{:?}", failed.nodes);
        let original = failed
            .executions
            .iter()
            .find(|execution| execution.node == "a")
            .unwrap();
        assert!(failed.publication.is_none() && failed.batch_handoff.is_none());
        for file in ["partial-a.txt", "b.txt", "c.txt"] {
            assert!(
                !repo.join(file).exists(),
                "failed batch must not deliver even its successful siblings"
            );
        }
        assert!(Path::new(&original.worktree)
            .join("partial-a.txt")
            .is_file());
        fs::remove_file(temp.path().join("fail-a")).unwrap();
        service.runtime.lock().unwrap().resume_node("a").unwrap();
        drive(service.clone());
        let completed = wait_for_idle(&service);
        assert_eq!(
            completed.phase, "completed",
            "{:?} {:?}",
            completed.nodes, completed.publication
        );
        assert_eq!(
            fs::read_to_string(repo.join("partial-a.txt")).unwrap(),
            "recovered"
        );
        let retry = completed.executions.last().unwrap();
        assert_eq!(retry.node, "a");
        assert_eq!(retry.session_id, original.session_id);
        assert_eq!(retry.worktree, original.worktree);
        assert_eq!(retry.attempt, original.attempt + 1);
        assert_eq!(
            completed.executions.len(),
            5,
            "completed siblings must not rerun"
        );
        assert_eq!(
            completed
                .events
                .iter()
                .filter(|event| matches!(event.kind, EventKind::PublicationCompleted { .. }))
                .count(),
            1
        );
        assert_eq!(completed.executions[0].status, "failed");
        let audit: serde_json::Value =
            serde_json::from_slice(&fs::read(temp.path().join("audit-a.json")).unwrap()).unwrap();
        assert_eq!(audit["managed"], managed);
        assert_eq!(audit["continuation"], true);
    }
}
