//! Exercise the Planner application with real attempts, no HTTP or Pi.
use super::*;
use crate::server::service_responsiveness_tests::primary;
use serde_json::json;
use std::path::Path;

pub(super) fn config(root: &Path) -> Config {
    let repo = root.join("project");
    fs::create_dir_all(&repo).unwrap();
    serde_json::from_value(serde_json::json!({
        "repository":repo, "model":"mock/model", "engine":"pi", "autoApprove":false
    }))
    .unwrap()
}

pub(super) fn graph() -> Graph {
    Graph {
        nodes: vec![Node {
            isolated_workspace: None,
            id: "task".into(),
            task: "work".into(),
        }],
        edges: Vec::new(),
    }
}

pub(super) fn start(service: &Arc<Service>, config: &Config) -> (Lifecycle, Turn) {
    let lifecycle = Lifecycle::acquire_opening(service, None).unwrap();
    let request =
        TurnRequest::literal_message("work".into(), config.clone(), None, "graph", None).unwrap();
    let turn = submission::publish_turn(&lifecycle, request, PendingAdmission::default()).unwrap();
    (lifecycle, turn)
}

#[test]
fn failed_auto_approval_keeps_the_committed_plan_available_for_manual_approval() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(&temp.path().join("data"));
    let mut cfg = config(temp.path());
    cfg.auto_approve = true;
    service.runtime.lock().unwrap().save_default_config(&cfg).unwrap();
    let (mut lifecycle, turn) = start(&service, &cfg);
    let db = rusqlite::Connection::open(turn.input.root.join("events.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_approval BEFORE INSERT ON events WHEN NEW.kind='approved'
         BEGIN SELECT RAISE(ABORT, 'approval failed'); END;",
    ).unwrap();
    let candidate = execution::Candidate { graph: graph(), metrics: None };
    let committed = commit::commit(&mut lifecycle, &turn, candidate).unwrap();
    // A transient fault must not cause an implicit retry at slot release.
    db.execute_batch("DROP TRIGGER reject_approval").unwrap();
    let state = lifecycle.finish(Ok(committed)).unwrap();
    assert!(state.approvable_draft());
    assert!(!service.driving.load(Ordering::SeqCst));
    let mut runtime = service.runtime.lock().unwrap();
    runtime.store.check_replay_cuts(&runtime.state, |_, replay| {
        assert!(replay.approvable_draft());
        assert_eq!(replay.mode.compile_view().planning.as_ref().unwrap().status.as_deref(), Some("success"));
        assert!(replay.executions.is_empty());
    });
    runtime.approve().unwrap();
    assert!(runtime.state.approved());
}

#[test]
fn revised_draft_uses_commit_time_approval_for_notifications_and_replay() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(&temp.path().join("data"));
    let mut cfg = config(temp.path());
    cfg.auto_approve = true;
    let run = {
        let mut runtime = service.runtime.lock().unwrap();
        // An empty Planner answer completes without approving anything.
        runtime.create(Graph::default(), cfg.clone()).unwrap();
        runtime.set_route("graph").unwrap();
        runtime.state.run_id.clone()
    };
    let mut lifecycle = Lifecycle::acquire_revision(&service, &run).unwrap();
    let request = TurnRequest::literal_message(
        "add work".into(), cfg.clone(), None, "graph", Some(run),
    ).unwrap();
    let turn = submission::publish_turn(&lifecycle, request, PendingAdmission::default()).unwrap();
    cfg.auto_approve = false;
    service.runtime.lock().unwrap().save_default_config(&cfg).unwrap();
    let candidate = execution::Candidate { graph: graph(), metrics: None };
    let committed = commit::commit(&mut lifecycle, &turn, candidate).unwrap();
    let draft = lifecycle.finish(Ok(committed)).unwrap();
    let check = |state: &Snapshot| {
        assert!(state.approvable_draft());
        let view = crate::snapshot_view::snapshot_metadata(state).unwrap();
        let notice = &view["turnOutcome"]["notification"];
        assert_eq!(notice["sequence"], view["approvalSequence"]);
        assert_eq!(notice["source"]["planningId"], turn.running.planning_id);
        assert_eq!(view["config"]["autoApprove"], true, "a revision must not rewrite the Run configuration");
    };
    check(&draft);
    let runtime = service.runtime.lock().unwrap();
    runtime.store.check_replay_cuts(&runtime.state, |_, replay| check(replay));
}

