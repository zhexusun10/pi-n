use super::*;
use crate::model::{Edge, Node, NodeState, Plan, Publication};
use std::collections::BTreeSet;
use batch::{DispatchTarget, Placement};
use dag::{decide, decide_pending, Action, Decision, Delivery, ProbeResult, Probes, Selection, Terminals, WorkspaceFacts};
use DispatchMode::{PublicationOnly, DeferPublication, Normal};

fn graph(names: &[&str], edges: &[(&str, &str)]) -> Snapshot {
    let mut state = Snapshot {
        lifecycle: crate::model::RunState::fixture("running", true),
        ..Default::default()
    };
    for name in names {
        state.mode.compile_mut().graph.nodes.push(Node {
            id: (*name).into(),
            task: (*name).into(),
            isolated_workspace: None,
        });
        state.nodes.insert((*name).into(), NodeState::default());
    }
    for &(from, to) in edges {
        state.mode.compile_mut().graph.edges.push(Edge {
            from: from.into(),
            to: to.into(),
            feedback: false,
        });
    }
    state
}

fn ids(names: &[&str]) -> BTreeSet<String> {
    names.iter().map(|name| (*name).to_owned()).collect()
}

fn decision(state: &Snapshot, slots: usize) -> Decision {
    decide(
        state,
        &BTreeSet::new(),
        slots,
    )
}

fn input(source_running: bool, missing_base: bool) -> WorkspaceFacts {
    WorkspaceFacts {
        source_running,
        missing_base,
        retained: BTreeSet::new(),
        retry_clear: BTreeSet::new(),
    }
}

fn names(nodes: &[Node]) -> Vec<&str> {
    nodes.iter().map(|node| node.id.as_str()).collect()
}

fn append(state: &mut Snapshot, kind: crate::model::EventKind) {
    let sequence = state.event_cursor() + 1;
    crate::model::apply(state, &crate::model::Event { sequence, timestamp: 1, kind });
}

fn direct() -> Snapshot {
    let mut state = Snapshot::default();
    append(&mut state, crate::model::EventKind::DirectOpened {
        goal: "same".into(),
        config: serde_json::from_value(serde_json::json!({
            "repository": "repo", "model": "mock/one"
        })).unwrap(),
        images: None,
        literal_slash: false,
        origin: crate::model::DirectOrigin::Standalone,
    });
    state
}

#[test]
fn same_task_requires_its_own_entry_admission() {
    use crate::model::EventKind;
    use ExecutionStrategy::*;
    let mut direct = direct();
    let mut graph = Snapshot::default();
    let route = |state: &Snapshot| ExecutionStrategy::select(state, Normal);
    assert_eq!(route(&graph), Wait);
    assert!(direct.mode.compile_view().graph.nodes.is_empty() && direct.mode.compile_view().plan.is_none());
    let task = direct.direct_node().unwrap();
    assert_eq!(task.id, "task");
    assert_eq!(task.task, direct.original_goal);
    assert_eq!(task.isolated_workspace, None);
    append(&mut graph, EventKind::Created {
        goal: "same".into(),
        graph: crate::model::Graph { nodes: vec![task.clone()], edges: vec![] },
        config: serde_json::from_value(serde_json::json!({
            "repository": "repo", "model": "mock/one"
        })).unwrap(),
        planning_id: None, planning: None,
    });
    assert_eq!(route(&graph), Wait);
    assert_eq!(route(&direct), Direct(DirectStep::Start(task.clone())));
    assert!(!direct.approved());
    append(&mut graph, EventKind::Approved { base: String::new() });
    assert_eq!(route(&graph), Dag);
    assert!(graph.approved());
    for state in [&mut graph, &mut direct] {
        let allowed = route(state);
        append(state, EventKind::StopRequested);
        assert_eq!(route(state), Wait);
        append(state, EventKind::Paused { paused: true });
        assert_eq!(route(state), Wait);
        append(state, EventKind::Paused { paused: false });
        assert_eq!(route(state), allowed);
    }
}

#[test]
fn direct_slot_waits_for_retired_writers_and_settles_only_once() {
    use ExecutionStrategy::*;
    let mut state = direct();
    let route = |state: &Snapshot| ExecutionStrategy::select(state, Normal);
    state.nodes.get_mut("task").unwrap().status = "dirty".into();
    state.executions.push(serde_json::from_value(serde_json::json!({
        "id":"old", "node":"task", "sessionId":"s", "revision":1, "attempt":1,
        "status":"running", "worktree":"repo", "before":"", "startedAt":1
    })).unwrap());
    state.superseded_execution_ids.push("old".into());
    assert_eq!(route(&state), Wait);
    state.executions[0].status = "failed".into();
    assert_eq!(route(&state), Direct(DirectStep::Start(state.direct_node().unwrap())));
    state.nodes.get_mut("task").unwrap().status = "running".into();
    assert_eq!(route(&state), Wait);
    for status in ["completed", "failed", "blocked"] {
        let mut terminal = state.clone();
        terminal.nodes.get_mut("task").unwrap().status = status.into();
        assert_eq!(route(&terminal), Direct(DirectStep::Settle));
        append(&mut terminal, crate::model::EventKind::Settled);
        assert_eq!(route(&terminal), Wait);
    }
}

