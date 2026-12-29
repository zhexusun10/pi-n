//! These tests hold the driver at admission. Only the command under test
//! can change the journal or wake the selected execution.
use super::*;
use crate::model::{DirectOrigin, DirectRecoveryAction};

fn send(service: &Arc<Service>, request: &Value) -> ApiResult<Value> {
    let (_, mut guard) = admit(service, "control", request);
    dispatch(service, "control", request.clone(), &mut guard)
}

fn follow_up(run: &str, seen: i64) -> Value {
    json!({
        "action":"intervene", "runId":run, "node":"task", "branchSequence":seen,
        "requestId":Uuid::new_v4(), "instruction":" /literal ", "literalSlash":true,
        "streamingBehavior":"followUp", "detail":"metadata",
    })
}

fn edit_pending(service: &Arc<Service>, run: &str, cursor: i64, old: &str, new: &str) -> i64 {
    let body = json!({"runId":run, "node":"task", "pendingSequence":cursor,
        "branchSequence":cursor, "oldText":old, "instruction":new, "detail":"metadata"});
    let (_, mut guard) = admit(service, "edit_node", &body);
    dispatch(service, "edit_node", body, &mut guard).unwrap();
    service.runtime.lock().unwrap().state.event_cursor()
}

#[test]
fn direct_rejects_removed_note_action_without_changing_a_completed_turn() {
    let (root, service, run, _, _, _) = editable_node();
    service.driving.store(false, Ordering::SeqCst);
    let before = service.runtime.lock().unwrap().state.clone();
    assert_eq!(before.phase, RunPhase::Completed);
    let body = json!({
        "action":"message_node", "node":"task", "runId":run, "instruction":"old action",
    });
    let control = commands::lookup("control").unwrap();
    assert_eq!(control.dispatch(&service, body.clone()).unwrap_err().code, ErrorCode::InvalidRequest);
    assert!(!service.driving.load(Ordering::SeqCst));
    assert_eq!(service.runtime.lock().unwrap().state.event_cursor(), before.event_cursor());
    drop(service);

    let reopened = primary(root.path());
    let reply = control.service(&reopened, &body).and_then(|owner| control.dispatch(&owner, body));
    assert_eq!(reply.unwrap_err().code, ErrorCode::InvalidRequest);
    let rt = reopened.runtime.lock().unwrap();
    let replay = rt.store.load(&run).unwrap();
    assert_eq!(replay.phase, before.phase);
    assert_eq!(replay.nodes["task"].head, before.nodes["task"].head);
    assert_eq!(replay.nodes["task"].status, "completed");
    assert!(replay.nodes["task"].pending_messages.is_empty());
    assert_eq!(replay.executions.len(), before.executions.len());
    assert_eq!(replay.event_cursor(), before.event_cursor());
    assert!(!reopened.driving.load(Ordering::SeqCst));
}

#[test]
fn direct_invalid_images_cannot_cut_history_or_change_the_queue() {
    let (_root, service, run, mut edit, path, prior) = editable_node();
    edit["images"] = json!([{"type":"image","mimeType":"image/png","data":""}]);
    let (_, mut guard) = admit(&service, "edit_node", &edit);
    assert_eq!(dispatch(&service, "edit_node", edit, &mut guard).err().map(|e| e.code),
        Some(ErrorCode::InvalidRequest));
    assert_eq!(fs::read_to_string(path).unwrap(), prior);

    let cursor = {
        let mut rt = service.runtime.lock().unwrap();
        rt.pause(true).unwrap();
        rt.state.event_cursor()
    };
    let mut request = follow_up(&run, cursor);
    request["images"] = json!([{"type":"image","mimeType":"image/png","data":"not base64!"}]);
    assert_eq!(send(&service, &request).err().map(|e| e.code), Some(ErrorCode::InvalidRequest));
    assert_eq!(service.runtime.lock().unwrap().state.event_cursor(), cursor);

    request["images"][0]["data"] = json!("AAAA");
    let accepted = send(&service, &request).unwrap();
    let pending = accepted["eventCursor"].as_i64().unwrap();
    let body = json!({"runId":run, "node":"task", "pendingSequence":pending,
        "branchSequence":pending, "oldText":"/literal", "instruction":"",
        "images":[{"type":"image","mimeType":"text/plain","data":"AAAA"}]});
    let (_, mut guard) = admit(&service, "edit_node", &body);
    assert_eq!(dispatch(&service, "edit_node", body, &mut guard).err().map(|e| e.code),
        Some(ErrorCode::InvalidRequest));
    let rt = service.runtime.lock().unwrap();
    let replay = rt.store.load(&run).unwrap();
    assert_eq!(replay.event_cursor(), pending);
    assert_eq!(replay.nodes["task"].pending_messages[0].instruction, "/literal");
}

