use super::*;

fn service(root: &std::path::Path) -> Arc<Service> {
    Arc::new(Service {
        runtime: Mutex::new(Runtime::open(root).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: root.join("unused.ts"),
    })
}

#[test]
fn private_planner_continuation_cannot_bypass_a_later_shared_batch() {
    let temp = tempfile::tempdir().unwrap();
    let repository = crate::fixture::repository(temp.path()).unwrap();
    let script = temp.path().join("planner.mjs");
    fs::write(&script, r#"
import fs from 'node:fs'; import path from 'node:path';
let input=''; for await (const chunk of process.stdin) input += chunk;
const arg = name => process.argv[process.argv.indexOf(name)+1];
const dir=arg('--session-dir'), id=arg('--session-id');
if (process.env.PI_N_CONTINUE_INTERRUPTED !== 'true') {
  fs.writeFileSync(path.join(dir, `test_${id}.jsonl`), JSON.stringify({type:'session',version:3,piNFormat:1,piNRunId:process.env.PI_N_ACTIVE_RUN_ID,id,cwd:process.cwd()})+'\n'+
    JSON.stringify({type:'message',id:'request',parentId:null,message:{role:'user',content:'retained turn'}})+'\n');
  process.exit(1);
}
fs.writeFileSync('continued-in-private.txt', 'must not execute in the previous batch');
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'done'}]}}));
"#).unwrap();
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository":repository, "piCommand":"node", "piArgs":[script],
        "model":"mock/model", "postTaskReview":false, "maxParallel":4
    }))
    .unwrap();
    let current = service(&temp.path().join("runtime"));
    current.driving.store(true, Ordering::SeqCst);
    let run_id = {
        let mut runtime = current.runtime.lock().unwrap();
        runtime
            .create_with_goal(
                "batch handoff".into(),
                Graph {
                    nodes: ["a", "b", "c", "d", "join"]
                        .into_iter()
                        .map(|name| Node {
                            isolated_workspace: None,
                            id: name.into(),
                            task: name.into(),
                        })
                        .collect(),
                    edges: ["a", "b", "c", "d"]
                        .into_iter()
                        .map(|name| Edge {
                            from: name.into(),
                            to: "join".into(),
                            feedback: false,
                        })
                        .collect(),
                },
                config.clone(),
            )
            .unwrap();
        runtime.set_route("graph").unwrap();
        runtime.approve().unwrap();
        let root = runtime.root.clone();
        for mut job in runtime.jobs().unwrap() {
            runtime.attach_job_source(&mut job, &[]).unwrap();
            let error = perform_with_merger(
                &job,
                &root,
                &[],
                |_| {},
                |head| {
                    runtime.emit(EventKind::Prepared {
                        execution_id: job.execution.id.clone(),
                        head,
                    })?;
                    Err("prepared only".into())
                },
                |_| Err("unexpected merger".into()),
            )
            .unwrap_err();
            assert_eq!(error.as_str(), "prepared only");
            let head = crate::workspace::git(
                std::path::Path::new(&job.execution.worktree),
                &["rev-parse", "HEAD"],
            )
            .unwrap();
            runtime
                .finish(&job.execution, Ok((head, "done".into())))
                .unwrap();
        }
        // A previous selection must not affect the new turn.
        let pinned = runtime.state.executions.last().unwrap().clone();
        runtime
            .emit(EventKind::PlannerWorkspaceSelected {
                planning: PlanningSummary {
                    planning_id: "prior-switch".into(),
                    status: Some("success".into()),
                    worktree: Some(pinned.worktree.clone()),
                    workspace_execution_id: Some(pinned.id.clone()),
                    workspace_explicit: true,
                    ..Default::default()
                },
            })
            .unwrap();
        runtime.state.run_id.clone()
    };
    let failed = plan_goal_internal(
        "revise".into(),
        config.clone(),
        Some("graph"),
        None,
        Some(run_id.clone()),
        &current,
        |_| {},
        |_| {},
    )
    .unwrap_err()
    .1
    .unwrap();
    assert!(crate::path_identity::same_path(
        std::path::Path::new(failed.worktree.as_ref().unwrap()),
        &repository,
    ));
    let private;
    {
        let mut runtime = current.runtime.lock().unwrap();
        // Simulate a failed turn recorded by a version that could enter a slot.
        let pinned = runtime.state.executions.last().unwrap().clone();
        private = PathBuf::from(&pinned.worktree);
        runtime.emit(EventKind::PlannerTurnAborted {
            planning: PlanningSummary {
                worktree: Some(pinned.worktree),
                workspace_execution_id: Some(pinned.id),
                workspace_explicit: true,
                ..failed.as_ref().clone()
            },
        }).unwrap();
        assert!(runtime.jobs().unwrap().is_empty());
        let publication = runtime.state.publication.clone().unwrap();
        let head = crate::graph_merge::merge_graph_scoped(
            &repository,
            &publication.heads,
            &runtime.exclusions().unwrap(),
            |_| Err("unexpected merger".into()),
        )
        .unwrap();
        runtime
            .emit(EventKind::PublicationCompleted { head })
            .unwrap();
        let join = runtime.jobs().unwrap().remove(0);
        assert!(join.source_direct);
        runtime
            .finish(&join.execution, Ok((String::new(), "done".into())))
            .unwrap();
        runtime.jobs().unwrap();
        assert!(runtime.shared_source_workspace());
    }
    let mut started = false;
    let result = plan_goal_internal_with_options(
        "revise".into(),
        config,
        Some("graph"),
        None,
        Some(run_id),
        &current,
        false,
        Some(&failed.planning_id),
        |_| {
            started = true;
        },
        |_| {},
        |_| {},
    );
    let error = result.unwrap_err().0;
    assert!(error.message.contains("workspace policy"), "{error}");
    assert!(
        !started,
        "reject before recording or launching a replacement turn"
    );
    assert!(!private.join("continued-in-private.txt").exists());
    assert_eq!(
        current
            .runtime
            .lock()
            .unwrap()
            .state
            .planning
            .as_ref()
            .unwrap()
            .planning_id,
        failed.planning_id
    );
}

