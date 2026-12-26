use super::*;
use crate::model::{apply, Execution, NodeState, Verdict};
use crate::snapshot_view::snapshot_metadata;
use serde_json::json;

fn execution(id: &str) -> Execution {
    serde_json::from_value(json!({
        "id": id, "sessionId": id, "node": "task", "attempt": 1, "revision": 1,
        "worktree": "project", "before": "", "status":"completed", "startedAt": 10, "completedAt": 20,
    })).unwrap()
}

fn delivery() -> Snapshot {
    Snapshot {
        run_id: "run".into(),
        phase: "completed".into(),
        approved: true,
        config: Some(
            serde_json::from_value(
                json!({"model":"test", "repository":"project", "postTaskReview":true}),
            )
            .unwrap(),
        ),
        plan_type: Some("graph".into()),
        original_goal: "Run the check".into(),
        nodes: [(
            "task".into(),
            NodeState {
                status: "completed".into(),
                ..Default::default()
            },
        )]
        .into(),
        executions: vec![execution("first")],
        ..Default::default()
    }
}

fn append(state: &mut Snapshot, kind: EventKind) {
    let sequence = state.event_cursor() + 1;
    apply(
        state,
        &Event {
            sequence,
            timestamp: 100,
            kind,
        },
    );
}

fn plan() -> PlanningSummary {
    PlanningSummary {
        planning_id: "audit".into(),
        plan_type: Some("graph".into()),
        worktree: Some("project".into()),
        run_id: Some("run".into()),
        status: Some("running".into()),
        ..Default::default()
    }
}

fn started() -> Snapshot {
    let mut state = delivery();
    let mut planning = plan();
    planning.acceptance = Some(Acceptance::for_delivery(&state, "first"));
    append(
        &mut state,
        EventKind::SharedWorkspaceReviewRequested {
            execution_id: "first".into(),
        },
    );
    append(&mut state, EventKind::PlannerReviewStarted { planning });
    state
}

fn terminal(scenario: &str) -> Snapshot {
    let mut state = started();
    let mut planning = state.planning.clone().unwrap();
    planning.status = Some("success".into());
    let report = planning.acceptance.as_mut().unwrap();
    report.items[0].verdict = Some(Verdict::Passed);
    report.items[0].evidence = Some("Executed the check".into());
    report.status = AcceptanceStatus::Passed;
    let approval_required = scenario == "approval";
    match scenario {
        "passed" => {}
        "approval" | "rework" => {
            report.status = AcceptanceStatus::ChangesRequested;
            report.items[0].verdict = Some(Verdict::Failed);
            state.nodes.get_mut("task").unwrap().status = "dirty".into();
        }
        "missing" => report.items[0].evidence = None,
        "failed" => planning.fail("review interrupted"),
        "legacy" | "legacy-failed" => {
            planning.acceptance = None;
            if scenario == "legacy-failed" {
                planning.fail("legacy interruption");
            }
        }
        _ => panic!("unexpected scenario"),
    }
    append(
        &mut state,
        EventKind::PlannerReviewFinished {
            planning,
            approval_required,
        },
    );
    state
}

#[test]
fn browser_scheduler_and_headless_share_the_delivery_contract() {
    let mut disabled = delivery();
    disabled.config.as_mut().unwrap().post_task_review = false;
    let mut stale = terminal("passed");
    append(
        &mut stale,
        EventKind::NodeTaskUpdated {
            node: "task".into(),
            task: "replacement".into(),
        },
    );
    let mut next = terminal("failed");
    next.executions.push(execution("next"));
    // A new delivery supersedes even a failed review with a retained draft.
    append(
        &mut next,
        EventKind::PublicationCompleted { head: "new".into() },
    );
    let mut paused = terminal("failed");
    append(&mut paused, EventKind::Paused { paused: true });

    for (state, status, retry, blocks, visible) in [
        (delivery(), "pending", Some("resume"), true, false),
        (disabled, "disabled", None, false, false),
        (started(), "running", None, true, true),
        (terminal("passed"), "passed", None, false, true),
        (terminal("rework"), "changes_requested", None, true, true),
        (terminal("approval"), "changes_requested", None, false, true),
        (
            terminal("failed"),
            "unverified",
            Some("continue_planner"),
            true,
            true,
        ),
        (terminal("missing"), "unverified", None, true, false),
        (terminal("legacy"), "legacy", None, false, false),
        (
            terminal("legacy-failed"),
            "unverified",
            Some("continue_planner"),
            true,
            false,
        ),
        (paused, "unverified", None, true, true),
        (stale, "stale", None, false, false),
        (next, "pending", Some("resume"), true, false),
    ] {
        let recorded = state.planning.clone();
        let browser = snapshot_metadata(&state).unwrap();
        let model = state.planner_projection();
        let review = &browser["reviewState"];
        assert_eq!(review["status"], status, "{browser}");
        assert_eq!(review["blocksCompletion"], blocks, "{browser}");
        assert_eq!(model.completion_error().is_some(), blocks, "{browser}");
        assert_eq!(review["retry"].as_str(), retry, "{browser}");
        assert_eq!(
            model.pending().is_some(),
            retry == Some("resume"),
            "{browser}"
        );
        assert_eq!(browser["canResume"], state.can_resume(), "{browser}");
        assert_eq!(
            browser["canContinuePlanner"],
            retry == Some("continue_planner"),
            "{browser}"
        );
        assert_eq!(
            browser["planning"].get("acceptance").is_some(),
            visible,
            "{browser}"
        );
        if state.executions.len() == 2 {
            assert_eq!(review["executionId"], "next");
        }
        assert_eq!(state.planning, recorded, "projection must preserve history");
    }
}

