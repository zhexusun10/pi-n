use super::*;
use crate::server::{api_transport::Begin, commands, service_responsiveness_tests::primary};
use serde_json::{json, Value};

#[cfg(feature = "fixture")]
mod faults;
mod direct_tests;

fn direct() -> (tempfile::TempDir, Arc<Service>, String) {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    let config = serde_json::from_value(json!({"repository":temp.path(),"model":"test/model"})).unwrap();
    let mut runtime = service.runtime.lock().unwrap();
    runtime.open_direct_fixture("work".into(), config, None).unwrap();
    let id = runtime.state.run_id.clone();
    drop(runtime);
    (temp, service, id)
}

fn draft() -> (tempfile::TempDir, Arc<Service>, String) {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    let mut runtime = service.runtime.lock().unwrap();
    runtime
        .create(
            serde_json::from_value(json!({"nodes":[{"id":"task","task":"work"}],"edges":[]}))
                .unwrap(),
            serde_json::from_value(json!({"repository":temp.path(),"model":"test/model"})).unwrap(),
        )
        .unwrap();
    runtime.set_route("graph").unwrap();
    let id = runtime.state.run_id.clone();
    drop(runtime);
    (temp, service, id)
}

fn admit(service: &Arc<Service>, name: &str, body: &Value) -> (String, ReceiptGuard) {
    let owner = receipt_owner(service).unwrap();
    let token = format!(
        "{}:{}:{}",
        owner.epoch(),
        crate::model::now(),
        Uuid::new_v4()
    );
    let Begin::New(guard) =
        owner.begin(&token, commands::lookup(name).unwrap(), body, 1421, "test")
    else {
        panic!("fresh admission refused")
    };
    (token, guard)
}

fn dispatch(
    service: &Arc<Service>,
    name: &str,
    body: Value,
    guard: &mut ReceiptGuard,
) -> ApiResult<Value> {
    commands::lookup(name)
        .unwrap()
        .dispatch_admitted(service, body, Some(guard))
}

#[test]
fn event_and_receipt_survive_loss_before_http_finish_and_reopen() {
    let (root, service, run) = draft();
    let owner = receipt_owner(&service).unwrap();
    let mut tokens = Vec::new();
    for name in ["composer_rename", "composer_models", "update_unstarted_node_task", "control"] {
        let cursor = service.runtime.lock().unwrap().state.event_cursor();
        let body = match name {
            "composer_rename" => json!({"runId":run,"title":"private title"}),
            "composer_models" => json!({"runId":run,"role":"nodeAgent","settings":{"model":"private/model"}}),
            "update_unstarted_node_task" => json!({
                "runId":run,"node":"task","branchSequence":cursor,"oldTask":"work","task":"private task"
            }),
            _ => json!({"runId":run,"action":"reject","draftSequence":cursor}),
        };
        let (token, mut guard) = admit(&service, name, &body);
        let result = dispatch(&service, name, body.clone(), &mut guard).unwrap();
        assert_eq!(result["runId"], run);
        let reader = history_reader(root.path()).unwrap();
        let data = reader
            .read_receipt(&token, crate::model::now())
            .unwrap()
            .unwrap();
        assert!(!data.contains("private"));
        assert!(reader.load(&run).unwrap().event_cursor() > cursor);
        // The business command has returned, but the HTTP reply has not yet
        // been encoded. A projection error cannot turn this success into a failure.
        if name == "control" {
            guard.finish(500, &json!({"error":"projection failed"}));
        } else {
            drop(guard);
        }
        assert_eq!(owner.status(&token)["outcome"]["status"], 200);
        tokens.push((token, name, body));
    }
    drop((owner, service));
    let reopened = primary(root.path());
    let fresh = receipt_owner(&reopened).unwrap();
    for (token, name, body) in tokens {
        let status = fresh.status(&token);
        assert_eq!(status["outcome"]["projection"], "snapshot");
        assert_eq!(status["outcome"]["runId"], run);
        assert!(status["response"].is_null());
        assert!(matches!(
            fresh.begin(
                &token,
                commands::lookup(name).unwrap(),
                &body,
                1421,
                "retry"
            ),
            Begin::Reply(409, _)
        ));
    }
    let stored = reopened.runtime.lock().unwrap().store.load(&run).unwrap();
    assert_eq!(stored.phase, "rejected");
    assert_eq!(stored.title.as_deref(), Some("private title"));
    assert_eq!(stored.effective_config().unwrap().node_agent_settings().model, "private/model");
    assert_eq!(stored.mode.compile_view().graph.nodes[0].task, "private task");
}

