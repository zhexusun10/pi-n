use super::*;
use std::{
    path::Path,
    time::{Duration, Instant},
};

fn wait(service: &Arc<Service>, predicate: impl Fn(&Snapshot) -> bool) -> Snapshot {
    let deadline = Instant::now() + Duration::from_secs(120);
    loop {
        let state = service.runtime.lock().unwrap().state.clone();
        if predicate(&state) {
            return state;
        }
        assert!(
            Instant::now() < deadline,
            "timed out: {} {:?}",
            state.phase,
            state.mode.compile_view().planning
        );
        thread::sleep(Duration::from_millis(20));
    }
}

pub(super) fn wait_for_driver_exit(service: &Arc<Service>) {
    let deadline = Instant::now() + Duration::from_secs(30);
    while service.driving.load(Ordering::SeqCst) {
        assert!(Instant::now() < deadline, "driver did not settle");
        thread::sleep(Duration::from_millis(20));
    }
}

pub(super) fn setup(enabled: bool, auto: bool) -> (tempfile::TempDir, PathBuf, Arc<Service>) {
    setup_with_isolation(enabled, auto, true)
}

fn setup_with_isolation(
    enabled: bool,
    auto: bool,
    isolate: bool,
) -> (tempfile::TempDir, PathBuf, Arc<Service>) {
    let temp = tempfile::tempdir().unwrap();
    let repo = crate::fixture::repository(temp.path()).unwrap();
    let script = temp.path().join("agent.mjs");
    fs::write(&script, r#"
import fs from 'node:fs';
let task = ''; for await (const chunk of process.stdin) task += chunk;
const emit = event => console.log(JSON.stringify(event));
const say = text => emit({type:'message_end',message:{role:'assistant',content:[{type:'text',text}]}});
if (process.env.PI_N_MODE === 'planner') {
  fs.appendFileSync(new URL('./feedback-enabled.jsonl', import.meta.url), JSON.stringify(process.env.PI_N_FEEDBACK_ENABLED)+'\n');
  const frame = task.startsWith('\0pi-n-v1:') ? JSON.parse(task.slice('\0pi-n-v1:'.length)) : undefined;
  const text = frame?.text ?? task;
  const modelText = frame?.kind === 'plannerTurn' && frame.note ? frame.note + '\n\n' + text : text;
  fs.appendFileSync(new URL('./planner-tasks.jsonl', import.meta.url), JSON.stringify(modelText)+'\n');
  if (text === 'Follow up') { say('Follow-up reply'); process.exit(0); }
  const message = {role:'user',content:[{type:'text',text}]};
  if (frame?.kind === 'plannerReview' || text === 'Abort revision') {
    if (frame?.kind === 'plannerReview') message.piNPlannerContext = {kind:'review'};
    else if (frame?.note) message.piNPlannerContext = {kind:'rework',note:frame.note};
    message.piNTurnId = frame?.turnId ?? process.env.PI_N_FIXTURE_TURN_ID;
    const dir = process.argv[process.argv.indexOf('--session-dir')+1];
    const file = dir + '/original_' + process.env.PI_N_ACTIVE_RUN_ID + '.jsonl';
    if (fs.existsSync(file)) {
      const parentId = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1)).id;
      fs.appendFileSync(file, JSON.stringify({type:'message',id:'review-'+message.piNTurnId,parentId,message})+'\n');
    }
    if (text === 'Abort revision') throw Error('revision failed after delivery');
  }
  if (!fs.existsSync('first.txt')) throw Error('review ran before publication');
  emit({type:'message_start',message});
  emit({type:'message_end',message});
  if (fs.existsSync('second.txt')) {
    if (fs.existsSync('interrupt-review')) throw Error('review interrupted');
    say('Final reply');
    process.exit(0);
  }
  fs.writeFileSync('review.txt', 'fresh source');
  const graph = JSON.parse(fs.readFileSync(process.env.PI_N_GRAPH_PATH));
  if (!graph.nodes.some(node => node.id === 'second')) graph.nodes.push({id:'second',task:'second'});
  if (fs.existsSync('parallel-review')) {
    graph.nodes.push({id:'third',task:'second'}, {id:'fourth',task:'second'}, {id:'fifth',task:'second'});
    if (process.env.PI_N_ISOLATED_WORKSPACES_ENABLED === 'true') {
      for (const node of graph.nodes.slice(1)) node.isolatedWorkspace = true;
    }
  }
  fs.writeFileSync(process.env.PI_N_GRAPH_PATH, JSON.stringify(graph));
  emit({type:'tool_execution_end',toolCallId:'review-add-nodes',toolName:'edit_graph',isError:false});
  if (fs.existsSync('fail-review')) throw Error('review failed deliberately');
  while (!fs.existsSync('release-review')) await new Promise(completed=>setTimeout(completed,20));
  for (const node of graph.nodes.filter(node => node.id !== 'first')) graph.edges.push({from:'first',to:node.id,feedback:false});
  fs.writeFileSync(process.env.PI_N_GRAPH_PATH, JSON.stringify(graph));
  emit({type:'tool_execution_end',toolCallId:'review-add-dependencies',toolName:'edit_graph',isError:false});
  say('A next step');
} else {
  if (task.includes('second')) {
    if (fs.readFileSync('first.txt','utf8') !== 'published' || fs.readFileSync('review.txt','utf8') !== 'fresh source')
      throw Error('continuation did not branch from latest source');
    fs.writeFileSync('second.txt','continued');
  } else {
    if (fs.existsSync('fail-node')) throw Error('node failed deliberately');
    fs.writeFileSync('first.txt','published');
  }
  say('Completed');
}
"#).unwrap();
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": repo, "engine": "pi", "piCommand": "node", "piArgs": [script],
        "model": "mock/review", "thinkingLevel": "off", "maxParallel": 0,
        "isolatedWorkspacesEnabled": isolate, "postTaskReview": enabled, "autoApprove": auto
    }))
    .unwrap();
    let mut runtime = Runtime::open(&temp.path().join("runtime")).unwrap();
    runtime
        .create_with_goal(
            "Original user goal".into(),
            Graph {
                nodes: vec![Node {
                    isolated_workspace: Some(false),
                    id: "first".into(),
                    task: "first".into(),
                }],
                edges: vec![],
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
fn after_review_graph_edits_preserve_results_until_inputs_change() {
    for planner in [false, true] {
        let (_temp, _repo, service) = setup(false, false);
        let mut rt = service.runtime.lock().unwrap();
        let first = rt.jobs().unwrap().remove(0);
        rt.finish(&first.execution, Ok((String::new(), "done".into()))).unwrap();
        let mut next = rt.state.mode.compile_view().graph.clone();
        next.nodes.push(Node { isolated_workspace: None, id: "next".into(), task: "next".into() });
        next.edges.push(Edge { from: "first".into(), to: "next".into(), feedback: false });
        rt.revise_graph(next.clone(), Default::default()).unwrap();
        let review = Some(ReviewDelivery { execution_id: first.execution.id.clone() });
        rt.emit(EventKind::PlannerReviewFinished {
            planning: PlanningSummary { review, ..Default::default() },
            approval_required: true,
        }).unwrap();
        let config = rt.state.mode.compile_view().config.clone().unwrap();
        rt.edit_draft_graph(next.clone(), config.clone()).unwrap();
        assert_eq!(rt.state.nodes["first"].status, "completed");
        next.nodes[0].task = "updated input".into();
        if planner {
            rt.update_draft_graph(next, "followup".into(), Default::default()).unwrap();
        } else {
            rt.edit_draft_graph(next, config).unwrap();
        }
        // The old attempt was superseded, not started on the new directive.
        rt.update_unstarted_node_task("first", "updated input", "adjusted input").unwrap();
        let mut replay = rt.store.load(&rt.state.run_id).unwrap();
        assert!(!replay.approved());
        assert_eq!(replay.nodes["first"].status, "dirty");
        assert!(replay.superseded_execution_ids.contains(&first.execution.id));
        assert_eq!(replay.mode.compile_view().graph.nodes[0].task, "adjusted input");
        let mut preview = replay.mode.compile_view().graph.clone();
        preview.nodes[0].task = "live draft".into();
        replay.mode.compile_mut().preview_graph = Some(preview);
        assert_eq!(snapshot_metadata(&replay).unwrap()["graph"]["nodes"][0]["task"], "live draft");
        rt.approve().unwrap();
        let jobs = rt.jobs().unwrap();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].task, "adjusted input");
        assert!(rt.update_unstarted_node_task("first", "adjusted input", "too late").is_err());
    }
}