#[test]
fn a_recovered_or_replaced_attempt_cannot_commit_an_old_review() {
    let active = started();
    let plan = active.planning.as_ref().unwrap();
    assert!(active.planner_projection().allows_commit(plan));
    for action in ["pause", "replace", "stop"] {
        let mut later = active.clone();
        match action {
            "pause" => {
                append(&mut later, EventKind::Paused { paused: true });
                append(&mut later, EventKind::Paused { paused: false });
            }
            "replace" => append(
                &mut later,
                EventKind::NodeTaskUpdated {
                    node: "task".into(),
                    task: "new task".into(),
                },
            ),
            _ => append(&mut later, EventKind::StopRequested),
        }
        assert!(!later.planner_projection().allows_commit(plan), "{action}");
    }
}

#[test]
fn ordinary_failed_planner_continuation_is_independent_of_graph_review() {
    for (scenario, expected) in [
        ("failure", true),
        ("interruption", true),
        ("new graph", false),
        ("private", false),
        ("missing workspace", false),
        ("different run", false),
        ("different attempt", false),
        ("publishing", false),
        ("publication_failed", false),
        ("merging", false),
        ("launching_result", false),
        ("invalid id", false),
    ] {
        let mut state = delivery();
        state.phase = "planning_failed".into();
        let mut planning = plan();
        planning.fail("try again");
        match scenario {
            "private" => planning.workspace_execution_id = Some("private".into()),
            "missing workspace" => planning.worktree = None,
            "different run" => planning.run_id = Some("other".into()),
            "invalid id" => planning.planning_id = "../other".into(),
            _ => {}
        }
        state.planning_id = Some(planning.planning_id.clone());
        append(
            &mut state,
            if scenario == "interruption" {
                EventKind::PlannerTurnAborted { planning }
            } else {
                EventKind::PlanningFailed { planning }
            },
        );
        match scenario {
            "publishing" | "publication_failed" | "merging" | "launching_result" => {
                state.phase = scenario.into()
            }
            "different attempt" => state.planning_id = Some("newer".into()),
            _ => {}
        }
        if scenario == "new graph" {
            append(
                &mut state,
                EventKind::NodeTaskUpdated {
                    node: "task".into(),
                    task: "new task".into(),
                },
            );
        }
        let projected = snapshot_metadata(&state).unwrap();
        assert_eq!(projected["canContinuePlanner"], expected, "{scenario}");
        assert_eq!(
            state.planner_projection().continuation.is_ok(),
            expected,
            "{scenario}"
        );
        assert!(projected.get("reviewState").is_none(), "{scenario}");
    }
}

#[test]
fn reservations_require_an_unclaimed_current_delivery_and_its_own_checklist() {
    let state = delivery();
    let target = state.review_target().unwrap();
    let mut summary = plan();
    assert!(!state.may_start_review(&summary, Some(&target)));
    summary.acceptance = Some(Acceptance::for_delivery(&state, "another"));
    assert!(!state.may_start_review(&summary, Some(&target)));
    summary.acceptance = Some(Acceptance::for_delivery(&state, "first"));
    assert!(state.may_start_review(&summary, Some(&target)));
    for scenario in [
        "serial",
        "disabled",
        "standalone",
        "superseded",
        "failed",
        "paused",
        "another run",
        "changed",
    ] {
        let mut other = state.clone();
        match scenario {
            "serial" => other.plan_type = Some("serial".into()),
            "disabled" => other.config.as_mut().unwrap().post_task_review = false,
            "standalone" => {
                other.standalone_execution_ids.insert("first".into());
            }
            "superseded" => other.superseded_execution_ids.push("first".into()),
            "failed" => other.nodes.get_mut("task").unwrap().status = "failed".into(),
            "paused" => append(&mut other, EventKind::Paused { paused: true }),
            "another run" => other.run_id = "other".into(),
            _ => other.executions.push(execution("later")),
        }
        assert!(
            !other.may_start_review(&summary, Some(&target)),
            "{scenario}"
        );
        assert!(!target.is_current(&other), "{scenario}");
    }
}