#[test]
fn planner_continuation_stays_in_source_during_shared_and_private_batches() {
    for (mode, drain_at) in [
        ("source", "never"),
        ("source", "during-turn"),
        ("private", "never"),
        ("private", "during-turn"),
        ("recorded-private", "never"),
        ("recorded-private", "during-turn"),
        ("recorded-private", "before-launch"),
    ] {
        let temp = tempfile::tempdir().unwrap();
        let repository = crate::fixture::repository(temp.path()).unwrap();
        let script = temp.path().join("planner.mjs");
        fs::write(&script, r#"
import fs from 'node:fs'; import path from 'node:path';
let input=''; for await (const chunk of process.stdin) input += chunk;
const arg = name => process.argv[process.argv.indexOf(name)+1];
const dir=arg('--session-dir'), id=arg('--session-id');
const session=path.join(dir, `test_${id}.jsonl`);
const graph=JSON.parse(fs.readFileSync(process.env.PI_N_GRAPH_PATH, 'utf8'));
if (process.env.PI_N_CONTINUE_INTERRUPTED !== 'true') {
  fs.writeFileSync(session, JSON.stringify({type:'session',version:3,piNFormat:1,piNRunId:process.env.PI_N_ACTIVE_RUN_ID,id,cwd:process.cwd()})+'\n'+
    JSON.stringify({type:'message',id:'original',parentId:null,message:{role:'user',content:'retained request'}})+'\n');
  graph.nodes.push({id:'partial',task:'retained draft'});
  fs.writeFileSync(process.env.PI_N_GRAPH_PATH, JSON.stringify(graph));
  process.exit(1);
}
if (input !== '__pi_n_continue_interrupted__') throw Error('unexpected prompt');
const history=fs.readFileSync(session,'utf8');
if (JSON.parse(history.split('\n')[0]).cwd !== process.cwd() || !history.includes('retained request'))
  throw Error('lost session or cwd');
if (!graph.nodes.some(node => node.id === 'partial')) throw Error('lost draft');
fs.writeFileSync('continued.txt', 'Planner shares the active workspace');
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'done'}]}}));
"#).unwrap();
        let config: Config = serde_json::from_value(serde_json::json!({
            "repository": repository, "piCommand":"node", "piArgs":[script],
            "model":"mock/model", "postTaskReview":false, "maxParallel":4
        }))
        .unwrap();
        let current = service(&temp.path().join("runtime"));
        // All worker states are controlled by this test, not a background driver.
        current.driving.store(true, Ordering::SeqCst);
        let run_id = {
            let mut runtime = current.runtime.lock().unwrap();
            let count = if mode == "private" { 4 } else { 2 };
            let graph = Graph {
                nodes: (0..count)
                    .map(|index| Node {
                        isolated_workspace: None,
                        id: format!("worker{index}"),
                        task: format!("work {index}"),
                    })
                    .collect(),
                edges: vec![],
            };
            let scope = graph.nodes.iter().map(|node| node.id.clone()).collect();
            runtime.create(graph, config.clone()).unwrap();
            if mode == "recorded-private" {
                runtime
                    .emit(EventKind::WorkspaceIsolationSelected { isolated: true })
                    .unwrap();
                runtime
                    .emit(EventKind::PrivateBatchSelected { nodes: scope })
                    .unwrap();
            }
            runtime.set_route("graph").unwrap();
            runtime.approve().unwrap();
            let root = runtime.root.clone();
            let jobs = runtime.jobs().unwrap();
            assert_eq!(jobs.len(), count);
            for mut job in jobs {
                runtime.attach_job_source(&mut job, &[]).unwrap();
                let error = perform_with_merger(
                    &job,
                    &root,
                    &[],
                    |_| {},
                    |head| {
                        runtime.emit(EventKind::Prepared {
                            execution_id: job.execution.id.clone(),
                            head,
                        })?;
                        Err("prepared only".into())
                    },
                    |_| Err("unexpected merger".into()),
                )
                .unwrap_err();
                assert_eq!(error.as_str(), "prepared only");
            }
            assert_eq!(runtime.shared_source_workspace(), mode == "source");
            if mode != "source" {
                // Explicitly pin Planner into a running private node workspace before the failed turn.
                let pinned = runtime.state.executions.last().unwrap().clone();
                runtime
                    .emit(EventKind::PlannerWorkspaceSelected {
                        planning: PlanningSummary {
                            planning_id: "prior-switch".into(),
                            status: Some("success".into()),
                            worktree: Some(pinned.worktree.clone()),
                            workspace_execution_id: Some(pinned.id.clone()),
                            workspace_explicit: true,
                            ..Default::default()
                        },
                    })
                    .unwrap();
            }
            runtime.state.run_id.clone()
        };
        let failed = plan_goal_internal(
            "revise".into(),
            config.clone(),
            Some("graph"),
            None,
            Some(run_id.clone()),
            &current,
            |_| {},
            |_| {},
        )
        .unwrap_err()
        .1
        .unwrap();
        let workspace = PathBuf::from(failed.worktree.as_ref().unwrap());
        assert!(crate::path_identity::same_path(&workspace, &repository));
        assert_eq!(failed.workspace_execution_id, None);
        assert_eq!(current.runtime.lock().unwrap().path_is_running(&workspace), mode == "source");
        let drain_workers = || {
            let mut runtime = current.runtime.lock().unwrap();
            let workers: Vec<_> = runtime
                .state
                .executions
                .iter()
                .filter(|execution| execution.status == "running")
                .cloned()
                .collect();
            for execution in workers {
                let head = if mode == "source" {
                    String::new()
                } else {
                    crate::workspace::snapshot_node_scoped(
                        std::path::Path::new(&execution.worktree),
                        &repository,
                        &execution.node,
                        Some(&run_id),
                        &runtime.exclusions().unwrap(),
                    )
                    .unwrap()
                };
                runtime
                    .finish(&execution, Ok((head, "done".into())))
                    .unwrap();
                assert!(
                    workspace.is_dir(),
                    "{mode}: reclaimed the retained Planner cwd"
                );
            }
        };
        let result = plan_goal_internal_with_options(
            "revise".into(),
            config.clone(),
            Some("graph"),
            None,
            Some(run_id.clone()),
            &current,
            false,
            Some(&failed.planning_id),
            |_| {
                if drain_at == "before-launch" {
                    drain_workers();
                }
            },
            |_| {},
            |text| {
                if drain_at == "during-turn" && text.contains("\"type\":\"message_end\"") {
                    drain_workers();
                }
            },
        )
        .unwrap_or_else(|error| panic!("{mode}, drain={drain_at}: {error:?}"));
        let planning = result.planning.as_ref().unwrap();
        assert_eq!(result.run_id, run_id);
        assert_eq!(planning.status.as_deref(), Some("success"));
        assert_eq!(planning.worktree, failed.worktree);
        assert_eq!(planning.workspace_execution_id, None);
        assert!(result.graph.nodes.iter().any(|node| node.id == "partial"));
        assert_eq!(
            fs::read_to_string(workspace.join("continued.txt")).unwrap(),
            "Planner shares the active workspace"
        );
        let runtime = current.runtime.lock().unwrap();
        if mode != "source" {
            assert!(runtime.state.executions.iter().all(|execution| {
                !std::path::Path::new(&execution.worktree).join("continued.txt").exists()
            }));
        }
        assert_eq!(runtime.path_is_running(&workspace), mode == "source" && drain_at == "never");
        assert!(
            !runtime.state.paused,
            "Planner continuation must not pause shared writers"
        );
        let captures = runtime
            .state
            .events
            .iter()
            .filter(|event| matches!(&event.kind, EventKind::PlannerWorkspaceSnapshotted { .. }))
            .count();
        assert_eq!(captures, 0, "Planner never captures a private worker's files");
        let replay = runtime.store.load(&run_id).unwrap();
        assert_eq!(replay.planning, result.planning);
        assert_eq!(replay.graph, result.graph);
    }
}