#[test]
fn partial_graph_dispatch_drains_the_committed_worker_before_pausing() {
    let (_temp, repo, service) = setup(false, false);
    {
        let mut rt = service.runtime.lock().unwrap();
        let mut next = rt.state.mode.compile_view().graph.clone();
        next.nodes.push(Node { isolated_workspace: None, id: "sibling".into(), task: "sibling".into() });
        rt.revise_graph(next, Default::default()).unwrap();
        rusqlite::Connection::open(rt.root.join("events.sqlite")).unwrap().execute_batch(
            "CREATE TRIGGER fail_second BEFORE INSERT ON events WHEN NEW.kind='started' AND EXISTS(SELECT 1 FROM events WHERE kind='started' AND run_id=NEW.run_id) BEGIN SELECT RAISE(ABORT,'second dispatch failed'); END;"
        ).unwrap();
    }
    drive(service.clone());
    wait_for_driver_exit(&service);
    let rt = service.runtime.lock().unwrap();
    let replay = rt.store.load(&rt.state.run_id).unwrap();
    assert!(replay.paused);
    assert_eq!(replay.executions.len(), 1);
    assert_eq!(replay.executions[0].status, "completed");
    assert_eq!(replay.nodes["sibling"].status, "waiting");
    assert_eq!(fs::read_to_string(repo.join("first.txt")).unwrap(), "published");
}

#[test]
fn planner_review_freezes_run_feedback_setting_when_global_settings_change() {
    for frozen_enabled in [true, false] {
        let (temp, repo, service) = setup(true, true);
        {
            let mut runtime = service.runtime.lock().unwrap();
            runtime.state.mode.compile_mut().config.as_mut().unwrap().feedback_enabled = frozen_enabled;
            let mut saved = runtime.state.mode.compile_view().config.clone().unwrap();
            saved.feedback_enabled = !frozen_enabled;
            runtime.save_default_config(&saved).unwrap();
        }
        fs::write(repo.join("release-review"), "go").unwrap();
        drive(service.clone());
        wait(&service, |state| {
            state.phase == "completed"
                && state.nodes.len() == 2
                && state
                    .events
                    .iter()
                    .filter(|event| matches!(event.kind, EventKind::PlannerReviewFinished { .. }))
                    .count()
                    == 2
        });
        wait_for_driver_exit(&service);
        let bindings: Vec<String> = fs::read_to_string(temp.path().join("feedback-enabled.jsonl"))
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(bindings, vec![frozen_enabled.to_string(); 2]);
    }
}

#[test]
fn shared_review_promotes_new_parallel_nodes_only_when_isolation_is_enabled() {
    for isolate in [true, false] {
        let (_temp, repo, service) = setup_with_isolation(true, true, isolate);
        fs::write(repo.join("parallel-review"), "four new branches").unwrap();
        fs::write(repo.join("release-review"), "go").unwrap();
        drive(service.clone());
        let completed = wait(&service, |state| {
            state.phase == "completed"
                && state.nodes.len() == 5
                && state
                    .events
                    .iter()
                    .filter(|event| matches!(event.kind, EventKind::PlannerReviewFinished { .. }))
                    .count()
                    == 2
        });
        wait_for_driver_exit(&service);
        assert_eq!(completed.executions.len(), 5);
        assert!(crate::path_identity::same_path(
            Path::new(&completed.executions[0].worktree),
            &repo
        ));
        assert!(completed.mode.compile_view().graph.nodes[1..].iter().all(|n| n.isolated_workspace == Some(isolate)));
        for execution in &completed.executions[1..] {
            assert_eq!(
                crate::path_identity::same_path(Path::new(&execution.worktree), &repo),
                !isolate
            );
        }
        assert_eq!(
            completed
                .events
                .iter()
                .filter(|event| matches!(event.kind, EventKind::PublicationCompleted { .. }))
                .count(),
            usize::from(isolate)
        );
        assert_eq!(
            fs::read_to_string(repo.join("second.txt")).unwrap(),
            "continued"
        );
        let runtime = service.runtime.lock().unwrap();
        assert_eq!(runtime.store.load(&completed.run_id).unwrap().mode.compile_view().graph, completed.mode.compile_view().graph);
    }
}

#[test]
fn manual_node_after_publication_reuses_the_run_and_drives_with_fresh_source() {
    let (_temp, repo, service) = setup(false, false);
    drive(service.clone());
    let before = wait(&service, |state| {
        state.phase == "completed" && state.nodes["first"].status == "completed"
    });
    fs::write(repo.join("review.txt"), "fresh source").unwrap();
    let revised = dispatch(
        &service,
        "add_manual_node",
        serde_json::json!({
            "runId": before.run_id, "detail": "metadata",
            "request": { "node": { "id": "second", "task": "second" }, "from": "first",
                "to": null, "feedback": false, "confirmedCompleted": [] }
        }),
    )
    .unwrap();
    assert_eq!(revised["runId"], before.run_id);
    assert_eq!(
        revised["planningId"].as_str(),
        before.mode.compile_view().planning_id.as_deref()
    );
    let completed = wait(&service, |state| {
        state.phase == "completed"
            && state
                .nodes
                .get("second")
                .is_some_and(|node| node.status == "completed")
    });
    assert_eq!(
        fs::read_to_string(repo.join("second.txt")).unwrap(),
        "continued"
    );
    assert_eq!(
        completed
            .executions
            .iter()
            .filter(|execution| execution.node == "first")
            .count(),
        1
    );
    assert_eq!(
        completed
            .executions
            .iter()
            .filter(|execution| execution.node == "second")
            .count(),
        1
    );
    let replay = service
        .runtime
        .lock()
        .unwrap()
        .store
        .load(&completed.run_id)
        .unwrap();
    assert_eq!(replay.nodes["second"].status, "completed");
    assert_eq!(replay.mode.compile_view().planning_id, before.mode.compile_view().planning_id);
    wait_for_driver_exit(&service);
}

#[test]
fn manual_node_to_completed_target_reruns_that_target_after_confirmation() {
    let (_temp, _repo, service) = setup(false, false);
    drive(service.clone());
    let before = wait(&service, |state| {
        state.phase == "completed" && state.nodes["first"].status == "completed"
    });
    let result = &before.nodes["first"];
    let cursor = before.event_cursor();
    let mut body = serde_json::json!({
        "runId": before.run_id, "eventCursor": cursor,
        "request": { "node": { "id": "prerequisite", "task": "prerequisite" },
            "from": null, "to": "first", "feedback": false, "confirmedCompleted": [] }
    });
    let preview = dispatch(&service, "preview_manual_node", body.clone()).unwrap();
    assert_eq!(preview["runId"], before.run_id);
    assert_eq!(preview["eventCursor"], cursor);
    assert_eq!(preview["invalidFeedback"], false);
    assert_eq!(preview["completed"], serde_json::json!([{
        "id": "first", "revision": result.revision, "head": result.head,
        "executionId": before.executions.iter().rev().find(|e| e.node == "first").unwrap().id,
    }]));
    body["eventCursor"] = serde_json::json!(cursor - 1);
    assert!(dispatch(&service, "preview_manual_node", body.clone()).is_err());
    assert_eq!(service.runtime.lock().unwrap().state.event_cursor(), cursor);
    body.as_object_mut().unwrap().remove("eventCursor");
    body["request"]["confirmedCompleted"] = preview["completed"].clone();
    let revised = dispatch(&service, "add_manual_node", body).unwrap();
    assert_eq!(revised["nodes"]["first"]["status"], "dirty");
    let completed = wait(&service, |state| {
        state.phase == "completed"
            && state
                .nodes
                .get("prerequisite")
                .is_some_and(|node| node.status == "completed")
    });
    assert_eq!(
        completed
            .executions
            .iter()
            .filter(|execution| execution.node == "first")
            .count(),
        2
    );
    assert_eq!(
        completed
            .executions
            .iter()
            .filter(|execution| execution.node == "prerequisite")
            .count(),
        1
    );
    assert_eq!(completed.nodes["first"].status, "completed");
    wait_for_driver_exit(&service);
}