#[test]
fn legacy_claim_without_admission_keeps_the_delivery_recoverable() {
    let mut state = delivery();
    append(
        &mut state,
        EventKind::SharedWorkspaceReviewRequested {
            execution_id: "first".into(),
        },
    );
    let browser = snapshot_metadata(&state).unwrap();
    assert_eq!(browser["reviewState"]["retry"], "resume");
    assert_eq!(browser["canResume"], true);
    assert!(state.review_target().is_some());
    append(
        &mut state,
        EventKind::PlannerReviewStarted { planning: plan() },
    );
    assert!(state.review_target().is_none());
    assert!(state.planner_projection().completion_error().is_some());
    let mut done = plan();
    done.status = Some("success".into());
    append(
        &mut state,
        EventKind::PlannerReviewFinished {
            planning: done,
            approval_required: false,
        },
    );
    assert_eq!(
        snapshot_metadata(&state).unwrap()["reviewState"]["status"],
        "legacy"
    );
    assert!(
        state.review_target().is_none(),
        "do not charge for a second review"
    );
}

fn answer(state: &mut Snapshot, id: &str) {
    let planning = PlanningSummary {
        planning_id: id.into(),
        status: Some("success".into()),
        goal: Some("Explain the result".into()),
        ..plan()
    };
    append(
        state,
        EventKind::GraphRevised {
            graph: None,
            planning_id: id.into(),
            planning,
            invalidated: Vec::new(),
            source_head: None,
        },
    );
}

#[test]
fn answering_a_question_does_not_certify_an_unverified_delivery_or_reopen_a_passed_review() {
    for scenario in ["failed", "legacy-failed", "missing", "passed", "legacy"] {
        let mut state = terminal(scenario);
        for id in ["answer", "later"] {
            answer(&mut state, id);
            let model = state.planner_projection();
            let owed = matches!(scenario, "failed" | "legacy-failed" | "missing");
            assert_eq!(model.completion_error().is_some(), owed, "{scenario}");
            assert_eq!(model.recheck_request().is_some(), owed, "{scenario}");
            assert_eq!(state.can_resume(), owed, "{scenario}");
            assert!(
                state.review_target().is_none(),
                "an answer cannot launch a new model"
            );
            let browser = snapshot_metadata(&state).unwrap();
            assert_eq!(browser["planning"]["planningId"], id);
            assert!(browser["planning"].get("acceptance").is_none());
            if owed {
                assert_eq!(browser["reviewState"]["status"], "unverified");
                assert_eq!(browser["reviewState"]["planningId"], "audit");
                assert_eq!(browser["reviewState"]["retry"], "resume");
            }
        }
        if let Some(request) = state.planner_projection().recheck_request() {
            let click = state.event_cursor();
            append(&mut state, request);
            assert!(
                !RunDecision::Recovery(crate::model::RecoveryAction::Run).is_current(&state, click)
            );
            assert_eq!(state.planner_projection().pending(), Some("first"));
            assert!(state.planner_projection().recheck_request().is_none());
            assert!(state.review_target().is_some());
        }
    }
}

#[test]
fn legacy_failure_after_an_answer_requires_the_same_review_claim_and_delivery() {
    for scenario in [
        "same",
        "other claim",
        "no claim",
        "other attempt",
        "other run",
        "missing start",
        "changed delivery",
        "another review",
        "conflicting report",
    ] {
        let mut state = delivery();
        if scenario != "no claim" {
            append(
                &mut state,
                EventKind::SharedWorkspaceReviewRequested {
                    execution_id: if scenario == "other claim" {
                        "other"
                    } else {
                        "first"
                    }
                    .into(),
                },
            );
        }
        if scenario == "changed delivery" {
            append(
                &mut state,
                EventKind::PublicationCompleted { head: "new".into() },
            );
        }
        if scenario == "another review" {
            append(
                &mut state,
                EventKind::PlannerReviewStarted { planning: plan() },
            );
        }
        if scenario != "missing start" {
            let mut planning = plan();
            if scenario == "other attempt" {
                planning.planning_id = "previous".into();
            }
            append(&mut state, EventKind::PlannerReviewStarted { planning });
        }
        let mut planning = plan();
        if scenario == "other run" {
            planning.run_id = Some("foreign".into());
        }
        if scenario == "conflicting report" {
            planning.acceptance = Some(Acceptance::for_delivery(&state, "other"));
        }
        planning.fail("interrupted legacy review");
        append(
            &mut state,
            EventKind::PlannerReviewFinished {
                planning,
                approval_required: false,
            },
        );
        answer(&mut state, "answer");
        let projection = state.planner_projection();
        assert_eq!(
            projection.recheck_request().is_some(),
            scenario == "same",
            "{scenario}"
        );
        assert!(projection.acceptance.is_none());
        assert!(projection.continuation.is_err());
        if scenario == "same" {
            assert!(projection.completion_error().is_some());
            assert!(state.review_target().is_none());
        }
    }
}