#[test]
fn approved_graph_revision_continues_its_failed_draft_without_replacing_the_run() {
    let temp = tempfile::tempdir().unwrap();
    let repository = crate::fixture::repository(temp.path()).unwrap();
    let script = temp.path().join("revision.mjs");
    fs::write(&script, r#"
import fs from 'node:fs'; import path from 'node:path';
let input=''; for await (const chunk of process.stdin) input += chunk;
const arg = name => process.argv[process.argv.indexOf(name)+1];
const dir=arg('--session-dir'), id=arg('--session-id');
const session=path.join(dir, `test_${id}.jsonl`);
const graph=JSON.parse(fs.readFileSync(process.env.PI_N_GRAPH_PATH,'utf8'));
if (process.env.PI_N_CONTINUE_INTERRUPTED !== 'true') {
  fs.writeFileSync(session, JSON.stringify({type:'session',version:3,piNFormat:1,piNRunId:process.env.PI_N_ACTIVE_RUN_ID,id,cwd:process.cwd()})+'\n'+
    JSON.stringify({type:'message',id:'revision',parentId:null,message:{role:'user',content:'revision'}})+'\n');
  graph.nodes.push({id:'partial',task:'retained'});
  fs.writeFileSync(process.env.PI_N_GRAPH_PATH,JSON.stringify(graph)); process.exit(1);
}
if (input !== '__pi_n_continue_interrupted__') throw Error('unexpected prompt');
if (!fs.existsSync(session) || !graph.nodes.some(node => node.id === 'partial')) throw Error('missing history or draft');
graph.nodes.push({id:'finished',task:'done'});
fs.writeFileSync(process.env.PI_N_GRAPH_PATH,JSON.stringify(graph));
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'done'}]}}));
"#).unwrap();
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": repository, "engine": "pi", "piCommand": "node", "piArgs": [script],
        "model": "mock/model", "autoApprove": false, "maxParallel": 2
    }))
    .unwrap();
    let root = temp.path().join("runtime");
    let current = service(&root);
    let run_id = {
        let mut runtime = current.runtime.lock().unwrap();
        runtime
            .create_with_goal(
                "goal".into(),
                Graph {
                    nodes: vec![Node {
                        isolated_workspace: None,
                        id: "worker".into(),
                        task: "work".into(),
                    }],
                    edges: vec![],
                },
                config.clone(),
            )
            .unwrap();
        runtime.set_route("graph").unwrap();
        runtime.approve().unwrap();
        runtime.state.run_id.clone()
    };
    // Keep the fake driver from launching real workers after a revision.
    current.driving.store(true, Ordering::SeqCst);
    let failed = plan_goal_internal(
        "revision".into(),
        config.clone(),
        Some("graph"),
        None,
        Some(run_id.clone()),
        &current,
        |_| {},
        |_| {},
    )
    .unwrap_err()
    .1
    .unwrap();
    assert_eq!(current.runtime.lock().unwrap().state.graph.nodes.len(), 1);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = plan_goal_internal_with_options(
            "revision".into(),
            config.clone(),
            Some("graph"),
            None,
            Some(run_id.clone()),
            &current,
            false,
            Some(&failed.planning_id),
            |_| panic!("simulated crash before revision launch"),
            |_| {},
            |_| {},
        );
    }));
    assert!(crashed.is_err());
    drop(current);
    let current = service(&root);
    recover_plannings(&current).unwrap();
    current.driving.store(true, Ordering::SeqCst);
    let interrupted = current
        .runtime
        .lock()
        .unwrap()
        .state
        .planning
        .clone()
        .unwrap();
    assert_eq!(interrupted.status.as_deref(), Some("failed"));
    assert_ne!(interrupted.planning_id, failed.planning_id);
    let result = plan_goal_internal_with_options(
        "revision".into(),
        config,
        Some("graph"),
        None,
        Some(run_id.clone()),
        &current,
        false,
        Some(&interrupted.planning_id),
        |_| {},
        |_| {},
        |_| {},
    )
    .unwrap();
    assert_eq!(result.run_id, run_id);
    assert!(result.approved);
    assert_eq!(
        result
            .graph
            .nodes
            .iter()
            .map(|node| node.id.as_str())
            .collect::<Vec<_>>(),
        vec!["worker", "partial", "finished"]
    );
}

