//! Serial Runs never owe graph review. Pi-only Direct has no Run (see ACP tests).
use super::*;
use crate::model::EventKind as E;
use ambient_hooks::internal;

mod observation;

#[test]
fn headless_compile_uses_the_browser_turn_outcome() {
    let state = Snapshot {
        run_id: "run".into(),
        lifecycle: RunState::fixture("completed", true),
        original_goal: "Check the result".into(),
        mode: crate::model::CompileState {
            config: Some(serde_json::from_value(json!({"repository":"project","model":"test"})).unwrap()),
            ..Default::default()
        }.into(),
        ..Default::default()
    };
    // The phase alone proves nothing. A committed answer without a graph
    // is a valid Compile turn.
    assert!(settled_result(&state).is_err());
    let mut answer = state.clone();
    apply(
        &mut answer,
        &Event {
            sequence: 1,
            timestamp: 1,
            kind: EventKind::GraphRevised {
                graph: None,
                planning_id: "answer".into(),
                planning: PlanningSummary {
                    planning_id: "answer".into(),
                    run_id: Some("run".into()),
                    status: Some("success".into()),
                    ..Default::default()
                },
                invalidated: vec![],
                source_head: None,
            },
        },
    );
    assert!(settled_result(&answer).is_ok());

    let mut missing = state;
    missing.phase = RunPhase::PublicationFailed;
    assert!(matches!(
        settled_result(&missing),
        Err(CompileError::Incomplete)
    ));
    assert!(select_turn(&missing, Some(RETRY_PUBLICATION)).is_err());
}

fn opening(mode: &str, review: bool) -> Vec<E> {
    let config: crate::model::Config = serde_json::from_value(json!({
        "repository":"project","model":"test/model",
        "autoApprove":false,"postTaskReview":review
    })).unwrap();
    if mode == "serial" {
        return vec![E::DirectOpened {
            goal: "Check the result".into(), config: config.into(), images: None,
            literal_slash: false, origin: crate::model::DirectOrigin::Standalone,
        }];
    }
    let planner = Some(PlanningSummary {
        planning_id: "proposal".into(),
        run_id: Some("run".into()),
        status: Some("success".into()),
        ..Default::default()
    });
    vec![
        E::Created {
            goal: "Check the result".into(),
            graph: serde_json::from_value(json!({
                "nodes":[{"id":"task","task":"Check the result"}],"edges":[]
            }))
            .unwrap(),
            config,
            planning_id: planner.as_ref().map(|p| p.planning_id.clone()),
            planning: planner,
        },
        E::Routed {
            plan_type: mode.into(),
            images: None,
        },
    ]
}

fn start(mode: &str, review: bool) -> Vec<E> {
    let mut events = opening(mode, review);
    if mode == "graph" {
        events.push(E::Approved { base: "base".into() });
    }
    events.push(E::Started {
        execution: serde_json::from_value(json!({
            "id":"worker","node":"task","sessionId":"worker","attempt":1,"revision":1,
            "worktree":"project","before":"base","status":"running","startedAt":1
        }))
        .unwrap(),
        message_sequences: None,
        fresh_restart: false,
    });
    events
}

fn finish() -> E {
    E::Finished {
        execution_id: "worker".into(),
        head: "result".into(),
        output: String::new(),
        output_bytes: 0,
        metrics: None,
    }
}