#[test]
fn settings_commit_is_atomic_for_home_run_and_preference_only_writes() {
    for (fault, failure, expected) in [
        ("settings", "RAISE(ABORT, 'rejected settings transaction')", "rejected settings transaction"),
        ("operation_receipts", "RAISE(ABORT, 'rejected settings transaction')", "rejected settings transaction"),
        ("settings", "RAISE(IGNORE)", "Settings write did not replace"),
        ("events", "RAISE(IGNORE)", "Run event was not inserted"),
    ] {
        for scope in ["home", "run", "preferences"] {
            if fault == "events" && scope != "run" { continue; }
            let (root, service, run) = draft();
            let (mut config, cursor, before) = {
                let rt = service.runtime.lock().unwrap();
                let mut config = rt.state.mode.compile_view().config.clone().unwrap();
                config.auto_approve = false;
                rt.save_default_config(&config).unwrap();
                (config, rt.state.event_cursor(), rt.store.settings_payload().unwrap())
            };
            config.max_parallel = 7;
            if scope != "preferences" { config.model = "test/changed".into(); }
            let mut body = json!({"config":config, "hideCompileMode":true, "detail":"metadata"});
            if scope != "home" { body["runId"] = json!(run); }
            let db = rusqlite::Connection::open(root.path().join("events.sqlite")).unwrap();
            db.execute_batch(&format!(
                "CREATE TRIGGER reject_save BEFORE INSERT ON {fault}
                 BEGIN SELECT {failure}; END;"
            )).unwrap();
            let (token, mut guard) = admit(&service, "save_config", &body);
            let error = dispatch(&service, "save_config", body, &mut guard).unwrap_err();
            assert_eq!(error.code, ErrorCode::InternalError);
            assert!(error.message.contains(expected), "{error}");
            drop(guard);
            let reader = history_reader(root.path()).unwrap();
            assert_eq!(reader.settings_payload().unwrap(), before);
            assert_eq!(reader.load(&run).unwrap().event_cursor(), cursor);
            assert_eq!(service.runtime.lock().unwrap().state.event_cursor(), cursor);
            assert!(reader.read_receipt(&token, crate::model::now()).unwrap().is_none());
        }
    }
}

#[test]
fn settings_commit_survives_lost_reply_without_borrowing_the_selected_run() {
    let (root, service, run) = draft();
    let (mut config, cursor) = {
        let rt = service.runtime.lock().unwrap();
        (rt.state.mode.compile_view().config.clone().unwrap(), rt.state.event_cursor())
    };
    config.auto_approve = false;
    config.model = "private/default".into();
    let mut tokens = Vec::new();
    for (index, scope) in ["home", "run", "preferences"].into_iter().enumerate() {
        config.max_parallel = 5 + index;
        let mut body = json!({"config":config, "detail":"metadata"});
        if scope == "home" {
            body["hideCompileMode"] = json!(true);
        } else {
            body["runId"] = json!(run);
            body["config"]["model"] = json!("private/run");
        }
        let (token, mut guard) = admit(&service, "save_config", &body);
        let result = dispatch(&service, "save_config", body, &mut guard).unwrap();
        if scope == "home" { assert!(result["snapshot"].is_null()); }
        else { assert_eq!(result["snapshot"]["runId"], run); }
        assert!(result.get("runs").is_none() && result.get("conversations").is_none());
        assert_eq!(result["config"]["model"], "private/default");
        assert_eq!(result["hideCompileMode"], true);
        // Simulate a lost reply and a projection failure after COMMIT.
        if scope == "run" { guard.finish(500, &json!({"error":"lost"})); } else { drop(guard); }
        let owner = receipt_owner(&service).unwrap();
        let status = owner.status(&token);
        assert_eq!(status["outcome"]["projection"], "bootstrap");
        assert_eq!(status["outcome"]["runId"], body_run(scope, &run));
        tokens.push((token, scope));
    }
    drop(service);
    let reopened = primary(root.path());
    let owner = receipt_owner(&reopened).unwrap();
    let rt = reopened.runtime.lock().unwrap();
    let saved = rt.store.settings().unwrap().unwrap();
    assert!(saved.hide_compile_mode);
    assert_eq!(saved.config.max_parallel, 7);
    assert_eq!(saved.config.model, "private/default");
    let state = rt.store.load(&run).unwrap();
    assert_eq!(state.event_cursor(), cursor + 1);
    assert_eq!(state.effective_config().unwrap().model, "private/run");
    for (token, scope) in tokens {
        let status = owner.status(&token);
        assert_eq!(status["outcome"]["status"], 200);
        assert_eq!(status["outcome"]["projection"], "bootstrap");
        assert_eq!(status["outcome"]["runId"], body_run(scope, &run));
        assert!(!status.to_string().contains("private/"));
    }

    fn body_run(scope: &str, run: &str) -> Value {
        if scope == "home" { Value::Null } else { json!(run) }
    }
}