#[test]
fn route_distinguishes_live_planner_delivery_from_new_work() {
    use ExecutionStrategy::*;
    let direct = direct();
    for mode in [Normal, DeferPublication, PublicationOnly] {
        assert_eq!(ExecutionStrategy::select(&direct, mode),
            Direct(DirectStep::Start(direct.direct_node().unwrap())));
    }
    let mut state = graph(&["root"], &[]);
    for (mode, phase, paused, expected) in [
        (Normal, RunPhase::Running, false, Dag),
        (PublicationOnly, RunPhase::Running, false, Dag),
        (PublicationOnly, RunPhase::NeedsAttention, false, Wait),
        (Normal, RunPhase::LaunchingResult, false, Wait),
        (Normal, RunPhase::Running, true, Wait),
    ] {
        state.paused = paused;
        state.phase = phase;
        assert_eq!(ExecutionStrategy::select(&state, mode), expected);
    }
    state.paused = false;
    let ranked = dag::rank(
        &state,
        decision(&state, 1),
        ids(&["root"]),
        Probes::default(),
    );
    assert!(matches!(
        ranked.select(&state, PublicationOnly, &[], input(false, false), false),
        Selection::CheckTerminals
    ));
}

#[test]
fn publication_consumes_only_ranked_readers_and_rechecks_all_private_heads() {
    let mut state = graph(
        &["producer", "a", "b", "c"],
        &[("producer", "a"), ("producer", "b"), ("producer", "c")],
    );
    let producer = state.nodes.get_mut("producer").unwrap();
    producer.status = "completed".into();
    producer.head = Some("input".into());
    let ranked = dag::rank(&state, decision(&state, 2), ids(&[]), Probes::default());
    let demand = ranked.demand(&state, &ids(&["a"]));
    assert_eq!(demand.scope, ids(&["producer"]));
    assert_eq!(demand.consumers, ["b"]);
    assert_eq!(ranked.demand(&state, &ids(&[])).consumers, ["a", "b"]);
    let parents = vec!["producer".into()];
    for published in [false, true] {
        if published {
            state.mode.compile_mut().published.heads.push("input".into());
        }
        let check = batch::admission_heads(&state, &parents, "a", DispatchTarget::SharedSource);
        assert_eq!(check.is_ok(), published);
    }
    state
        .nodes
        .get_mut("a")
        .unwrap()
        .feedback_inputs
        .insert("sender".into(), "review".into());
    assert!(batch::admission_heads(&state, &parents, "a", DispatchTarget::SharedSource).is_err());
    assert_eq!(
        batch::admission_heads(&state, &parents, "a", DispatchTarget::Private).unwrap(),
        ["review"]
    );
    assert!(batch::admission_heads(&state, &parents, "a", DispatchTarget::Direct).is_err());
    assert!(batch::admission_heads(&direct(), &[], "task", DispatchTarget::Direct).unwrap().is_empty());
}

#[test]
fn publication_reserves_its_consumer_but_allows_disjoint_private_work() {
    let mut state = graph(
        &["parent", "reader", "dependent", "peer", "extra"],
        &[("parent", "reader"), ("parent", "dependent")],
    );
    let parent = state.nodes.get_mut("parent").unwrap();
    parent.status = "completed".into();
    parent.head = Some("pinned".into());
    state.phase = "publishing".into();
    state.mode.compile_mut().publication = Some(Publication {
        repository: String::new(),
        heads: vec!["pinned".into()],
        status: "publishing".into(),
        head: None,
        error: None,
        started_at: 1,
        completed_at: None,
    });
    let ranked = dag::rank(
        &state,
        decision(&state, 2),
        ids(&["dependent", "peer", "extra"]),
        Probes::default(),
    );
    let Selection::Batch(batch) = ranked.select(&state, Normal, &[], input(false, false), false)
    else {
        panic!("the independent checkout should be usable")
    };
    assert_eq!(batch.window.slots, 1);
    assert_eq!(names(&batch.window.ready), ["peer"]);
    assert_eq!(names(&batch.window.alternatives), ["extra"]);
    assert_eq!(
        dag::delivery(&state, Normal, true, false, false),
        Delivery::Wait
    );
}