// Use separate temporary journals at each cut so observing an earlier seal
// cannot affect the candidate or receipt for a later case.
fn check(name: &str, events: &[E]) -> Snapshot {
    let matrix: Value = serde_json::from_str(include_str!(
        "../../../../scripts/fixtures/entry-results.json"
    ))
    .unwrap();
    let expected = &matrix[name];
    let status = expected["status"].as_str().unwrap();
    let notice = expected.get("notice");
    let root = tempfile::tempdir().unwrap();
    let mut rt = Runtime::open(root.path()).unwrap();
    fs::File::create_new(root.path().join("ambient-hooks.sqlite")).unwrap();
    rt.store.producer = Some(Box::new(internal::Turns(root.path().into())));
    let mut state = Snapshot {
        run_id: "run".into(),
        ..Default::default()
    };
    rt.store.append_batch(&mut state, events.to_vec()).unwrap();
    rt.replace_state(rt.store.load("run").unwrap()).unwrap();
    let wire = snapshot_metadata(&rt.state).unwrap();
    let outcome = &wire["turnOutcome"];
    assert_eq!(wire["eventCursor"], wire["capabilities"]["version"]);
    assert_eq!(wire["capabilities"]["runId"], state.run_id);
    assert_eq!(outcome["status"], status, "{name}: {outcome}");
    let notification = outcome.get("notification");
    assert_eq!(notification.is_some(), notice.is_some(), "{name}");
    if let Some(notice) = notice {
        let source = &outcome["notification"]["source"];
        assert_eq!(outcome["notification"]["sequence"], outcome["sequence"]);
        let expected = if notice == true {
            // Retrying publication delivers the saved files without another reply.
            Value::Null
        } else if notice == "worker" {
            json!({"kind":"execution","executionId":notice})
        } else {
            json!({"kind":"planning","planningId":notice})
        };
        assert_eq!(source, &expected, "{name}");
    }
    let frame = result_frame(settled_result(&rt.state));
    assert_eq!(frame, result_frame(settled_result(&state)));
    assert_eq!(snapshot_metadata(&state).unwrap(), wire, "{name}: continuous");
    rt.store.check_replay_cuts(&state, |i, replay| {
        assert_eq!(snapshot_metadata(replay).unwrap(), wire, "{name}: checkpoint {i}");
        assert_eq!(result_frame(settled_result(replay)), frame, "{name}: checkpoint {i}");
    });
    // Diagnostics are not the contract. Feed the same typed frame into
    // the JS adapters with deliberately misleading text.
    let mut typed = frame.clone();
    typed.as_object_mut().unwrap().remove("error");
    assert_eq!(typed, expected["frame"], "{name}");
    let code = &frame["code"];
    let publication = select_turn(&state, Some(RETRY_PUBLICATION)).ok();
    assert_eq!(
        publication.is_some(),
        wire["capabilities"]["retryPublication"]["allowed"] == true
    );
    assert_eq!(publication.is_some(), code == "publication_failed");
    let message = frame["error"].as_str().unwrap_or_default();
    assert_eq!(message.contains(RETRY_PUBLICATION), code == "publication_failed");
    if code == "execution_failed" {
        assert_eq!(frame["failureKind"], wire["executions"][0]["failureKind"]);
        assert_eq!(frame["failureKind"], wire["nodes"]["task"]["failureKind"]);
    }

    internal::seal_turn(&rt).unwrap();
    internal::seal_turn(&rt).unwrap();
    let rows = rt.store.deliveries("ambient.turn", 2).unwrap();
    let hook = if matches!(status, "pending" | "awaiting_approval") {
        assert!(rows.is_empty(), "{name}");
        Value::Null
    } else {
        assert_eq!(rows.len(), 1, "{name}");
        let row = &rows[0];
        assert_eq!(row.run, b"run");
        assert_eq!(row.sequence, outcome["sequence"]);
        let seal: Value = serde_json::from_slice(&row.seal).unwrap();
        assert_eq!(seal["status"], status);
        json!({"sequence":row.sequence,"status":seal["status"]})
    };
    println!(
        "ENTRY_SAMPLE {}",
        json!({"case":name,"wire":wire,"frame":frame,"hook":hook})
    );
    state
}

