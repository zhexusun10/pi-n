//! Inject failures at the actual SQLite and stream boundaries, without Pi.
use super::*;
use api_transport::ReceiptGuard;
use crate::server::service_responsiveness_tests::primary;
use serde_json::{json, Value};
use std::path::Path;

fn request(root: &Path) -> Value {
    let project = root.join("project");
    fs::create_dir_all(&project).unwrap();
    json!({
        "mode": "graph", "goal": "private goal",
        "config": { "engine": "pi", "repository": project, "model": "mock/model", "autoApprove": false }
    })
}

fn operation(service: &Arc<Service>, body: &Value) -> (String, ReceiptGuard, RoutedTurn) {
    let owner = receipt_owner(service).unwrap();
    let token = format!("{}:{}:{}", owner.epoch(), crate::model::now(), Uuid::new_v4());
    let command = commands::lookup("plan_goal_stream").unwrap();
    let api_transport::Begin::New(guard) = owner.begin(&token, command, body, 1421, "first") else {
        panic!("expected a new operation");
    };
    let turn = TurnRequest::decode(body).unwrap().route(service).unwrap();
    (token, guard, turn)
}

#[test]
fn rejected_selection_or_receipt_rolls_back_the_entire_admission() {
    for fault in [
        "AFTER UPDATE ON workspace_selection",
        "AFTER INSERT ON operation_receipts WHEN json_extract(NEW.payload,'$.kind')='Admitted'",
    ] {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let service = primary(root);
        let previous = Uuid::new_v4().to_string();
        service.runtime.lock().unwrap().store.select_run(Some(&previous)).unwrap();
        let db = rusqlite::Connection::open(root.join("events.sqlite")).unwrap();
        db.execute_batch(&format!("CREATE TRIGGER reject_admission {fault}
            BEGIN SELECT RAISE(ABORT,'reject admission'); END;")).unwrap();
        let (token, mut guard, turn) = operation(&service, &request(root));
        let child = turn.service.clone();
        let failure = turn.submit(Some(&mut guard), Callbacks {
            started: &mut |_, _| panic!("announced an uncommitted Run"),
            route: &mut |_| {}, line: &mut |_| {}, preview: None,
        }).unwrap_err();
        assert!(matches!(failure, TurnFailure::Rejected(_)));
        let (error, summary) = api_transport::planning_error(failure);
        assert!(error.message.contains("reject admission"), "{error:?}");
        assert_eq!(error.code, ErrorCode::PlanningNotAdmitted);
        assert!(summary.is_none());
        let rt = child.runtime.lock().unwrap();
        assert!(rt.state.events.is_empty());
        assert!(!rt.store.contains_run(&rt.state.run_id).unwrap());
        assert_eq!(rt.store.selected_run().unwrap(), Some(previous));
        assert!(rt.store.read_receipt(&token, crate::model::now()).unwrap().is_none());
        let status = receipt_owner(&service).unwrap().status(&token);
        assert!(status.get("pendingRunId").is_none() && status.get("pendingPlanningId").is_none());
    }
}

#[test]
fn admission_survives_a_lost_stream_and_restart_before_run_started() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let service = primary(root);
    let owner = receipt_owner(&service).unwrap();
    let body = request(root);
    let (token, mut guard, turn) = operation(&service, &body);
    let lifecycle = Lifecycle::acquire_opening(&turn.service, None).unwrap();
    let input = admission::admit(&lifecycle, turn.request).unwrap();
    let prepared = preparation::prepare_turn(&lifecycle, input, PendingAdmission {
        journal: Some(&mut guard),
    }).unwrap();
    // No started callback, no SSE writer and no Pi process.
    let pending = owner.status(&token);
    let run = lifecycle.owner.clone();
    let attempt = prepared.running.planning_id.clone();
    assert_eq!(pending["state"], "pending");
    assert_eq!(pending["pendingRunId"], run);
    assert_eq!(pending["pendingPlanningId"], attempt);
    assert_eq!(turn.service.runtime.lock().unwrap().store.selected_run().unwrap(), Some(run.clone()));
    drop(guard);
    let lost = owner.status(&token);
    assert_eq!(lost["state"], "interrupted");
    assert_eq!(lost["pendingRunId"], run);
    assert_eq!(lost["pendingPlanningId"], attempt);
    drop((prepared, lifecycle, turn.service, owner, service));

    let restarted = primary(root);
    recover_plannings(&restarted).unwrap();
    let receipts = receipt_owner(&restarted).unwrap();
    assert_eq!(receipts.status(&token), lost);
    let command = commands::lookup("plan_goal_stream").unwrap();
    assert!(matches!(receipts.begin(&token, command, &body, 1421, "again"),
        api_transport::Begin::Reply(409, _)));
    let rt = restarted.runtime.lock().unwrap();
    let state = rt.store.load(&run).unwrap();
    assert_eq!(state.mode.compile_view().planning_id.as_deref(), Some(attempt.as_str()));
    assert_eq!(state.events.iter().filter(|event|
        matches!(event.kind, EventKind::PlanningStarted { .. })).count(), 1);
}

#[test]
fn post_admission_failure_finishes_the_same_receipt_without_reselecting_on_retry() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let service = primary(root);
    let body = request(root);
    let (token, mut guard, turn) = operation(&service, &body);
    let failure = turn.submit(Some(&mut guard), Callbacks {
        started: &mut |_, planning| {
            // Make route.json unwritable even when the process is privileged.
            fs::create_dir(root.join("planning").join(planning).join("route.json")).unwrap();
        },
        route: &mut |_| panic!("route failed"), line: &mut |_| {}, preview: None,
    }).unwrap_err();
    let TurnFailure::Failed { ref summary, .. } = failure else { panic!("admitted turn rejected") };
    let summary = summary.clone();
    let run = summary.run_id.as_ref().unwrap();
    let (status, response) = api_transport::planning_error_response(failure, "first");
    assert_eq!(response["planningId"], summary.planning_id);
    assert_eq!(response["summary"]["planningId"], summary.planning_id);
    guard.finish(status, &response);
    let reopened = api_transport::ReceiptOwner::new(root.to_owned()).status(&token);
    assert_eq!(reopened["state"], "completed");
    assert_eq!(reopened["outcome"]["runId"], *run);
    assert_eq!(reopened["outcome"]["planningId"], summary.planning_id);
    assert!(!reopened.to_string().contains("private goal"));

    let next = TurnRequest::decode(&body).unwrap().route(&service).unwrap();
    let newer = Lifecycle::acquire_opening(&next.service, None).unwrap();
    let input = admission::admit(&newer, next.request).unwrap();
    let _prepared = preparation::prepare(&newer, input).unwrap();

    let mut retry = body;
    retry["revisionRunId"] = json!(run);
    let (retry_token, mut receipt, retry) = operation(&service, &retry);
    let mut lifecycle = Lifecycle::acquire_revision(&retry.service, run).unwrap();
    let input = admission::admit(&lifecycle, retry.request).unwrap();
    assert!(input.kind == TurnKind::InitialRetry);
    let prepared = preparation::prepare_turn(&lifecycle, input, PendingAdmission {
        journal: Some(&mut receipt),
    }).unwrap();
    let pending = receipt_owner(&service).unwrap().status(&retry_token);
    assert_eq!(pending["pendingRunId"], *run);
    assert_eq!(pending["pendingPlanningId"], prepared.running.planning_id);
    assert_ne!(prepared.running.planning_id, summary.planning_id);
    let graph = serde_json::from_value(json!({
        "nodes": [{"id":"task", "task":"work"}], "edges":[]
    })).unwrap();
    commit::commit(&mut lifecycle, &prepared, execution::Candidate { graph, metrics: None }).unwrap();
    assert_eq!(retry.service.runtime.lock().unwrap().store.selected_run().unwrap(), Some(newer.owner.clone()));
}