fn planner_tasks(temp: &tempfile::TempDir) -> Vec<String> {
    fs::read_to_string(temp.path().join("planner-tasks.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

fn continuation(auto: bool, followup_first: bool) {
    let (temp, repo, service) = setup(true, auto);
    if followup_first {
        // Hold the driver while an ordinary follow-up consumes the shared marker.
        service.driving.store(true, Ordering::SeqCst);
        let (run_id, config) = {
            let runtime = service.runtime.lock().unwrap();
            (
                runtime.state.run_id.clone(),
                runtime.state.effective_config().unwrap(),
            )
        };
        fixture_graph("Follow up".into(), config)
            .revision(Some(run_id.clone()))
            .run(&service)
            .unwrap();
        let mut runtime = service.runtime.lock().unwrap();
        let mut reopened = runtime.open_run(&run_id).unwrap();
        reopened.recover_on_startup().unwrap();
        assert!(!planner_rework_note_pending(&reopened.state, Some(&run_id)));
        reopened.pause(false).unwrap();
        *runtime = reopened;
        service.driving.store(false, Ordering::SeqCst);
    }
    drive(service.clone());
    let live = wait(&service, |s| {
        s.mode.compile_view().review_graph.as_ref().is_some_and(|g| g.nodes.len() == 2)
    });
    assert_eq!(
        live.mode.compile_view().graph.nodes.len(),
        1,
        "candidate must not execute during the Planner turn"
    );
    assert_eq!(live.executions.len(), 1);
    let projected = snapshot_metadata(&live).unwrap();
    assert_eq!(projected["graph"]["nodes"].as_array().unwrap().len(), 2);
    assert_eq!(live.original_goal, "Original user goal");
    assert_eq!(
        fs::read_to_string(repo.join("first.txt")).unwrap(),
        "published"
    );
    let completion = live
        .events
        .iter()
        .position(|e| matches!(e.kind, EventKind::SharedWorkspaceReviewRequested { .. }))
        .unwrap();
    let review = live
        .events
        .iter()
        .position(|e| matches!(e.kind, EventKind::PlannerReviewStarted { .. }))
        .unwrap();
    assert!(review > completion);
    fs::write(repo.join("release-review"), "go").unwrap();
    if !auto {
        let pending = wait(&service, |s| s.phase == "awaiting_approval");
        assert!(!pending.approved());
        assert_eq!(pending.nodes["first"].status, "completed");
        assert_eq!(pending.executions.len(), 1);
        assert_eq!(snapshot_metadata(&pending).unwrap()["turnOutcome"]["status"], "awaiting_approval");
        let replay = service
            .runtime
            .lock()
            .unwrap()
            .store
            .load(&pending.run_id)
            .unwrap();
        assert_eq!(replay.phase, "awaiting_approval");
        assert_eq!(replay.mode.compile_view().graph, pending.mode.compile_view().graph);
        service.runtime.lock().unwrap().approve().unwrap();
        drive(service.clone());
    }
    let completed = wait(&service, |s| {
        s.phase == "completed"
            && s.nodes.len() == 2
            && s.mode.compile_view().planning
                .as_ref()
                .is_some_and(|p| p.status.as_deref() == Some("success"))
            && s.events
                .iter()
                .filter(|e| matches!(e.kind, EventKind::PlannerReviewFinished { .. }))
                .count()
                == 2
    });
    assert_eq!(completed.executions.len(), 2);
    let projected = snapshot_metadata(&completed).unwrap();
    assert_eq!(projected["turnOutcome"]["status"], "completed");
    assert!(projected["planning"].get("acceptance").is_none());
    let mut changed = completed.clone();
    let mut execution = changed.executions.last().unwrap().clone();
    execution.id = "later".into();
    changed.events.push(Event {
        sequence: changed.event_cursor() + 1,
        timestamp: 10,
        kind: EventKind::Started { execution, message_sequences: None, fresh_restart: false },
    });
    assert!(!changed.planner_projection().allows_commit(changed.mode.compile_view().planning.as_ref().unwrap()));
    assert_eq!(changed.mode.compile_view().planning, completed.mode.compile_view().planning);
    assert_eq!(
        fs::read_to_string(repo.join("second.txt")).unwrap(),
        "continued"
    );
    assert_eq!(
        completed
            .events
            .iter()
            .filter(|e| matches!(e.kind, EventKind::SharedWorkspaceReviewRequested { .. }))
            .count(),
        2
    );
    let tasks = planner_tasks(&temp);
    assert_eq!(tasks.len(), if followup_first { 3 } else { 2 });
    assert!(tasks[0].contains(PLANNER_REWORK_NOTE));
    assert!(tasks[1..]
        .iter()
        .all(|task| !task.contains(PLANNER_REWORK_NOTE)));
    let reviews: Vec<_> = tasks
        .iter()
        .filter(|task| task.starts_with(POST_TASK_REVIEW_PROMPT))
        .collect();
    assert_eq!(reviews.len(), 2);
    assert_eq!(reviews[1], POST_TASK_REVIEW_PROMPT);
    if followup_first {
        assert_eq!(reviews[0], POST_TASK_REVIEW_PROMPT);
    }
    let runtime = service.runtime.lock().unwrap();
    let replay = runtime.store.load(&completed.run_id).unwrap();
    assert_eq!(replay.mode.compile_view().planning, completed.mode.compile_view().planning);
    assert_eq!(
        replay
            .events
            .iter()
            .filter(|e| matches!(e.kind, EventKind::PlannerReworkNoteInjected))
            .count(),
        1
    );
    assert!(!planner_rework_note_pending(
        &replay,
        Some(&completed.run_id)
    ));
    for event in &completed.events {
        if let EventKind::PlannerReviewStarted { planning } = &event.kind {
            let output = fs::read_to_string(
                runtime
                    .root
                    .join("planning")
                    .join(&planning.planning_id)
                    .join("planner.jsonl"),
            )
            .unwrap();
            assert!(!output.contains(POST_TASK_REVIEW_PROMPT));
            assert!(!output.contains(PLANNER_REWORK_NOTE));
        }
    }
}

#[test]
fn post_task_review_auto_continuation_uses_published_source() {
    continuation(true, false);
}

#[test]
fn post_task_review_manual_approval_preserves_completed_nodes() {
    continuation(false, false);
}

#[test]
fn post_task_review_notifies_for_the_gate_committed_after_an_approval_change() {
    let (_temp, repo, service) = setup(true, true);
    drive(service.clone());
    let live = wait(&service, |s| s.mode.compile_view().review_graph.as_ref().is_some_and(|g| g.nodes.len() == 2));
    let mut config = live.mode.compile_view().config.clone().unwrap();
    config.auto_approve = false;
    save_config_projection(config, Some(live.run_id.clone()), &service, true).unwrap();
    fs::write(repo.join("release-review"), "go").unwrap();
    wait_for_driver_exit(&service);

    let runtime = service.runtime.lock().unwrap();
    let replay = runtime.store.load(&live.run_id).unwrap();
    for state in [&runtime.state, &replay] {
        assert!(state.mode.compile_view().config.as_ref().unwrap().auto_approve);
        assert!(!state.approved());
        assert_eq!(state.executions.len(), 1);
        let view = snapshot_metadata(state).unwrap();
        let outcome = &view["turnOutcome"];
        assert_eq!(outcome["status"], "awaiting_approval");
        assert_eq!(outcome["notification"]["sequence"], view["approvalSequence"]);
        assert_eq!(outcome["notification"]["source"]["planningId"], live.mode.compile_view().planning_id.as_deref().unwrap());
    }
}

#[test]
fn post_task_review_omits_rework_note_after_followup_and_reload() {
    continuation(true, true);
}

#[test]
fn planner_revision_tool_start_receives_live_runtime_context() {
    for background in [false, true] {
        let (temp, _repo, service) = setup(background, false);
        let script = temp.path().join("agent.mjs");
        fs::write(&script, r#"
import fs from 'node:fs';
let task = ''; for await (const chunk of process.stdin) task += chunk;
if (process.env.PI_N_MODE !== 'planner') {
  fs.writeFileSync('first.txt', 'published');
  console.log(JSON.stringify({type:'message_end', message:{role:'assistant',content:[{type:'text',text:'Completed'}]}}));
  process.exit(0);
}
const id = 'call/一';
console.log(JSON.stringify({type:'tool_execution_start', toolName:'edit_graph', toolCallId:id, args:{edges:[]}}));
const path = `${process.env.PI_N_GRAPH_PATH}.impact-3fb43c6ba852b42a.json`;
const until = Date.now() + 3000;
while (!fs.existsSync(path) && Date.now() < until) await new Promise(done => setTimeout(done, 10));
const context = JSON.parse(fs.readFileSync(path, 'utf8'));
fs.writeFileSync(new URL('./impact-observed.json', import.meta.url), JSON.stringify({path, context}));
console.log(JSON.stringify({type:'tool_execution_end', toolName:'edit_graph', toolCallId:id, isError:false}));
console.log(JSON.stringify({type:'message_end', message:{role:'assistant',content:[{type:'text',text:'Done'}]}}));
"#).unwrap();
        drive(service.clone());
        let completed = wait(&service, |state| {
            state.phase == "completed"
                && (!background
                    || state
                        .events
                        .iter()
                        .any(|event| matches!(event.kind, EventKind::PlannerReviewFinished { .. })))
        });
        wait_for_driver_exit(&service);
        if !background {
            let config = service
                .runtime
                .lock()
                .unwrap()
                .state
                .mode.compile_view().config
                .clone()
                .unwrap();
            let revised = fixture_graph("Check".into(), config)
                .revision(Some(completed.run_id.clone()))
                .run(&service)
                .unwrap();
            assert_eq!(revised.nodes["first"].status, "completed");
        }
        let observed: serde_json::Value =
            serde_json::from_slice(&fs::read(temp.path().join("impact-observed.json")).unwrap())
                .unwrap();
        assert_eq!(observed["context"]["toolCallId"], "call/一");
        assert_eq!(observed["context"]["revisionContext"]["approved"], true);
        assert_eq!(
            observed["context"]["revisionContext"]["completedNodes"],
            serde_json::json!(["first"])
        );
        assert_eq!(
            observed["context"]["revisionContext"]["graph"]["nodes"][0]["id"],
            "first"
        );
        assert!(
            !Path::new(observed["path"].as_str().unwrap()).exists(),
            "per-call context must be cleaned up"
        );
    }
}

#[test]
fn post_task_review_waits_for_the_planner_and_respects_a_newer_pause() {
    let (temp, repo, service) = setup(true, false);
    let (run, target) = {
        let mut runtime = service.runtime.lock().unwrap();
        let job = runtime.jobs().unwrap().remove(0);
        fs::write(repo.join("first.txt"), "published").unwrap();
        runtime.finish(&job.execution, Ok((String::new(), "done".into()))).unwrap();
        assert!(runtime.jobs().unwrap().is_empty());
        let (target, _) = runtime.pending_review().unwrap();
        (runtime.state.run_id.clone(), target)
    };

    // A foreground revision can take the slot after the driver's idle check.
    let foreground = Lifecycle::acquire_revision(&service, &run).unwrap();
    assert!(planning_turn::review_after_delivery(&service, &run).unwrap());
    assert!(service.runtime.lock().unwrap().pending_review().is_some());
    drop(foreground);

    // Hold preflight at the source lock. The Planner slot should be ours
    // without having committed a claim, so Pause can still win the race.
    let source = source_lock(&repo).unwrap();
    let guard = source.lock().unwrap();
    drive(service.clone());
    wait(&service, |_| service.planning.load(Ordering::SeqCst));
    {
        let mut runtime = service.runtime.lock().unwrap();
        assert!(target.is_current(&runtime.state));
        runtime.pause(true).unwrap();
    }
    drop(guard);
    wait_for_driver_exit(&service);
    let mut runtime = service.runtime.lock().unwrap();
    assert!(!service.planning.load(Ordering::SeqCst));
    assert!(!temp.path().join("planner-tasks.jsonl").exists());
    assert_eq!(runtime.state.phase, "paused");
    assert!(!runtime.state.events.iter().any(|event| matches!(event.kind,
        EventKind::SharedWorkspaceReviewRequested { .. } | EventKind::PlannerReviewStarted { .. }
        | EventKind::DispatchPaused { .. }
    )));
    runtime.pause(false).unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    assert!(
        !target.is_current(&runtime.state),
        "resuming must replace the old reservation"
    );
    assert!(runtime.pending_review().is_some());
}

#[test]
fn post_task_review_gap_after_restart_is_not_a_run_recovery() {
    let (temp, repo, service) = setup(true, true);
    let (run, finished, before) = {
        let mut runtime = service.runtime.lock().unwrap();
        let job = runtime.jobs().unwrap().remove(0);
        fs::write(repo.join("first.txt"), "published").unwrap();
        fs::write(repo.join("second.txt"), "continued").unwrap();
        runtime.finish(&job.execution, Ok((String::new(), "done".into()))).unwrap();
        assert!(runtime.jobs().unwrap().is_empty());
        assert_eq!(runtime.state.phase, "completed");
        (runtime.state.run_id.clone(), job.execution.id, runtime.state.event_cursor())
    };
    let mut runtime = service.runtime.lock().unwrap();
    *runtime = runtime.open_run(&run).unwrap();
    assert_eq!(
        runtime.state.event_cursor(),
        before,
        "opening must be read-only"
    );
    runtime.recover_on_startup().unwrap();
    assert_eq!(runtime.state.event_cursor(), before, "no pending restart work");
    let browser = snapshot_metadata(&runtime.state).unwrap();
    assert_eq!(browser["turnOutcome"]["status"], "completed");
    assert!(!runtime.state.can_resume());
    assert_eq!(browser["canResume"], false);
    drop(runtime);
    assert!(dispatch(&service, "control", serde_json::json!({
        "runId":run, "action":"resume", "recoverySequence":before,
    })).is_err());
    let replay = service.runtime.lock().unwrap().store.load(&run).unwrap();
    assert_eq!(replay.event_cursor(), before);
    assert_eq!(replay.executions[0].id, finished);
    assert!(!temp.path().join("planner-tasks.jsonl").exists());
}

#[test]
fn post_task_review_interruption_keeps_the_delivery_and_never_auto_retries() {
    let (temp, repo, service) = setup(true, true);
    let mut runtime = service.runtime.lock().unwrap();
    let job = runtime.jobs().unwrap().remove(0);
    fs::write(repo.join("first.txt"), "published").unwrap();
    runtime.finish(&job.execution, Ok((String::new(), "done".into()))).unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    let run = runtime.state.run_id.clone();
    let (target, _) = runtime.pending_review().unwrap();
    let planning = PlanningSummary {
        planning_id: Uuid::new_v4().to_string(),
        run_id: Some(run.clone()),
        status: Some("running".into()),
        review: Some(ReviewDelivery { execution_id: target.execution.clone() }),
        ..Default::default()
    };
    assert!(runtime.start_review(planning, Some(&target)).unwrap());
    let live = snapshot_metadata(&runtime.state).unwrap();
    assert_eq!(live["turnOutcome"]["status"], "completed");
    let before = runtime.state.event_cursor();
    *runtime = runtime.open_run(&run).unwrap();
    assert_eq!(runtime.state.event_cursor(), before);
    assert_eq!(runtime.store.load(&run).unwrap().event_cursor(), before);
    assert_eq!(runtime.state.mode.compile_view().planning.as_ref().unwrap().status.as_deref(), Some("running"));
    runtime.recover_on_startup().unwrap();
    assert!(runtime.pending_review().is_none());
    let stored = runtime.store.load(&run).unwrap();
    let browser = snapshot_metadata(&stored).unwrap();
    assert_eq!(browser["planning"]["status"], "failed");
    assert_eq!(browser["turnOutcome"], live["turnOutcome"]);
    assert!(!temp.path().join("planner-tasks.jsonl").exists());
}

#[test]
fn post_task_review_failed_admission_never_pauses_or_retries_the_delivery() {
    let (temp, repo, service) = setup(true, false);
    fs::write(repo.join("release-review"), "go").unwrap();
    let (root, run) = {
        let runtime = service.runtime.lock().unwrap();
        (runtime.root.clone(), runtime.state.run_id.clone())
    };
    let db = rusqlite::Connection::open(root.join("events.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_review BEFORE INSERT ON events WHEN NEW.kind='planner_review_started'
         BEGIN SELECT RAISE(ABORT, 'review storage unavailable'); END;",
    ).unwrap();
    drive(service.clone());
    wait_for_driver_exit(&service);
    let delivered = service.runtime.lock().unwrap().store.load(&run).unwrap();
    assert!(!delivered.events.iter().any(|event| matches!(event.kind,
        EventKind::PlannerReviewStarted { .. } | EventKind::DispatchPaused { .. }
    )));
    assert_eq!(delivered.phase, "completed");
    assert_eq!(snapshot_metadata(&delivered).unwrap()["turnOutcome"]["status"], "completed");
    assert_eq!(fs::read_to_string(repo.join("first.txt")).unwrap(), "published");
    db.execute_batch("DROP TRIGGER reject_review").unwrap();
    recover_plannings(&service).unwrap();
    drive(service.clone());
    wait_for_driver_exit(&service);
    let replay = service.runtime.lock().unwrap().store.load(&run).unwrap();
    assert_eq!(replay.executions.len(), 1);
    assert_eq!(replay.executions[0].id, delivered.executions[0].id);
    assert!(!temp.path().join("planner-tasks.jsonl").exists());
}

#[test]
fn post_task_review_disabled_does_not_call_planner() {
    let (_temp, _repo, service) = setup(false, false);
    drive(service.clone());
    let completed = wait(&service, |s| s.phase == "completed");
    assert!(!completed
        .events
        .iter()
        .any(|e| matches!(e.kind, EventKind::PlannerReviewStarted { .. })));
}

#[test]
fn aborted_follow_up_revision_is_recorded_in_the_run_conversation() {
    let (temp, repo, service) = setup(false, false);
    drive(service.clone());
    let completed = wait(&service, |s| s.phase == "completed");
    let run_id = completed.run_id.clone();
    let (phase, graph_nodes) = (completed.phase.clone(), completed.mode.compile_view().graph.nodes.len());
    fs::write(repo.join("fail-review"), "fail").unwrap();
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": repo, "engine": "pi", "piCommand": "node", "piArgs": [temp.path().join("agent.mjs")],
        "model": "mock/review", "thinkingLevel": "off", "maxParallel": 2,
        "postTaskReview": false, "autoApprove": true
    })).unwrap();
    let outcome = fixture_graph("continue".into(), config)
        .revision(Some(run_id.clone()))
        .run(&service);
    assert!(outcome.is_err(), "the follow-up revision must fail");
    let state = service.runtime.lock().unwrap().state.clone();
    assert_eq!(
        state.phase, phase,
        "an aborted revision keeps the Run phase"
    );
    assert_eq!(
        state.mode.compile_view().graph.nodes.len(),
        graph_nodes,
        "an aborted revision keeps the compiled graph"
    );
    let aborted = state
        .events
        .iter()
        .find(|event| matches!(event.kind, EventKind::PlannerTurnAborted { .. }))
        .unwrap_or_else(|| panic!("aborted turn must be recorded"));
    let EventKind::PlannerTurnAborted { planning } = &aborted.kind else {
        unreachable!()
    };
    assert_eq!(planning.status.as_deref(), Some("failed"));
    // The durable output stays replayable and the replay keeps the turn.
    let page = get_planning_output(
        planning.planning_id.clone(),
        "planner".into(),
        0,
        true,
        None,
        None,
        &service,
    )
    .unwrap();
    assert!(page["content"].as_str().unwrap().contains("continue"));
    let replay = history(run_id, &service).unwrap();
    assert_eq!(
        replay
            .events
            .iter()
            .filter(|event| matches!(event.kind, EventKind::PlannerTurnAborted { .. }))
            .count(),
        1
    );
}

#[test]
fn post_task_review_can_finish_with_a_plain_reply_and_the_normal_planner_prompt() {
    let (temp, repo, service) = setup(true, true);
    fs::write(repo.join("second.txt"), "continued").unwrap();
    drive(service.clone());
    wait_for_driver_exit(&service);
    let runtime = service.runtime.lock().unwrap();
    let stored = runtime.store.load(&runtime.state.run_id).unwrap();
    assert_eq!(stored.mode.compile_view().planning.as_ref().unwrap().status.as_deref(), Some("success"));
    assert_eq!(stored.executions.len(), 1);
    assert_eq!(planner_tasks(&temp).len(), 1);
    let prompt = runtime.root.join("planner-sessions").join(&stored.run_id).join("system-prompt.md");
    let expected = planner_system_prompt(&bundled_planner_prompt(true), true).unwrap();
    assert_eq!(fs::read_to_string(prompt).unwrap(), expected);
    drop(runtime);

    let planning = &snapshot_metadata(&stored).unwrap()["planning"];
    let detail = dispatch(&service, "get_planning", serde_json::json!({
        "planningId": planning["planningId"]
    })).unwrap();
    assert_eq!(&detail, planning);
    let list = dispatch(&service, "list_plannings", serde_json::json!({})).unwrap();
    assert_eq!(&list[0], planning);
}

#[test]
fn post_task_review_failure_preserves_published_graph_and_source_writes() {
    let (temp, repo, service) = setup(true, true);
    fs::write(repo.join("fail-review"), "fail").unwrap();
    drive(service.clone());
    let completed = wait(&service, |s| {
        s.phase == "completed"
            && s.mode.compile_view().planning
                .as_ref()
                .is_some_and(|p| p.status.as_deref() == Some("failed"))
    });
    assert_eq!(completed.mode.compile_view().graph.nodes.len(), 1);
    assert_eq!(completed.nodes["first"].status, "completed");
    assert!(completed.mode.compile_view().review_graph.is_none());
    assert_eq!(
        fs::read_to_string(repo.join("review.txt")).unwrap(),
        "fresh source"
    );
    assert!(!completed
        .events
        .iter()
        .any(|e| matches!(e.kind, EventKind::SourceSnapshotted { .. })));
    assert_eq!(completed.mode.compile_view().isolated_workspaces, Some(false));
    assert!(planner_tasks(&temp)[0].contains(PLANNER_REWORK_NOTE));
    wait(&service, |_| !service.driving.load(Ordering::SeqCst));
    let reopened = service
        .runtime
        .lock()
        .unwrap()
        .open_run(&completed.run_id)
        .unwrap();
    assert_eq!(
        reopened
            .state
            .events
            .iter()
            .filter(|e| matches!(e.kind, EventKind::PlannerReworkNoteInjected))
            .count(),
        1
    );
    assert!(!planner_rework_note_pending(
        &reopened.state,
        Some(&completed.run_id)
    ));
}

fn seed_committed_planner_session(repo: &Path, service: &Service) -> (String, Config) {
    let mut runtime = service.runtime.lock().unwrap();
    let run = runtime.state.run_id.clone();
    let id = Uuid::new_v4();
    let graph = runtime.state.mode.compile_view().graph.clone();
    runtime.revise_graph(graph, PlanningSummary {
        planning_id: id.to_string(), status: Some("success".into()), plan_type: Some("graph".into()),
        dispatch: Some(crate::model::PlannerDispatch {
            turn_id: id, session_bytes: 0, channel: crate::model::PlannerChannel::User,
        }),
        ..Default::default()
    }).unwrap();
    let dir = runtime.root.join("planner-sessions").join(&run);
    fs::create_dir_all(&dir).unwrap();
    let header = serde_json::json!({
        "type": "session", "version": 3, "piNFormat": 1, "piNRunId": run,
        "id": run, "cwd": crate::session_branch::session_cwd(repo).unwrap()
    });
    let user = serde_json::json!({"type":"message", "id":"original", "parentId":null,
        "message":{"role":"user", "content":"Original user goal","piNTurnId":id}});
    fs::write(dir.join(format!("original_{run}.jsonl")), format!("{header}\n{user}\n")).unwrap();
    (run, runtime.state.effective_config().unwrap())
}

#[test]
fn post_task_review_survives_a_delivered_but_aborted_revision() {
    let (temp, repo, service) = setup(true, true);
    let (run, config) = seed_committed_planner_session(&repo, &service);
    fs::write(repo.join("second.txt"), "continued").unwrap();
    let failed = fixture_graph("Abort revision".into(), config)
        .revision(Some(run.clone()))
        .run(&service).unwrap_err().1.unwrap();
    let revision = failed.dispatch.unwrap();
    drive(service.clone());
    wait_for_driver_exit(&service);
    let runtime = service.runtime.lock().unwrap();
    let replay = runtime.store.load(&run).unwrap();
    assert_eq!(replay.phase, "completed");
    let review = replay.mode.compile_view().planning.as_ref().unwrap();
    assert_eq!(review.status.as_deref(), Some("success"), "{:?}", review.error);
    assert!(review.review.is_some());
    assert_eq!(planner_tasks(&temp).len(), 2);
    let file = runtime.root.join("planner-sessions").join(&run).join(format!("original_{run}.jsonl"));
    let session = fs::read_to_string(file).unwrap();
    let receipts: Vec<_> = session.lines().skip(1).map(|line| {
        let row: serde_json::Value = serde_json::from_str(line).unwrap();
        row["message"]["piNTurnId"].as_str().unwrap().to_owned()
    }).collect();
    assert_eq!(&receipts[1..], &[revision.turn_id.to_string(), review.dispatch.unwrap().turn_id.to_string()]);
}

#[test]
fn post_task_review_command_failure_after_binding_retries_as_a_fresh_review() {
    let (temp, repo, service) = setup(true, false);
    let (run, config) = seed_committed_planner_session(&repo, &service);
    let dir = service.runtime.lock().unwrap().root.join("planner-sessions").join(&run);
    // Fail command construction after the cursor and draft have been saved,
    // but before the engine can enqueue anything to Pi.
    let blocked = dir.join("system-prompt.md");
    fs::create_dir(&blocked).unwrap();
    drive(service.clone());
    wait_for_driver_exit(&service);
    let failed = {
        let runtime = service.runtime.lock().unwrap();
        let replay = runtime.store.load(&run).unwrap();
        replay.mode.compile_view().planning.clone().unwrap()
    };
    assert!(failed.error.as_deref().unwrap().contains("system-prompt.md"));
    assert!(failed.dispatch.is_some());
    assert!(dir.join(format!("graph-{}.json", failed.planning_id)).is_file());
    assert!(!temp.path().join("planner-tasks.jsonl").exists());
    assert!(failed.review_unstarted);

    fs::remove_dir(blocked).unwrap();
    fs::write(repo.join("second.txt"), "continued").unwrap();
    let reviewed = fixture_graph(String::new(), config)
        .revision(Some(run))
        .continuation(Some(&failed.planning_id))
        .run(&service)
        .unwrap();
    wait_for_driver_exit(&service);
    let review = reviewed.mode.compile_view().planning.as_ref().unwrap();
    assert_eq!(review.status.as_deref(), Some("success"), "{:?}", review.error);
    assert_eq!(review.review, failed.review);
    assert_ne!(review.dispatch.unwrap().turn_id, failed.dispatch.unwrap().turn_id);
    assert_eq!(reviewed.executions.len(), 1);
    assert_eq!(planner_tasks(&temp), vec![POST_TASK_REVIEW_PROMPT.to_string()]);
}

#[cfg(unix)]
#[test]
fn post_task_review_and_continue_rebind_only_the_session_header() {
    let (temp, repo, service) = setup(true, false);
    let (run, config) = seed_committed_planner_session(&repo, &service);
    let dir = service.runtime.lock().unwrap().root.join("planner-sessions").join(&run);
    let file = dir.join(format!("original_{run}.jsonl"));
    let cwd = crate::session_branch::session_cwd(&repo).unwrap();
    let alias = temp.path().join("source-alias");
    std::os::unix::fs::symlink(&cwd, &alias).unwrap();
    let record_alias = || {
        let history = fs::read_to_string(&file).unwrap();
        let (header, body) = history.split_once('\n').unwrap();
        let mut header: serde_json::Value = serde_json::from_str(header).unwrap();
        header["cwd"] = serde_json::json!(alias);
        fs::write(&file, format!("{header}\n{body}")).unwrap();
        body.to_owned()
    };
    let read_body = || {
        let history = fs::read_to_string(&file).unwrap();
        let (header, body) = history.split_once('\n').unwrap();
        let header: serde_json::Value = serde_json::from_str(header).unwrap();
        assert_eq!(header["cwd"], serde_json::json!(cwd));
        body.to_owned()
    };

    let original = record_alias();
    fs::write(repo.join("fail-review"), "fail after delivery").unwrap();
    drive(service.clone());
    wait_for_driver_exit(&service);
    let delivered = read_body();
    assert!(delivered.starts_with(&original) && delivered.len() > original.len());
    let failed = service.runtime.lock().unwrap().state.mode.compile_view().planning.clone().unwrap();
    assert_eq!(failed.dispatch.unwrap().session_bytes, original.len() as u64);

    // Continue sends no new prompt but still discovers the session by cwd.
    assert_eq!(record_alias(), delivered);
    fs::write(repo.join("second.txt"), "continued").unwrap();
    fixture_graph(failed.goal.unwrap(), config)
        .revision(Some(run))
        .continuation(Some(&failed.planning_id))
        .run(&service).unwrap();
    wait_for_driver_exit(&service);
    assert_eq!(read_body(), delivered);
}

#[test]
fn post_task_review_approval_survives_repeated_continuation() {
    let (_temp, repo, service) = setup(true, false);
    let (run, config) = seed_committed_planner_session(&repo, &service);
    fs::write(repo.join("fail-review"), "fail").unwrap();
    drive(service.clone());
    wait_for_driver_exit(&service);
    let retry = || {
        let failed = service
            .runtime
            .lock()
            .unwrap()
            .state
            .mode.compile_view().planning
            .clone()
            .unwrap();
        assert_eq!(failed.status.as_deref(), Some("failed"));
        fixture_graph(failed.goal.unwrap(), config.clone())
            .revision(Some(run.clone()))
            .continuation(Some(&failed.planning_id))
            .run(&service)
    };
    // Losing a real draft after dispatch is not proof of a failed launch.
    let (path, attempts) = {
        let runtime = service.runtime.lock().unwrap();
        let failed = runtime.state.mode.compile_view().planning.as_ref().unwrap();
        assert!(!failed.review_unstarted);
        let path = runtime.root.join("planner-sessions").join(&run)
            .join(format!("graph-{}.json", failed.planning_id));
        (path, runtime.state.event_cursor())
    };
    // A missing review receipt cannot authorize resending the prompt,
    // even when the original user turn is intact.
    let session = path.with_file_name(format!("original_{run}.jsonl"));
    let history = fs::read_to_string(&session).unwrap();
    let (before_review, _) = history.trim_end().rsplit_once('\n').unwrap();
    fs::write(&session, format!("{before_review}\n")).unwrap();
    let error = retry().unwrap_err();
    assert!(error.1.is_none() && error.0.message.contains("Cannot verify the Planner review input"));
    assert_eq!(service.runtime.lock().unwrap().state.event_cursor(), attempts);
    fs::write(session, history).unwrap();

    let draft = fs::read(&path).unwrap();
    fs::remove_file(&path).unwrap();
    let error = retry().unwrap_err();
    assert!(error.1.is_none() && error.0.message.contains("retained Planner draft"));
    assert_eq!(service.runtime.lock().unwrap().state.event_cursor(), attempts);
    fs::write(path, draft).unwrap();
    let failed_id = retry().unwrap_err().1.unwrap().planning_id;
    // A retained draft is copied before PlannerReviewStarted. Recovery must
    // not turn a rejected start into an ordinary, already-approved revision.
    let root = service.runtime.lock().unwrap().root.clone();
    let db = rusqlite::Connection::open(root.join("events.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER fail_start BEFORE INSERT ON events WHEN NEW.kind='planner_review_started'
         BEGIN SELECT RAISE(ABORT, 'cannot start review'); END;"
    ).unwrap();
    assert!(retry().unwrap_err().1.is_none());
    db.execute_batch("DROP TRIGGER fail_start").unwrap();
    recover_plannings(&service).unwrap();
    assert_eq!(service.runtime.lock().unwrap().state.mode.compile_view().planning_id.as_ref(), Some(&failed_id));
    fs::remove_file(repo.join("fail-review")).unwrap();
    fs::write(repo.join("release-review"), "go").unwrap();
    let result = retry().unwrap();
    wait_for_driver_exit(&service);
    assert_eq!(result.phase, "awaiting_approval");
    let runtime = service.runtime.lock().unwrap();
    let replay = runtime.store.load(&run).unwrap();
    assert!(!replay.approved());
    assert_eq!(replay.nodes["first"].status, "completed");
    assert_eq!(replay.nodes["second"].status, "waiting");
    assert_eq!(replay.executions.len(), 1);
    assert!(!repo.join("second.txt").exists());
}

#[test]
fn post_task_review_uses_current_auto_approval_default_for_invalid_settings() {
    let (_temp, repo, service) = setup(true, true);
    service.runtime.lock().unwrap().store.seed_settings("{");
    fs::write(repo.join("release-review"), "go").unwrap();
    drive(service.clone());
    wait_for_driver_exit(&service);
    let runtime = service.runtime.lock().unwrap();
    let replay = runtime.store.load(&runtime.state.run_id).unwrap();
    assert_eq!(replay.approved(), Config::default().auto_approve);
    assert_eq!(replay.nodes["first"].status, "completed");
    assert_eq!(replay.nodes["second"].status, "completed");
    assert!(repo.join("second.txt").exists());
    assert_eq!(runtime.store.settings_payload().as_deref(), Some("{"));
}

#[test]
fn post_task_review_approval_write_failure_cannot_dispatch_the_draft() {
    let (_temp, repo, service) = setup(true, false);
    let root = service.runtime.lock().unwrap().root.clone();
    rusqlite::Connection::open(root.join("events.sqlite")).unwrap().execute_batch(
        "CREATE TRIGGER fail_approval BEFORE INSERT ON events
         WHEN NEW.kind='planner_review_finished' AND json_extract(NEW.payload, '$.approval_required')=1
         BEGIN SELECT RAISE(ABORT, 'cannot save approval'); END;"
    ).unwrap();
    fs::write(repo.join("release-review"), "go").unwrap();
    drive(service.clone());
    wait_for_driver_exit(&service);
    let runtime = service.runtime.lock().unwrap();
    let replay = runtime.store.load(&runtime.state.run_id).unwrap();
    assert_eq!(replay.mode.compile_view().graph.nodes.len(), 1);
    assert_eq!(replay.executions.len(), 1);
    assert_eq!(replay.phase, "completed");
    assert_eq!(replay.mode.compile_view().planning.clone().unwrap().status.as_deref(), Some("failed"));
    assert!(!repo.join("second.txt").exists());
}

#[test]
fn post_task_review_rejects_header_only_history_and_preserves_failure_after_restart() {
    let (temp, repo, service) = setup(true, true);
    // Let an incorrectly launched review finish immediately, so the regression
    // fails on the outcome rather than waiting for the fixture's release gate.
    fs::write(repo.join("second.txt"), "continued").unwrap();
    let planning_id = Uuid::new_v4().to_string();
    let (root, run_id, graph, config) = {
        let mut runtime = service.runtime.lock().unwrap();
        let graph = runtime.state.mode.compile_view().graph.clone();
        runtime
            .revise_graph(
                graph.clone(),
                PlanningSummary {
                    planning_id: planning_id.clone(),
                    dispatch: Some(crate::model::PlannerDispatch {
                        turn_id: Uuid::parse_str(&planning_id).unwrap(), session_bytes: 0,
                        channel: crate::model::PlannerChannel::User,
                    }),
                    status: Some("success".into()),
                    plan_type: Some("graph".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        (
            runtime.root.clone(),
            runtime.state.run_id.clone(),
            graph,
            runtime.state.effective_config().unwrap(),
        )
    };
    let session_dir = root.join("planner-sessions").join(&run_id);
    fs::create_dir_all(&session_dir).unwrap();
    let session_file = session_dir.join(format!("original_{run_id}.jsonl"));
    let header = format!(
        "{}\n",
        serde_json::json!({
            "type": "session", "version": 3, "piNFormat": 1, "piNRunId": run_id, "id": run_id,
            "cwd": crate::native::host_path(&repo)
        })
    );
    let turn = format!(
        "{}\n",
        serde_json::json!({
            "type": "message", "id": "original", "parentId": null,
            "message": { "role": "user", "content": "Original user goal", "piNTurnId": planning_id }
        })
    );
    let history = format!("{header}{turn}");
    let expected_history = format!(
        "{}\n{turn}",
        serde_json::json!({
            "type": "session", "version": 3, "piNFormat": 1, "piNRunId": run_id, "id": run_id,
            "cwd": crate::session_branch::session_cwd(&repo).unwrap()
        })
    );
    fs::write(&session_file, &header).unwrap();

    drive(service.clone());
    let failed = wait(&service, |state| {
        state
            .events
            .iter()
            .any(|event| matches!(event.kind, EventKind::PlannerReviewFinished { .. }))
    });
    wait_for_driver_exit(&service);
    let planning = failed.mode.compile_view().planning.as_ref().unwrap();
    assert_eq!(planning.status.as_deref(), Some("failed"));
    assert!(planning
        .error
        .as_deref()
        .unwrap()
        .contains("original user turn"));
    assert_eq!(failed.phase, "completed");
    assert_eq!(failed.mode.compile_view().graph, graph);
    assert_eq!(failed.nodes["first"].status, "completed");
    assert_eq!(failed.executions.len(), 1);
    assert!(failed.mode.compile_view().review_graph.is_none());
    assert_eq!(
        fs::read_to_string(repo.join("first.txt")).unwrap(),
        "published"
    );
    assert!(
        !temp.path().join("planner-tasks.jsonl").exists(),
        "review must not launch Pi"
    );
    assert_eq!(fs::read_to_string(&session_file).unwrap(), header);
    let failed_id = planning.planning_id.clone();
    drop(service);

    let mut recovered = Runtime::open_lazy(&root).unwrap().open_run(&run_id).unwrap();
    recovered.recover_on_startup().unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(recovered),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    drive(service.clone());
    wait_for_driver_exit(&service);
    {
        let runtime = service.runtime.lock().unwrap();
        let replay = &runtime.state;
        assert_eq!(replay.phase, "completed");
        assert_eq!(replay.mode.compile_view().graph, graph);
        assert_eq!(replay.executions.len(), 1);
        assert_eq!(replay.mode.compile_view().planning.as_ref().unwrap().planning_id, failed_id);
        assert_eq!(
            replay.mode.compile_view().planning.as_ref().unwrap().status.as_deref(),
            Some("failed")
        );
        assert_eq!(
            replay
                .events
                .iter()
                .filter(|event| matches!(event.kind, EventKind::PlannerReviewFinished { .. }))
                .count(),
            1
        );
    }
    assert!(
        !temp.path().join("planner-tasks.jsonl").exists(),
        "restart must not retry review"
    );

    assert!(planning.review_unstarted);
    assert!(!session_dir.join(format!("graph-{failed_id}.json")).exists());
    let invalid = fixture_graph(String::new(), config.clone())
        .revision(Some(run_id.clone()))
        .continuation(Some(&failed_id))
        .run(&service)
        .unwrap_err();
    assert!(invalid.1.is_none() && invalid.0.message.contains("original user turn"));
    assert_eq!(service.runtime.lock().unwrap().state.mode.compile_view().planning_id.as_ref(), Some(&failed_id));
    fs::write(&session_file, &history).unwrap();
    let reviewed = fixture_graph(String::new(), config)
        .revision(Some(run_id))
        .continuation(Some(&failed_id))
        .run(&service)
        .unwrap();
    wait_for_driver_exit(&service);
    assert_eq!(
        reviewed.mode.compile_view().planning.as_ref().unwrap().status.as_deref(),
        Some("success")
    );
    assert_eq!(reviewed.mode.compile_view().graph, graph);
    assert_eq!(reviewed.executions.len(), 1);
    assert_eq!(
        planner_tasks(&temp),
        vec![POST_TASK_REVIEW_PROMPT.to_string()]
    );
    assert!(fs::read_to_string(&session_file).unwrap().starts_with(&expected_history));
}

#[test]
fn post_task_review_does_not_trigger_on_failed_execution() {
    let (_temp, repo, service) = setup(true, true);
    fs::write(repo.join("fail-node"), "fail").unwrap();
    // Dispatch must see the source edit without an explicit Planner snapshot.
    drive(service.clone());
    let failed = wait(&service, |s| s.nodes["first"].status == "failed");
    assert!(!failed
        .events
        .iter()
        .any(|e| matches!(e.kind, EventKind::PlannerReviewStarted { .. })));
}

#[test]
fn post_task_review_stop_discards_live_candidate_without_dispatch() {
    let (_temp, _repo, service) = setup(true, true);
    drive(service.clone());
    let live = wait(&service, |s| {
        s.mode.compile_view().review_graph.as_ref().is_some_and(|g| g.nodes.len() == 2)
    });
    control(
        "stop".into(),
        None,
        None,
        Some(live.run_id),
        None,
        None,
        &service,
    )
    .unwrap();
    let stopped = wait(&service, |s| {
        s.mode.compile_view().review_graph.is_none()
            && s.mode.compile_view().planning
                .as_ref()
                .is_some_and(|p| p.status.as_deref() == Some("failed"))
    });
    assert!(stopped.stop_requested);
    assert_eq!(stopped.mode.compile_view().graph.nodes.len(), 1);
    assert_eq!(stopped.executions.len(), 1);
    assert_eq!(stopped.phase, "paused");
    assert_eq!(snapshot_metadata(&stopped).unwrap()["turnOutcome"]["status"], "stopped");
}

#[test]
fn post_task_review_planner_only_stop_survives_replay_without_pausing_the_run() {
    let (_temp, _repo, service) = setup(true, true);
    drive(service.clone());
    let live = wait(&service, |s| s.mode.compile_view().review_graph.as_ref().is_some_and(|g| g.nodes.len() == 2));
    dispatch(&service, "control", serde_json::json!({
        "action":"stop_planner", "runId":live.run_id, "planningId":live.mode.compile_view().planning_id,
    })).unwrap();
    wait_for_driver_exit(&service);
    let runtime = service.runtime.lock().unwrap();
    let replay = runtime.store.load(&live.run_id).unwrap();
    for state in [&runtime.state, &replay] {
        assert_eq!(state.phase, "completed");
        assert!(!state.stop_requested && !state.paused);
        assert!(state.mode.compile_view().planning.as_ref().unwrap().stopped_by_user);
        let view = snapshot_metadata(state).unwrap();
        assert_eq!(view["turnOutcome"]["status"], "completed");
        assert_eq!(view["turnOutcome"]["notification"]["source"]["executionId"], live.executions[0].id);
    }
}

#[test]
fn post_task_review_interruption_discards_candidate_and_never_retries_model() {
    let (_temp, _repo, service) = setup(true, false);
    let mut runtime = service.runtime.lock().unwrap();
    let planning = PlanningSummary {
        planning_id: Uuid::new_v4().to_string(),
        status: Some("running".into()),
        review: Some(ReviewDelivery { execution_id: "delivery".into() }),
        ..Default::default()
    };
    runtime
        .emit(EventKind::PlannerReviewStarted { planning })
        .unwrap();
    runtime.emit(EventKind::PlannerReworkNoteInjected).unwrap();
    let mut candidate = runtime.state.mode.compile_view().graph.clone();
    candidate.nodes.push(Node {
        isolated_workspace: None,
        id: "uncommitted".into(),
        task: "uncommitted".into(),
    });
    runtime
        .emit(EventKind::PlannerReviewProgress { graph: candidate })
        .unwrap();
    let root = runtime.root.clone();
    let id = runtime.state.run_id.clone();
    drop(runtime);
    drop(service);
    let mut reopened = Runtime::open(&root).unwrap().open_run(&id).unwrap();
    assert_eq!(reopened.state.mode.compile_view().review_graph.as_ref().unwrap().nodes.len(), 2);
    assert_eq!(reopened.state.mode.compile_view().planning.as_ref().unwrap().status.as_deref(), Some("running"));
    reopened.recover_on_startup().unwrap();
    assert!(reopened.state.mode.compile_view().review_graph.is_none());
    assert_eq!(reopened.state.mode.compile_view().graph.nodes.len(), 1);
    assert_eq!(
        reopened.state.mode.compile_view().planning.as_ref().unwrap().status.as_deref(),
        Some("failed")
    );
    assert!(!planner_rework_note_pending(&reopened.state, Some(&id)));
}

#[test]
fn transcript_projection_hides_only_host_marked_reviews() {
    for text in [post_task_review_task(Some(SHARED_REWORK_NOTE)), "另一种复查提示".to_string()] {
        for event_type in ["message_start", "message_end", "message"] {
            let mut event = serde_json::json!({
                "type": event_type,
                "message": { "role": "user", "content": [{ "type": "text", "text": text }] },
            });
            let inherited = event_type == "message";
            assert!(crate::transcript::project_message(&mut event, inherited));
            assert_eq!(event["message"]["content"][0]["text"], text);
            event["message"]["piNPlannerContext"] = serde_json::json!({"kind":"review"});
            assert!(!crate::transcript::project_message(&mut event, inherited));
        }
    }
}

#[test]
fn foreground_planner_preview_progress_rebuilds_the_topology_before_the_turn_commits() {
    let temp = tempfile::tempdir().unwrap();
    let repo = crate::fixture::repository(temp.path()).unwrap();
    let script = temp.path().join("draft-preview.mjs");
    fs::write(&script, r#"
import fs from 'node:fs';
let task = ''; for await (const chunk of process.stdin) task += chunk;
if (process.env.PI_N_MODE !== 'planner') process.exit(0);
const emit = event => console.log(JSON.stringify(event));
const path = process.env.PI_N_GRAPH_PATH;
const graph = JSON.parse(fs.readFileSync(path, 'utf8'));
graph.nodes.push({ id: 'one', task: 'Do one' });
fs.writeFileSync(path, JSON.stringify(graph));
emit({ type: 'tool_execution_end', toolCallId: 'node-one', toolName: 'edit_graph', isError: false });
const release = new URL('./release-draft', import.meta.url);
while (!fs.existsSync(release)) await new Promise(done => setTimeout(done, 20));
graph.nodes.push({ id: 'two', task: 'Do two' });
graph.edges.push({ from: 'one', to: 'two', feedback: false });
fs.writeFileSync(path, JSON.stringify(graph));
emit({ type: 'tool_execution_end', toolCallId: 'graph-two', toolName: 'edit_graph', isError: false });
emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Ready' }] } });
"#).unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(&temp.path().join("runtime")).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": repo, "engine": "pi", "piCommand": "node", "piArgs": [script],
        "model": "mock/draft", "thinkingLevel": "off", "maxParallel": 2,
        "postTaskReview": false, "autoApprove": false
    }))
    .unwrap();
    let worker_service = service.clone();
    let worker = thread::spawn(move || {
        fixture_graph("Draft a topology".into(), config).run(&worker_service)
    });
    // The accepted node edit previews while the Planner is still writing.
    let live = wait(&service, |state| {
        state
            .mode.compile_view().preview_graph
            .as_ref()
            .is_some_and(|graph| graph.nodes.len() == 1)
    });
    assert_eq!(live.phase, "planning");
    assert!(!live.approved());
    assert!(!live.has_live_work());
    assert!(
        live.mode.compile_view().graph.nodes.is_empty(),
        "the committed graph is unchanged during the turn"
    );
    let projected = snapshot_metadata(&live).unwrap();
    assert_eq!(projected["graph"]["nodes"][0]["id"], "one");
    assert_eq!(projected["graph"]["nodes"][0]["task"], "Do one");
    // The draft is durable, not browser state: a reload (or another client)
    // rebuilds the same preview before the turn commits.
    let run_id = live.run_id.clone();
    let reloaded = service.runtime.lock().unwrap().store.load(&run_id).unwrap();
    assert_eq!(
        reloaded
            .mode.compile_view().preview_graph
            .as_ref()
            .map(|graph| graph.nodes.len()),
        Some(1)
    );
    assert_eq!(
        snapshot_metadata(&reloaded).unwrap()["graph"],
        projected["graph"]
    );

    fs::write(temp.path().join("release-draft"), "go").unwrap();
    let committed = worker.join().unwrap().unwrap();
    assert_eq!(committed.phase, "awaiting_approval");
    assert_eq!(
        committed.mode.compile_view().preview_graph, None,
        "the commit replaces the provisional preview"
    );
    assert_eq!(
        committed
            .mode.compile_view().graph
            .nodes
            .iter()
            .map(|node| node.id.as_str())
            .collect::<Vec<_>>(),
        ["one", "two"]
    );
    assert_eq!(committed.mode.compile_view().graph.edges.len(), 1);
    assert_eq!(
        snapshot_metadata(&committed).unwrap()["graph"],
        serde_json::to_value(&committed.mode.compile_view().graph).unwrap()
    );
}

#[test]
fn failed_edit_graph_does_not_persist_planner_preview_progress() {
    let temp = tempfile::tempdir().unwrap();
    let repo = crate::fixture::repository(temp.path()).unwrap();
    let script = temp.path().join("mock-pi-failed-edit.mjs");
    fs::write(
        &script,
        r#"
import fs from 'node:fs';
let task = ''; for await (const chunk of process.stdin) task += chunk;
if (process.env.PI_N_MODE !== 'planner') process.exit(0);
const emit = value => console.log(JSON.stringify(value));
emit({ type: 'tool_execution_start', toolCallId: 'bad-edit', toolName: 'edit_graph', args: { nodes: [{ id: 'one', task: '' }] } });
emit({ type: 'tool_execution_end', toolCallId: 'bad-edit', toolName: 'edit_graph', isError: true, result: { content: [{ type: 'text', text: 'empty task' }], isError: true } });
while (!fs.existsSync(process.cwd() + '/../release-failed-preview')) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}
fs.writeFileSync(process.env.PI_N_GRAPH_PATH, JSON.stringify({
  nodes: [{ id: 'one', task: 'Do one' }],
  edges: [],
}));
emit({ type: 'tool_execution_end', toolCallId: 'good-edit', toolName: 'edit_graph', isError: false });
emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Ready' }] } });
"#,
    )
    .unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(&temp.path().join("runtime")).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": repo, "engine": "pi", "piCommand": "node", "piArgs": [script],
        "model": "mock/draft", "thinkingLevel": "off", "maxParallel": 2,
        "postTaskReview": false, "autoApprove": false
    }))
    .unwrap();
    let worker_service = service.clone();
    let worker = thread::spawn(move || {
        fixture_graph("Draft a topology".into(), config).run(&worker_service)
    });
    // Wait for the failed edit_graph turn to start and record planning state.
    let live = wait(&service, |state| state.phase == "planning");
    thread::sleep(Duration::from_millis(120));
    let during = service.runtime.lock().unwrap().state.clone();
    assert_eq!(
        during.mode.compile_view().preview_graph, None,
        "a failed edit_graph must not persist PlannerPreviewProgress"
    );
    assert!(
        !during
            .events
            .iter()
            .any(|event| matches!(event.kind, EventKind::PlannerPreviewProgress { .. })),
        "failed edit_graph must not emit preview progress event (run {})",
        live.run_id
    );
    fs::write(temp.path().join("release-failed-preview"), "go").unwrap();
    let committed = worker.join().unwrap().unwrap();
    assert_eq!(committed.mode.compile_view().graph.nodes.len(), 1);
}