#[test]
fn entry_matrix_approval_review_retry_and_notification() {
    check("manual", &opening("graph", true));
    let mut events = start("graph", true);
    check("approved", &events);
    events.extend([finish(), E::Settled]);
    check("delivered", &events);
    let mut disabled = start("graph", false);
    disabled.extend([finish(), E::Settled]);
    check("disabled", &disabled);
    disabled.push(E::StopRequested);
    check("stop-intent", &disabled);

    let mut review = PlanningSummary {
        planning_id: "audit".into(),
        plan_type: Some("graph".into()),
        run_id: Some("run".into()),
        worktree: Some("project".into()),
        status: Some("running".into()),
        review: Some(ReviewDelivery { execution_id: "worker".into() }),
        ..Default::default()
    };
    events.extend([
        E::SharedWorkspaceReviewRequested {
            execution_id: "worker".into(),
        },
        E::PlannerReviewStarted {
            planning: review.clone(),
        },
    ]);
    check("reviewing", &events);
    let mut interruption = review.clone();
    interruption.fail("publication_failed /retry-publication");
    events.push(E::PlannerReviewFinished {
        planning: interruption,
        approval_required: false,
    });
    check("unverified", &events);
    let mut followup = events.clone();
    followup.push(E::GraphRevised {
        graph: None,
        invalidated: vec![],
        source_head: None,
        planning_id: "answer".into(),
        planning: PlanningSummary {
            planning_id: "answer".into(),
            run_id: Some("run".into()),
            status: Some("success".into()),
            ..Default::default()
        },
    });
    check("followup", &followup);
    review.continued_from = Some("audit".into());
    review.planning_id = "retry".into();
    events.push(E::PlannerReviewStarted {
        planning: review.clone(),
    });
    check("retry", &events);
    review.status = Some("success".into());
    events.push(E::PlannerReviewFinished {
        planning: review,
        approval_required: false,
    });
    events.push(E::ConversationRenamed {
        title: "after review".into(),
    });
    check("verified", &events);
}

#[test]
fn entry_matrix_direct_and_graph_share_typed_execution_evidence() {
    for mode in ["serial", "graph"] {
        let mut events = start(mode, true);
        if mode == "serial" {
            let mut direct = events.clone();
            direct.extend([finish(), E::Settled]);
            let state = check("direct", &direct);
            assert!(state.execution_admitted() && !state.approved());
            assert!(state.review_target().is_none());
        }
        // The Run-wide command commits a hold and both intents. Neither
        // the hold nor a later settlement can replace the typed exit cause.
        events.extend([
            E::Paused { paused: true },
            E::StopRequested,
            E::ExecutionStopRequested {
                execution_ids: vec!["worker".into()],
            },
        ]);
        check("draining", &events);
        for kind in [
            FailureKind::UserStopped,
            FailureKind::Protocol,
            FailureKind::Unknown,
        ] {
            let mut failed = events.clone();
            failed.extend([
                E::Failed {
                    node: "task".into(),
                    execution_id: Some("worker".into()),
                    error: ExecutionFailure::new(kind, "User stopped; /retry-review"),
                    output_bytes: 0,
                    metrics: None,
                },
                E::Settled,
            ]);
            let state = check(&format!("{kind:?}"), &failed);
            assert_eq!(state.nodes["task"].failure_kind, Some(kind));
        }
    }
}

