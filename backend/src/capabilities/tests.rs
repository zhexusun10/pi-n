//! Generate legal orderings of independent producers. At every cut, compare
//! command permissions after checkpoint+suffix with replaying the entire log.
use super::*;
use crate::model::{apply, Event, EventKind as E, Graph, Node, PlanningSummary, RunDecision};
use crate::snapshot_view::{checkpoint_projection, snapshot_metadata};
use serde_json::{json, Value};

fn opening() -> Vec<E> {
    vec![
        E::Created {
            goal: "deliver work".into(),
            graph: Graph {
                nodes: vec![Node {
                    id: "task".into(),
                    task: "work".into(),
                    isolated_workspace: Some(true),
                }],
                edges: vec![],
            },
            config: serde_json::from_value(
                json!({"repository":"repo","model":"mock/one","postTaskReview":true}),
            )
            .unwrap(),
            planning_id: None,
            planning: None,
        },
        E::Routed {
            plan_type: "graph".into(),
            images: None,
        },
    ]
}

fn worker() -> Vec<E> {
    let execution = serde_json::from_value(json!({
        "id":"e", "node":"task", "sessionId":"s", "revision":0, "attempt":1, "status":"running",
        "worktree":"worker", "before":"base", "startedAt":5
    }))
    .unwrap();
    vec![
        E::Started {
            execution,
            message_sequences: None,
            fresh_restart: false,
        },
        E::NodeMessaged {
            node: "task".into(),
            literal_slash: false,
            instruction: "follow-up".into(),
            queued: true,
            request_id: Some("message".into()),
            images: None,
        },
        E::Finished {
            execution_id: "e".into(),
            head: "result".into(),
            output: String::new(),
            output_bytes: 0,
            metrics: None,
        },
        E::Settled,
    ]
}

fn play(state: &mut Snapshot, events: &[E]) {
    for kind in events {
        // Sequence gaps model a global journal shared by several Runs.
        let sequence = state.event_cursor() + 3;
        apply(
            state,
            &Event {
                sequence,
                timestamp: sequence as u64,
                kind: kind.clone(),
            },
        );
    }
}

fn fresh(events: &[E]) -> Snapshot {
    let mut state = Snapshot {
        run_id: "r".into(),
        ..Default::default()
    };
    play(&mut state, events);
    state
}

fn projected(s: &Snapshot) -> Value {
    let data = snapshot_metadata(s).unwrap();
    let actions = &data["capabilities"];
    assert_eq!(actions["version"], s.event_cursor());
    assert_eq!(actions["runId"], s.run_id);
    for name in [
        "approve",
        "reject",
        "pause",
        "resume",
        "continuePlanner",
        "retryPublication",
        "editGraph",
        "addManualNode",
        "editPlanner",
    ] {
        let allowed = actions[name]["allowed"].as_bool().unwrap();
        assert_eq!(allowed, actions[name].get("reason").is_none(), "{name}");
    }
    if actions["approve"]["allowed"] == true {
        assert!(s.approvable_draft() && data["approvalSequence"].is_number());
    }
    if actions["retryPublication"]["allowed"] == true {
        assert_eq!(s.phase, RunPhase::PublicationFailed);
        assert_eq!(actions["resume"]["allowed"], false);
    }
    if actions["resume"]["allowed"] == true {
        assert!(s.pause_blocker(false).is_none());
        assert_eq!(actions["pause"]["allowed"], false);
    }
    json!([
        actions,
        data["phase"],
        data["paused"],
        data["approved"],
        data["reviewState"],
        data["activityFacts"],
        data["canResume"],
        data["approvalSequence"],
        data["canContinuePlanner"]
    ])
}

fn check_all_cuts(events: &[E]) -> Snapshot {
    let expected = fresh(events);
    let capabilities = projected(&expected);
    for i in 0..=events.len() {
        let partial = fresh(&events[..i]);
        let mut restored: Snapshot =
            serde_json::from_value(checkpoint_projection(&partial)).unwrap();
        restored.events = partial.events;
        restored.rebuild_planning_turns();
        play(&mut restored, &events[i..]);
        assert_eq!(restored.lifecycle, expected.lifecycle, "resume at {i}");
        assert_eq!(projected(&restored), capabilities, "resume at {i}");
    }
    expected
}

