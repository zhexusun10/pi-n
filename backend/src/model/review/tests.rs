use super::*;
use crate::model::{apply, Execution, NodeState};
use crate::snapshot_view::snapshot_metadata;
use serde_json::json;

fn execution(id: &str) -> Execution {
    serde_json::from_value(json!({
        "id": id, "sessionId": id, "node": "task", "attempt": 1, "revision": 1,
        "worktree": "project", "before": "", "status":"completed", "startedAt": 10, "completedAt": 20,
    })).unwrap()
}

fn delivery() -> Snapshot {
    let mut state = Snapshot {
        mode: crate::model::CompileState {
            config: Some(
                serde_json::from_value(
                    json!({"model":"test", "repository":"project", "postTaskReview":true}),
                )
                .unwrap(),
            ),
            ..Default::default()
        }.into(),
        run_id: "run".into(),
        lifecycle: crate::model::RunState::fixture("completed", true),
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
    };
    append(&mut state, EventKind::Settled);
    state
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
    planning.review = Some(ReviewDelivery { execution_id: "first".into() });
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
    let mut planning = state.mode.compile_view().planning.clone().unwrap();
    planning.status = Some("success".into());
    let approval_required = scenario == "approval";
    match scenario {
        "passed" => {}
        "approval" | "rework" => {
            state.nodes.get_mut("task").unwrap().status = "dirty".into();
        }
        "failed" => planning.fail("review interrupted"),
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
fn reworking_the_delivered_node_keeps_the_approval_gate_and_never_reports_a_pass() {
    let mut state = started();
    let mut planning = state.mode.compile_view().planning.clone().unwrap();
    planning.status = Some("success".into());
    append(&mut state, EventKind::GraphRevised {
        graph: None,
        invalidated: vec!["task".into()],
        planning_id: planning.planning_id.clone(),
        planning: planning.clone(),
        source_head: None,
    });
    append(&mut state, EventKind::PlannerReviewFinished { planning, approval_required: true });
    assert_eq!(state.superseded_execution_ids, ["first"]);
    let view = snapshot_metadata(&state).unwrap();
    assert_eq!(view["turnOutcome"]["status"], "awaiting_approval");
}

#[test]
fn delivery_stays_complete_before_during_and_after_a_background_turn() {
    let original = snapshot_metadata(&delivery()).unwrap()["turnOutcome"].clone();
    assert_eq!(original["status"], "completed");
    for state in [delivery(), started(), terminal("passed"), terminal("failed")] {
        let view = snapshot_metadata(&state).unwrap();
        assert_eq!(view["turnOutcome"], original);
        assert!(!state.can_resume());
        assert!(view.get("reviewState").is_none());
        assert!(view["planning"].get("acceptance").is_none());
    }
    let mut next = terminal("failed");
    next.executions.push(execution("next"));
    append(&mut next, EventKind::PublicationCompleted { head: "new".into() });
    assert_eq!(next.review_target().unwrap().execution, "next");
    assert!(next.planner_projection().continuation.is_err());
}

#[test]
fn stale_or_incomplete_drafts_cannot_be_continued() {
    for case in ["passed", "running", "pause", "stop", "superseded", "undelivered",
        "republished", "workspace", "mismatched failure", "unversioned"] {
        let mut state = match case {
            "passed" => terminal(case),
            "running" => started(),
            "workspace" => {
                let mut state = started();
                let mut planning = state.mode.compile_view().planning.clone().unwrap();
                planning.worktree = None;
                planning.fail("interrupted");
                append(&mut state, EventKind::PlannerReviewFinished {
                    planning, approval_required: false,
                });
                state
            }
            _ => terminal("failed"),
        };
        match case {
            "pause" => append(&mut state, EventKind::Paused { paused: true }),
            "mismatched failure" => state.mode.compile_mut().planning.as_mut().unwrap().worktree = Some("foreign".into()),
            "unversioned" => state.events.last_mut().unwrap().sequence = i64::MAX,
            "stop" => append(&mut state, EventKind::StopRequested),
            "superseded" => state.superseded_execution_ids.push("first".into()),
            "undelivered" => state.nodes.get_mut("task").unwrap().status = "dirty".into(),
            "republished" => append(&mut state, EventKind::PublicationCompleted { head: "new".into() }),
            _ => {}
        }
        let wire = snapshot_metadata(&state).unwrap();
        assert_eq!(wire["canContinuePlanner"], false, "{case}");
        assert!(state.review_target().is_none(), "{case}");
        if case == "pause" {
            assert_eq!(wire["capabilities"]["resume"]["allowed"], true);
        }
    }
}

#[test]
fn a_recovered_or_replaced_attempt_cannot_commit_an_old_review() {
    let active = started();
    let plan = active.mode.compile_view().planning.as_ref().unwrap();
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

fn rename() -> EventKind {
    EventKind::ConversationRenamed { title: "new display title".into() }
}

#[test]
fn queued_node_input_retires_the_original_review_generation() {
    let queued = || EventKind::NodeMessaged {
        identity: None,
        node: "task".into(),
        instruction: "additional constraint".into(),
        queued: true,
        request_id: None,
        images: None,
        literal_slash: false,
    };
    let mut pending = delivery();
    let target = pending.review_target().unwrap();
    let mut active = started();
    let attempt = active.mode.compile_view().planning.clone().unwrap();
    assert!(active.planner_projection().allows_commit(&attempt));
    let mut failed = terminal("failed");
    assert!(failed.planner_projection().continuation.is_ok());

    // Keep the writer and timestamps fixed. The queue admission itself
    // must fence review, before a replacement execution starts.
    for state in [&mut pending, &mut active, &mut failed] {
        append(state, queued());
        assert_eq!(state.nodes["task"].pending_messages.len(), 1);
        let restored: Snapshot = serde_json::from_value(json!(&*state)).unwrap();
        for view in [&*state, &restored] {
            assert!(!target.is_current(view));
            assert!(!view.planner_projection().allows_commit(&attempt));
            assert!(view.planner_projection().continuation.is_err());
        }
    }
}

#[test]
fn review_admission_pins_the_delivery_generation_even_when_the_execution_is_unchanged() {
    let mut state = delivery();
    let original = state.review_target().unwrap();
    let mut planning = plan();
    planning.review = Some(ReviewDelivery { execution_id: "first".into() });
    append(&mut state, rename());
    assert!(state.may_start_review(&planning, Some(&original)));
    assert!(!state.may_start_review(&planning, None));
    for replace in ["publication", "question"] {
        let mut newer = state.clone();
        match replace {
            "publication" => append(
                &mut newer,
                EventKind::PublicationCompleted { head: "new".into() },
            ),
            _ => answer(&mut newer, "response"),
        }
        let fresh = newer.review_target().unwrap();
        assert_eq!(fresh.execution, original.execution);
        assert!(!original.is_current(&newer));
        assert!(!newer.may_start_review(&planning, Some(&original)));
        let mut next = plan();
        next.review = Some(ReviewDelivery { execution_id: fresh.execution.clone() });
        assert!(newer.may_start_review(&next, Some(&fresh)));
    }
    let mut active = started();
    let admitted = active.mode.compile_view().planning.clone().unwrap();
    append(&mut active, rename());
    assert!(active.planner_projection().allows_commit(&admitted));
    append(
        &mut active,
        EventKind::PublicationCompleted { head: "new".into() },
    );
    assert!(!active.planner_projection().allows_commit(&admitted));

    let failed = terminal("failed");
    let view = failed.planner_projection();
    assert!(!view.review_current(failed.event_cursor() - 1));
    assert!(view.review_current(failed.event_cursor()));
    planning.planning_id = "retry".into();
    assert!(!failed.may_start_review(&planning, None));
    planning.continued_from = Some("wrong".into());
    assert!(!failed.may_start_review(&planning, None));
    planning.continued_from = Some("audit".into());
    assert!(failed.may_start_review(&planning, None));
    assert!(!failed.may_start_review(&planning, Some(&original)));
    assert!(!terminal("passed").may_start_review(&planning, None));
}

#[test]
fn turn_outcome_matches_review_recovery_and_never_reuses_a_previous_success() {
    let mut pending = delivery();
    append(&mut pending, EventKind::Settled);
    let mut disabled = pending.clone();
    disabled.mode.compile_mut().config.as_mut().unwrap().post_task_review = false;
    let mut stopped = pending.clone();
    append(&mut stopped, EventKind::StopRequested);
    let mut retry = terminal("failed");
    answer(&mut retry, "answer");
    let mut replacement = terminal("passed");
    replacement.executions.push(execution("another"));
    append(
        &mut replacement,
        EventKind::PublicationCompleted { head: "new".into() },
    );

    for (mut state, expected) in [
        (pending, "completed"),
        (disabled, "completed"),
        (stopped, "pending"), // A Stop intent cannot certify process exit.
        (started(), "completed"),
        (terminal("rework"), "pending"),
        (terminal("approval"), "awaiting_approval"),
        (terminal("passed"), "completed"),
        (terminal("failed"), "completed"),
        (retry, "completed"),
        (replacement, "completed"),
    ] {
        let original = snapshot_metadata(&state).unwrap()["turnOutcome"].clone();
        assert_eq!(original["status"], expected);
        assert_eq!(original.get("sequence").is_none(), expected == "pending");
        append(&mut state, rename());
        assert_eq!(snapshot_metadata(&state).unwrap()["turnOutcome"], original);
        let restored: Snapshot =
            serde_json::from_value(serde_json::to_value(&state).unwrap()).unwrap();
        assert_eq!(
            snapshot_metadata(&restored).unwrap()["turnOutcome"],
            original
        );
    }
}

#[test]
fn ordinary_failed_planner_continuation_is_independent_of_graph_review() {
    for (scenario, expected) in [
        ("failure", true),
        ("interruption", true),
        ("new graph", false),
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
            "missing workspace" => planning.worktree = None,
            "different run" => planning.run_id = Some("other".into()),
            "invalid id" => planning.planning_id = "../other".into(),
            _ => {}
        }
        state.mode.compile_mut().planning_id = Some(planning.planning_id.clone());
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
            "different attempt" => state.mode.compile_mut().planning_id = Some("newer".into()),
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
fn reservations_require_the_same_unclaimed_current_delivery() {
    let state = delivery();
    let target = state.review_target().unwrap();
    let mut summary = plan();
    assert!(!state.may_start_review(&summary, Some(&target)));
    summary.review = Some(ReviewDelivery { execution_id: "another".into() });
    assert!(!state.may_start_review(&summary, Some(&target)));
    summary.review = Some(ReviewDelivery { execution_id: "first".into() });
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
            "serial" => other.entry = crate::model::RunEntry::Direct { origin: crate::model::DirectOrigin::Standalone },
            "disabled" => other.mode.compile_mut().config.as_mut().unwrap().post_task_review = false,
            "standalone" => {
                other.mode.compile_mut().standalone_execution_ids.insert("first".into());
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
fn review_events_require_only_the_delivery_identity() {
    for kind in ["planner_review_started", "planner_review_finished"] {
        let mut row = json!({"type":kind, "planning":plan()});
        if kind == "planner_review_finished" {
            row["approval_required"] = json!(false);
        }
        let error = serde_json::from_value::<EventKind>(row.clone()).unwrap_err();
        assert!(error.to_string().contains("Unsupported Planner review"));
        let mut obsolete = row.clone();
        obsolete["planning"]["acceptance"] = json!({"executionId":"first","status":"passed","items":[]});
        assert!(serde_json::from_value::<EventKind>(obsolete).is_err());

        row["planning"]["review"] = json!({"executionId":"first"});
        let event = serde_json::from_value::<EventKind>(row.clone()).unwrap();
        assert_eq!(serde_json::to_value(event).unwrap(), row);
        if kind == "planner_review_started" {
            let mut premature = row.clone();
            premature["approval_required"] = json!(false);
            assert!(serde_json::from_value::<EventKind>(premature).is_err());
        }
        row["planning"]["review"]["items"] = json!([]);
        assert!(serde_json::from_value::<EventKind>(row).is_err());
    }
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
fn a_followup_owns_its_answer_regardless_of_the_prior_review() {
    for scenario in ["failed", "passed"] {
        let mut state = terminal(scenario);
        for id in ["answer", "later"] {
            answer(&mut state, id);
            let view = snapshot_metadata(&state).unwrap();
            assert_eq!(view["turnOutcome"]["status"], "completed");
            assert_eq!(view["turnOutcome"]["notification"]["source"]["planningId"], id);
            assert!(state.review_target().is_none());
            assert!(!state.can_resume());
            assert!(state.planner_projection().continuation.is_err());
        }
    }
}

#[test]
fn review_index_live_checkpoint_tail_and_full_replay_share_the_same_ownership() {
    use crate::model::{EventKind::*, Graph};
    use crate::store::Store;
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("events.sqlite");
    let mut db = Store::open(&path).unwrap();
    let mut state = Snapshot {
        run_id: "run".into(),
        ..Default::default()
    };
    let mut job = execution("first");
    job.status = "running".into();
    job.completed_at = None;
    history::REPLAYED_EVENTS.set(0);
    db.append_batch(
        &mut state,
        vec![
            Created {
                goal: "Run the check".into(),
                graph: serde_json::from_value::<Graph>(json!({
                    "nodes":[{"id":"task","task":"Run the check"}],"edges":[]
                }))
                .unwrap(),
                config: delivery().mode.compile_view().config.clone().unwrap(),
                planning_id: None,
                planning: None,
            },
            Routed {
                plan_type: "graph".into(),
                images: None,
            },
            Approved {
                base: String::new(),
            },
            Started {
                execution: job,
                message_sequences: Some(vec![]),
                fresh_restart: false,
            },
            Finished {
                execution_id: "first".into(),
                head: String::new(),
                output: String::new(),
                output_bytes: 0,
                metrics: None,
            },
            Settled,
        ],
    )
    .unwrap();
    let mut review = plan();
    review.review = Some(ReviewDelivery { execution_id: "first".into() });
    db.append_batch(
        &mut state,
        vec![
            SharedWorkspaceReviewRequested {
                execution_id: "first".into(),
            },
            PlannerReviewStarted {
                planning: review.clone(),
            },
        ],
    )
    .unwrap();
    assert!(state.planner_projection().allows_commit(&review));
    review.fail("interrupted");
    db.append(
        &mut state,
        PlannerReviewFinished {
            planning: review,
            approval_required: false,
        },
    )
    .unwrap();
    assert!(state.planner_projection().continuation.is_ok());
    db.append_batch(
        &mut state,
        (0..256)
            .map(|n| ConversationRenamed {
                title: format!("title {n}"),
            })
            .collect(),
    )
    .unwrap();
    let boundary = state.event_cursor();
    let answer = PlanningSummary {
        planning_id: "response".into(),
        status: Some("success".into()),
        ..plan()
    };
    db.append(
        &mut state,
        GraphRevised {
            graph: None,
            planning_id: answer.planning_id.clone(),
            planning: answer,
            invalidated: vec![],
            source_head: None,
        },
    )
    .unwrap();
    let check = |current: &Snapshot| {
        let view = snapshot_metadata(current).unwrap();
        assert_eq!(view["turnOutcome"]["status"], "completed");
        assert_eq!(view["turnOutcome"]["notification"]["source"]["planningId"], "response");
        assert!(!current.run_projection().capabilities.resume.allowed);
        assert!(current.planner_projection().continuation.is_err());
        assert!(current.review_target().is_none());
    };
    check(&state);
    assert_eq!(
        history::REPLAYED_EVENTS.get(),
        0,
        "live append never refolds the prefix"
    );
    drop(db);
    let inspector = rusqlite::Connection::open(&path).unwrap();
    assert_eq!(
        inspector
            .query_row(
                "SELECT sequence FROM checkpoints WHERE run_id = 'run'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        boundary
    );
    for with_checkpoint in [true, false] {
        if !with_checkpoint {
            inspector
                .execute("DELETE FROM checkpoints WHERE run_id = 'run'", [])
                .unwrap();
        }
        let store = Store::open(&path).unwrap();
        history::REPLAYED_EVENTS.set(0);
        let mut loaded = store.load("run").unwrap();
        assert_eq!(history::REPLAYED_EVENTS.get(), state.events.len());
        assert_eq!(loaded.lifecycle, state.lifecycle);
        assert_eq!(
            loaded.indexes.review_history.read(&loaded.events),
            state.indexes.review_history.read(&state.events)
        );
        for _ in 0..32 {
            check(&loaded);
        }
        append(&mut loaded, rename());
        check(&loaded);
        assert_eq!(
            history::REPLAYED_EVENTS.get(),
            state.events.len(),
            "no new fold on reads or append"
        );
    }
}

#[test]
fn review_index_is_derived_after_deserialization_and_follows_manual_fixture_edits() {
    let original = terminal("failed");
    let wire = serde_json::to_value(&original).unwrap();
    assert!(wire.get("reviewHistory").is_none());
    let mut restored: Snapshot = serde_json::from_value(wire).unwrap();
    history::REPLAYED_EVENTS.set(0);
    for _ in 0..4 {
        assert!(restored.planner_projection().continuation.is_ok());
    }
    assert_eq!(history::REPLAYED_EVENTS.get(), restored.events.len());
    restored.events.push(Event {
        sequence: 771,
        timestamp: 0,
        kind: EventKind::PublicationCompleted {
            head: "later".into(),
        },
    });
    assert!(restored.planner_projection().continuation.is_err());
    append(
        &mut restored,
        EventKind::ConversationRenamed {
            title: "again".into(),
        },
    );
    let visited = history::REPLAYED_EVENTS.get();
    assert!(restored.planner_projection().continuation.is_err());
    assert_eq!(history::REPLAYED_EVENTS.get(), visited);
}