#[test]
fn only_current_probes_reserve_a_slot_even_when_an_older_probe_is_draining() {
    let state = graph(&["loading", "free"], &[]);
    for valid in [false, true] {
        let probes = Probes {
            busy: true,
            preparing: ids(&["loading"]),
            reserved: if valid { ids(&["loading"]) } else { ids(&[]) },
            ..Default::default()
        };
        let ranked = dag::rank(&state, decision(&state, 1), ids(&["loading"]), probes);
        match ranked.select(&state, Normal, &[], input(false, false), false) {
            Selection::Wait if valid => {}
            Selection::Batch(batch) if !valid => assert_eq!(names(&batch.window.ready), ["free"]),
            _ => panic!("reservation mismatch"),
        }
    }
}

#[test]
fn a_sealed_peer_refills_once_during_capture_and_can_replace_a_failed_refresh() {
    let mut state = graph(&["edited", "sealed"], &[]);
    state.nodes.get_mut("edited").unwrap().turn.edit("prior".into(), crate::model::TurnIntent::Scheduled);
    let private = ids(&["edited", "sealed"]);
    for (overlap, slots, retry, expected) in [
        (false, 2, false, vec!["edited", "sealed"]),
        (true, 2, false, vec!["edited"]),
        (true, 1, false, vec!["edited"]),
        (true, 1, true, vec!["sealed"]),
    ] {
        let ranked = dag::rank(
            &state,
            decision(&state, slots),
            private.clone(),
            Probes {
                overlap,
                ..Default::default()
            },
        );
        let Selection::Batch(batch) =
            ranked.select(&state, Normal, &[], input(false, false), retry)
        else {
            panic!("expected eligible work")
        };
        assert_eq!(names(&batch.window.ready), expected);
        assert_eq!(batch.capture, !retry);
        assert_eq!(batch.sealed_fallback, retry);
        assert_eq!(
            batch.fallback(batch.capture),
            (!retry).then_some(dag::Fallback::RetrySealed)
        );
        assert_eq!(batch.fallback(false), None);
        let action = batch.resolve(
            &state,
            ProbeResult::Pending {
                shared: false,
                capture: true,
            },
        );
        assert_eq!(matches!(action, Action::Refill), overlap && slots == 2);
    }
}

#[test]
fn pending_and_failed_probes_do_not_hand_private_work_to_the_source() {
    let state = graph(&["checkout", "shared", "later", "another"], &[]);
    let private = ids(&["checkout", "another"]);
    for (outcome, expected) in [
        (
            ProbeResult::Pending {
                shared: true,
                capture: false,
            },
            vec!["shared"],
        ),
        (
            ProbeResult::Pending {
                shared: false,
                capture: true,
            },
            vec![],
        ),
        (
            ProbeResult::Fallback(dag::Fallback::SharedOnly),
            vec!["shared", "later"],
        ),
        (
            ProbeResult::Ready { limited: false },
            vec!["checkout", "shared"],
        ),
        (
            ProbeResult::Ready { limited: true },
            vec!["checkout", "shared", "later", "another"],
        ),
    ] {
        let ranked = dag::rank(
            &state,
            decision(&state, 2),
            private.clone(),
            Probes::default(),
        );
        let Selection::Batch(batch) =
            ranked.select(&state, Normal, &[], input(false, false), false)
        else {
            panic!("expected cohort")
        };
        assert_eq!(batch.fallback(false), Some(dag::Fallback::SharedOnly));
        match batch.resolve(&state, outcome) {
            Action::Wait if expected.is_empty() => {}
            Action::Admit(batch) => {
                assert_eq!(names(&batch.window.ready), expected);
                assert_eq!(batch.window.slots, 2);
                let placement = Placement::Dag {
                    private: batch.private,
                    isolated_workspaces_enabled: true,
                };
                for node in batch.window.ready {
                    let bound = placement.target(&node.id);
                    assert_eq!(bound == DispatchTarget::Private, private.contains(&node.id));
                }
            }
            _ => panic!("unexpected probe result: {outcome:?}"),
        }
    }
}

