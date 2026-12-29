use super::*;
use crate::runtime::Job;
use std::path::Path;

fn setup(shadow: bool) -> (tempfile::TempDir, PathBuf, Arc<Service>, Config) {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("source");
    fs::create_dir(&repo).unwrap();
    fs::write(repo.join("base.txt"), "source").unwrap();
    if !shadow {
        crate::workspace::git(&repo, &["init", "-q"]).unwrap();
        crate::workspace::git(&repo, &["add", "-A"]).unwrap();
        crate::workspace::git(&repo, &["commit", "-q", "-m", "base"]).unwrap();
    }
    let script = temp.path().join("agent.mjs");
    fs::write(&script, r#"
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
let input = ''; for await (const chunk of process.stdin) input += chunk;
  if (process.env.PI_N_MODE === 'planner') {
  const frame = input.startsWith('\0pi-n-v1:') ? JSON.parse(input.slice('\0pi-n-v1:'.length)) : undefined;
  const withRework = frame?.kind === 'plannerTurn' && !!frame.note && !!frame.turnId;
  if (input.includes('Current graph node status:') || input.includes('You are now at '))
    throw Error('Planner follow-up must not inject workspace announcements or node status lists');
  if ((withRework ? frame.text : input) !== 'additional information')
    throw Error('Planner follow-up must preserve the user text');
  const arg = name => process.argv[process.argv.indexOf(name)+1];
  const directory = arg('--session-dir'), id = arg('--session-id');
  const file = path.join(directory, `pi_n_${id}.jsonl`);
  const priorTurn = fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('preserved history');
  if (withRework !== !priorTurn)
    throw Error('Planner rework note must appear only on the first follow-up');
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({type:'session',version:3,piNFormat:1,piNRunId:process.env.PI_N_ACTIVE_RUN_ID,id,cwd:process.cwd()})+'\n');
  const header = JSON.parse(fs.readFileSync(file,'utf8').split('\n')[0]);
  // Pi matches a custom-session-dir resume by the literal header cwd
  // (resolvePath comparison, no realpath). Assert exactly that contract and
  // include both spellings so a host-specific mismatch is diagnosable.
  if (header.cwd !== process.cwd()) throw Error(`stale session cwd: ${JSON.stringify([header.cwd, process.cwd()])}`);
  fs.appendFileSync(file, JSON.stringify({type:'custom',id:crypto.randomUUID(),data:'preserved history'})+'\n');
  if (process.env.PI_N_PLANNER_WORKSPACES || process.env.PI_N_PLANNER_WORKSPACES_FILE)
    throw Error('Planner must not receive private workspace targets');
  const action = path.join(path.dirname(fileURLToPath(import.meta.url)), 'action');
  if (fs.existsSync(action)) {
    fs.writeFileSync('planner.txt', 'Planner writes in source');
    if (fs.readFileSync(action,'utf8') === 'fail') throw Error('deliberate Planner failure');
  }
} else {
  const name = ['root', 'left', 'right', 'join'].includes(input.trim()) ? input.trim() : 'root';
  fs.writeFileSync(`${name}.txt`, 'node result');
}
const finalText = 'done';
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:finalText}]}}));
"#).unwrap();
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": repo, "engine": "pi", "piCommand": "node", "piArgs": [script],
        "model": "mock/workspace", "maxParallel": 2, "postTaskReview": false, "isolatedWorkspacesEnabled": true,
    }))
    .unwrap();
    let mut runtime = Runtime::open(&temp.path().join("runtime")).unwrap();
    runtime.create(
        Graph {
            nodes: ["root", "left", "right", "join"]
                .into_iter()
                .map(|name| Node {
                    isolated_workspace: Some(true),
                    id: name.into(),
                    task: name.into(),
                })
                .collect(),
            edges: [
                ("root", "left"),
                ("root", "right"),
                ("left", "join"),
                ("right", "join"),
            ]
            .into_iter()
            .map(|(from, to)| Edge {
                from: from.into(),
                to: to.into(),
                feedback: false,
            })
            .collect(),
        },
        config.clone(),
    )
    .unwrap();
    runtime.set_route("graph").unwrap();
    runtime.approve().unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(true),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    (temp, repo, service, config)
}

