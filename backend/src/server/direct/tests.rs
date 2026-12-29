//! T1 failure and operation evidence use the real Store and command registry.
use super::*;
use crate::server::service_responsiveness_tests::primary;
use serde_json::{json, Value};
use std::path::Path;

fn request(root: &Path) -> Value {
    let repository = root.join("project");
    fs::create_dir_all(&repository).unwrap();
    json!({
        "goal": "/private",
        "literalSlash": true,
        "config": {
            "repository": repository, "model": "mock/model", "autoApprove": false,
            "piCommand": "node", "piArgs": ["-e", "require('fs').readFileSync(0)"]
        },
    })
}

fn begin(service: &Arc<Service>, body: &Value) -> (String, ReceiptGuard) {
    let owner = receipt_owner(service).unwrap();
    let token = format!("{}:{}:{}", owner.epoch(), now(), Uuid::new_v4());
    let command = commands::lookup("start_direct").unwrap();
    let api_transport::Begin::New(guard) = owner.begin(&token, command, body, 1421, "test") else {
        panic!("a new request was not admitted")
    };
    (token, guard)
}

#[test]
fn direct_keeps_only_the_chosen_profile_regardless_of_compile_preferences() {
    for enabled in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let mut body = request(temp.path());
        let repo = body["config"]["repository"].clone();
        let profile = json!({"model": "mock/worker", "thinkingLevel": "high"});
        body["config"]["thinkingLevel"] = json!("low");
        // A Planner-only model error cannot block the selected Node Agent.
        body["config"]["roleModels"] = json!({
            "nodeAgent": profile, "planner": {"model":"unqualified-planner", "thinkingLevel":"max"}
        });
        body["config"]["maxParallel"] = json!(11);
        body["config"]["maxFeedback"] = json!(7);
        for key in ["autoApprove", "feedbackEnabled", "isolatedWorkspacesEnabled", "postTaskReview"] {
            body["config"][key] = json!(!enabled);
        }
        let input: DirectRequest = commands::decode_request(&body).unwrap();
        preflight(&input).unwrap();
        let mut rt = Runtime::open(temp.path()).unwrap();
        let run = Uuid::new_v4().to_string();
        rt.state.run_id = run.clone();
        let saved: Config = serde_json::from_value(json!({
            "repository": "different-project", "model": "other/default", "thinkingLevel": "medium",
            "roleModels": {"planner": {"model":"other/planner"}, "nodeAgent":{"model":"other/worker"}},
            "autoApprove": enabled, "feedbackEnabled": enabled, "isolatedWorkspacesEnabled": enabled,
            "postTaskReview": enabled, "maxParallel": 5, "maxFeedback": 6
        })).unwrap();
        rt.save_default_config(&saved).unwrap();
        let before = rt.store.settings_payload();
        let expected = json!({
            "repository": repo, "model": "mock/model", "thinkingLevel": "low",
            "roleModels": {"nodeAgent": profile}, "engine": "pi", "piCommand": "node",
            "piArgs": ["-e", "require('fs').readFileSync(0)"]
        });
        // Enforce an exact allowlist on the request, journal, hot views and
        // replay. Even a false or default-valued Compile field must be absent.
        assert_eq!(json!(&input.config), expected);
        let plan = rt.prepare_direct(&run, input.goal, input.config, None, true,
            DirectOrigin::Standalone).unwrap();
        plan.commit(&mut rt, None, Box::new(|| {})).unwrap();
        assert_eq!(rt.store.settings_payload(), before);
        let db = rusqlite::Connection::open(temp.path().join("events.sqlite")).unwrap();
        let payload: String = db.query_row(
            "SELECT payload FROM events WHERE run_id=?1 AND kind='direct_opened'",
            [&run], |row| row.get(0),
        ).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&payload).unwrap()["config"], expected);
        assert_eq!(rt.browser_wire().unwrap()["config"], expected);
        assert_eq!(rt.browser_metadata().unwrap()["config"], expected);
        let verify = |state: &Snapshot| {
            assert!(state.mode.compile_view().config.is_none() && state.effective_config().is_none());
            assert_eq!(json!(state.direct_config().unwrap()), expected);
            let config = state.effective_execution_config().unwrap();
            assert_eq!(config.model, "mock/model");
            assert_eq!(config.repository, repo.as_str().unwrap());
            assert_eq!(config.thinking_level, "low");
            assert_eq!(json!(config.node_agent_settings()), profile);
            assert_eq!(json!(config.role_models), expected["roleModels"]);
            use crate::engine::PiConfig;
            assert_eq!(config.graph_isolation(), None);
            assert_eq!(config.planner_feedback(), None);
            assert!(state.mode.compile_view().plan.is_none() && state.mode.compile_view().graph.nodes.is_empty() && state.mode.compile_view().graph.edges.is_empty());
            assert!(config.environment.is_none());
            assert!(matches!(&state.mode, crate::model::RunData::Direct(_)));
            assert!(state.mode.compile().is_none());
            assert!(state.mode.compile_view().isolated_workspaces.is_none());
            assert_eq!(crate::snapshot_view::checkpoint_projection(state)["isolatedWorkspaces"], false);
            assert!(state.execution_admitted() && !state.approved());
            assert_eq!(state.events.len(), 1);
            assert!(matches!(state.events[0].kind, EventKind::DirectOpened { literal_slash: true, .. }));
            let full = snapshot_wire(state, false).unwrap();
            assert_eq!(full["config"], expected);
            assert_eq!(full["events"][0]["config"], expected);
            assert_eq!(snapshot_metadata(state).unwrap()["config"], expected);
        };
        verify(&rt.state);
        rt.store.check_replay_cuts(&rt.state, |_, state| verify(state));
        let checkpoint: String = db.query_row(
            "SELECT payload FROM checkpoints WHERE run_id=?1", [&run], |row| row.get(0),
        ).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&checkpoint).unwrap()["config"], expected);
    }
}