#[test]
fn direct_intervention_on_a_waiting_node_is_queued_once_without_starting_a_writer() {
    let (_root, service, run) = direct();
    let cursor = service.runtime.lock().unwrap().state.event_cursor();
    let request = follow_up(&run, cursor);
    let accepted = send(&service, &request).unwrap();
    let queued = accepted["events"].as_array().unwrap().last().unwrap();
    assert_eq!(queued["type"], "node_messaged");
    assert_eq!(queued["queued"], true);
    assert_eq!(queued["request_id"], request["requestId"]);
    let retry = send(&service, &request).unwrap();
    assert_eq!(retry["eventCursor"], accepted["eventCursor"]);
    assert!(!service.driving.load(Ordering::SeqCst));
    let rt = service.runtime.lock().unwrap();
    let replay = rt.store.load(&run).unwrap();
    for state in [&rt.state, &replay] {
        assert_eq!(state.nodes["task"].pending_messages.len(), 1);
        assert!(state.executions.is_empty());
        assert_eq!(state.nodes["task"].pending_messages[0].sequence, state.event_cursor());
    }
}

#[test]
fn direct_stop_projects_the_edited_slot_while_the_old_writer_drains() {
    let (_root, service, run) = direct();
    service.driving.store(true, Ordering::SeqCst);
    let (old, target) = {
        let mut rt = service.runtime.lock().unwrap();
        let initial = rt.browser_metadata().unwrap();
        assert_eq!(initial["workbench"]["directStop"], json!({
            "directStartIndex": 0, "directStartSequence": rt.state.event_cursor()
        }));
        let old = rt.jobs().unwrap().remove(0).execution;
        let writer = rt.browser_metadata().unwrap();
        assert_eq!(writer["workbench"]["directStop"], json!({"executionId": old.id}));
        let start = rt.state.events.iter().find(|e| matches!(e.kind, EventKind::Started { .. })).unwrap().sequence;
        rt.request_execution_stop(Some("task")).unwrap();
        assert!(rt.browser_metadata().unwrap()["workbench"].get("directStop").is_none());
        rt.emit(EventKind::ConversationEdited {
            nodes: vec!["task".into()], target: "task".into(), instruction: "replacement".into(),
            old_instruction: "work".into(), first_turn: true, literal_slash: false, images: None,
            writer_execution_id: None, session_cut: None, from_execution_id: old.id.clone(),
            from_event_sequence: start, from_output_offset: None, retained_steer_sequences: vec![],
            source_direct: false,
        }).unwrap();
        assert!(rt.jobs().unwrap().is_empty());
        let target = rt.browser_metadata().unwrap()["workbench"]["directStop"].clone();
        assert_eq!(target, json!({"directStartIndex": 1, "directStartSequence": rt.state.event_cursor()}));
        assert_eq!(rt.browser_wire().unwrap()["workbench"]["directStop"], target);
        (old, target)
    };
    assert_eq!(send(&service, &json!({"runId":run,"action":"stop","executionId":old.id})).unwrap_err().code,
        ErrorCode::Conflict);
    let mut request = target;
    request["action"] = json!("stop");
    request["runId"] = json!(run);
    let paused = send(&service, &request).unwrap();
    assert_eq!(paused["paused"], true);
    assert!(paused["workbench"].get("directStop").is_none());
    let mut rt = service.runtime.lock().unwrap();
    rt.finish(&old, Ok((String::new(), String::new()))).unwrap();
    assert!(rt.jobs().unwrap().is_empty());
    assert!(rt.state.paused && rt.state.stop_requested);
}