fn complete(runtime: &mut Runtime, job: Job) -> Execution {
    let mut prepared = None;
    let result = perform_with_merger(
        &job,
        &runtime.root,
        |_| {},
        |head| {
            prepared = Some(head);
            Ok(())
        },
        |_| Err("unexpected conflict".into()),
    );
    runtime
        .emit(EventKind::Prepared {
            execution_id: job.execution.id.clone(),
            head: prepared.unwrap(),
        })
        .unwrap();
    runtime.finish(&job.execution, result).unwrap();
    runtime
        .state
        .executions
        .iter()
        .find(|e| e.id == job.execution.id)
        .unwrap()
        .clone()
}

fn turn(service: &Arc<Service>, config: &Config) -> PlanningResult {
    let run = service.runtime.lock().unwrap().state.run_id.clone();
    fixture_graph("additional information".into(), config.clone())
        .revision(Some(run))
        .run(service)
}

fn turn_with_action(
    temp: &tempfile::TempDir,
    service: &Arc<Service>,
    config: &Config,
    action: &str,
) -> PlanningResult {
    let path = temp.path().join("action");
    fs::write(&path, action).unwrap();
    let result = turn(service, config);
    fs::remove_file(path).unwrap();
    result
}

fn assert_planner_in_source(snapshot: &Snapshot, repo: &Path) {
    let planning = snapshot.mode.compile_view().planning.as_ref().unwrap();
    assert_eq!(
        Path::new(planning.worktree.as_deref().unwrap())
            .canonicalize()
            .unwrap(),
        repo.canonicalize().unwrap()
    );
}

#[test]
fn planner_rejects_private_workspace_records_without_modifying_sessions() {
    let (temp, repo, service, config) = setup(false);
    let state = turn(&service, &config).unwrap();
    let mut summary = serde_json::to_value(state.mode.compile_view().planning.as_ref().unwrap()).unwrap();
    for (field, value) in [("workspaceExecutionId", serde_json::json!("worker")),
                           ("workspaceExplicit", serde_json::json!(true))] {
        summary[field] = value;
        assert!(serde_json::from_value::<PlanningSummary>(summary.clone()).is_err());
        summary.as_object_mut().unwrap().remove(field);
    }
    let dir = temp.path().join("runtime/planner-sessions").join(&state.run_id);
    let session = crate::session_branch::session_file(&dir, &state.run_id).unwrap();
    let path = session.0.clone();
    crate::session_branch::rebind_header(session, temp.path()).unwrap();
    let bytes = fs::read(&path).unwrap();
    assert!(planner_session_for_workspace(&temp.path().join("runtime"), &repo, &state).is_err());
    assert_eq!(fs::read(&path).unwrap(), bytes);
}

#[test]
fn planner_workspace_stays_in_source_during_a_private_batch() {
    let (_temp, repo, service, config) = setup(false);
    let right = {
        let mut runtime = service.runtime.lock().unwrap();
        let root = runtime.jobs().unwrap().remove(0);
        complete(&mut runtime, root);
        let mut jobs = runtime.jobs().unwrap();
        let right = jobs.pop().unwrap();
        complete(&mut runtime, jobs.pop().unwrap());
        let statuses = runtime.planner_node_statuses(&runtime.state.mode.compile_view().graph);
        assert_eq!(statuses["left"], "awaiting_integration");
        assert_eq!(statuses["right"], "running");
        right
    };
    let snapshot = turn(&service, &config).unwrap();
    assert_planner_in_source(&snapshot, &repo);
    assert_eq!(snapshot.nodes["right"].status, "running");
    complete(&mut service.runtime.lock().unwrap(), right);
    assert_planner_in_source(&turn(&service, &config).unwrap(), &repo);
}