#[test]
fn interrupted_initial_planner_resumes_its_session_and_draft_after_restart() {
    let temp = tempfile::tempdir().unwrap();
    let repository = crate::fixture::repository(temp.path()).unwrap();
    let script = temp.path().join("planner.mjs");
    fs::write(&script, r#"
import fs from 'node:fs';
import path from 'node:path';
let input = ''; for await (const chunk of process.stdin) input += chunk;
const arg = name => process.argv[process.argv.indexOf(name) + 1];
const directory = arg('--session-dir'), id = arg('--session-id');
const session = path.join(directory, `test_${id}.jsonl`);
const graph = JSON.parse(fs.readFileSync(process.env.PI_N_GRAPH_PATH, 'utf8'));
if (process.env.PI_N_CONTINUE_INTERRUPTED !== 'true') {
  if (fs.existsSync(session)) {
    if (input !== 'revision') throw Error(`unexpected revision: ${input}`);
    fs.appendFileSync(session, JSON.stringify({type:'message',id:'revision',parentId:'original',message:{role:'user',content:'revision'}})+'\n');
    graph.nodes.push({id:'revision-partial',task:'retained revision'});
    fs.writeFileSync(process.env.PI_N_GRAPH_PATH, JSON.stringify(graph));
    process.exit(1);
  }
  fs.writeFileSync(session, JSON.stringify({type:'session', version:3, piNFormat:1, piNRunId:process.env.PI_N_ACTIVE_RUN_ID, id, cwd:process.cwd()})+'\n'+
    JSON.stringify({type:'message',id:'original',parentId:null,message:{role:'user',content:'original goal'}})+'\n');
  graph.nodes.push({id:'before',task:'retained'});
  fs.writeFileSync(process.env.PI_N_GRAPH_PATH, JSON.stringify(graph));
  console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'partial'}]}}));
  process.exit(1);
}
if (input !== '__pi_n_continue_interrupted__') throw Error(`unexpected prompt: ${input}`);
if (!fs.readFileSync(session, 'utf8').includes('original goal')) throw Error('missing session history');
if (graph.nodes[0]?.id !== 'before') throw Error('missing retained draft');
if ('originalGoal' in graph) throw Error('opening leaked into the resumed draft');
const failOnce = path.join(path.dirname(process.argv[1]), 'fail-once');
if (fs.existsSync(failOnce)) {
  fs.unlinkSync(failOnce);
  graph.nodes.push({id:'retry',task:'retained after second failure'});
  fs.writeFileSync(process.env.PI_N_GRAPH_PATH, JSON.stringify(graph));
  process.exit(1);
}
graph.nodes.push({id:graph.nodes.some(node => node.id === 'after') ? 'revision-finished' : 'after',task:'finished'});
fs.writeFileSync(process.env.PI_N_GRAPH_PATH, JSON.stringify(graph));
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'done'}]}}));
"#).unwrap();
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": repository, "engine": "pi", "piCommand": "node", "piArgs": [script],
        "model": "mock/model", "autoApprove": false, "maxParallel": 2
    }))
    .unwrap();
    let root = temp.path().join("runtime");
    let first = service(&root);
    let failed = plan_goal_internal(
        "original goal".into(),
        config.clone(),
        Some("graph"),
        None,
        None,
        &first,
        |_| {},
        |_| {},
    )
    .unwrap_err()
    .1
    .unwrap();
    let run_id = failed.run_id.clone().unwrap();
    assert_eq!(failed.status.as_deref(), Some("failed"));
    assert_eq!(first.runtime.lock().unwrap().state.run_id, run_id);
    drop(first);

    let resumed = service(&root);
    let before = resumed.runtime.lock().unwrap().state.events.len();
    let stale = plan_goal_internal_with_options(
        "original goal".into(),
        config.clone(),
        Some("graph"),
        None,
        Some(run_id.clone()),
        &resumed,
        false,
        Some(&Uuid::new_v4().to_string()),
        |_| {},
        |_| {},
        |_| {},
    );
    assert!(stale.is_err());
    assert_eq!(resumed.runtime.lock().unwrap().state.events.len(), before);
    let draft = root
        .join("planner-sessions")
        .join(&run_id)
        .join(format!("graph-{}.json", failed.planning_id));
    let bytes = fs::read(&draft).unwrap();
    fs::remove_file(&draft).unwrap();
    // Pi will need a literal cwd rebind, but a rejected admission must not
    // rewrite even the header. Keep the body to verify a later real rebind.
    let session_file = draft.with_file_name(format!("test_{run_id}.jsonl"));
    let saved = fs::read_to_string(&session_file).unwrap();
    let (header, body) = saved.split_once('\n').unwrap();
    let mut header: serde_json::Value = serde_json::from_str(header).unwrap();
    header["cwd"] = format!("{}/.", header["cwd"].as_str().unwrap()).into();
    let history = format!("{header}\n{body}").into_bytes();
    fs::write(&session_file, &history).unwrap();
    let missing = plan_goal_internal_with_options(
        "original goal".into(),
        config.clone(),
        Some("graph"),
        None,
        Some(run_id.clone()),
        &resumed,
        false,
        Some(&failed.planning_id),
        |_| {},
        |_| {},
        |_| {},
    );
    assert!(missing.unwrap_err().0.message.contains("retained Planner draft"));
    assert_eq!(fs::read_to_string(&session_file).unwrap().as_bytes(), history);
    assert_eq!(
        resumed.runtime.lock().unwrap().state.events.len(),
        before,
        "a rejected preflight must not replace the failed turn"
    );
    let mut legacy: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert!(legacy.get("originalGoal").is_none());
    legacy["originalGoal"] = serde_json::json!("stale draft text");
    fs::write(draft, serde_json::to_vec(&legacy).unwrap()).unwrap();
    let mut header = history
        .split(|byte| *byte == b'\n')
        .next()
        .unwrap()
        .to_vec();
    header.push(b'\n');
    fs::write(&session_file, header).unwrap();
    let header_only = plan_goal_internal_with_options(
        "original goal".into(),
        config.clone(),
        Some("graph"),
        None,
        Some(run_id.clone()),
        &resumed,
        false,
        Some(&failed.planning_id),
        |_| {},
        |_| {},
        |_| {},
    );
    assert!(header_only.is_err());
    assert_eq!(resumed.runtime.lock().unwrap().state.events.len(), before);
    fs::write(&session_file, history).unwrap();
    // Simulate a crash immediately after publishing the new attempt, before Pi
    // launches. The retry's own draft and workspace must already be durable.
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = plan_goal_internal_with_options(
            "original goal".into(),
            config.clone(),
            Some("graph"),
            None,
            Some(run_id.clone()),
            &resumed,
            false,
            Some(&failed.planning_id),
            |_| panic!("simulated crash before Planner launch"),
            |_| {},
            |_| {},
        );
    }));
    assert!(crashed.is_err());
    drop(resumed);
    let resumed = service(&root);
    recover_plannings(&resumed).unwrap();
    let interrupted = resumed
        .runtime
        .lock()
        .unwrap()
        .state
        .planning
        .clone()
        .unwrap();
    assert_eq!(interrupted.status.as_deref(), Some("failed"));
    assert_ne!(interrupted.planning_id, failed.planning_id);
    assert_eq!(
        interrupted.continued_from.as_deref(),
        Some(failed.planning_id.as_str()),
        "recovery keeps the interrupted continuation link"
    );
    fs::write(temp.path().join("fail-once"), "").unwrap();
    let failed_again = plan_goal_internal_with_options(
        "original goal".into(),
        config.clone(),
        Some("graph"),
        None,
        Some(run_id.clone()),
        &resumed,
        false,
        Some(&interrupted.planning_id),
        |_| {},
        |_| {},
        |_| {},
    )
    .unwrap_err()
    .1
    .unwrap();
    assert_ne!(failed_again.planning_id, failed.planning_id);
    assert_eq!(
        failed_again.continued_from.as_deref(),
        Some(interrupted.planning_id.as_str())
    );
    assert_eq!(
        resumed.runtime.lock().unwrap().state.phase,
        "planning_failed"
    );
    let result = plan_goal_internal_with_options(
        "original goal".into(),
        config.clone(),
        Some("graph"),
        None,
        Some(run_id.clone()),
        &resumed,
        false,
        Some(&failed_again.planning_id),
        |_| {},
        |_| {},
        |_| {},
    )
    .unwrap();
    assert_eq!(result.run_id, run_id);
    assert_eq!(
        result.planning.as_ref().and_then(|planning| planning.continued_from.as_deref()),
        Some(failed_again.planning_id.as_str())
    );
    assert_eq!(
        result
            .graph
            .nodes
            .iter()
            .map(|node| node.id.as_str())
            .collect::<Vec<_>>(),
        vec!["before", "retry", "after"]
    );
    assert_eq!(result.original_goal, "original goal");
    assert!(!result.approved);
    assert_eq!(result.phase, "awaiting_approval");
    let failed_revision = plan_goal_internal(
        "revision".into(),
        config.clone(),
        Some("graph"),
        None,
        Some(run_id.clone()),
        &resumed,
        |_| {},
        |_| {},
    )
    .unwrap_err()
    .1
    .unwrap();
    assert_eq!(
        resumed.runtime.lock().unwrap().state.graph.nodes.len(),
        3,
        "failed draft never commits"
    );
    let result = plan_goal_internal_with_options(
        "revision".into(),
        config.clone(),
        Some("graph"),
        None,
        Some(run_id.clone()),
        &resumed,
        false,
        Some(&failed_revision.planning_id),
        |_| {},
        |_| {},
        |_| {},
    )
    .unwrap();
    assert_eq!(result.run_id, run_id);
    assert_eq!(
        result
            .graph
            .nodes
            .iter()
            .map(|node| node.id.as_str())
            .collect::<Vec<_>>(),
        vec![
            "before",
            "retry",
            "after",
            "revision-partial",
            "revision-finished"
        ]
    );
    let stale_revision = plan_goal_internal(
        "revision".into(),
        config.clone(),
        Some("graph"),
        None,
        Some(run_id.clone()),
        &resumed,
        |_| {},
        |_| {},
    )
    .unwrap_err()
    .1
    .unwrap();
    {
        let mut runtime = resumed.runtime.lock().unwrap();
        runtime
            .update_unstarted_node_task("before", "retained", "changed by the user")
            .unwrap();
    }
    let count = resumed.runtime.lock().unwrap().state.events.len();
    let stale = plan_goal_internal_with_options(
        "revision".into(),
        config,
        Some("graph"),
        None,
        Some(run_id.clone()),
        &resumed,
        false,
        Some(&stale_revision.planning_id),
        |_| {},
        |_| {},
        |_| {},
    );
    assert!(stale.unwrap_err().0.message.contains("graph changed"));
    assert_eq!(resumed.runtime.lock().unwrap().state.events.len(), count);
    let session_dir = root.join("planner-sessions").join(&run_id);
    let session = fs::read_to_string(session_dir.join(format!("test_{}.jsonl", run_id))).unwrap();
    assert_eq!(session.matches("original goal").count(), 1);
    assert_eq!(session.matches("\"content\":\"revision\"").count(), 2);
    assert!(!session.contains("__pi_n_continue_interrupted__"));
}