#[test]
fn direct_start_stop_is_bound_to_the_observed_dispatch() {
    let (_root, service, run) = direct();
    service.driving.store(true, Ordering::SeqCst);
    let stop = json!({"action":"stop","runId":run,"directStartIndex":0,"directStartSequence":0});
    let paused = send(&service, &stop).unwrap();
    assert_eq!(paused["phase"], "paused");
    assert!(paused["executions"].as_array().unwrap().is_empty());
    let version = service.runtime.lock().unwrap().state.event_cursor();
    let resume = json!({"action":"resume_node","runId":run,"node":"task","recoverySequence":version});
    send(&service, &resume).unwrap();
    let resumed = service.runtime.lock().unwrap().state.event_cursor();
    assert_eq!(send(&service, &stop).unwrap_err().code, ErrorCode::Conflict);
    let execution = {
        let mut rt = service.runtime.lock().unwrap();
        assert_eq!(rt.state.event_cursor(), resumed);
        assert!(!rt.state.paused && !rt.state.stop_requested);
        rt.jobs().unwrap().remove(0).execution
    };
    let mut current = stop.clone();
    current["directStartSequence"] = json!(resumed);
    send(&service, &current).unwrap();
    let state = service.runtime.lock().unwrap().store.load(&run).unwrap();
    assert!(state.paused && state.stop_requested);
    assert_eq!(state.execution_stop_requests, [execution.id]);
    assert_eq!(state.executions.len(), 1);
}

#[test]
fn direct_stale_branch_is_rejected_before_external_intent_but_exact_retries_survive_edits() {
    let (_root, service, run, _, _, _) = editable_node();
    let seen = {
        let mut rt = service.runtime.lock().unwrap();
        rt.pause(true).unwrap();
        let seen = rt.state.event_cursor();
        rt.emit(EventKind::ConversationRenamed { title: "same branch".into() }).unwrap();
        seen
    };
    let request = follow_up(&run, seen);
    let accepted = send(&service, &request).unwrap();
    assert!(accepted["events"].as_array().unwrap().iter().all(|event| event.get("identity").is_none()));
    let a = service.runtime.lock().unwrap().state.event_cursor();
    let b = edit_pending(&service, &run, a, "/literal", "revised");
    let latest = edit_pending(&service, &run, b, "revised", "/literal");
    {
        let mut rt = service.runtime.lock().unwrap();
        let replay = rt.store.load(&run).unwrap();
        rt.replace_state(replay).unwrap();
        rt.touch();
    }
    send(&service, &request).unwrap();
    let stale = follow_up(&run, seen);
    let (token, mut guard) = admit(&service, "control", &stale);
    assert_eq!(dispatch(&service, "control", stale, &mut guard).unwrap_err().code, ErrorCode::Conflict);
    let rt = service.runtime.lock().unwrap();
    assert!(rt.store.read_receipt(&token, crate::model::now()).unwrap().is_none());
    drop(rt);
    for (field, value) in [
        ("instruction", json!("different")),
        ("literalSlash", json!(false)),
        ("commandInstance", json!("resident:elsewhere")),
        ("streamingBehavior", json!("steer")),
        ("branchSequence", json!(latest)),
    ] {
        let mut conflict = request.clone();
        conflict[field] = value;
        assert_eq!(send(&service, &conflict).unwrap_err().code, ErrorCode::Conflict, "{field}");
    }
    let mut missing = follow_up(&run, latest);
    missing.as_object_mut().unwrap().remove("branchSequence");
    assert_eq!(send(&service, &missing).unwrap_err().code, ErrorCode::Conflict);
    let mut ambiguous = follow_up(&run, latest);
    ambiguous["executionId"] = json!("worker");
    assert_eq!(send(&service, &ambiguous).unwrap_err().code, ErrorCode::InvalidRequest);
    let rt = service.runtime.lock().unwrap();
    assert_eq!(rt.state.event_cursor(), latest);
    assert_eq!(rt.state.nodes["task"].pending_messages.len(), 1);
    assert!(rt.state.paused);
}