#[test]
fn planner_workspace_defaults_to_source_across_turns_and_reload() {
    for shadow in [false, true] {
        let (temp, repo, mut service, config) = setup(shadow);
        assert_planner_in_source(&turn(&service, &config).unwrap(), &repo);
        {
            let mut runtime = service.runtime.lock().unwrap();
            let job = runtime.jobs().unwrap().remove(0);
            complete(&mut runtime, job);
        }
        assert_planner_in_source(&turn(&service, &config).unwrap(), &repo);
        {
            let mut runtime = service.runtime.lock().unwrap();
            let jobs = runtime.jobs().unwrap();
            assert_eq!(jobs.len(), 2);
            for job in jobs {
                complete(&mut runtime, job);
            }
        }
        // Reopen the actual store, not a cached pointer to the Planner's cwd.
        drop(service);
        service = Arc::new(Service {
            runtime: Mutex::new(Runtime::open(&temp.path().join("runtime")).unwrap()),
            driving: AtomicBool::new(true),
            drive_signal: (Mutex::new(0), Condvar::new()),
            planning: AtomicBool::new(false),
            extension: temp.path().join("unused.ts"),
        });
        let final_turn = turn(&service, &config).unwrap();
        assert_planner_in_source(&final_turn, &repo);
        let runtime = service.runtime.lock().unwrap();
        let session = runtime
            .root
            .join("planner-sessions")
            .join(&final_turn.run_id);
        let files: Vec<_> = fs::read_dir(session)
            .unwrap()
            .flatten()
            .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "jsonl"))
            .collect();
        assert_eq!(
            files.len(),
            1,
            "follow-ups must resume the same conversation"
        );
        let contents = fs::read_to_string(files[0].path()).unwrap();
        assert_eq!(contents.matches("preserved history").count(), 3);
        let replay = runtime.store.load(&final_turn.run_id).unwrap();
        assert_eq!(
            replay
                .events
                .iter()
                .filter(|event| matches!(event.kind, EventKind::PlannerWorkspaceSelected { .. }))
                .count(),
            3
        );
        assert_eq!(
            replay
                .events
                .iter()
                .filter(|event| matches!(event.kind, EventKind::PlannerReworkNoteInjected))
                .count(),
            1
        );
        assert_eq!(
            replay.mode.compile_view().planning.clone().unwrap().worktree,
            final_turn.mode.compile_view().planning.clone().unwrap().worktree
        );
    }
}

#[test]
fn completed_graph_consumes_rework_marker_and_uses_source() {
    let (_temp, repo, service, config) = setup(false);
    {
        let mut runtime = service.runtime.lock().unwrap();
        while !runtime
            .state
            .nodes
            .values()
            .all(|node| node.status == "completed")
        {
            let jobs = runtime.jobs().unwrap();
            assert!(!jobs.is_empty());
            for job in jobs {
                complete(&mut runtime, job);
            }
        }
    }
    let snapshot = turn(&service, &config).unwrap();
    assert_planner_in_source(&snapshot, &repo);
    let replay = service
        .runtime
        .lock()
        .unwrap()
        .store
        .load(&snapshot.run_id)
        .unwrap();
    assert_eq!(
        replay
            .events
            .iter()
            .filter(|event| matches!(event.kind, EventKind::PlannerReworkNoteInjected))
            .count(),
        1
    );
}

#[test]
fn planner_workspace_writes_stay_in_source_on_success_and_failure() {
    for action in ["success", "fail"] {
        let (temp, repo, service, config) = setup(false);
        let root = {
            let mut runtime = service.runtime.lock().unwrap();
            let job = runtime.jobs().unwrap().remove(0);
            complete(&mut runtime, job)
        };
        let graph = service.runtime.lock().unwrap().state.mode.compile_view().graph.clone();
        let result = turn_with_action(&temp, &service, &config, action);
        assert_eq!(result.is_err(), action == "fail", "{result:?}");
        assert_eq!(fs::read_to_string(repo.join("planner.txt")).unwrap(), "Planner writes in source");
        assert!(!Path::new(&root.worktree).join("planner.txt").exists());
        let runtime = service.runtime.lock().unwrap();
        assert_eq!(runtime.state.mode.compile_view().graph, graph);
        assert_eq!(runtime.state.nodes["root"].head, root.after);
    }
}