#[test]
fn direct_rejects_malformed_preferences_and_unknown_execution_fields() {
    let temp = tempfile::tempdir().unwrap();
    let mut body = request(temp.path());
    let config = json!({"repository": temp.path(), "model": "mock/model"});
    body["config"] = config.clone();
    let request = commands::decode_request::<DirectRequest>(&body).unwrap();
    assert!(request.config.role_models.is_none());
    for (field, invalid) in [
        ("unknownSetting", json!(false)),
        ("autoApprove", json!("false")),
        ("maxParallel", json!(-1)),
        ("roleModels", json!({"other": {"model":"mock/model"}})),
        ("roleModels", json!({"nodeAgent": {"thinkingLevel": 42}})),
    ] {
        body["config"] = config.clone();
        body["config"][field] = invalid;
        assert!(commands::decode_request::<DirectRequest>(&body).is_err(), "{field}");
    }
}

#[test]
fn direct_refuses_managed_environments_before_claiming_a_home_or_run() {
    let temp = tempfile::tempdir().unwrap();
    let mut body = request(temp.path());
    body["config"]["environment"] = json!({
        "mode": "native", "platform": "test", "arch": "test", "scopes": [],
        "layout": "fixed", "launch": {"entry": "/bin/bash", "path": [], "shell": "/bin/bash"},
        "baseline": []
    });
    let graph: Config = serde_json::from_value(body["config"].clone()).unwrap();
    assert!(graph.environment.is_some());
    assert!(commands::decode_request::<DirectRequest>(&body).is_err());
}

#[test]
fn direct_plugin_images_keep_the_original_mime_spelling_and_order() {
    let temp = tempfile::tempdir().unwrap();
    let mut body = request(temp.path());
    body["goal"] = json!("");
    body["images"] = json!([
        {"type":"image", "mimeType":"image/jpg", "data":"/9j/2Q=="},
        {"type":"image", "mimeType":"IMAGE/PNG", "data":"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="},
    ]);
    let input: DirectRequest = commands::decode_request(&body).unwrap();
    preflight(&input).unwrap();
    let mut rt = Runtime::open(temp.path()).unwrap();
    let run = Uuid::new_v4().to_string();
    rt.state.run_id = run.clone();
    let images = input.images.unwrap();
    let plan = rt.prepare_direct(&run, input.goal, input.config, Some(images.clone()), false,
        DirectOrigin::HomePrepared).unwrap();
    plan.commit(&mut rt, None, Box::new(|| {})).unwrap();
    let replay = rt.store.load(&run).unwrap();
    assert_eq!(replay.nodes["task"].instruction_images.as_deref(), Some(images.as_slice()));
    assert_eq!(replay.direct_origin(), Some(DirectOrigin::HomePrepared));
    body["images"][0]["data"] = json!("not base64!");
    assert!(preflight(&commands::decode_request(&body).unwrap()).is_err());
}

