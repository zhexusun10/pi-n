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

fn direct_opening(origin: crate::model::DirectOrigin) -> E {
    E::DirectOpened {
        goal: "work".into(),
        config: serde_json::from_value(json!({"repository":"repo","model":"mock/one"})).unwrap(),
        origin,
        images: None,
        literal_slash: false,
    }
}

fn direct_running() -> Vec<E> {
    vec![direct_opening(crate::model::DirectOrigin::Standalone), worker().remove(0)]
}

fn worker() -> Vec<E> {
    let execution = serde_json::from_value(json!({
        "id":"e", "node":"task", "sessionId":"s", "revision":1, "attempt":1, "status":"running",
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
            identity: Some(crate::model::InputIdentity::fixture(crate::model::InputAction::Intervene)),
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
    for (name, field) in actions.as_object().unwrap() {
        if !field.is_object() {
            continue;
        }
        let allowed = actions[name]["allowed"].as_bool().unwrap();
        assert_eq!(allowed, actions[name].get("reason").is_none(), "{name}");
    }
    let outcome = &data["turnOutcome"];
    if outcome["status"] == "pending" {
        assert!(outcome.get("sequence").is_none() && outcome.get("notification").is_none());
    }
    if let Some(notification) = outcome.get("notification") {
        assert!(matches!(outcome["status"].as_str(), Some("completed" | "awaiting_approval")));
        assert_eq!(outcome["sequence"], notification["sequence"]);
        assert!(s.observed(&s.run_id, notification["sequence"].as_i64().unwrap()));
    }
    assert_eq!(actions["continuePlanner"]["allowed"], data["canContinuePlanner"]);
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
        data["activityFacts"],
        data["canResume"],
        data["approvalSequence"],
        data["canContinuePlanner"],
        data["turnOutcome"],
        data["stopRequested"],
        data["nodes"],
        data["executionHistory"],
        data["plannerHistory"]
    ])
}

fn check_all_cuts(events: &[E]) -> Snapshot {
    let expected = fresh(events);
    let capabilities = projected(&expected);
    for i in 0..=events.len() {
        let partial = fresh(&events[..i]);
        let mut restored: Snapshot =
            serde_json::from_value(checkpoint_projection(&partial)).unwrap();
        restored.events = partial.events.clone();
        restored.rebuild_planning_turns();
        assert_eq!(projected(&restored), projected(&partial), "checkpoint {i}");
        for event in &expected.events[i..] {
            crate::model::apply_without_metrics(&mut restored, event);
        }
        restored.rebuild_run_metrics();
        assert_eq!(restored.lifecycle, expected.lifecycle, "resume at {i}");
        assert_eq!(projected(&restored), capabilities, "resume at {i}");
        // The in-memory indexes aren't checkpoint data. A cold read must
        // derive the same answer even without an explicit warm-up.
        let cold: Snapshot = serde_json::from_value(serde_json::to_value(&restored).unwrap()).unwrap();
        assert_eq!(projected(&cold), capabilities, "cold restart after {i}");
    }
    expected
}


fn delivery(review: bool) -> Vec<E> {
    let mut events = opening();
    let E::Created { config, .. } = &mut events[0] else { unreachable!() };
    config.post_task_review = review;
    events.push(E::Approved { base: "base".into() });
    events.extend(worker().into_iter().filter(|e| !matches!(e, E::NodeMessaged { .. })));
    events
}

fn answer(id: &str) -> E {
    E::GraphRevised {
        graph: None,
        planning_id: id.into(),
        planning: PlanningSummary {
            planning_id: id.into(),
            run_id: Some("r".into()),
            status: Some("success".into()),
            ..Default::default()
        },
        invalidated: vec![],
        source_head: None,
    }
}

#[test]
fn direct_entry_owns_the_first_dispatch_without_a_proposal() {
    use crate::model::DirectOrigin::*;
    assert!(!check_all_cuts(&[]).execution_admitted());
    let graph = check_all_cuts(&opening());
    assert!(!graph.execution_admitted());
    assert!(graph.approvable_draft());
    assert_eq!(graph.mode.compile_view().graph.nodes[0].id, "task");
    for origin in [Standalone, HomePrompt, HomePrepared, Imported] {
        let mut events = vec![direct_opening(origin)];
        let state = check_all_cuts(&events);
        assert_eq!(state.direct_origin(), Some(origin));
        assert_eq!(state.plan_type(), Some("serial"));
        assert!(state.execution_admitted() && !state.approved());
        assert_eq!(state.phase, RunPhase::Running);
        assert_eq!(state.nodes["task"].status, "waiting");
        assert!(state.mode.compile().is_none() && state.mode.direct().is_some());
        assert_eq!(checkpoint_projection(&state)["isolatedWorkspaces"], false);
        assert!(state.executions.is_empty() && state.mode.compile_view().plan.is_none());
        assert!(state.mode.compile_view().config.is_none() && state.mode.compile_view().graph.nodes.is_empty());
        assert!(state.direct_config().is_some());
        let projection = state.projected_plan();
        assert_eq!(projection.as_ref().as_ref().unwrap().execution_batches, vec![vec!["task"]]);
        assert!(state.mode.compile_view().planning.is_none() && state.mode.compile_view().planning_id.is_none());
        assert!(state.indexes.planning_turns.is_empty() && state.approval_sequence().is_none());
        assert!(!state.approvable_draft() && !state.editable_draft());
        let wire = snapshot_metadata(&state).unwrap();
        assert!(wire.get("approved").is_none() && wire.get("approvalSequence").is_none());
        assert_eq!(wire["turnOutcome"], json!({"status":"pending"}));
        let actions = &wire["capabilities"];
        for key in ["approve", "reject", "editGraph", "addManualNode", "continuePlanner", "editPlanner"] {
            assert_eq!(actions[key]["allowed"], false, "{key}");
        }
        assert_eq!(actions["pause"]["allowed"], true);
        assert!(RunDecision::DirectDispatch.is_current(&state, 0));
        events.extend([E::Paused { paused: true }, E::StopRequested]);
        let paused = check_all_cuts(&events);
        assert!(paused.paused_direct_task() && paused.can_resume_node("task"));
        assert!(!RunDecision::DirectDispatch.is_current(&paused, 0));
        events.push(E::Paused { paused: false });
        let resumed = check_all_cuts(&events);
        assert_eq!(resumed.phase, RunPhase::Running);
        assert!(resumed.execution_admitted() && !resumed.stop_requested);
        assert!(!RunDecision::DirectDispatch.is_current(&resumed, 0));
    }
}

#[test]
fn imported_reply_is_silent_until_a_real_followup() {
    let mut events = vec![direct_opening(crate::model::DirectOrigin::Imported)];
    events.extend(worker().into_iter().filter(|e| !matches!(e, E::NodeMessaged { .. })));
    events.push(E::ConversationBranched {
        execution_id: "e".into(),
        planner_history_bytes: None,
        lineage: vec![],
        opening_timestamp: None,
        base_title: "parent".into(),
    });
    let state = check_all_cuts(&events);
    assert_eq!(snapshot_metadata(&state).unwrap()["turnOutcome"],
        json!({"status":"completed","sequence":12}));
    let mut second = worker();
    let E::Started { execution, .. } = &mut second[0] else { unreachable!() };
    execution.id = "second".into();
    execution.attempt = 2;
    let E::Finished { execution_id, .. } = &mut second[2] else { unreachable!() };
    *execution_id = "second".into();
    events.extend(second.into_iter().filter(|e| !matches!(e, E::NodeMessaged { .. })));
    let state = check_all_cuts(&events);
    assert_eq!(snapshot_metadata(&state).unwrap()["turnOutcome"]["notification"]["source"],
        json!({"kind":"execution","executionId":"second"}));
}

#[test]
fn durable_turn_matrix() {
    let mut completed = delivery(false);
    let mut cases = vec![
        ("empty", vec![]),
        ("draft", opening()),
        ("review", delivery(true)),
        ("completed", completed.clone()),
    ];
    for auto in [true, false] {
        let mut proposal = opening();
        let E::Created { config, planning, planning_id, .. } = &mut proposal[0] else { unreachable!() };
        let E::GraphRevised { planning: plan, .. } = answer("p") else { unreachable!() };
        *planning = Some(plan);
        *planning_id = Some("p".into());
        config.auto_approve = auto;
        cases.push((if auto { "auto" } else { "manual" }, proposal));
    }
    let mut direct = direct_running();
    direct.push(E::ExecutionStopRequested { execution_ids: vec!["e".into()] });
    cases.push(("draining", direct.clone()));
    direct.push(E::Failed {
        node: "task".into(), execution_id: Some("e".into()), error: "stopped by user".into(),
        output_bytes: 0, metrics: None,
    });
    direct.push(E::Settled);
    cases.push(("failure", direct));
    completed.push(E::PublicationStarted { repository: "repo".into(), heads: vec!["result".into()] });
    completed.push(E::PublicationCompleted { head: "published".into() });
    cases.push(("publication", completed.clone()));
    completed.push(E::ConversationRenamed { title: "renamed".into() });
    cases.push(("renamed", completed.clone()));
    completed.push(E::Settled);
    cases.push(("duplicate", completed.clone()));
    completed.push(answer("old"));
    cases.push(("answer", completed.clone()));
    completed.push(E::PlannerConversationEdited {
        first_turn: false, instruction: "new".into(), old_instruction: "previous".into(),
        literal_slash: false, selected_version: None, from_message_timestamp: None,
        from_occurrence: None,
        planner_cut: crate::model::PlannerCut {
            removed_planning_ids: ["old".into()].into(), ..Default::default()
        }.for_attempt("new"),
    });
    cases.push(("cut", completed.clone()));
    completed.push(answer("new"));
    cases.push(("replacement", completed.clone()));
    completed.push(answer("old"));
    cases.push(("late", completed.clone()));
    completed.push(E::StopRequested);
    cases.push(("stop", completed));
    for (case, events) in cases {
        let state = check_all_cuts(&events);
        let data = snapshot_metadata(&state).unwrap();
        let (status, sequence, source) = match case {
            "empty" | "draining" | "cut" | "stop" => ("pending", None, None),
            "draft" | "auto" => ("awaiting_approval", Some(3), None),
            "manual" => ("awaiting_approval", Some(3), Some("p")),
            "failure" => ("failed", Some(15), None),
            "completed" | "review" => ("completed", Some(18), Some("e")),
            "publication" | "renamed" | "duplicate" => ("completed", Some(24), Some("e")),
            "answer" => ("completed", Some(33), Some("old")),
            "replacement" | "late" => ("completed", Some(39), Some("new")),
            _ => unreachable!(),
        };
        let mut expected = json!({"status": status});
        if let Some(sequence) = sequence {
            expected["sequence"] = json!(sequence);
        }
        if let Some(id) = source {
            let source = if id == "e" {
                json!({"kind":"execution","executionId":id})
            } else {
                json!({"kind":"planning","planningId":id})
            };
            expected["notification"] = json!({"sequence":sequence,"source":source});
        }
        assert_eq!(data["turnOutcome"], expected, "{case}");
        if case == "failure" {
            assert_eq!(data["nodes"]["task"]["failureKind"], "unknown");
            assert_eq!(data["executions"][0]["status"], "failed");
            assert_eq!(data["executions"][0]["failureKind"], "unknown");
        }
        if case == "review" {
            assert_eq!(data["capabilities"]["resume"]["allowed"], false);
        }
    }
}

#[test]
fn version_is_bound_to_the_run_not_the_visible_tail_or_draft() {
    let mut state = fresh(&opening());
    let draft = state.approval_sequence().unwrap();
    let hidden = state.event_cursor() + 3;
    state.events.push(Event {
        sequence: hidden, timestamp: 0,
        kind: E::Output { execution_id: "old".into(), text: "hidden".into() },
    });
    state.rebuild_planning_turns();
    let data = snapshot_metadata(&state).unwrap();
    assert_eq!(data["capabilities"]["version"], hidden);
    assert_eq!(data["events"].as_array().unwrap().last().unwrap()["sequence"], hidden - 3);
    assert_eq!(data["approvalSequence"], draft);
    assert!(draft < hidden - 3);
    assert!(state.observed("r", draft) && state.observed("r", hidden));
    assert!(RunDecision::Draft.is_current(&state, draft));
    assert!(!state.observed("r", hidden - 1) && !state.observed("other", hidden));
    for (owner, version) in [("", hidden), (" ", hidden), ("../other", hidden), ("r", 0), ("r", -1), ("r", i64::MAX)] {
        let mut invalid = state.clone();
        invalid.run_id = owner.into();
        invalid.events.last_mut().unwrap().sequence = version;
        let data = snapshot_metadata(&invalid).unwrap();
        assert!(!invalid.approvable_draft());
        for action in data["capabilities"].as_object().unwrap().values().filter(|v| v.is_object()) {
            assert_eq!(action, &json!({"allowed":false,"reason":"no_run"}));
        }
    }
}

#[test]
fn retired_attempts_and_partial_logs_never_become_new_answers() {
    for end_offset in [None, Some(0), Some(12)] {
        let mut events = delivery(false);
        events.push(answer("retired"));
        events.push(E::PlannerConversationEdited {
            first_turn: false, instruction: "replacement".into(), old_instruction: "previous".into(),
            literal_slash: false, selected_version: None, from_message_timestamp: None, from_occurrence: None,
            planner_cut: crate::model::PlannerCut {
                prefix: Some(crate::model::PlannerPrefix {
                    planning_id: "retired".into(), request_id: None, end_offset,
                }),
                ..Default::default()
            }.for_attempt("current"),
        });
        events.push(answer("retired"));
        let cut = check_all_cuts(&events);
        assert_eq!(snapshot_metadata(&cut).unwrap()["turnOutcome"], json!({"status":"pending"}));
        events.push(answer("current"));
        let key = fresh(&events).event_cursor();
        let E::GraphRevised { mut planning, .. } = answer("retired") else { unreachable!() };
        planning.fail("aborted");
        events.extend([E::PlannerTurnAborted { planning }, answer("current"), worker().remove(2)]);
        let E::GraphRevised { mut planning, .. } = answer("retired") else { unreachable!() };
        planning.status = Some("running".into());
        events.push(E::PlannerTurnProgress { planning });
        let state = check_all_cuts(&events);
        let projected = snapshot_metadata(&state).unwrap();
        assert_eq!(projected["turnOutcome"], json!({
            "status":"completed", "sequence":key,
            "notification":{"sequence":key,"source":{"kind":"planning","planningId":"current"}}
        }));
        assert_eq!(projected["canContinuePlanner"], false);
        assert_eq!(projected["planningId"], "current");
        assert_eq!(projected["activityFacts"]["plannerRunning"], false);
    }
}

#[test]
fn source_is_optional_and_must_belong_to_the_settled_run() {
    let mut events = delivery(false);
    let mut foreign = answer("foreign");
    let E::GraphRevised { planning, .. } = &mut foreign else { unreachable!() };
    planning.run_id = Some("other".into());
    events.push(foreign);
    let data = snapshot_metadata(&check_all_cuts(&events)).unwrap();
    assert!(data["turnOutcome"].get("notification").is_none());
    events.push(E::PublicationCompleted { head: "published".into() });
    let state = check_all_cuts(&events);
    assert_eq!(snapshot_metadata(&state).unwrap()["turnOutcome"]["notification"],
        json!({"sequence":state.event_cursor()}));
    let E::Started { mut execution, .. } = worker().remove(0) else { unreachable!() };
    execution.node = "merger".into();
    execution.merger_target = Some(crate::model::MergerTarget::Publication);
    execution.id = "merge".into();
    events.push(E::MergerStarted { execution });
    events.push(E::MergerFinished {
        execution_id: "merge".into(), head: "final".into(), output_bytes: 0, metrics: None,
    });
    let state = check_all_cuts(&events);
    assert_eq!(snapshot_metadata(&state).unwrap()["turnOutcome"]["notification"]["source"],
        json!({"kind":"execution","executionId":"merge"}));
}

#[test]
fn literal_merger_worker_keeps_its_terminal_evidence_after_the_merger_finishes() {
    let mut events = delivery(false);
    let E::Created { graph, .. } = &mut events[0] else { unreachable!() };
    graph.nodes[0].id = "merger".into();
    let E::Started { execution, .. } = &mut events[3] else { unreachable!() };
    execution.node = "merger".into();
    let repair = crate::model::Execution {
        id: "repair".into(), merger_target: Some(crate::model::MergerTarget::Publication),
        ..execution.clone()
    };
    events.splice(4..4, [
        E::MergerStarted { execution: repair },
        E::MergerFinished {
            execution_id: "repair".into(), head: "result".into(), output_bytes: 0, metrics: None,
        },
    ]);
    let data = snapshot_metadata(&check_all_cuts(&events)).unwrap();
    assert_eq!(data["turnOutcome"]["notification"]["source"]["executionId"], "e");
    events[6] = E::Failed {
        node: "merger".into(), execution_id: Some("e".into()),
        error: crate::model::ExecutionFailure::new(crate::model::FailureKind::Protocol, "finished"),
        output_bytes: 0, metrics: None,
    };
    let data = snapshot_metadata(&check_all_cuts(&events)).unwrap();
    assert_eq!(data["turnOutcome"]["status"], "failed");
    assert!(data["turnOutcome"].get("notification").is_none());
}

#[test]
fn missing_workspace_changes_admission_not_replayed_permissions() {
    let temp = tempfile::tempdir().unwrap();
    let slot = temp.path().join("private");
    let mut events = delivery(false)[..4].to_vec();
    let E::Started { execution, .. } = &mut events[3] else { unreachable!() };
    execution.worktree = slot.to_string_lossy().into_owned();
    events.extend([
        E::Prepared { execution_id: "e".into(), head: "base".into() },
        E::Failed {
            node: "task".into(), execution_id: Some("e".into()), error: "offline".into(),
            output_bytes: 0, metrics: None,
        },
        E::BatchHandoffRequested { recovery_execution_ids: vec![], consumers: vec![] },
        E::PublicationStarted {
            repository: temp.path().to_string_lossy().into_owned(), heads: vec!["other".into()],
        },
    ]);
    let state = check_all_cuts(&events);
    let before = projected(&state);
    assert!(state.can_resume_node("task"));
    assert!(!state.retry_workspace_available("task"));
    std::fs::create_dir(&slot).unwrap();
    assert!(state.retry_workspace_available("task"));
    assert_eq!(projected(&state), before);
    assert_eq!(projected(&fresh(&events)), before);
}

#[test]
fn typed_stop_and_failed_signal_are_not_interchangeable() {
    use crate::model::{ExecutionFailure, FailureKind};
    let mut direct = direct_running();
    direct.extend([E::Paused { paused: true }, E::StopRequested,
        E::ExecutionStopRequested { execution_ids: vec!["e".into()] }]);
    let pending = check_all_cuts(&direct);
    assert_eq!(snapshot_metadata(&pending).unwrap()["turnOutcome"], json!({"status":"pending"}));
    for (kind, expected) in [
        (FailureKind::UserStopped, "stopped"),
        (FailureKind::Persistence, "failed"),
        (FailureKind::HostInterrupted, "failed"),
    ] {
        let mut events = direct.clone();
        events.push(E::Failed {
            node: "task".into(), execution_id: Some("e".into()),
            error: ExecutionFailure::new(kind, "stopped by user"), output_bytes: 0, metrics: None,
        });
        let data = snapshot_metadata(&check_all_cuts(&events)).unwrap();
        assert_eq!(data["turnOutcome"], json!({"status":expected, "sequence":18}));
        assert_eq!(data["nodes"]["task"]["failureKind"], json!(kind));
    }
}

#[test]
fn launch_generation_owns_the_barrier_not_the_reply() {
    let result = json!({
        "domain":{"platform":"mock","arch":"test","baseline":"a","policy":"p","contract":"c"},
        "codeRef":"code","environmentRef":"env","launchRef":"launch",
        "layout":"workspace","generation":"v1","selectedFrom":[]
    });
    let mut events = delivery(false);
    events.push(E::ResultExecutionStarted {
        input: serde_json::from_value(result.clone()).unwrap(), args: vec![],
    });
    let stale = E::ResultExecutionFailed { generation: "v0".into(), error: "late".into() };
    events.push(stale.clone());
    let pending = check_all_cuts(&events);
    assert_eq!(snapshot_metadata(&pending).unwrap()["turnOutcome"], json!({"status":"pending"}));
    events.push(E::ResultExecutionFinished {
        descriptor: serde_json::from_value(json!({
            "schema":1,"runId":"r","workspace":"workspace","result":result,
            "entries":[{"name":"task","result":result,"workspace":"workspace"}],
            "config":{"mode":"native","platform":"mock","arch":"test","scopes":[],
                "layout":"fixed","launch":{"entry":"mock","path":[],"shell":"mock"},"baseline":[]}
        })).unwrap(),
    });
    events.push(E::Settled);
    let seen = fresh(&events).event_cursor();
    events.extend([stale, E::ResultExecutionFailed { generation: "v1".into(), error: "late".into() }]);
    let state = check_all_cuts(&events);
    assert!(RunDecision::Scheduling.is_current(&state, seen));
    assert_eq!(snapshot_metadata(&state).unwrap()["turnOutcome"], json!({
        "status":"completed", "sequence":seen,
        "notification":{"sequence":seen, "source":{"kind":"execution","executionId":"e"}}
    }));
}

#[test]
fn vocabulary_matches_the_serialized_dtos_without_aliases_or_duplicate_actions() {
    fn check<T: Serialize + TS>(variants: &[T]) {
        let names: Vec<_> = variants.iter().map(|v| serde_json::to_string(v).unwrap()).collect();
        assert_eq!(names.len(), names.iter().collect::<std::collections::BTreeSet<_>>().len());
        assert_eq!(T::inline(), names.join(" | "));
    }
    check(CapabilityReason::ALL);
    check(crate::model::FailureKind::ALL);
    check(crate::model::TurnStatus::ALL);

    // A duplicate serde key would collapse in Value (and hence the tuples).
    let home = Snapshot::default();
    let capabilities = home.run_projection().capabilities;
    let object = serde_json::to_value(&capabilities).unwrap();
    assert_eq!(serde_json::to_vec(&capabilities).unwrap().len(), object.to_string().len());
    assert_eq!(crate::api_contract::run_vocabulary(),
        include_str!("../../../engine/contracts/run-vocabulary.generated.ts"));
}

#[test]
fn wire_evidence_inlines_the_tagged_source() {
    let outcome = crate::model::TurnOutcome::decl();
    for field in ["notification?", "source?", "planningId", "executionId", "sequence: number"] {
        assert!(outcome.contains(field), "{field}: {outcome}");
    }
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
        review: Some(crate::model::ReviewDelivery { execution_id: "e".into() }),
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