#[test]
fn direct_branch_allows_same_branch_appends_and_ignores_irrelevant_slash_flags() {
    let (_root, service, run) = direct();
    let seen = {
        let mut rt = service.runtime.lock().unwrap();
        rt.pause(true).unwrap();
        rt.state.event_cursor()
    };
    let mut request = follow_up(&run, seen);
    request["instruction"] = json!("plain text");
    send(&service, &request).unwrap();
    request["literalSlash"] = json!(false);
    send(&service, &request).unwrap();
    request["requestId"] = json!(Uuid::new_v4());
    send(&service, &request).unwrap();
    let rt = service.runtime.lock().unwrap();
    assert_eq!(rt.state.nodes["task"].pending_messages.len(), 2);
    assert!(rt.state.paused && rt.state.executions.is_empty());
    assert!(!service.driving.load(Ordering::SeqCst));
}

fn admitted_opening(root: &std::path::Path, origin: DirectOrigin) -> Runtime {
    let mut rt = Runtime::open(&root.join("data")).unwrap();
    rt.state.run_id = Uuid::new_v4().to_string();
    rt.emit(EventKind::DirectOpened {
        goal: "title".into(), images: None, literal_slash: false, origin,
        config: serde_json::from_value(json!({"repository":root, "model":"test/model"})).unwrap(),
    }).unwrap();
    rt
}

fn paused_opening(root: &std::path::Path, origin: DirectOrigin) -> Runtime {
    let mut rt = admitted_opening(root, origin);
    rt.pause(true).unwrap();
    rt
}

#[test]
fn direct_cold_resume_refuses_unclaimed_home_input_without_writing_a_pause() {
    let temp = tempfile::tempdir().unwrap();
    let (run, cursor) = {
        let rt = admitted_opening(temp.path(), DirectOrigin::HomePrepared);
        (rt.state.run_id.clone(), rt.state.event_cursor())
    };
    let root = primary(&temp.path().join("data"));
    let service = service_for_run(&root, &run, false).unwrap();
    {
        let rt = service.runtime.lock().unwrap();
        let (view, recovery) = rt.recovery_preview().unwrap().unwrap();
        let hint = recovery.unwrap();
        assert!(view.paused);
        assert_eq!(hint.action, DirectRecoveryAction::Reinvoke);
        assert_eq!(hint.recovery_sequence, cursor);
        assert!(!rt.state.paused);
    }
    for body in [
        json!({"runId":run,"action":"resume","recoverySequence":cursor}),
        json!({"runId":run,"action":"resume_node","node":"task","recoverySequence":cursor}),
    ] {
        let denied = send(&service, &body).unwrap_err();
        assert_eq!(denied.code, ErrorCode::Conflict, "{body}: {denied}");
    }
    let rt = service.runtime.lock().unwrap();
    let replay = rt.store.load(&run).unwrap();
    assert_eq!(rt.state.event_cursor(), cursor);
    assert_eq!(replay.event_cursor(), cursor);
    assert!(!replay.paused && replay.executions.is_empty());
    assert!(!service.driving.load(Ordering::Acquire));
}