#[test]
fn planner_without_graph_tools_completes_cleanly_and_followup_can_build_graph() {
    let temp = tempfile::tempdir().unwrap();
    let repository = crate::fixture::repository(temp.path()).unwrap();
    let script = temp.path().join("planner.mjs");
    fs::write(&script, r#"
import fs from 'node:fs';
import path from 'node:path';
let input = ''; for await (const chunk of process.stdin) input += chunk;
const arg = name => process.argv[process.argv.indexOf(name) + 1];
const directory = arg('--session-dir'), id = arg('--session-id');
const session = path.join(directory, `test_${id}.jsonl`);
const graph = JSON.parse(fs.readFileSync(process.env.PI_N_GRAPH_PATH, 'utf8'));
if (!fs.existsSync(session)) {
  fs.writeFileSync(session, JSON.stringify({type:'session', version:3, piNFormat:1, piNRunId:process.env.PI_N_ACTIVE_RUN_ID, id, cwd:process.cwd()})+'\n'+
    JSON.stringify({type:'message',id:'turn1',parentId:null,message:{role:'user',content:input}})+'\n');
  console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'CI failed because of runner queue.'}]}}));
  process.exit(0);
}
if (!fs.readFileSync(session, 'utf8').includes('Why did CI fail?')) throw Error('missing prior session');
fs.appendFileSync(session, JSON.stringify({type:'message',id:`turn-${Date.now()}`,parentId:'turn1',message:{role:'user',content:input}})+'\n');
if (input.includes('build')) {
  graph.nodes.push({id:'fix-ci',task:'Drop macOS-15 from CI'});
  fs.writeFileSync(process.env.PI_N_GRAPH_PATH, JSON.stringify(graph));
}
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:`handled: ${input}`}]}}));
"#).unwrap();
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": repository, "engine": "pi", "piCommand": "node", "piArgs": [script],
        "model": "mock/model", "autoApprove": false, "maxParallel": 2
    }))
    .unwrap();
    let root = temp.path().join("runtime");
    let srv = service(&root);

    // Turn 1: conversational question without calling edit_graph/read_graph settles cleanly.
    let turn1 = plan_goal_internal(
        "Why did CI fail?".into(),
        config.clone(),
        Some("graph"),
        None,
        None,
        &srv,
        |_| {},
        |_| {},
    )
    .unwrap();
    let run_id = turn1.run_id.clone();
    assert_eq!(turn1.phase, "completed");
    assert!(!turn1.approved);
    assert!(turn1.graph.nodes.is_empty());
    assert_eq!(turn1.original_goal, "Why did CI fail?");
    assert_eq!(
        turn1.planning.as_ref().and_then(|p| p.status.as_deref()),
        Some("success")
    );
    // An empty graph cannot be approved until it has nodes.
    assert!(srv.runtime.lock().unwrap().approve().is_err());

    // Turn 2: conversational follow-up without graph edits stays on the same Run and settles cleanly.
    let turn2 = plan_goal_internal(
        "Skip macOS-15".into(),
        config.clone(),
        Some("graph"),
        None,
        Some(run_id.clone()),
        &srv,
        |_| {},
        |_| {},
    )
    .unwrap();
    assert_eq!(turn2.run_id, run_id);
    assert_eq!(turn2.phase, "completed");
    assert!(!turn2.approved);
    assert!(turn2.graph.nodes.is_empty());
    assert_eq!(turn2.original_goal, "Why did CI fail?");
    assert_eq!(
        turn2.planning.as_ref().and_then(|p| p.goal.as_deref()),
        Some("Skip macOS-15")
    );

    // Turn 3: follow-up that adds nodes transitions the same Run to awaiting_approval.
    let turn3 = plan_goal_internal(
        "Please build the fix".into(),
        config.clone(),
        Some("graph"),
        None,
        Some(run_id.clone()),
        &srv,
        |_| {},
        |_| {},
    )
    .unwrap();
    assert_eq!(turn3.run_id, run_id);
    assert_eq!(turn3.phase, "awaiting_approval");
    assert!(!turn3.approved);
    assert_eq!(turn3.original_goal, "Why did CI fail?");
    assert_eq!(
        turn3
            .graph
            .nodes
            .iter()
            .map(|n| n.id.as_str())
            .collect::<Vec<_>>(),
        vec!["fix-ci"]
    );
    let session = fs::read_to_string(
        root.join("planner-sessions")
            .join(&run_id)
            .join(format!("test_{}.jsonl", run_id)),
    )
    .unwrap();
    assert!(session.contains("Why did CI fail?"));
    assert!(session.contains("Skip macOS-15"));
    assert!(session.contains("Please build the fix"));
}