#[test]
fn parallel_compile_preserves_failure_across_sibling_completion_and_retry() {
    for fail_first in [true, false] {
        let mut events = start("graph", false);
        let E::Created { graph, .. } = &mut events[0] else { unreachable!() };
        let mut sibling = graph.nodes[0].clone();
        sibling.id = "peer".into();
        graph.nodes.push(sibling);
        let mut peer = events.last().unwrap().clone();
        let E::Started { execution, .. } = &mut peer else { unreachable!() };
        execution.node = "peer".into();
        execution.id = "peer".into();
        execution.session_id = "peer".into();
        events.push(peer);
        let failure = E::Failed {
            node: "task".into(),
            execution_id: Some("worker".into()),
            error: ExecutionFailure::new(FailureKind::Protocol, "invalid response"),
            output_bytes: 0,
            metrics: None,
        };
        let mut success = finish();
        let E::Finished { execution_id, .. } = &mut success else { unreachable!() };
        *execution_id = "peer".into();
        events.extend(if fail_first { [failure, success] } else { [success, failure] });
        events.push(E::Settled);

        let root = tempfile::tempdir().unwrap();
        let mut rt = Runtime::open(root.path()).unwrap();
        let mut state = Snapshot { run_id: "run".into(), ..Default::default() };
        rt.store.append_batch(&mut state, events).unwrap();
        let verify = |state: &Snapshot| {
            assert!(matches!(settled_result(state), Err(CompileError::ExecutionFailed(FailureKind::Protocol))));
        };
        verify(&state);
        rt.store.check_replay_cuts(&state, |_, replay| verify(replay));

        let mut retry = start("graph", false).pop().unwrap();
        let E::Started { execution, .. } = &mut retry else { unreachable!() };
        execution.id = "retry".into();
        execution.attempt += 1;
        let mut done = finish();
        let E::Finished { execution_id, .. } = &mut done else { unreachable!() };
        *execution_id = "retry".into();
        rt.store.append_batch(&mut state, vec![retry, done, E::Settled]).unwrap();
        assert!(settled_result(&state).is_ok());
    }
}

#[test]
fn compile_checks_owner_and_role_before_admission() {
    let root = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let service = crate::server::service_responsiveness_tests::primary(root.path());
    let mut rt = service.runtime.lock().unwrap();
    let mut events = start("graph", true);
    let E::Created {
        graph, mut config, ..
    } = events.remove(0)
    else {
        unreachable!()
    };
    config.repository = project.path().to_str().unwrap().into();
    rt.create(graph, config.clone()).unwrap();
    let owner = rt.state.run_id.clone();
    events.extend([finish(), E::Settled]);
    rt.emit_outputs(events).unwrap();
    let admission = bind_turn(&mut rt, &mut config, None).unwrap();
    assert_eq!(admission.revision.as_deref(), Some(owner.as_str()));
    assert_eq!(admission.selected_turn, CompileTurn::Message);
    let current = rt.state.event_cursor();
    config.model = "test/changed".into();
    rt.store.select_run(Some("other")).unwrap();
    assert!(bind_turn(&mut rt, &mut config, None).is_err());
    rt.store.select_run(Some(&owner)).unwrap();
    assert_eq!(rt.state.event_cursor(), current);
    let direct = tempfile::tempdir().unwrap();
    let mut serial = Runtime::open(direct.path()).unwrap();
    serial.open_direct_fixture("Check the result".into(), config.clone(), None).unwrap();
    let cursor = serial.state.event_cursor();
    config.model = "test/other".into();
    assert!(bind_turn(&mut serial, &mut config, None).is_err());
    assert_eq!(
        serial
            .store
            .load(&serial.state.run_id)
            .unwrap()
            .event_cursor(),
        cursor
    );
    assert_eq!(rt.store.load(&owner).unwrap().event_cursor(), current);
    assert!(!service.driving.load(Ordering::Acquire));
}

#[test]
fn entry_matrix_only_the_failed_publication_can_be_retried() {
    let mut events = start("graph", true);
    let publish = E::PublicationStarted {
        repository: "project".into(),
        heads: vec!["result".into()],
    };
    events.extend([
        finish(),
        publish.clone(),
        E::PublicationFailed {
            error: "/retry-review".into(),
        },
    ]);
    let state = check("publication", &events);
    assert!(select_turn(&state, None).is_err());
    assert_eq!(
        select_turn(&state, Some(RETRY_PUBLICATION)).unwrap(),
        CompileTurn::RetryPublication
    );
    events.push(publish);
    check("republishing", &events);
    events.push(E::PublicationCompleted {
        head: "published".into(),
    });
    check("published", &events);
}