#[test]
fn direct_cold_finished_requires_a_valid_followup_to_settle_the_previous_reply() {
    let (temp, first, run) = direct();
    let cursor = {
        let mut rt = first.runtime.lock().unwrap();
        let job = rt.jobs().unwrap().remove(0);
        rt.finish(&job.execution, Ok((String::new(), "done".into()))).unwrap();
        assert_eq!(rt.state.phase, RunPhase::Running);
        rt.state.event_cursor()
    };
    drop(first);
    let root = primary(temp.path());
    let service = service_for_run(&root, &run, false).unwrap();
    let body = follow_up(&run, cursor);
    assert_eq!(send(&service, &follow_up(&run, cursor + 1)).unwrap_err().code, ErrorCode::Conflict);
    let db = rusqlite::Connection::open(temp.path().join("events.sqlite")).unwrap();
    db.execute_batch("CREATE TRIGGER reject_followup BEFORE INSERT ON events
        WHEN NEW.kind='invalidated' BEGIN SELECT RAISE(ABORT,'reject followup'); END;").unwrap();
    let failed = send(&service, &body).unwrap_err();
    assert!(failed.message.contains("reject followup"), "{failed}");
    {
        let rt = service.runtime.lock().unwrap();
        assert_eq!(rt.state.event_cursor(), cursor);
        assert_eq!(rt.store.load(&run).unwrap().event_cursor(), cursor);
        assert!(rt.direct_input_can_settle());
    }
    db.execute_batch("DROP TRIGGER reject_followup").unwrap();
    service.driving.store(true, Ordering::Release);
    send(&service, &body).unwrap();
    send(&service, &body).unwrap();
    let rt = service.runtime.lock().unwrap();
    let stored = rt.store.load(&run).unwrap();
    for view in [&rt.state, &stored] {
        let events: Vec<_> = view.events.iter().filter(|e| e.sequence > cursor).map(|e| &e.kind).collect();
        assert!(matches!(events.as_slice(), [EventKind::Settled, EventKind::Invalidated { .. }]));
        assert_eq!(view.executions.len(), 1);
        assert_eq!(view.nodes["task"].pending_messages.len(), 1);
    }
    assert!(!rt.replayed_interruption());
}

#[test]
fn direct_cold_start_does_not_grant_a_lost_opening() {
    for (origin, action) in [
        (DirectOrigin::HomePrompt, DirectRecoveryAction::New),
        (DirectOrigin::HomePrepared, DirectRecoveryAction::Reinvoke),
    ] {
        let root = tempfile::tempdir().unwrap();
        let rt = paused_opening(root.path(), origin);
        let mut restored = rt.open_run(&rt.state.run_id).unwrap();
        let seen = restored.state.event_cursor();
        let hint = restored.direct_recovery().unwrap();
        assert_eq!(hint.action, action);
        assert_eq!(hint.reason, "host_lost");
        assert_eq!(hint.recovery_sequence, seen);
        assert!(restored.resume_node("task").is_err());
        assert!(restored.pause(false).is_err());
        assert_eq!(restored.state.event_cursor(), seen);
        assert!(restored.state.executions.is_empty());
    }
}

#[cfg(not(feature = "fixture"))]
#[test]
fn direct_lost_host_invalidates_the_live_hint_without_a_new_business_event() {
    let root = tempfile::tempdir().unwrap();
    let mut rt = paused_opening(root.path(), DirectOrigin::HomePrepared);
    let exit = root.path().join("exit");
    rt.adopt_direct(crate::engine::home::FirstTurnBinding::test_pending(&rt.state.run_id, &exit));
    let before = rt.snapshot_version();
    let cursor = rt.state.event_cursor();
    assert_eq!(rt.direct_recovery().unwrap().action, DirectRecoveryAction::Resume);
    fs::write(&exit, "").unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while rt.has_pending_launch("task") {
        assert!(std::time::Instant::now() < deadline);
        rt.reap_exited_launches();
        thread::sleep(std::time::Duration::from_millis(10));
    }
    assert_ne!(rt.snapshot_version(), before);
    assert_eq!(rt.direct_recovery().unwrap().action, DirectRecoveryAction::Reinvoke);
    assert!(rt.resume_node("task").is_err());
    assert_eq!(rt.state.event_cursor(), cursor);
}

#[cfg(not(feature = "fixture"))]
#[test]
fn direct_pending_edit_during_saved_session_ipc_rejects_the_old_message() {
    use crate::engine::idle::tests::{park_for_input, wait_for_pipe};
    let (root, service, run, _, _, _) = editable_node();
    let (session, seen) = {
        let mut rt = service.runtime.lock().unwrap();
        rt.pause(true).unwrap();
        rt.intervene("task", "first").unwrap();
        (rt.state.node_edit_writer("task").unwrap().session_id.clone(), rt.state.event_cursor())
    };
    park_for_input(&run, &session, root.path());
    let request = follow_up(&run, seen);
    let (latest, result) = thread::scope(|s| {
        let pending = s.spawn(|| send(&service, &request));
        wait_for_pipe(root.path());
        let latest = edit_pending(&service, &run, seen, "first", "new context");
        fs::write(root.path().join("resume"), "").unwrap();
        (latest, pending.join().unwrap())
    });
    crate::engine::stop_lingering_for_run(&run);
    assert_eq!(result.unwrap_err().code, ErrorCode::Conflict);
    let rt = service.runtime.lock().unwrap();
    assert_eq!(rt.state.event_cursor(), latest);
    let pending = &rt.state.nodes["task"].pending_messages;
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].instruction, "new context");
}