#[test]
fn followup_after_failed_initial_planner_keeps_same_run_and_commits_initial_graph() {
    let temp = tempfile::tempdir().unwrap();
    let repository = crate::fixture::repository(temp.path()).unwrap();
    let script = temp.path().join("planner.mjs");
    fs::write(&script, r#"
import fs from 'node:fs';
import path from 'node:path';
let input = ''; for await (const chunk of process.stdin) input += chunk;
const arg = name => process.argv[process.argv.indexOf(name) + 1];
const directory = arg('--session-dir'), id = arg('--session-id');
const session = path.join(directory, `test_${id}.jsonl`);
const graph = JSON.parse(fs.readFileSync(process.env.PI_N_GRAPH_PATH, 'utf8'));
if (!fs.existsSync(session)) {
  fs.writeFileSync(session, JSON.stringify({type:'session', version:3, piNFormat:1, piNRunId:process.env.PI_N_ACTIVE_RUN_ID, id, cwd:process.cwd()})+'\n'+
    JSON.stringify({type:'message',id:'turn1',parentId:null,message:{role:'user',content:input}})+'\n');
  console.error('transient provider error');
  process.exit(1);
}
if (!fs.readFileSync(session, 'utf8').includes('Initial goal')) throw Error('missing prior session');
fs.appendFileSync(session, JSON.stringify({type:'message',id:`turn-${Date.now()}`,parentId:'turn1',message:{role:'user',content:input}})+'\n');
if (input.includes('fail again')) {
  console.error('second failure');
  process.exit(1);
}
graph.nodes.push({id:'fix-ci',task:'Drop macOS-15 from CI'});
fs.writeFileSync(process.env.PI_N_GRAPH_PATH, JSON.stringify(graph));
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:`handled: ${input}`}]}}));
"#).unwrap();
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": repository, "engine": "pi", "piCommand": "node", "piArgs": [script],
        "model": "mock/model", "autoApprove": false, "maxParallel": 2
    }))
    .unwrap();
    let root = temp.path().join("runtime");
    let srv = service(&root);

    let (_, summary1) = plan_goal_internal(
        "Initial goal".into(),
        config.clone(),
        Some("graph"),
        None,
        None,
        &srv,
        |_| {},
        |_| {},
    )
    .unwrap_err();
    let summary1 = summary1.unwrap();
    let run_id = summary1.run_id.clone().unwrap();
    assert_eq!(srv.runtime.lock().unwrap().state.phase, "planning_failed");

    let (_, summary2) = plan_goal_internal(
        "fail again".into(),
        config.clone(),
        Some("graph"),
        None,
        Some(run_id.clone()),
        &srv,
        |_| {},
        |_| {},
    )
    .unwrap_err();
    let summary2 = summary2.unwrap();
    assert_eq!(summary2.run_id.as_deref(), Some(run_id.as_str()));
    assert_ne!(summary2.planning_id, summary1.planning_id);
    assert_eq!(summary2.goal.as_deref(), Some("fail again"));
    assert_eq!(srv.runtime.lock().unwrap().state.phase, "planning_failed");
    assert_eq!(
        srv.runtime.lock().unwrap().state.original_goal,
        "Initial goal"
    );

    let snapshot = plan_goal_internal(
        "Please build the fix".into(),
        config,
        Some("graph"),
        None,
        Some(run_id.clone()),
        &srv,
        |_| {},
        |_| {},
    )
    .unwrap();
    assert_eq!(snapshot.run_id, run_id);
    assert_eq!(snapshot.phase, "awaiting_approval");
    assert_eq!(snapshot.original_goal, "Initial goal");
    assert!(snapshot
        .events
        .iter()
        .any(|event| matches!(event.kind, EventKind::Created { .. })));
    assert!(snapshot
        .events
        .iter()
        .any(|event| matches!(event.kind, EventKind::WorkspaceIsolationSelected { .. })));
}