#[test]
fn batched_output_preserves_delivery_offsets_and_one_metrics_fold() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(&temp.path().join("data"));
    let (owner, turn) = start(&service, &config(temp.path()));
    let request = Uuid::new_v4().to_string();
    service
        .runtime
        .lock()
        .unwrap()
        .emit(EventKind::PlannerSteerSubmitted {
            identity: crate::model::InputIdentity::fixture(crate::model::InputAction::SteerPlanner),
            receipt_in_metadata: true,
            planning_id: turn.running.planning_id.clone(),
            request_id: request.clone(),
            instruction: "follow up".into(),
            images: None,
        })
        .unwrap();

    let mut log = output::PlannerOutput::open(&turn).unwrap();
    let mut progress = progress::PlannerProgress::new(&turn.running, "mock/model");
    let first = "[stderr] 中文\r\n";
    let tools = "{\"type\":\"tool_execution_start\",\"toolName\":\"bash\",\"timestamp\":100}\r\n";
    let user = json!({"type":"message_start","piNRequestId":request,
        "message":{"role":"user","piNPlannerSteerId":request,"content":"follow up"}});
    let answer = json!({"type":"message_end","timestamp":1100,
        "message":{"role":"assistant","usage":{"input":7,"totalTokens":7}}});
    let rows = format!("{tools}{user}\n{answer}\n");
    let suffix = format!("{}\n{answer}\n", crate::transcript::FINAL_RESPONSE_MARKER);
    let mut observed = Vec::new();
    for chunk in [first, &rows, &suffix] {
        log.capture(&owner, chunk, |event| {
            observed.push(event["type"].as_str().unwrap().to_owned());
            progress.observe(&owner, event);
        });
    }
    log.finish().unwrap();
    assert_eq!(
        observed,
        ["tool_execution_start", "message_start", "message_end"]
    );
    let metrics = progress.finish(88.0);
    let bytes = fs::read_to_string(turn.directory.join("planner.jsonl")).unwrap();
    assert_eq!(bytes, format!("{first}{rows}{suffix}"));
    assert_eq!(metrics, parse_planning_role_metrics("mock/model", &bytes));
    assert_eq!(metrics.duration_seconds, 1.0);
    assert_eq!((metrics.tools, metrics.usage.total_tokens), (1, 7));

    let state = service
        .runtime
        .lock()
        .unwrap()
        .store
        .load(&owner.owner)
        .unwrap();
    let offset = state.events.iter().find_map(|event| match &event.kind {
        EventKind::PlannerSteerStatus {
            request_id,
            user_turn_offset,
            ..
        } if request_id == &request => *user_turn_offset,
        _ => None,
    });
    assert_eq!(offset, Some((first.len() + tools.len()) as u64));
    let live = &state.mode.compile_view().planning.as_ref().unwrap().roles["planner"];
    assert_eq!(live.usage, metrics.usage);
    assert_eq!(live.tools, metrics.tools);
}

#[test]
fn file_and_rpc_previews_share_deduplication_and_revoke_unsafe_delivery() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(&temp.path().join("data"));
    let (owner, turn) = start(&service, &config(temp.path()));
    let path = turn.directory.join("draft.json");
    let draft = graph();
    fs::write(&path, serde_json::to_vec(&draft).unwrap()).unwrap();
    let preview = DraftPreview::default();
    let gate = Arc::default();
    service.runtime.lock().unwrap().planner_batch_gate = Arc::downgrade(&gate);

    assert!(preview.project_file(&service, &owner.owner, &path));
    assert!(preview.publish(&service, &owner.owner, Ok(&draft)));
    assert!(!preview.publish(&service, "another-run", Err("stale")));
    {
        let runtime = service.runtime.lock().unwrap();
        assert!(runtime.planner_batch_gate.upgrade().is_some());
        assert_eq!(
            runtime
                .state
                .events
                .iter()
                .filter(|event| matches!(event.kind, EventKind::PlannerPreviewProgress { .. }))
                .count(),
            1
        );
        assert!(runtime.state.mode.compile_view().graph.nodes.is_empty());
    }

    let db = rusqlite::Connection::open(turn.input.root.join("events.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_preview BEFORE INSERT ON events
        WHEN NEW.kind='planner_preview_progress'
        BEGIN SELECT RAISE(ABORT, 'reject preview'); END;",
    )
    .unwrap();
    assert!(!preview.publish(&service, &owner.owner, Ok(&Graph::default())));
    {
        let mut runtime = service.runtime.lock().unwrap();
        assert_eq!(runtime.state.mode.compile_view().preview_graph.as_ref(), Some(&draft));
        assert!(runtime.planner_batch_gate.upgrade().is_none());
        runtime.planner_batch_gate = Arc::downgrade(&gate);
    }
    fs::write(&path, b"{").unwrap();
    assert!(!preview.project_file(&service, &owner.owner, &path));
    assert!(service
        .runtime
        .lock()
        .unwrap()
        .planner_batch_gate
        .upgrade()
        .is_none());
}