#[test]
fn source_capture_and_retained_retries_respect_independent_writers() {
    let mut state = graph(&["fresh", "retry", "source"], &[]);
    state.nodes.get_mut("retry").unwrap().turn.retry(crate::model::TurnIntent::Scheduled, crate::model::SessionMode::Continue);
    for (busy, protected, clear, expected) in [
        (true, false, false, vec!["retry"]),
        (true, true, false, vec![]),
        (true, true, true, vec!["retry"]),
        (false, false, false, vec!["fresh", "retry", "source"]),
    ] {
        let ranked = dag::rank(
            &state,
            decision(&state, 3),
            ids(&["fresh", "retry"]),
            Probes::default(),
        );
        let mut facts = input(busy, true);
        facts.retained = ids(&["retry"]);
        if clear {
            facts.retry_clear = ids(&["retry"]);
        }
        let heads = if protected {
            vec!["protected".into()]
        } else {
            vec![]
        };
        match ranked.select(&state, Normal, &heads, facts, false) {
            Selection::CheckTerminals if expected.is_empty() => {}
            Selection::Batch(batch) => assert_eq!(names(&batch.window.ready), expected),
            _ => panic!("unexpected selection"),
        }
    }
}

#[test]
fn terminal_scope_does_not_deliver_a_discarded_branch_or_settle_a_preview() {
    let mut state = graph(&["a", "b", "out", "other"], &[("a", "out"), ("b", "other")]);
    for node in state.nodes.values_mut() {
        node.status = "completed".into();
    }
    state.mode.compile_mut().plan = Some(Plan {
        terminals: vec!["out".into(), "other".into()],
        root_nodes: vec!["a".into(), "b".into()],
        warnings: vec![],
        execution_batches: vec![
            vec!["a".into(), "b".into()],
            vec!["out".into(), "other".into()],
        ],
    });
    assert_eq!(
        dag::terminals(&state, Normal, false, &ids(&[])),
        Terminals::All
    );
    assert_eq!(
        dag::terminals(&state, PublicationOnly, false, &ids(&["out"])),
        Terminals::Unaffected(ids(&["b", "other"]))
    );
    state.nodes.get_mut("a").unwrap().status = "failed".into();
    assert_eq!(
        dag::terminals(&state, Normal, false, &ids(&[])),
        Terminals::Unaffected(ids(&["b", "other"]))
    );
    assert_eq!(
        dag::terminals(&state, Normal, true, &ids(&[])),
        Terminals::Wait
    );
    for (mode, heads, quiescent, capturing, expected) in [
        (Normal, true, false, false, Delivery::Publish),
        (Normal, false, true, false, Delivery::Settle),
        (Normal, false, false, false, Delivery::Wait),
        (Normal, true, false, true, Delivery::Wait),
        (PublicationOnly, false, true, false, Delivery::Wait),
        (DeferPublication, true, true, false, Delivery::Wait),
    ] {
        assert_eq!(
            dag::delivery(&state, mode, heads, quiescent, capturing),
            expected
        );
    }
}

#[test]
fn pending_feedback_fences_only_possible_rework_and_its_readers() {
    let mut state = graph(
        &["target", "review", "reader", "consumer", "free"],
        &[("target", "reader"), ("review", "consumer")],
    );
    state.mode.compile_mut().graph.edges.push(Edge {
        from: "review".into(),
        to: "target".into(),
        feedback: true,
    });
    state.mode.compile_mut().config = Some(
        serde_json::from_value(serde_json::json!({
            "repository": "unused", "model": "test/model", "maxParallel": 5, "maxFeedback": 1,
            "feedbackEnabled": true,
        }))
        .unwrap(),
    );
    let review = crate::model::PendingFeedback {
        execution_id: "verdict".into(),
        from: "review".into(),
        to: "target".into(),
        source_head: String::new(),
        target_head: None,
        target_revision: 1,
        target_execution_id: Some("writer".into()),
        accepted: false,
        output_offset: 0,
        output_bytes: 0,
    };
    for (queued, accepted, spent, expected) in [
        (false, false, false, vec!["free"]),
        (true, false, false, vec!["free"]),
        (true, true, false, vec!["target", "free"]),
        (true, false, true, vec!["target", "free"]),
    ] {
        state.mode.compile_mut().feedback.pending = if queued {
            vec![crate::model::PendingFeedback {
                accepted,
                ..review.clone()
            }]
        } else {
            vec![]
        };
        state.mode.compile_mut().feedback.counts.insert(
            crate::model::feedback_key("review", "target"),
            usize::from(spent),
        );
        let pending = if queued { &[][..] } else { &["review"][..] };
        let decision = decide_pending(&state, pending, 5);
        assert_eq!(names(&decision.ready), expected);
        let held = feedback::held_nodes(&state, pending);
        assert!(held.contains("review") && held.contains("consumer"));
        assert_eq!(held.contains("reader"), !(accepted || spent));
        assert!(
            decision.blocked.is_empty(),
            "pending input must never be recorded as failure"
        );
    }
}