#[test]
fn an_interrupted_review_does_not_change_a_followup_or_create_a_resume_action() {
    let (temp, repo, service) = setup(true, true);
    fs::write(repo.join("interrupt-review"), "").unwrap();
    fs::write(repo.join("second.txt"), "continued").unwrap();
    drive(service.clone());
    wait_for_driver_exit(&service);
    let (run, config, first) = {
        let rt = service.runtime.lock().unwrap();
        assert_eq!(
            rt.state.mode.compile_view().planning.as_ref().unwrap().status.as_deref(),
            Some("failed")
        );
        (
            rt.state.run_id.clone(),
            rt.state.effective_config().unwrap(),
            rt.state.event_cursor(),
        )
    };
    fs::remove_file(repo.join("interrupt-review")).unwrap();
    fixture_graph("Follow up".into(), config)
        .revision(Some(run.clone()))
        .run(&service)
        .unwrap();
    wait_for_driver_exit(&service);
    assert_eq!(planner_tasks(&temp).len(), 2, "no implicit model retry");
    let seen = {
        let mut rt = service.runtime.lock().unwrap();
        *rt = rt.open_run(&run).unwrap();
        rt.recover_on_startup().unwrap();
        assert!(rt.pending_review().is_none());
        assert!(!rt.state.can_resume());
        let view = snapshot_metadata(&rt.state).unwrap();
        assert_eq!(view["turnOutcome"]["status"], "completed");
        assert_eq!(view["turnOutcome"]["notification"]["source"]["planningId"], view["planningId"]);
        rt.state.event_cursor()
    };
    let resume = |sequence| {
        dispatch(
            &service,
            "control",
            serde_json::json!({
                "runId": run, "action":"resume", "recoverySequence": sequence,
            }),
        )
    };
    assert_eq!(resume(first).unwrap_err().code, ErrorCode::Conflict);
    assert_eq!(resume(seen).unwrap_err().code, ErrorCode::Conflict);
    let stored = service.runtime.lock().unwrap().store.load(&run).unwrap();
    assert_eq!(stored.executions.len(), 1);
    assert_eq!(planner_tasks(&temp).len(), 2);
}