#[test]
fn fresh_dag_children_see_source_writes_even_after_a_failed_planner_revision() {
    for action in ["success", "fail"] {
        let (temp, repo, service, config) = setup(false);
        let root = {
            let mut runtime = service.runtime.lock().unwrap();
            let mut graph = runtime.state.mode.compile_view().graph.clone();
            for node in &mut graph.nodes {
                node.isolated_workspace = Some(true);
            }
            runtime.create(graph, config.clone()).unwrap();
            runtime.set_route("graph").unwrap();
            runtime.approve().unwrap();
            let job = runtime.jobs().unwrap().remove(0);
            complete(&mut runtime, job)
        };
        assert_eq!(root.status, "completed");
        let result = turn_with_action(&temp, &service, &config, action);
        assert_eq!(result.is_err(), action == "fail", "{result:?}");
        assert!(repo.join("planner.txt").exists());
        let mut rt = service.runtime.lock().unwrap();
        let next = rt.jobs().unwrap().remove(0);
        let child = complete(&mut rt, next);
        assert_eq!(child.status, "completed");
        assert!(Path::new(&child.worktree).join("root.txt").exists());
        assert!(
            Path::new(&child.worktree).join("planner.txt").exists(),
            "missing Planner writes in fresh {} after {action}", child.node
        );
    }
}

#[test]
fn planner_source_turn_does_not_touch_an_unready_private_slot() {
    let (_temp, repo, service, config) = setup(false);
    let right = {
        let mut runtime = service.runtime.lock().unwrap();
        let root = runtime.jobs().unwrap().remove(0);
        complete(&mut runtime, root);
        let mut jobs = runtime.jobs().unwrap();
        let right = jobs.pop().unwrap();
        complete(&mut runtime, jobs.pop().unwrap());
        complete(&mut runtime, right)
    };
    let selections = service.runtime.lock().unwrap().state.events.iter()
        .filter(|event| matches!(event.kind, EventKind::PlannerWorkspaceSelected { .. }))
        .count();
    let marker = crate::workspace_state::root(Path::new(&right.worktree))
        .unwrap()
        .join("project-ready");
    let saved = fs::read(&marker).unwrap();
    fs::remove_file(&marker).unwrap();
    let baseline = service
        .runtime
        .lock()
        .unwrap()
        .latest_source_head()
        .to_string();
    let next = turn(&service, &config).unwrap();
    assert_planner_in_source(&next, &repo);
    {
        let runtime = service.runtime.lock().unwrap();
        assert!(!marker.exists(), "the Planner must not repair an unvisited worker slot");
        assert_eq!(
            runtime
                .state
                .events
                .iter()
                .filter(|event| matches!(event.kind, EventKind::PlannerWorkspaceSelected { .. }))
                .count(),
            selections + 1,
            "the source selection is recorded durably"
        );
        assert_eq!(
            runtime.latest_source_head(),
            baseline,
            "a source Planner turn must not replace a held private batch's baseline"
        );
        assert!(next
            .events
            .iter()
            .rev()
            .find_map(|event| match &event.kind {
                EventKind::GraphRevised { source_head, .. } => Some(source_head.is_none()),
                _ => None,
            })
            .unwrap());
    }
    fs::write(marker, saved).unwrap();
    assert_planner_in_source(&turn(&service, &config).unwrap(), &repo);
}