#[test]
fn model_changes_and_receipts_rollback_together_for_both_scopes() {
    let (root, service, run) = draft();
    let db = rusqlite::Connection::open(root.path().join("events.sqlite")).unwrap();
    db.execute_batch("CREATE TRIGGER reject_model BEFORE INSERT ON operation_receipts
        WHEN NEW.sealed=1 BEGIN SELECT RAISE(ABORT,'model receipt failed'); END;").unwrap();
    let before = service.runtime.lock().unwrap().state.event_cursor();
    for node in [None, Some("task")] {
        let mut body = json!({"runId":run, "role":"nodeAgent", "settings":{"model":"test/new"}});
        if let Some(node) = node { body["node"] = json!(node); }
        let (_, mut guard) = admit(&service, "composer_models", &body);
        let error = dispatch(&service, "composer_models", body, &mut guard).unwrap_err();
        assert_eq!(error.code, ErrorCode::InternalError);
        assert!(error.message.contains("model receipt failed"));
        let runtime = service.runtime.lock().unwrap();
        assert_eq!(runtime.state.event_cursor(), before);
        assert_eq!(runtime.store.load(&run).unwrap().event_cursor(), before);
    }
}

#[test]
fn malformed_stop_never_falls_back_to_the_whole_graph() {
    let (_root, service, run) = draft();
    let before = service.runtime.lock().unwrap().state.event_cursor();
    for (field, value) in [
        ("executionId", Value::Null),
        ("node", Value::Null),
        ("planningId", Value::Null),
        ("directStartIndex", Value::Null),
        ("execution_id", json!("another")),
    ] {
        let body = json!({"action":"stop","runId":run, (field):value});
        let (_, mut guard) = admit(&service, "control", &body);
        let result = dispatch(&service, "control", body, &mut guard);
        assert_eq!(result.err().map(|e| e.code), Some(ErrorCode::InvalidRequest), "{field}");
        assert_eq!(service.runtime.lock().unwrap().state.event_cursor(), before);
    }
}

#[test]
fn stop_rejects_unbound_or_ambiguous_targets_before_any_effect() {
    let (_root, service, run) = direct();
    let id = {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.jobs().unwrap().remove(0).execution.id
    };
    let before = service.runtime.lock().unwrap().state.event_cursor();
    for body in [
        json!({"action":"stop","node":"task","executionId":id}),
        json!({"action":"stop"}),
        json!({"action":"cancel"}),
        json!({"action":"stop_planner"}),
        json!({"action":"stop_planner","runId":run}),
        json!({"action":"stop","runId":run,"node":""}),
        json!({"action":"stop","runId":run,"node":"task"}),
        json!({"action":"stop","runId":run}),
        json!({"action":"cancel","runId":run}),
        json!({"action":"stop","runId":run,"directStartIndex":0,"directStartSequence":before}),
        json!({"action":"stop_merger","runId":run,"node":"task","executionId":id}),
    ] {
        let (_, mut guard) = admit(&service, "control", &body);
        assert!(dispatch(&service, "control", body.clone(), &mut guard).is_err(), "{body}");
        assert_eq!(service.runtime.lock().unwrap().state.event_cursor(), before);
    }
}

#[test]
fn stop_never_relabels_independent_failures_or_grants_queue_recovery() {
    for is_direct in [true, false] {
        for kind in [FailureKind::Unknown, FailureKind::Transport, FailureKind::Persistence] {
            let (_root, service, run) = if is_direct { direct() } else { draft() };
            let e = {
                let mut rt = service.runtime.lock().unwrap();
                if !is_direct { rt.approve().unwrap(); }
                rt.jobs().unwrap().remove(0).execution
            };
            let direct = json!({"runId":run, "action":"stop","executionId":e.id});
            let graph = json!({"runId":run, "action":"stop","node":"task","executionId":e.id});
            let (body, foreign) = if is_direct { (direct, graph) } else { (graph, direct) };
            let cursor = service.runtime.lock().unwrap().state.event_cursor();
            let (_, mut guard) = admit(&service, "control", &foreign);
            let error = dispatch(&service, "control", foreign, &mut guard).unwrap_err();
            assert_eq!(error.code, ErrorCode::Conflict);
            {
                let rt = service.runtime.lock().unwrap();
                assert_eq!(rt.store.load(&run).unwrap().event_cursor(), cursor);
                assert!(!rt.state.paused && !rt.state.stop_requested);
                assert!(rt.state.execution_stop_requests.is_empty());
            }
            let (_, mut guard) = admit(&service, "control", &body);
            dispatch(&service, "control", body, &mut guard).unwrap();
            let mut rt = service.runtime.lock().unwrap();
            assert_eq!(rt.state.paused && rt.state.stop_requested, is_direct);
            rt.finish(&e, Err(ExecutionFailure::new(kind, "process killed"))).unwrap();
            let replay = rt.store.load(&run).unwrap();
            assert_eq!(replay.nodes["task"].failure(), Some(kind));
            assert!(replay.stop_boundary("task", &e.id).is_err());
        }
    }
}

#[test]
fn merger_cancellation_cannot_escape_a_rolled_back_decision() {
    let (root, service, run) = draft();
    let id = Uuid::new_v4().to_string();
    let (_, reservation) = reserve_merger_continuation(&run, &id).unwrap();
    service.runtime.lock().unwrap().emit(EventKind::MergerStarted {
        execution: serde_json::from_value(json!({
            "id":id, "node":"task", "sessionId":"session", "revision":1, "attempt":1,
            "mergerTarget": crate::model::MergerTarget::Node("task".into()),
            "worktree":"", "before":"", "status":"running", "startedAt":1,
        })).unwrap(),
    }).unwrap();
    let db = rusqlite::Connection::open(root.path().join("events.sqlite")).unwrap();
    db.execute_batch("CREATE TRIGGER reject_stop BEFORE INSERT ON operation_receipts
        WHEN NEW.sealed=1 BEGIN SELECT RAISE(ABORT,'stop rolled back'); END;").unwrap();
    let body = json!({"action":"stop_merger","runId":run,"node":"task","executionId":id});
    let (token, mut guard) = admit(&service, "control", &body);
    let error = dispatch(&service, "control", body, &mut guard).unwrap_err();
    assert!(error.message.contains("stop rolled back"), "{error}");
    assert!(!reservation.cancelled());
    let rt = service.runtime.lock().unwrap();
    assert!(rt.store.load(&run).unwrap().execution_stop_requests.is_empty());
    assert!(rt.store.read_receipt(&token, crate::model::now()).unwrap().is_none());
}

#[test]
fn failing_last_event_or_receipt_rolls_back_the_whole_stop_batch() {
    for fault in [
        "events WHEN NEW.kind='execution_stop_requested'",
        "operation_receipts",
    ] {
        let (root, service, run) = draft();
        let cursor = {
            let mut runtime = service.runtime.lock().unwrap();
            runtime
                .emit(EventKind::Approved {
                    base: String::new(),
                })
                .unwrap();
            runtime.emit(EventKind::Started {
                execution: serde_json::from_value(json!({
                    "id":"worker", "node":"task", "sessionId":"session", "revision":1, "attempt":1,
                    "worktree":"", "before":"", "status":"running", "startedAt":1,
                })).unwrap(),
                message_sequences: None, fresh_restart: false,
            }).unwrap();
            runtime.state.event_cursor()
        };
        let db = rusqlite::Connection::open(root.path().join("events.sqlite")).unwrap();
        db.execute_batch(&format!(
            "CREATE TRIGGER interrupt BEFORE INSERT ON {fault}
            BEGIN SELECT RAISE(ABORT, 'fault before commit'); END;"
        ))
        .unwrap();
        let body = json!({"runId":run, "action":"pause"});
        let (token, mut guard) = admit(&service, "control", &body);
        let error = dispatch(&service, "control", body, &mut guard).unwrap_err();
        assert!(error.message.contains("fault before commit"), "{error}");
        let runtime = service.runtime.lock().unwrap();
        let replay = runtime.store.load(&run).unwrap();
        for state in [&runtime.state, &replay] {
            assert_eq!(state.event_cursor(), cursor);
            assert!(!state.paused);
            assert!(state.execution_stop_requests.is_empty());
        }
        assert!(runtime
            .store
            .read_receipt(&token, crate::model::now())
            .unwrap()
            .is_none());
        drop(runtime);
        db.execute_batch("DROP TRIGGER interrupt").unwrap();
        guard.finish(500, &json!({"error":"fault before commit"}));
        assert_eq!(
            receipt_owner(&service).unwrap().status(&token)["response"]["status"],
            500
        );
    }
}

#[test]
fn stale_versions_and_foreign_owners_do_not_publish_success() {
    let (root, service, run) = draft();
    let owner = receipt_owner(&service).unwrap();
    let other_root = tempfile::tempdir().unwrap();
    let other = primary(other_root.path());
    let body = json!({"runId":run, "action":"reject", "draftSequence":i64::MAX});
    let (token, mut guard) = admit(&service, "control", &body);
    assert_eq!(
        dispatch(&service, "control", body, &mut guard)
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    assert!(history_reader(root.path())
        .unwrap()
        .read_receipt(&token, crate::model::now())
        .unwrap()
        .is_none());
    guard.finish(
        409,
        &json!({"error":"rejected","errorInfo":{"code":"CONFLICT"}}),
    );
    let body = json!({"runId":run, "title":"must not write"});
    let (_, mut old) = admit(&service, "composer_rename", &body);
    assert_eq!(
        dispatch(&other, "composer_rename", body.clone(), &mut old)
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    drop(service);
    let next = primary(root.path());
    let fresh = receipt_owner(&next).unwrap();
    assert_ne!(owner.epoch(), fresh.epoch());
    assert_eq!(fresh.status(&token)["outcome"]["status"], 409);
    assert_eq!(
        dispatch(&next, "composer_rename", body, &mut old)
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    assert!(next
        .runtime
        .lock()
        .unwrap()
        .store
        .load(&run)
        .unwrap()
        .title
        .is_none());
}

#[test]
fn process_handoff_requires_a_durable_intent_and_never_recovers_as_success() {
    let (root, service, run) = draft();
    let db = rusqlite::Connection::open(root.path().join("events.sqlite")).unwrap();
    let turn = planning_turn::Lifecycle::acquire_revision(&service, &run).unwrap();
    let id = Uuid::new_v4().to_string();
    turn.publish_identity(root.path(), &id);
    let body = json!({"runId":run, "action":"stop_planner", "planningId":id});
    let (token, mut guard) = admit(&service, "control", &body);
    db.execute_batch(
        "CREATE TRIGGER unavailable BEFORE INSERT ON operation_receipts
        BEGIN SELECT RAISE(ABORT, 'intent unavailable'); END;",
    )
    .unwrap();
    let error = dispatch(&service, "control", body.clone(), &mut guard).unwrap_err();
    assert!(error.message.contains("intent unavailable"), "{error}");
    turn.check_cancelled().unwrap();
    let plain = serde_json::from_value(body.clone()).unwrap();
    let error = dispatch_control(plain, &service).unwrap_err();
    assert!(error.message.contains("intent unavailable"), "{error}");
    turn.check_cancelled().unwrap();
    db.execute_batch("DROP TRIGGER unavailable").unwrap();
    drop(guard);
    let (late, mut guard) = admit(&service, "control", &body);
    dispatch(&service, "control", body.clone(), &mut guard).unwrap();
    let reader = history_reader(root.path()).unwrap();
    assert!(reader
        .read_receipt(&token, crate::model::now())
        .unwrap()
        .is_none());
    let evidence: Value = serde_json::from_str(
        &reader
            .read_receipt(&late, crate::model::now())
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(evidence["kind"], "Intent");
    assert_eq!(evidence["effect"], "StopPlanner");
    assert_eq!(evidence["planning"], id);
    assert_eq!(
        evidence["cursor"],
        service.runtime.lock().unwrap().state.event_cursor()
    );
    // Even an erroneously reported routing failure must not reopen a token
    // after the handoff was authorized.
    guard.not_dispatched();
    assert!(matches!(
        receipt_owner(&service).unwrap().begin(
            &late,
            commands::lookup("control").unwrap(),
            &body,
            1421,
            "retry"
        ),
        Begin::Reply(409, _)
    ));
    assert!(turn.check_cancelled().is_err());
    drop((reader, turn, service));
    let reopened = primary(root.path());
    let owner = receipt_owner(&reopened).unwrap();
    assert_eq!(owner.status(&late)["state"], "unknown");
    assert!(matches!(
        owner.begin(
            &late,
            commands::lookup("control").unwrap(),
            &body,
            1421,
            "retry"
        ),
        Begin::Reply(409, _)
    ));
}

#[test]
fn creation_interrupted_in_first_observer_keeps_the_commit_and_never_reopens() {
    let (root, service, previous) = draft();
    let run = Uuid::new_v4().to_string();
    let mut state = Snapshot { run_id: run.clone(), ..Default::default() };
    let owner = receipt_owner(&service).unwrap();
    let body = json!({"originalGoal":"private","graph":{"nodes":[{"id":"task","task":"work"}],"edges":[]}});
    let (token, mut guard) = admit(&service, "save_graph", &body);
    let rt = service.runtime.lock().unwrap();
    assert_eq!(rt.store.selected_run().unwrap().as_deref(), Some(previous.as_str()));
    let events = vec![
        EventKind::Created {
            goal: "private".into(), graph: rt.state.mode.compile_view().graph.clone(), config: rt.state.mode.compile_view().config.clone().unwrap(),
            planning_id: None, planning: None,
        },
        EventKind::WorkspaceIsolationSelected { isolated: false },
        EventKind::Routed { plan_type: "graph".into(), images: None },
    ];
    // Use the real post-COMMIT observer slot. The lock is acquired outside
    // the unwind boundary; this partial projection is never used again.
    let fault = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        guard.commit_snapshot(root.path(), &run, &run, |receipt| {
            rt.store.commit_command(
                &mut state, events, |_| panic!("first observer interrupted"),
                crate::store::CommitOptions { receipt: Some(receipt), select_run: true, ..Default::default() },
            )?;
            Ok(())
        })
    }));
    assert!(fault.is_err());
    assert_eq!(state.events.len(), 1);
    drop(rt);
    guard.finish(500, &json!({"error":"projection failed"}));
    let reader = history_reader(root.path()).unwrap();
    assert_eq!(reader.selected_run().unwrap(), Some(run.clone()));
    let replay = reader.load(&run).unwrap();
    assert_eq!(replay.events.len(), 3);
    assert_eq!(replay.plan_type(), Some("graph"));
    let compact = reader.read_receipt(&token, crate::model::now()).unwrap().unwrap();
    assert!(!compact.contains("private"));
    assert_eq!(owner.status(&token)["outcome"]["status"], 200);
    for registry in [&owner, &api_transport::ReceiptOwner::new(root.path().to_owned())] {
        assert_eq!(registry.status(&token)["outcome"]["runId"], run);
        assert!(matches!(
            registry.begin(&token, commands::lookup("save_graph").unwrap(), &body, 1421, "retry"),
            Begin::Reply(409, _)
        ));
    }
    assert_eq!(reader.load(&run).unwrap().event_cursor(), replay.event_cursor());
}

#[test]
fn graph_creation_selects_a_routed_draft_only_on_commit_and_edits_share_the_receipt() {
    let (root, service, previous) = draft();
    let repository = root.path().join("project");
    fs::create_dir(&repository).unwrap();
    let owner = receipt_owner(&service).unwrap();
    let db = rusqlite::Connection::open(root.path().join("events.sqlite")).unwrap();
    let mut body = json!({
        "originalGoal":"private objective",
        "graph":{"nodes":[{"id":"task","task":"work"}],"edges":[]},
        "config":{"repository":repository, "model":"test/model"}
    });
    let create = commands::lookup("save_graph").unwrap();
    let (old_graph, old_cursor, old_version) = {
        let runtime = service.runtime.lock().unwrap();
        (
            runtime.state.mode.compile_view().graph.clone(),
            runtime.state.event_cursor(),
            runtime.snapshot_version(),
        )
    };
    // Dispatching directly on the selected Run would bind a fresh write's
    // token to the old identity before creating a different projection.
    let (stale, mut guard) = admit(&service, "save_graph", &body);
    let error = dispatch(&service, "save_graph", body.clone(), &mut guard).unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    drop(guard);
    assert_eq!(owner.status(&stale)["state"], "unknown");
    for fault in [
        "INSERT ON events WHEN NEW.kind='routed'",
        "UPDATE ON workspace_selection",
        "INSERT ON operation_receipts",
    ] {
        db.execute_batch(&format!(
            "CREATE TRIGGER reject_new BEFORE {fault}
            BEGIN SELECT RAISE(ABORT,'creation interrupted'); END;"
        ))
        .unwrap();
        let target = create.service(&service, &body).unwrap();
        let target_version = target.runtime.lock().unwrap().snapshot_version();
        let (token, mut guard) = admit(&service, "save_graph", &body);
        let error = dispatch(&target, "save_graph", body.clone(), &mut guard).unwrap_err();
        assert_eq!(error.code, ErrorCode::InternalError);
        assert!(error.message.contains("creation interrupted"), "{error}");
        drop(guard);
        let runtime = target.runtime.lock().unwrap();
        assert_eq!(
            runtime.store.selected_run().unwrap(),
            Some(previous.clone())
        );
        assert!(runtime.state.events.is_empty());
        assert!(!runtime.store.contains_run(&runtime.state.run_id).unwrap());
        assert!(runtime
            .store
            .read_receipt(&token, crate::model::now())
            .unwrap()
            .is_none());
        assert_eq!(runtime.snapshot_version(), target_version);
        drop(runtime);
        let selected = service.runtime.lock().unwrap();
        assert_eq!(selected.state.run_id, previous);
        assert_eq!(selected.state.mode.compile_view().graph, old_graph);
        assert_eq!(selected.state.event_cursor(), old_cursor);
        assert_eq!(selected.snapshot_version(), old_version);
        assert_eq!(
            selected.store.selected_run().unwrap(),
            Some(previous.clone())
        );
        drop(selected);
        db.execute_batch("DROP TRIGGER reject_new").unwrap();
    }
    let target = create.service(&service, &body).unwrap();
    let run = target.runtime.lock().unwrap().state.run_id.clone();
    for step in ["create", "edit", "add"] {
        let name = match step {
            "edit" => {
                body["runId"] = json!(run);
                body["draftSequence"] = json!(target.runtime.lock().unwrap().state.event_cursor());
                body["graph"]["nodes"][0]["task"] = json!("revised");
                "save_graph"
            }
            "add" => {
                body = json!({"runId":run,"request":{
                    "node":{"id":"extra","task":"extra work"}, "from":"task", "feedback":false,
                }});
                "add_manual_node"
            }
            _ => "save_graph",
        };
        let (token, mut guard) = admit(&service, name, &body);
        dispatch(&target, name, body.clone(), &mut guard).unwrap();
        let runtime = target.runtime.lock().unwrap();
        let stored = runtime.store.load(&run).unwrap();
        assert_eq!(stored.plan_type(), Some("graph"));
        assert_eq!(runtime.store.selected_run().unwrap(), Some(run.clone()));
        assert_eq!(stored.mode.compile_view().graph.nodes.len(), if step == "add" { 2 } else { 1 });
        assert_eq!(
            stored.mode.compile_view().graph.nodes[0].task,
            if step == "create" { "work" } else { "revised" }
        );
        let payload = runtime
            .store
            .read_receipt(&token, crate::model::now())
            .unwrap()
            .unwrap();
        assert!(payload.contains(&run) && !payload.contains("private"));
        drop(guard);
        assert_eq!(owner.status(&token)["outcome"]["runId"], run);
        assert!(matches!(
            owner.begin(&token, commands::lookup(name).unwrap(), &body, 1421, "lost reply"),
            Begin::Reply(409, _)
        ));
        let replay = runtime.store.load(&run).unwrap();
        assert_eq!(stored.event_cursor(), replay.event_cursor());
        assert_eq!(replay.events.iter().filter(|e| matches!(e.kind, EventKind::Created { .. })).count(), 1);
        assert_eq!(replay.events.iter().filter(|e| matches!(e.kind, EventKind::Routed { .. })).count(), 1);
        let runs: i64 = db.query_row("SELECT COUNT(DISTINCT run_id) FROM events", [], |r| r.get(0)).unwrap();
        assert_eq!(runs, 2, "only the previous and new Run exist");
    }
}

fn editable_node() -> (tempfile::TempDir, Arc<Service>, String, Value, PathBuf, String) {
    let (root, service, run) = direct();
    let mut runtime = service.runtime.lock().unwrap();
    let job = runtime.jobs().unwrap().remove(0);
    let e = &job.execution;
    let dir = root.path().join("sessions").join(&e.id);
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join(format!("test_{}.jsonl", e.session_id));
    let header = json!({"type":"session", "version":3, "piNFormat":1, "piNRunId":run, "id":e.session_id,"cwd":e.worktree});
    let user =
        json!({"role":"user","content":[{"type":"text","text":job.task}],"timestamp":e.started_at});
    let reply = json!({"role":"assistant","content":[{"type":"text","text":"done"}],"timestamp":e.started_at});
    let first = json!({"type":"message","id":"first","parentId":null,"message":user});
    let last = json!({"type":"message","id":"last","parentId":"first","message":reply});
    let prior = format!("{header}\n{first}\n{last}\n");
    fs::write(&path, &prior).unwrap();
    runtime
        .emit(EventKind::Output {
            execution_id: e.id.clone(),
            text: format!(
                "{}\n{}\n",
                json!({"type":"message_end","message":user}),
                json!({"type":"message_end","message":reply})
            ),
        })
        .unwrap();
    runtime
        .finish(e, Ok((String::new(), "done".into())))
        .unwrap();
    runtime.emit(EventKind::Settled).unwrap();
    let body = json!({"runId":run,"node":"task","executionId":e.id,
        "branchSequence":runtime.state.event_cursor(),"oldText":job.task,"instruction":"replacement","detail":"metadata"});
    drop(runtime);
    // Keep the post-commit driver from consuming the pending edit.
    service.driving.store(true, Ordering::SeqCst);
    (root, service, run, body, path, prior)
}

#[cfg(not(feature = "fixture"))]
#[test]
fn direct_edit_joins_only_the_prewarm_spawn_and_revalidates_before_stop() {
    use crate::process_control::{session_prewarm_spawn, with_session_prewarm_spawn};
    use std::time::{Duration, Instant};

    for change_writer in [false, true] {
        let (_root, service, _run, body, path, prior) = editable_node();
        let session = service.runtime.lock().unwrap().state.node_edit_writer("task").unwrap().session_id.clone();
        let result = thread::scope(|scope| {
            // Freeze prewarm between taking the session and registering the child.
            let edit = with_session_prewarm_spawn(&session, || {
                let spawn = session_prewarm_spawn(&session)?;
                let owners = Arc::strong_count(&spawn);
                let edit = scope.spawn(|| {
                    let (_, mut guard) = admit(&service, "edit_node", &body);
                    dispatch(&service, "edit_node", body.clone(), &mut guard)
                });
                let deadline = Instant::now() + Duration::from_secs(5);
                while Arc::strong_count(&spawn) == owners {
                    assert!(!edit.is_finished() && Instant::now() < deadline, "edit did not join the spawn");
                    thread::yield_now();
                }
                let mut runtime = service.runtime.try_lock().expect("no Run lock during spawn");
                if change_writer {
                    let mut changed = runtime.state.clone();
                    changed.nodes.get_mut("task").unwrap().revision += 1;
                    runtime.replace_state(changed).unwrap();
                }
                Ok(edit)
            }).unwrap();
            edit.join().unwrap()
        });
        if change_writer {
            assert_eq!(result.unwrap_err().code, ErrorCode::Conflict);
            assert_eq!(fs::read_to_string(path).unwrap(), prior);
        } else {
            result.unwrap();
            assert!(fs::read_to_string(path).unwrap().strip_prefix(&prior).unwrap().contains("pi-n-edit"));
        }
    }
}

#[test]
fn direct_edit_still_rejects_a_busy_foreground_writer() {
    let (_root, service, _run, body, path, prior) = editable_node();
    let session = service.runtime.lock().unwrap().state.node_edit_writer("task").unwrap().session_id.clone();
    let access = crate::process_control::session_access(&session).unwrap();
    let _writer = access.lock().unwrap();
    let (_, mut guard) = admit(&service, "edit_node", &body);
    let error = dispatch(&service, "edit_node", body, &mut guard).unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    assert_eq!(fs::read_to_string(path).unwrap(), prior);
}

#[cfg(not(feature = "fixture"))]
#[test]
fn a_stalled_history_edit_releases_runtime_and_rechecks_the_branch_before_commit() {
    use crate::engine::idle::tests::{park_for_edit, wait_for_pipe};
    let (root, service, run, body, path, prior) = editable_node();
    let session = service.runtime.lock().unwrap().state.node_edit_writer("task").unwrap().session_id.clone();
    park_for_edit(&run, &session, root.path());
    let result = thread::scope(|scope| {
        let pending = scope.spawn(|| {
            let (_, mut guard) = admit(&service, "edit_node", &body);
            dispatch(&service, "edit_node", body.clone(), &mut guard)
        });
        wait_for_pipe(root.path());
        let access = crate::process_control::session_access(&session).unwrap();
        assert!(access.try_lock().is_err(), "the setup gate must still exclude competing writers");
        let mut runtime = service.runtime.try_lock().expect("the Pi receipt cannot own Runtime");
        let mut changed = runtime.state.clone();
        changed.nodes.get_mut("task").unwrap().revision += 1;
        runtime.replace_state(changed).unwrap();
        drop(runtime);
        fs::write(root.path().join("resume"), "").unwrap();
        pending.join().unwrap()
    });
    let services = crate::engine::planner_service_count_for_run(&run);
    crate::engine::stop_lingering_for_run(&run);
    crate::engine::stop_planner_services_for_run(&run);
    assert_eq!(services, 1, "editing must not kill a serving parent");
    assert_eq!(result.unwrap_err().code, ErrorCode::Conflict);
    assert_eq!(fs::read_to_string(path).unwrap(), prior);
    assert!(service.runtime.lock().unwrap().state.pending_node_edit("task").is_none());
}

#[test]
fn pending_followup_edit_uses_the_queue_receipt_and_never_moves_the_pi_leaf() {
    let (_root, service, run, previous, path, prior) = editable_node();
    let mut runtime = service.runtime.lock().unwrap();
    runtime.pause(true).unwrap();
    runtime.intervene("task", "work").unwrap();
    let sequence = runtime.state.event_cursor();
    drop(runtime);

    let body = json!({"runId":run, "node":"task", "pendingSequence":sequence, "branchSequence":sequence,
        "oldText":"work", "instruction":"revised", "detail":"metadata"});
    let mut ambiguous = body.clone();
    ambiguous["executionId"] = previous["executionId"].clone();
    let (_, mut guard) = admit(&service, "edit_node", &ambiguous);
    assert!(dispatch(&service, "edit_node", ambiguous, &mut guard).is_err());

    let (_, mut guard) = admit(&service, "edit_node", &body);
    let result = dispatch(&service, "edit_node", body.clone(), &mut guard).unwrap();
    assert_eq!(result["executionHistory"]["removedInputSequences"], json!([sequence]));
    assert_eq!(result["nodes"]["task"]["pendingMessages"][0]["instruction"], "revised");
    let (_, mut guard) = admit(&service, "edit_node", &body);
    let error = dispatch(&service, "edit_node", body, &mut guard).unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    assert_eq!(fs::read_to_string(path).unwrap(), prior);
}

#[test]
fn node_marker_and_receipt_share_a_commit_and_keep_storage_failures_typed() {
    let (root, service, run, body, path, prior) = editable_node();
    let db = rusqlite::Connection::open(root.path().join("events.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER abort_edit_receipt BEFORE INSERT ON operation_receipts WHEN NEW.sealed=1
        BEGIN SELECT RAISE(ABORT,'edit storage failed'); END;",
    )
    .unwrap();
    let (token, mut guard) = admit(&service, "edit_node", &body);
    let error = dispatch(&service, "edit_node", body.clone(), &mut guard).unwrap_err();
    assert!(error.message.contains("edit storage failed"), "{error}");
    assert_eq!(error.code, ErrorCode::InternalError);
    let (status, failure) = api_transport::error_response(error, "request");
    guard.finish(status, &failure);
    assert_eq!(fs::read_to_string(&path).unwrap(), prior);
    assert!(service
        .runtime
        .lock()
        .unwrap()
        .state
        .pending_node_edit("task")
        .is_none());

    db.execute_batch("DROP TRIGGER abort_edit_receipt").unwrap();
    let (saved, mut guard) = admit(&service, "edit_node", &body);
    dispatch(&service, "edit_node", body, &mut guard).unwrap();
    let after = fs::read_to_string(&path).unwrap();
    assert!(after.strip_prefix(&prior).unwrap().contains("pi-n-edit"));
    guard.finish(500, &json!({"error":"late error"}));
    drop((db, service));
    let reopened = primary(root.path());
    let owner = receipt_owner(&reopened).unwrap();
    assert_eq!(
        owner.status(&token)["outcome"]["errorInfo"]["code"],
        "INTERNAL_ERROR"
    );
    assert_eq!(owner.status(&saved)["outcome"]["runId"], run);
    assert_eq!(owner.status(&saved)["outcome"]["status"], 200);
}

#[test]
fn driver_handoff_blocks_reload_while_the_first_dispatch_is_pending() {
    let (_root, service, run) = draft();
    let command = RunCommand::new(&service, None);
    let mut runtime = command.acquire(Some(&run), |_| Ok(())).unwrap();
    runtime
        .emit(EventKind::Approved {
            base: String::new(),
        })
        .unwrap();
    runtime.emit(EventKind::Paused { paused: true }).unwrap();

    // Queue a reload behind the write lock and hold the driver before it can
    // start any job. Ownership must protect queued work even without a worker.
    let gate = service.drive_signal.0.lock().unwrap();
    let contender = service.clone();
    let (ready, wait) = std::sync::mpsc::sync_channel(0);
    let reload = thread::spawn(move || {
        ready.send(()).unwrap();
        load_run(run, &contender)
    });
    wait.recv().unwrap();
    let result = command
        .publish(
            runtime,
            vec![EventKind::Paused { paused: false }],
            AfterCommit::Drive,
        )
        .unwrap();
    assert_eq!(reload.join().unwrap().unwrap_err().code, ErrorCode::Conflict);
    {
        let mut runtime = service.runtime.lock().unwrap();
        assert_eq!(result.event_cursor(), runtime.state.event_cursor());
        assert!(!runtime.state.paused && runtime.state.executions.is_empty());
        runtime.emit(EventKind::Paused { paused: true }).unwrap();
    }
    drop(gate);
    let start = std::time::Instant::now();
    while service.driving.load(Ordering::SeqCst) {
        assert!(start.elapsed() < std::time::Duration::from_secs(5));
        thread::sleep(std::time::Duration::from_millis(5));
    }
}