#[test]
fn post_task_review_rejected_input_and_rename_preserve_delivery_and_draft_across_replay() {
    for verified in [false, true] {
        let (_temp, repo, service) = setup(true, true);
        if !verified {
            fs::write(repo.join("interrupt-review"), "").unwrap();
        }
        fs::write(repo.join("second.txt"), "continued").unwrap();
        drive(service.clone());
        wait_for_driver_exit(&service);
        let before = service.runtime.lock().unwrap().state.clone();
        let original = snapshot_metadata(&before).unwrap();
        assert_eq!(before.phase, "completed");
        assert_eq!(original["turnOutcome"]["status"], "completed");
        let rejected = dispatch(
            &service,
            "control",
            serde_json::json!({
                "action":"message_node", "node":"first", "runId":before.run_id,
                "instruction":"note", "detail":"metadata"
            }),
        ).unwrap_err();
        assert_eq!(rejected.code, ErrorCode::InvalidRequest);
        assert_eq!(service.runtime.lock().unwrap().state.event_cursor(), before.event_cursor());
        assert!(!service.driving.load(Ordering::SeqCst));
        // A real metadata commit moves the cursor without taking the
        // delivered turn or the interrupted review's continuation.
        let response = dispatch(
            &service,
            "composer_rename",
            serde_json::json!({
                "runId":before.run_id, "title":"reviewed task", "detail":"metadata"
            }),
        ).unwrap();
        let rt = service.runtime.lock().unwrap();
        let after = rt.store.load(&before.run_id).unwrap();
        assert_eq!(after.executions.len(), before.executions.len());
        assert_eq!(after.events.len(), before.events.len() + 1);
        assert!(matches!(&after.events.last().unwrap().kind,
            EventKind::ConversationRenamed { title } if title == "reviewed task"));
        assert_eq!(after.approved(), before.approved());
        assert_eq!(after.mode.compile_view().planning_id, before.mode.compile_view().planning_id);
        assert_eq!(after.nodes["first"].head, before.nodes["first"].head);
        for view in [
            response,
            snapshot_metadata(&rt.state).unwrap(),
            snapshot_metadata(&after).unwrap(),
        ] {
            assert_eq!(view["turnOutcome"], original["turnOutcome"]);
            assert_eq!(view["canContinuePlanner"], !verified);
            assert_eq!(
                view["capabilities"]["continuePlanner"]["allowed"],
                !verified
            );
        }
    }
}