#[test]
fn direct_opening_faults_keep_the_old_selection_and_no_partial_operation() {
    for fault in [
        "BEFORE INSERT ON events WHEN NEW.kind='direct_opened'",
        "AFTER UPDATE ON workspace_selection",
        "AFTER INSERT ON operation_receipts WHEN json_extract(NEW.payload, '$.kind')='Finished'",
    ] {
        let temp = tempfile::tempdir().unwrap();
        let service = primary(temp.path());
        let previous = Uuid::new_v4().to_string();
        service.runtime.lock().unwrap().store.select_run(Some(&previous)).unwrap();
        let db = rusqlite::Connection::open(temp.path().join("events.sqlite")).unwrap();
        db.execute_batch(&format!("CREATE TRIGGER reject_direct {fault}
            BEGIN SELECT RAISE(ABORT,'rejected Direct transaction'); END;")).unwrap();
        let body = request(temp.path());
        let (token, mut receipt) = begin(&service, &body);
        let error = commands::lookup("start_direct").unwrap()
            .dispatch_admitted(&service, body, Some(&mut receipt)).unwrap_err();
        assert_eq!(error.code, ErrorCode::DirectNotAdmitted, "{error:?}");
        assert!(error.message.contains("rejected Direct transaction"), "{error:?}");
        let runtime = service.runtime.lock().unwrap();
        assert_eq!(runtime.store.selected_run().unwrap(), Some(previous));
        assert_eq!(hot_count(&service), 0, "a rollback must not leave an empty pin");
        assert!(runtime.store.read_receipt(&token, now()).unwrap().is_none());
        assert_eq!(db.query_row("SELECT COUNT(*) FROM events", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        assert!(!temp.path().join("planning").exists());
    }
}

#[test]
fn direct_opening_cannot_replace_a_run_or_race_workspace_removal() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    let body = request(temp.path());
    let owner = Uuid::new_v4().to_string();
    let child = service_for_run(&service, &owner, true).unwrap();
    let repo = body["config"]["repository"].as_str().unwrap();
    let gate = app_context(&service).unwrap().binding_gate(repo).unwrap();
    let removal = gate.write().unwrap();
    let input = || commands::decode_request::<DirectRequest>(&body).unwrap();
    assert_eq!(start_reserved(&child, &owner, input()).unwrap_err().code, ErrorCode::Conflict);
    drop(removal);
    assert_eq!(start_reserved(&child, "changed", input()).unwrap_err().code, ErrorCode::SessionInUse);
    {
        let mut runtime = child.runtime.lock().unwrap();
        assert!(runtime.state.events.is_empty());
        let compile = serde_json::from_value(body["config"].clone()).unwrap();
        runtime.create(direct_graph("Compile"), compile).unwrap();
    }
    let (compile, old) = {
        let runtime = child.runtime.lock().unwrap();
        (runtime.state.run_id.clone(), runtime.state.event_cursor())
    };
    assert_eq!(start_reserved(&child, &compile, input()).unwrap_err().code, ErrorCode::SessionInUse);
    let runtime = child.runtime.lock().unwrap();
    assert_eq!(runtime.state.event_cursor(), old);
    assert!(runtime.state.awaiting_approval());
    assert!(!runtime.state.execution_admitted());
}

#[test]
fn direct_opening_forbids_planner_events_and_recovers_its_lost_snapshot_after_restart() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let service = primary(root);
    let body = request(root);
    let (token, mut receipt) = begin(&service, &body);
    let db = rusqlite::Connection::open(root.join("events.sqlite")).unwrap();
    db.execute_batch("CREATE TRIGGER no_plans BEFORE INSERT ON events
        WHEN NEW.kind IN ('planning_started','routed','created','approved')
        BEGIN SELECT RAISE(ABORT,'unexpected planning event'); END;").unwrap();
    let command = commands::lookup("start_direct").unwrap();
    let snapshot = command.dispatch_admitted(&service, body.clone(), Some(&mut receipt)).unwrap();
    let run = snapshot["runId"].as_str().unwrap().to_owned();
    assert_eq!(snapshot["phase"], "running");
    assert!(snapshot.get("approved").is_none());
    assert!(snapshot.get("approvalSequence").is_none());
    assert!(snapshot["executions"].as_array().unwrap().is_empty());
    assert_eq!(snapshot["events"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["events"][0]["type"], "direct_opened");
    assert_eq!(snapshot["events"][0]["literal_slash"], true);
    assert!(!root.join("planning").exists());
    // No HTTP response, including no guard.finish. The transaction itself
    // must already name the exact Run and the recoverable snapshot shape.
    drop(receipt);
    let status = receipt_owner(&service).unwrap().status(&token);
    assert_eq!(status["state"], "completed");
    assert_eq!(status["outcome"]["runId"], run);
    assert_eq!(status["outcome"]["projection"], "snapshot");
    assert!(status["outcome"]["planningId"].is_null());
    let child = service_for_run(&service, &run, false).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while child.driving.load(Ordering::SeqCst) {
        assert!(std::time::Instant::now() < deadline);
        thread::sleep(std::time::Duration::from_millis(10));
    }
    drop((child, service, db));
    let restarted = primary(root);
    let owner = receipt_owner(&restarted).unwrap();
    assert_eq!(owner.status(&token), status);
    assert!(matches!(owner.begin(&token, command, &body, 1421, "again"), api_transport::Begin::Reply(409, _)));
    let state = restarted.runtime.lock().unwrap().store.load(&run).unwrap();
    assert_eq!(state.original_goal, "/private");
    assert!(state.execution_admitted() && state.is_direct());
    assert_eq!(state.executions.len(), 1);
    assert!(!state.events.iter().any(|event| event.kind.compile_only()));
}

#[test]
fn direct_unknown_commit_is_never_reported_as_a_rollback_or_admitted_twice() {
    for (committed, immediate) in [(false, false), (true, false), (true, true)] {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let service = primary(root);
        let body = request(root);
        let (token, mut guard) = begin(&service, &body);
        let run = Uuid::new_v4().to_string();
        let child = service_for_run(&service, &run, true).unwrap();
        let mut rt = child.runtime.lock().unwrap();
        let request: DirectRequest = commands::decode_request(&body).unwrap();
        let db = rusqlite::Connection::open(root.join("events.sqlite")).unwrap();
        let version: i64 = db.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap();
        let result = guard.commit_opening(root, &run, |receipt| {
            if committed {
                // Commit the real event and sealed receipt without publishing
                // either to the provisional owner, as on a lost acknowledgement.
                let mut staged = Snapshot { run_id: run.clone(), ..Default::default() };
                rt.store.commit_command(
                    &mut staged,
                    vec![EventKind::DirectOpened {
                        goal: request.goal, config: request.config, images: None,
                        literal_slash: true, origin: DirectOrigin::Standalone,
                    }],
                    |_| {},
                    crate::store::CommitOptions {
                        receipt: Some(receipt), select_run: true, ..Default::default()
                    },
                )?;
                receipt.committed.set(false);
            }
            if immediate {
                rt.verify_direct_commit(DirectOrigin::Standalone, Some(receipt))?;
                assert!(receipt.committed.get());
                return Ok(());
            }
            // Make the independent reader unavailable for the first check.
            // The temporary database retains every row throughout the fault.
            db.pragma_update(None, "user_version", version + 1).unwrap();
            let failed = rt.verify_direct_commit(DirectOrigin::Standalone, Some(receipt));
            db.pragma_update(None, "user_version", version).unwrap();
            assert!(failed.is_err() && !receipt.committed.get());
            Err(ApiError::new(ErrorCode::OperationOutcomeUnknown, "lost acknowledgement"))
        });
        if immediate {
            result.unwrap();
            assert_eq!(rt.state.run_id, run);
            assert_eq!(rt.state.phase, "running");
            assert_eq!(rt.state.events.len(), 1);
            drop(guard);
        } else {
            discard_opening(&child, &mut rt, &run);
            assert!(rt.state.run_id.is_empty());
            assert!(indexed(root, &run).unwrap().is_none());
            assert_eq!(hot_count(&service), 0);
            let (status, message) = api_transport::error_response(result.unwrap_err(), "test");
            guard.finish(status, &message);
        }
        drop(rt);
        let owner = receipt_owner(&service).unwrap();
        let observed = owner.status(&token);
        if committed {
            assert_eq!(observed["state"], "completed");
            assert_eq!(observed["outcome"]["runId"], run);
            assert_eq!(observed["outcome"]["status"], 200);
            let loaded = service_for_run(&service, &run, false).unwrap();
            assert_eq!(Arc::ptr_eq(&loaded, &child), immediate);
            let mut runtime = loaded.runtime.lock().unwrap();
            assert_eq!(runtime.state.run_id, run);
            assert_eq!(runtime.state.original_goal, "/private");
            assert_eq!(runtime.state.phase, "running");
            assert_eq!(runtime.state.events.len(), 1);
            assert_eq!(runtime.store.load(&run).unwrap().events.len(), 1);
            assert!(!loaded.driving.load(Ordering::Acquire));
            if !immediate {
                // A read only replays the opening. A later explicit takeover
                // must preserve the input and pause without starting a worker.
                runtime.load_run(&run).unwrap();
            }
            assert_eq!(runtime.state.phase, if immediate { "running" } else { "paused" });
            assert!(!loaded.driving.load(Ordering::Acquire));
            assert!(runtime.state.executions.is_empty());
            assert_eq!(runtime.state.events.iter().filter(|event|
                matches!(event.kind, EventKind::DirectOpened { .. })).count(), 1);
        } else {
            assert_eq!(observed["state"], "unknown");
            let rt = service.runtime.lock().unwrap();
            assert!(rt.store.read_receipt(&token, now()).unwrap().is_none());
            assert!(!rt.store.contains_run(&run).unwrap());
        }
        let command = commands::lookup("start_direct").unwrap();
        assert!(matches!(owner.begin(&token, command, &body, 1421, "again"), api_transport::Begin::Reply(409, _)));
        assert!(!child.driving.load(Ordering::Acquire));
    }
}

#[test]
fn direct_planner_revision_cannot_recover_a_cold_run_or_claim_a_live_slot() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let service = primary(root);
    let mut body = request(root);
    let input: DirectRequest = commands::decode_request(&body).unwrap();
    let (run, cursor) = {
        let mut rt = service.runtime.lock().unwrap();
        let run = Uuid::new_v4().to_string();
        rt.replace_state(Snapshot { run_id: run.clone(), ..Default::default() }).unwrap();
        let plan = rt.prepare_direct(&run, input.goal, input.config, None, true,
            DirectOrigin::Standalone).unwrap();
        plan.commit(&mut rt, None, Box::new(|| {})).unwrap();
        let cursor = rt.state.event_cursor();
        assert!(rt.update_draft_graph(direct_graph("revised"), "plan".into(), Default::default()).is_err());
        assert!(rt.approve().is_err());
        assert_eq!(rt.state.event_cursor(), cursor);
        (run, cursor)
    };
    assert!(matches!(
        Lifecycle::acquire_revision(&service, &run),
        Err(ApiError { code: ErrorCode::Conflict, .. })
    ));
    assert!(!service.planning.load(Ordering::Acquire));
    // Reject the wrong route before provider preflight. Looking up this
    // cold Run must never claim its scheduler or create Planner files.
    drop(service);
    let primary = primary(root);
    body["revisionRunId"] = json!(run);
    body["mode"] = json!("graph");
    body["config"]["model"] = json!("invalid");
    for retry in [false, true] {
        if retry { body["continuePlanningId"] = json!(Uuid::new_v4()); }
        let turn = TurnRequest::decode(&body).unwrap();
        assert!(matches!(turn.route(&primary), Err(ApiError { code: ErrorCode::Conflict, .. })));
    }
    let rt = primary.runtime.lock().unwrap();
    assert_eq!(rt.store.load(&run).unwrap().event_cursor(), cursor);
    assert!(!root.join("planning").exists());
}