#[test]
fn every_pause_and_publication_interleaving_retains_its_owner_at_every_checkpoint() {
    let mut prefix = opening();
    let mut work = worker().into_iter();
    prefix.extend([
        E::Approved {
            base: "base".into(),
        },
        work.next().unwrap(),
    ]);
    let rest: Vec<_> = work.collect();
    // Enumerate all positions of the ordered pair in the worker stream,
    // including adjacent controls and a late Settled from the other worker.
    for publication in [true, false] {
        for first in 0..=rest.len() {
            for second in first..=rest.len() {
                let mut events = prefix.clone();
                events.extend_from_slice(&rest[..first]);
                events.push(if publication {
                    E::PublicationStarted {
                        repository: "repo".into(),
                        heads: vec!["head".into()],
                    }
                } else {
                    E::Paused { paused: true }
                });
                events.extend_from_slice(&rest[first..second]);
                let held = fresh(&events);
                assert_eq!(
                    held.phase,
                    if publication {
                        RunPhase::Publishing
                    } else {
                        RunPhase::Paused
                    }
                );
                events.push(if publication {
                    E::PublicationFailed {
                        error: "retry".into(),
                    }
                } else {
                    E::StopRequested
                });
                events.extend_from_slice(&rest[second..]);
                let state = check_all_cuts(&events);
                assert!(state.paused);
                assert_eq!(
                    state.phase,
                    if publication {
                        RunPhase::PublicationFailed
                    } else {
                        RunPhase::Paused
                    }
                );
                assert_eq!(state.stop_requested, !publication);
            }
        }
    }
}

#[test]
fn stop_during_review_cannot_be_undone_by_a_late_answer() {
    let mut events = opening();
    events.push(E::Approved {
        base: "base".into(),
    });
    events.extend(
        worker()
            .into_iter()
            .filter(|e| !matches!(e, E::NodeMessaged { .. })),
    );
    let mut planning = PlanningSummary {
        planning_id: "review".into(),
        run_id: Some("r".into()),
        status: Some("running".into()),
        plan_type: Some("graph".into()),
        ..Default::default()
    };
    events.push(E::SharedWorkspaceReviewRequested {
        execution_id: "e".into(),
    });
    events.push(E::PlannerReviewStarted {
        planning: planning.clone(),
    });
    events.push(E::StopRequested);
    planning.fail("cancelled");
    events.push(E::PlannerReviewFinished {
        planning,
        approval_required: false,
    });
    let state = check_all_cuts(&events);
    assert_eq!(state.phase, RunPhase::Paused);
    assert!(state.paused && state.stop_requested && state.review_target().is_none());
}

#[test]
fn active_decisions_are_bound_to_the_observed_proposal_and_recovery_generation() {
    let mut events = opening();
    let draft = check_all_cuts(&events);
    assert_eq!(projected(&draft)[0]["approve"]["allowed"], true);
    let seen = draft.event_cursor();
    assert!(RunDecision::Draft.is_current(&draft, seen));
    events.push(E::Rejected);
    let rejected = check_all_cuts(&events);
    assert!(!RunDecision::Draft.is_current(&rejected, seen));
    let actions = &projected(&rejected)[0];
    assert_eq!(actions["editGraph"]["allowed"], true);
    assert_eq!(actions["approve"]["allowed"], false);
    let mut events = opening();
    events.push(E::Approved {
        base: "base".into(),
    });
    events.push(worker().remove(0));
    let before = fresh(&events);
    events.extend([
        E::Paused { paused: true },
        E::ExecutionStopRequested {
            execution_ids: vec!["e".into()],
        },
    ]);
    let draining = check_all_cuts(&events);
    assert_eq!(projected(&draining)[0]["resume"]["reason"], "running");
    assert!(!RunDecision::Recovery(crate::model::RecoveryAction::Run)
        .is_current(&draining, before.event_cursor()));
    events.push(worker().remove(2));
    assert_eq!(
        projected(&check_all_cuts(&events))[0]["resume"]["allowed"],
        true
    );
}