#[test]
fn planner_conversation_stop_undoes_a_revision_drain_pause_and_keeps_scheduling() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("source");
    fs::create_dir(&repo).unwrap();
    fs::write(repo.join("base.txt"), "source").unwrap();
    crate::workspace::git(&repo, &["init", "-q"]).unwrap();
    crate::workspace::git(&repo, &["add", "-A"]).unwrap();
    crate::workspace::git(&repo, &["commit", "-q", "-m", "base"]).unwrap();
    let script = temp.path().join("planner.mjs");
    fs::write(
        &script,
        r#"
import fs from 'node:fs';
for await (const _ of process.stdin) {}
fs.writeFileSync(process.env.PI_N_GRAPH_PATH, JSON.stringify({
  nodes: [{ id: 'root', task: 'root revised' }, { id: 'join', task: 'join' }],
  edges: [{ from: 'root', to: 'join', feedback: false }],
}));
console.log(JSON.stringify({ type: 'message_end', message: {
  role: 'assistant', content: [{ type: 'text', text: 'revised' }],
} }));
"#,
    )
    .unwrap();
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": repo, "engine": "pi", "piCommand": "node", "piArgs": [script],
        "model": "mock/workspace", "maxParallel": 2, "postTaskReview": false, "isolatedWorkspacesEnabled": true,
    }))
    .unwrap();
    let mut runtime = Runtime::open(&temp.path().join("runtime")).unwrap();
    runtime.create(
        Graph {
            nodes: ["root", "join"]
                .into_iter()
                .map(|name| Node {
                    isolated_workspace: Some(true),
                    id: name.into(),
                    task: name.into(),
                })
                .collect(),
            edges: vec![Edge {
                from: "root".into(),
                to: "join".into(),
                feedback: false,
            }],
        },
        config.clone(),
    )
    .unwrap();
    runtime.set_route("graph").unwrap();
    runtime.approve().unwrap();
    let running = runtime.jobs().unwrap().remove(0);
    crate::workspace::prepare(
        &repo,
        Path::new(&running.execution.worktree),
        &running.execution.before,
        &[],
    )
    .unwrap();
    runtime
        .emit(EventKind::Prepared {
            execution_id: running.execution.id.clone(),
            head: running.execution.before.clone(),
        })
        .unwrap();
    let run_id = runtime.state.run_id.clone();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(true),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let planning_service = service.clone();
    let planning_run = run_id.clone();
    let (result_tx, result_rx) = std::sync::mpsc::channel();
    let planner = std::thread::spawn(move || {
        let result = fixture_graph("revise root".into(), config)
            .revision(Some(planning_run))
            .run(&planning_service);
        let _ = result_tx.send(result.err().map(|error| error.0));
    });
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        if let Ok(error) = result_rx.try_recv() {
            panic!("Planner revision ended before the drain pause: {error:?}");
        }
        let paused = service.runtime.lock().unwrap().state.paused;
        if paused {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "Planner revision never paused to drain the running node"
        );
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    control(
        "stop_planner".into(),
        None,
        None,
        Some(run_id.clone()),
        None,
        None,
        &service,
    )
    .unwrap();
    assert!(
        result_rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap().is_some(),
        "Stop must abort the revision before it commits"
    );
    planner.join().unwrap();
    let runtime = service.runtime.lock().unwrap();
    assert!(
        !runtime.state.paused,
        "Planner conversation Stop must undo the internal drain pause"
    );
    assert!(!runtime.state.stop_requested);
    assert_eq!(runtime.state.nodes["root"].status, "running");
    drop(runtime);
    assert!(!service.planning.load(Ordering::SeqCst));
    assert!(!planner_conversation_stopped(&run_id).unwrap());
}

#[test]
fn edit_node_is_rejected_while_planner_is_active_or_in_planning_phase() {
    let (_temp, _repo, service, _config) = setup(false);
    let (run_id, root) = {
        let mut runtime = service.runtime.lock().unwrap();
        let root = runtime.jobs().unwrap().remove(0);
        let root = complete(&mut runtime, root);
        (runtime.state.run_id.clone(), root)
    };
    service.planning.store(true, Ordering::SeqCst);
    let seen = service.runtime.lock().unwrap().state.event_cursor();
    let error = dispatch(&service, "edit_node", serde_json::json!({
        "runId":run_id, "branchSequence":seen, "node":"root", "executionId":root.id,
        "oldText":"root", "instruction":"edited",
    })).unwrap_err();
    assert!(error.message.contains("planning"), "{error}");
    service.planning.store(false, Ordering::SeqCst);

    let mut runtime = service.runtime.lock().unwrap();
    runtime.state.phase = "planning".into();
    let error = runtime
        .edit_node_message("root", &root.id, "root", "edited", None)
        .unwrap_err();
    assert!(error.contains("planning"), "{error}");
}