#[cfg(feature = "fixture")]
#[test]
fn direct_cold_resume_checks_the_target_and_commits_recovery_with_its_receipt() {
    let temp = tempfile::tempdir().unwrap();
    let repository = crate::fixture::repository(temp.path()).unwrap();
    let (run, cursor, worker) = {
        let mut runtime = Runtime::open_lazy(temp.path()).unwrap();
        let config = serde_json::from_value(json!({
            "repository": repository, "model":"test/model", "engine":crate::fixture::ENGINE,
        })).unwrap();
        runtime.open_direct_fixture("replay this turn".into(), config, None).unwrap();
        let job = runtime.jobs().unwrap().remove(0);
        (runtime.state.run_id.clone(), runtime.state.event_cursor(), job.execution.id)
    };

    let primary = primary(temp.path());
    let service = service_for_run(&primary, &run, false).unwrap();
    let before = || {
        let runtime = service.runtime.lock().unwrap();
        assert_eq!(runtime.state.event_cursor(), cursor);
        let replay = runtime.store.load(&run).unwrap();
        assert_eq!(replay.event_cursor(), cursor);
        assert_eq!(replay.executions[0].status, "running");
        assert!(!replay.paused);
        assert!(!service.driving.load(Ordering::SeqCst));
    };
    before();
    let body = json!({"runId":run,"action":"resume_node","node":"task","recoverySequence":cursor});
    let db = rusqlite::Connection::open(temp.path().join("events.sqlite")).unwrap();
    db.execute_batch("CREATE TRIGGER reject_cold_resume BEFORE INSERT ON operation_receipts
        WHEN NEW.sealed=1 BEGIN SELECT RAISE(ABORT,'rollback cold resume'); END;").unwrap();
    let failed = send(&service, &body).unwrap_err();
    assert!(failed.message.contains("rollback cold resume"), "{failed}");
    before();
    db.execute_batch("DROP TRIGGER reject_cold_resume").unwrap();
    // A rename does not change the observed worker or grant a live driver.
    {
        let mut rt = service.runtime.lock().unwrap();
        rt.emit(EventKind::ConversationRenamed { title: "renamed".into() }).unwrap();
        assert!(rt.replayed_interruption() && rt.observed_interruption(&run, cursor));
        assert_eq!(rt.state.executions[0].status, "running");
    }
    let (token, mut guard) = admit(&service, "control", &body);
    let result = dispatch(&service, "control", body.clone(), &mut guard).unwrap();
    drop(guard);
    assert_eq!(result["runId"], run);
    assert_eq!(receipt_owner(&service).unwrap().status(&token)["outcome"]["runId"], run);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while service.driving.load(Ordering::Acquire) {
        assert!(std::time::Instant::now() < deadline);
        thread::sleep(std::time::Duration::from_millis(10));
    }
    assert_eq!(send(&service, &body).unwrap_err().code, ErrorCode::Conflict);
    let state = service.runtime.lock().unwrap().store.load(&run).unwrap();
    assert_eq!(state.executions.len(), 2);
    assert_eq!(state.executions[1].status, "completed");
    assert_eq!(state.events.iter().filter(|e| matches!(&e.kind, EventKind::Failed {
        execution_id: Some(id), error, ..
    } if id == &worker && error.kind() == FailureKind::HostInterrupted)).count(), 1);
    assert_eq!(state.events.iter().filter(|e| matches!(e.kind, EventKind::Paused { paused: false })).count(), 1);
}