#[test]
fn planner_revision_clears_planning_flag_before_waking_running_driver() {
    let (temp, _repo, service, mut config) = setup(false);
    let hold_flag = temp.path().join("hold-root");
    let release_flag = temp.path().join("release-root");
    let root_started = temp.path().join("root-started");
    let extra_ran = temp.path().join("extra-ran");
    fs::write(&hold_flag, "1").unwrap();
    let worker_script = temp.path().join("worker.mjs");
    fs::write(
        &worker_script,
        format!(
            r#"import fs from 'node:fs';
let input = '';
for await (const chunk of process.stdin) input += chunk;
if (input.includes('root')) {{
  fs.writeFileSync({root_started:?}, '1');
  const deadline = Date.now() + 10000;
  while (!fs.existsSync({release_flag:?}) && Date.now() < deadline) {{
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }}
}} else if (input.includes('extra')) {{
  fs.writeFileSync({extra_ran:?}, '1');
}}
console.log(JSON.stringify({{type:'message_end',message:{{role:'assistant',content:[{{type:'text',text:'ok'}}]}}}}));
"#
        ),
    )
    .unwrap();
    let planner_script = temp.path().join("planner-add.mjs");
    fs::write(
        &planner_script,
        r#"import fs from 'node:fs';
const graph = JSON.parse(fs.readFileSync(process.env.PI_N_GRAPH_PATH, 'utf8'));
graph.nodes.push({ id: 'extra', task: 'extra task' });
fs.writeFileSync(process.env.PI_N_GRAPH_PATH, JSON.stringify(graph));
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'added extra'}]}}));
"#,
    )
    .unwrap();
    let node_bin = crate::native::trusted_node()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    {
        let mut runtime = service.runtime.lock().unwrap();
        let cfg = runtime.state.mode.compile_mut().config.as_mut().unwrap();
        cfg.pi_command = node_bin.clone();
        cfg.pi_args = vec![worker_script.to_string_lossy().into()];
        cfg.isolated_workspaces_enabled = false;
        runtime.state.mode.compile_mut().isolated_workspaces = Some(false);
    }
    config.pi_command = node_bin;
    config.pi_args = vec![planner_script.to_string_lossy().into()];

    service.driving.store(false, Ordering::SeqCst);
    drive(service.clone());
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !root_started.exists() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(root_started.exists(), "root worker never started");

    // Planner revises the graph while `root` is still in-flight (in_flight == 1).
    let revised = turn(&service, &config).unwrap();
    assert!(revised.nodes.contains_key("extra"));
    assert!(!service.planning.load(Ordering::SeqCst));

    // `extra` must start and finish while `root` is STILL held — proving the
    // driver wake-up did not fire while `service.planning` was still true.
    let extra_deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !extra_ran.exists() && std::time::Instant::now() < extra_deadline {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let extra_dispatched_while_root_held = extra_ran.exists();
    fs::write(&release_flag, "1").unwrap();
    let settle_deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while service.driving.load(Ordering::SeqCst) && std::time::Instant::now() < settle_deadline {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(
        extra_dispatched_while_root_held,
        "driver missed wake-up after Planner revision while another worker was in-flight"
    );
}

#[test]
fn save_config_does_not_auto_approve_draft_while_planner_is_active() {
    let (_temp, _repo, service, mut config) = setup(false);
    let run_id = {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.state.entry = crate::model::RunEntry::Compile { approved: false };
        runtime.state.phase = "awaiting_approval".into();
        runtime.state.entry = crate::model::RunEntry::Compile { approved: runtime.state.approved() };
        runtime.state.run_id.clone()
    };
    config.auto_approve = true;

    // While a Planner revision turn is active on an unapproved draft, saving
    // Auto Approve must persist the default setting without prematurely
    // approving the unrevised draft.
    service.planning.store(true, Ordering::SeqCst);
    let saved = save_config_projection(config.clone(), Some(run_id.clone()), &service, false).unwrap();
    assert_eq!(saved.snapshot["approved"], false);
    assert_eq!(saved.snapshot["phase"], "awaiting_approval");
    assert_eq!(saved_auto_approve(&service.runtime.lock().unwrap()), Some(true));

    // Once planning settles, saving Auto Approve approves the draft normally.
    service.planning.store(false, Ordering::SeqCst);
    let approved = save_config_projection(config, Some(run_id), &service, false).unwrap();
    assert_eq!(approved.snapshot["approved"], true);
    assert_eq!(approved.snapshot["phase"], "running");
}
