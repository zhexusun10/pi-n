use super::*;
use std::time::Duration;

pub(super) fn primary(root: &std::path::Path) -> Arc<Service> {
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open_lazy(root).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: root.join("unused.ts"),
    });
    register_primary(&service).unwrap();
    service
}

pub(super) fn stored_run(service: &Arc<Service>, run_id: &str) {
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": "/repo", "model": "mock/model", "maxParallel": 1
    }))
    .unwrap();
    let mut state = Snapshot {
        run_id: run_id.into(),
        ..Default::default()
    };
    service
        .runtime
        .lock()
        .unwrap()
        .store
        .append(
            &mut state,
            EventKind::Created {
                goal: String::new(),
                graph: Graph {
                    nodes: vec![Node {
                        isolated_workspace: None,
                        id: "task".into(),
                        task: "task".into(),
                    }],
                    ..Default::default()
                },
                config,
                planning_id: None,
                planning: None,
            },
        )
        .unwrap();
}

fn stored_execution_run(service: &Arc<Service>, run_id: &str, execution_id: &str) {
    stored_run(service, run_id);
    let execution: Execution = serde_json::from_value(serde_json::json!({
        "id": execution_id,
        "node": "task",
        "revision": 1,
        "attempt": 1,
        "sessionId": "session",
        "worktree": "",
        "before": "",
        "after": null,
        "status": "running",
        "output": "",
        "outputBytes": 0,
        "startedAt": 1,
        "completedAt": null
    }))
    .unwrap();
    let runtime = service.runtime.lock().unwrap();
    let mut state = runtime.store.load(run_id).unwrap();
    runtime
        .store
        .append(
            &mut state,
            EventKind::Started {
                execution,
                message_sequences: Some(vec![]),
                fresh_restart: false,
            },
        )
        .unwrap();
    runtime
        .store
        .append(
            &mut state,
            EventKind::Output {
                execution_id: execution_id.into(),
                text: "history output".into(),
            },
        )
        .unwrap();
}

#[test]
fn historical_queries_reuse_readers_across_routing_and_transcript_pages() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    stored_execution_run(&service, "history", "work");
    let reads = || crate::store::ACCESS_COUNTS.with_borrow(|c| c.readers);
    let before = reads();
    let body = serde_json::json!({"runId":"history", "executionId":"work", "limit":7});
    let page = || {
        let scoped = api_service(&service, "get_execution_output", &body)?;
        dispatch(&scoped, "get_execution_output", body.clone())
    };
    assert_eq!(page().unwrap()["content"], "history");
    assert_eq!(page().unwrap()["content"], "history");
    assert_eq!(reads() - before, 1, "metadata and pages must reuse an idle reader");
    service.runtime.lock().unwrap().store.delete_run("history").unwrap();
    assert!(page().is_err(), "a pooled reader must observe deletion");
}

#[test]
fn historical_queries_fence_equal_revisions_from_different_databases() {
    use serde_json::{json, Value};
    let first = tempfile::tempdir().unwrap();
    let second = tempfile::tempdir().unwrap();
    let a = primary(first.path());
    let b = primary(second.path());
    for (service, title) in [(&a, "original"), (&b, "replacement")] {
        stored_run(service, "same");
        let runtime = service.runtime.lock().unwrap();
        let mut state = runtime.store.load("same").unwrap();
        runtime.store.append(&mut state, EventKind::ConversationRenamed { title: title.into() }).unwrap();
    }
    let poll = |service, version: &Value| run_queries::cold_snapshot(service, true,
        &json!({"runId":"same", "version":version, "detail":"metadata"})).unwrap().unwrap();
    let original = poll(&a, &Value::Null);
    assert_eq!(original["snapshot"]["title"], "original");
    // Simulate changing the file behind a cached slot without renaming a live WAL database.
    let replacement = history_reader(second.path()).unwrap();
    let refreshed = run_queries::projection(&a, &replacement, "same").unwrap();
    assert_eq!(refreshed.title.as_deref(), Some("replacement"));
    let next = poll(&b, &original["version"]);
    assert_eq!(next["snapshot"]["title"], "replacement");
    assert_ne!(next["version"], original["version"]);
    assert!(poll(&b, &next["version"])["snapshot"].is_null());
}

#[test]
fn historical_queries_reuse_recent_runs_and_evict_the_least_recent() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    let reader = history_reader(temp.path()).unwrap();
    let read = |id| run_queries::projection(&service, &reader, id).unwrap();
    for id in ["a", "b", "c", "d", "e", "f", "g"] { stored_run(&service, id); }
    let a = read("a");
    let b = read("b");
    for id in ["c", "d", "e", "f"] { read(id); }
    assert!(Arc::ptr_eq(&a, &read("a")));
    read("g");
    assert!(Arc::ptr_eq(&a, &read("a")));
    assert!(!Arc::ptr_eq(&b, &read("b")));
    invalidate_service_cache(temp.path(), Some("a"));
    assert!(!Arc::ptr_eq(&a, &read("a")));
}

#[test]
fn historical_queries_reconcile_ordered_revisions_without_opening_writers() {
    use serde_json::json;
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    stored_run(&service, "first");
    stored_execution_run(&service, "second", "work");
    let path = temp.path().join("events.sqlite");
    let runtime = service.runtime.lock().unwrap();
    let mut state = runtime.store.load("second").unwrap();
    runtime.store.append(&mut state, EventKind::Finished {
        execution_id: "work".into(), head: "head".into(), output: String::new(),
        output_bytes: 14, metrics: None,
    }).unwrap();
    runtime.store.append(&mut state, EventKind::Settled).unwrap();
    let latest = state.events.last().unwrap().sequence;
    let (first, _) = runtime.store.run_event_revision("first").unwrap().unwrap();
    let summary = crate::store::conversation_summaries(&path).unwrap().conversations;
    assert_eq!(summary.iter().find(|s| s.run_id == "second").unwrap().last_sequence, latest);
    crate::store::forget_catalog(&path);
    // Keep the unrelated primary locked throughout. Repeated IDs and absent
    // rows must not shift any other Run's revision in the batch response.
    let versions = || dispatch(&service, "conversation_revisions", json!({
        "runIds": ["second", "unknown", "first", "second"]
    })).unwrap();
    assert_eq!(versions(), json!([latest, null, first, latest]));
    let poll = |version: serde_json::Value| run_queries::cold_snapshot(&service, true,
        &json!({"runId":"second", "version":version, "detail":"metadata", "delta":true}));
    let initial = poll(json!(null)).unwrap().unwrap();
    assert_eq!(initial["snapshot"]["runId"], "second");
    assert_eq!(initial["snapshot"]["phase"], "completed");
    let navigation = run_queries::cold_snapshot(&service, false,
        &json!({"runId":"second", "detail":"metadata", "withVersion":true})).unwrap().unwrap();
    assert_eq!(navigation, initial, "cold navigation and polls share a cursor");
    let reader = history_reader(temp.path()).unwrap();
    let projection = || run_queries::projection(&service, &reader, "second");
    let cached = projection().unwrap();
    assert!(Arc::ptr_eq(&cached, &projection().unwrap()));
    let full = run_queries::cold_snapshot(&service, false, &json!({"runId":"second"}))
        .unwrap().unwrap();
    assert_eq!(full["runId"], "second");
    assert!(poll(initial["version"].clone()).unwrap().unwrap()["snapshot"].is_null());
    runtime.store.append(&mut state, EventKind::ConversationRenamed { title: "renamed".into() }).unwrap();
    let next = state.events.last().unwrap().sequence;
    assert_eq!(versions(), json!([next, null, first, next]));
    let changed = poll(initial["version"].clone()).unwrap().unwrap();
    assert_eq!(changed["snapshot"]["title"], "renamed");
    let refreshed = projection().unwrap();
    assert!(!Arc::ptr_eq(&cached, &refreshed));
    assert_ne!(initial["version"], changed["version"]);
    runtime.store.delete_run("second").unwrap();
    assert_eq!(versions(), json!([null, null, first, null]));
    assert_eq!(poll(changed["version"].clone()).unwrap_err().code, ErrorCode::RunNotFound);
    assert_eq!(projection().unwrap_err().code, ErrorCode::RunNotFound);
    invalidate_service_cache(temp.path(), Some("second"));
    assert_eq!(Arc::strong_count(&refreshed), 1);
    assert!(indexed(temp.path(), "second").unwrap().is_none());
}

#[test]
fn historical_queries_repair_at_same_sequence_retires_poll_and_cached_projection() {
    use serde_json::{json, Value};
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    stored_run(&service, "repaired");
    let db = temp.path().join("events.sqlite");
    let poll = |version: &Value| run_queries::cold_snapshot(&service, true,
        &json!({"runId":"repaired", "version":version, "detail":"metadata"})).unwrap().unwrap();
    let before = poll(&Value::Null);
    assert_eq!(before["snapshot"]["originalGoal"], "");
    let reader = history_reader(temp.path()).unwrap();
    let (sequence, repairs) = run_queries::revision(&reader, "repaired").unwrap();
    let external = rusqlite::Connection::open(&db).unwrap();
    external.execute("UPDATE events SET payload=json_set(payload,'$.goal','fixed')
                      WHERE run_id='repaired'", []).unwrap();
    let refreshed = poll(&before["version"]);
    assert_eq!(refreshed["snapshot"]["originalGoal"], "fixed");
    let (after, next_repairs) = run_queries::revision(&reader, "repaired").unwrap();
    assert_eq!(sequence, after);
    assert!(next_repairs > repairs);
    assert_ne!(refreshed["version"], before["version"]);
    assert!(poll(&refreshed["version"])["snapshot"].is_null());
}

#[test]
fn historical_queries_warming_only_invalidates_the_charged_run() {
    use serde_json::{json, Value};
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    stored_run(&service, "a");
    stored_run(&service, "b");
    let poll = |id: &str, version: &Value| run_queries::cold_snapshot(&service, true,
        &json!({"runId":id, "version":version, "detail":"metadata"})).unwrap().unwrap();
    let a = poll("a", &Value::Null);
    let b = poll("b", &Value::Null);
    let entries = ["one", "two"].map(|id| json!({"type":"usage", "kind":"cache_warm",
        "id": id, "usage":{"input":10}}));
    let charge = |session: &str| record_cache_warming(temp.path(), "a", session, &entries).unwrap();
    charge("session");
    assert!(poll("b", &b["version"])["snapshot"].is_null());
    let changed = poll("a", &a["version"]);
    assert_eq!(changed["snapshot"]["runId"], "a");
    assert_ne!(changed["version"], a["version"]);
    charge("session");
    assert!(poll("a", &changed["version"])["snapshot"].is_null());
    charge("another");
    let next = poll("a", &changed["version"]);
    assert_ne!(next["version"], changed["version"]);
    assert!(poll("a", &next["version"])["snapshot"].is_null());
    assert!(poll("b", &b["version"])["snapshot"].is_null());
}

#[test]
fn historical_queries_navigation_prefetch_and_transcripts_leave_no_live_service() {
    use serde_json::json;
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    stored_execution_run(&service, "history", "work");
    let read = |command| {
        let mut body = json!({"runId":"history","detail":"metadata"});
        if command != "snapshot" {
            body["executionId"] = json!("work");
        }
        let scoped = api_service(&service, command, &body)?;
        dispatch(&scoped, command, body)
    };
    let before = history("history".into(), &service).unwrap();
    assert_eq!(read("snapshot").unwrap()["runId"], "history");
    assert_eq!(read("get_execution_output").unwrap()["content"], "history output");
    let changes = file_changes_api_tests::read_changes(|| read("get_file_changes"));
    assert_eq!(changes["runId"], "history");
    assert!(indexed(temp.path(), "history").unwrap().is_none());
    assert_eq!(history("history".into(), &service).unwrap().events.len(), before.events.len());
    // Polling acquires a versioned owner, never a recovery write. Only
    // the subsequent explicit selection may retire an orphaned writer.
    let body = json!({"runId":"history", "detail":"metadata"});
    assert!(run_queries::cold_snapshot(&service, true, &body).unwrap().is_none());
    let owner = api_service(&service, "snapshot_if_changed", &body).unwrap();
    let reply = dispatch(&owner, "snapshot_if_changed", body.clone()).unwrap();
    assert_eq!(reply["snapshot"]["eventCursor"], before.event_cursor());
    assert_eq!(snapshot(&owner).unwrap().executions[0].status, "running");
    assert_eq!(history("history".into(), &service).unwrap().event_cursor(), before.event_cursor());
    assert!(run_queries::cold_snapshot(&service, true, &body).unwrap().is_none());
    assert!(Arc::ptr_eq(&owner, &api_service(&service, "snapshot", &body).unwrap()));
    let recovered = load_run("history".into(), &owner).unwrap();
    assert_eq!(recovered.executions[0].status, "failed");
    assert!(recovered.event_cursor() > before.event_cursor());
    invalidate_service_cache(temp.path(), None);
}

#[test]
fn cold_dag_followup_recovers_between_workers_without_replaying_finished_turns() {
    use serde_json::json;
    let data = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let service = primary(data.path());
    for (isolated_workspace, finished) in [(Some(false), false), (Some(false), true), (None, true)] {
        let mut rt = service.runtime.lock().unwrap().open_run("").unwrap();
        let graph = Graph {
            nodes: vec![Node { isolated_workspace, id: "task".into(), task: "work".into() }],
            edges: vec![],
        };
        let config = serde_json::from_value(json!({
            "repository": project.path(), "model": "mock/model"
        })).unwrap();
        rt.create(graph, config).unwrap();
        rt.set_route("graph").unwrap();
        rt.approve().unwrap();
        let initial = rt.jobs().unwrap().remove(0);
        rt.finish_test_turn(&initial, "done");
        assert!(rt.jobs().unwrap().is_empty());
        rt.intervene("task", "question").unwrap();
        if finished {
            let followup = rt.jobs().unwrap().remove(0);
            rt.finish_test_turn(&followup, "answer");
        }
        // Simulate a shutdown before Started or between Finished and Settled.
        assert!(!rt.active() && rt.state.phase == "followup");
        let body = json!({"runId":rt.state.run_id, "detail":"metadata", "withVersion":true});
        let seen = rt.state.event_cursor();
        drop(rt);
        let read = run_queries::cold_snapshot(&service, false, &body).unwrap().unwrap();
        assert!(read["version"].is_string());
        assert_eq!(read["snapshot"]["eventCursor"], seen);
        assert_eq!(read["snapshot"]["phase"], "paused", "the workbench can offer recovery without a write");
        let run = body["runId"].as_str().unwrap();
        let history = history(run.into(), &service).unwrap();
        assert_eq!(history.phase, "followup");
        assert_eq!(history.event_cursor(), seen);
        assert!(run_queries::cold_snapshot(&service, true, &body).unwrap().is_none());
        let owner = api_service(&service, "snapshot_if_changed", &body).unwrap();
        let mut recovered = owner.runtime.lock().unwrap();
        assert_eq!(recovered.state.phase, "followup");
        recovered.load_run(run).unwrap();
        assert!(recovered.state.paused);
        recovered.pause(false).unwrap();
        let jobs = recovered.jobs().unwrap();
        if finished {
            assert!(jobs.is_empty());
            assert_eq!(recovered.state.phase, "completed");
        } else {
            assert_eq!(jobs.len(), 1);
            assert_eq!(jobs[0].task, "question");
        }
    }
}

#[test]
fn transcript_reads_fall_back_to_durable_metadata_while_a_run_is_busy() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    stored_execution_run(&service, "transcript-read", "execution");
    let held = service.runtime.lock().unwrap();
    let reader = service.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    let worker = thread::spawn(move || {
        let body = serde_json::json!({
            "runId": "transcript-read", "executionId": "execution", "offset": 0,
            "limit": 64, "compact": true, "detail": "metadata"
        });
        let scoped = api_service(&reader, "get_execution_output", &body).unwrap();
        tx.send(dispatch(&scoped, "get_execution_output", body))
            .unwrap();
    });

    let result = rx.recv_timeout(Duration::from_secs(2));
    drop(held);
    worker.join().unwrap();
    let page = result
        .expect("transcript reads must not queue behind the projection lock")
        .unwrap();
    assert_eq!(page["content"], "history output");
}

#[test]
fn historical_replay_does_not_wait_for_the_projection_mutex() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    stored_run(&service, "history-read");
    let held = service.runtime.lock().unwrap();
    let reader = service.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    let worker = thread::spawn(move || tx.send(history("history-read".into(), &reader)).unwrap());

    let result = rx.recv_timeout(Duration::from_secs(2));
    drop(held);
    worker.join().unwrap();
    let snapshot = result
        .expect("historical replay must not queue behind the projection lock")
        .unwrap();
    assert_eq!(snapshot.run_id, "history-read");
}

#[test]
fn busy_settings_snapshot_falls_back_to_durable_metadata() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    stored_run(&service, "settings-read");
    let held = service.runtime.lock().unwrap();
    let reader = service.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    let worker = thread::spawn(move || {
        let body = serde_json::json!({
            "runId": "settings-read", "compact": true, "detail": "metadata"
        });
        let scoped = api_service(&reader, "snapshot", &body).unwrap();
        tx.send(dispatch(&scoped, "snapshot", body)).unwrap();
    });

    let result = rx.recv_timeout(Duration::from_secs(2));
    drop(held);
    worker.join().unwrap();
    let metadata = result
        .expect("settings metadata must not queue behind the projection lock")
        .unwrap();
    assert_eq!(metadata["runId"], "settings-read");
}

#[test]
fn nonblocking_fallback_survives_primary_unlock_before_dispatch_for_other_run() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    stored_execution_run(&service, "other-run", "other-exec");
    {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.replace_state(Snapshot { run_id: "primary-run".into(), ..Default::default() }).unwrap();
    }

    let output_body = serde_json::json!({
        "runId": "other-run", "executionId": "other-exec", "offset": 0,
        "limit": 64, "compact": true, "detail": "metadata"
    });
    let snapshot_body = serde_json::json!({
        "runId": "other-run", "compact": true, "detail": "metadata"
    });

    // Acquire primary.runtime while api_service runs (forcing fallback to primary),
    // then release it BEFORE dispatch runs to exercise the TOCTOU window.
    let held = service.runtime.lock().unwrap();
    let output_scoped = api_service(&service, "get_execution_output", &output_body).unwrap();
    let snapshot_scoped = api_service(&service, "snapshot", &snapshot_body).unwrap();
    drop(held);

    let page = dispatch(&output_scoped, "get_execution_output", output_body).unwrap();
    assert_eq!(page["content"], "history output");

    let metadata = dispatch(&snapshot_scoped, "snapshot", snapshot_body).unwrap();
    assert_eq!(metadata["runId"], "other-run");
}

#[test]
fn metadata_snapshot_without_run_id_waits_for_contended_runtime_instead_of_returning_would_block() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    service.runtime.lock().unwrap().replace_state(Snapshot { run_id: "active-run".into(), ..Default::default() }).unwrap();

    let held = service.runtime.lock().unwrap();
    let reader = service.clone();
    let worker = thread::spawn(move || {
        dispatch(
            &reader,
            "snapshot",
            serde_json::json!({ "detail": "metadata" }),
        )
    });
    thread::sleep(Duration::from_millis(30));
    drop(held);

    let metadata = worker.join().unwrap().unwrap();
    assert_eq!(metadata["runId"], "active-run");
}

#[test]
fn a_busy_run_does_not_hold_the_primary_runtime_during_unrelated_lookup() {
    let temp = tempfile::tempdir().unwrap();
    let primary = primary(temp.path());
    let busy = service_for_run(&primary, "busy", true).unwrap();
    let held = busy.runtime.lock().unwrap();
    let other_primary = primary.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    let lookup = thread::spawn(move || {
        tx.send(service_for_run(&other_primary, "new-conversation", true))
            .unwrap();
    });
    let result = rx.recv_timeout(Duration::from_millis(3000));
    let primary_available = primary.runtime.try_lock().is_ok();
    // Always unblock the old implementation before asserting, so a failing
    // regression cannot leak a locked global registry into other tests.
    drop(held);
    lookup.join().unwrap();
    invalidate_service_cache(temp.path(), None);
    assert!(
        primary_available,
        "Run lookup must not hold the primary mutex while waiting on another Run"
    );
    assert!(
        result.is_ok(),
        "An unrelated busy Run must not stall a new conversation"
    );
    assert!(result.unwrap().is_ok());
}

#[test]
fn hot_run_lookup_and_deletion_checks_do_not_wait_for_an_unrelated_primary() {
    for deleted in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let primary = primary(temp.path());
        let hot = service_for_run(&primary, "hot-conversation", true).unwrap();
        hot.runtime
            .lock()
            .unwrap()
            .emit(EventKind::Created {
                goal: String::new(),
                graph: Graph::default(),
                config: serde_json::from_value(serde_json::json!({
                    "repository":temp.path(), "model":"test/model", "maxParallel":1
                }))
                .unwrap(),
                planning_id: None,
                planning: None,
            })
            .unwrap();
        if deleted {
            hot.runtime
                .lock()
                .unwrap()
                .store
                .delete_run("hot-conversation")
                .unwrap();
        }
        let held = primary.runtime.lock().unwrap();
        let reader = primary.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        let worker = thread::spawn(move || {
            tx.send(service_for_run(&reader, "hot-conversation", false))
                .unwrap();
        });
        let result = rx.recv_timeout(Duration::from_secs(2));
        drop(held);
        worker.join().unwrap();
        invalidate_service_cache(temp.path(), None);
        let result = result.expect("a hot Run lookup must not wait for the primary Run lock");
        if deleted {
            assert_eq!(
                result.err().map(|error| error.code),
                Some(ErrorCode::RunNotFound),
                "a cached owner cannot resurrect a deleted Run"
            );
        } else {
            assert!(Arc::ptr_eq(&result.unwrap(), &hot));
        }
    }
}

#[test]
fn remembered_service_roots_do_not_keep_runtime_leases_alive() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    let child = service_for_run(&service, "weak-address", true).unwrap();
    invalidate_service_cache(temp.path(), None);
    drop(child);
    drop(service);
    let reopened = Runtime::open_lazy(temp.path());
    assert!(
        reopened.is_ok(),
        "root memoization must retain only weak Service ownership"
    );
}

#[test]
fn repository_status_does_not_wait_for_a_busy_primary_runtime() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("source");
    fs::create_dir(&source).unwrap();
    let primary = primary(&temp.path().join("runtime"));
    let held = primary.runtime.lock().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let worker = thread::spawn(move || {
        tx.send(repository_status(source.to_string_lossy().into_owned()))
            .unwrap();
    });
    let result = rx.recv_timeout(Duration::from_secs(2));
    // Release and join before asserting so the old blocking implementation
    // fails without leaking a deadlocked test thread or poisoning its mutex.
    drop(held);
    worker.join().unwrap();
    let status = result
        .expect("read-only binding status must not wait for the Run lock")
        .unwrap();
    assert_eq!(status["valid"], true);
    assert!(status.get("sizeLimitExceeded").is_none());
}

#[test]
fn saving_model_defaults_does_not_rediscover_or_scan_the_repository() {
    let temp = tempfile::tempdir().unwrap();
    let primary = primary(temp.path());
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": temp.path(), "model": "mock/model", "maxParallel": 1
    }))
    .unwrap();
    let saved = save_config(config, &primary).unwrap();
    assert_eq!(saved.config.model, "mock/model");
    assert!(
        serde_json::to_value(&saved).unwrap().get("repositoryInfo").is_none(),
        "Saving model settings is not repository discovery"
    );
}

#[test]
fn bootstrap_recovers_legacy_model_defaults_without_rewriting_history() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    let legacy: Config = serde_json::from_value(serde_json::json!({
        "repository": temp.path(), "model": "legacy-model", "autoApprove": false
    })).unwrap();
    service.runtime.lock().unwrap().replace_state(Snapshot {
        mode: crate::model::CompileState {
            config: Some(legacy.clone()),
            ..Default::default()
        }.into(),
        run_id: "legacy".into(),
        ..Default::default()
    }).unwrap();
    let payload = serde_json::to_string(&legacy).unwrap();
    for saved in [false, true] {
        if saved {
            service.runtime.lock().unwrap().store.seed_settings(&payload);
        }
        let boot = bootstrap(&service, true).unwrap();
        assert_eq!(boot.config.repository, legacy.repository);
        assert!(!boot.config.auto_approve);
        assert!(boot.config.model.is_empty());
        assert_eq!(boot.snapshot["config"]["model"], "legacy-model");
        assert!(save_config(legacy.clone(), &service).is_err());
        assert_eq!(service.runtime.lock().unwrap().store.settings_payload().is_some(), saved);
    }
    assert_eq!(service.runtime.lock().unwrap().store.settings_payload(), Some(payload));
}

#[test]
fn sidebar_metadata_bootstrap_uses_summaries_without_repository_discovery() {
    let temp = tempfile::tempdir().unwrap();
    let primary = primary(temp.path());
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": temp.path().join("not-a-git-checkout"), "model": "mock/model", "maxParallel": 1
    })).unwrap();
    primary.runtime.lock().unwrap().save_default_config(&config).unwrap();
    let mut state = Snapshot {
        run_id: "sidebar-card".into(),
        ..Default::default()
    };
    primary
        .runtime
        .lock()
        .unwrap()
        .store
        .append(
            &mut state,
            EventKind::Created {
                goal: "Sidebar title".into(),
                graph: Graph {
                    nodes: vec![Node {
                        isolated_workspace: None,
                        id: "a".into(),
                        task: "work".into(),
                    }],
                    ..Default::default()
                },
                config: config.clone(),
                planning_id: None,
                planning: None,
            },
        )
        .unwrap();
    let boot = bootstrap(&primary, true).unwrap();
    assert!(
        boot.repository_info.is_none(),
        "metadata bootstrap must not inspect the working tree"
    );
    assert_eq!(boot.config.repository, config.repository);
    let conversations = boot.conversations.unwrap();
    assert_eq!(conversations.len(), 1);
    assert_eq!(conversations[0].run_id, "sidebar-card");
    assert_eq!(conversations[0].title, "Sidebar title");
    assert_eq!(conversations[0].repository, config.repository);
    assert_eq!(conversations[0].phase, "awaiting_approval");
    assert!(!conversations[0].has_active_executions);
    crate::store::forget_catalog(&temp.path().join("events.sqlite"));
}

#[test]
fn sidebar_failure_cannot_fail_bootstrap_or_an_already_committed_settings_save() {
    let temp = tempfile::tempdir().unwrap();
    let primary = primary(temp.path());
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": temp.path(), "model": "mock/model", "maxParallel": 1
    }))
    .unwrap();
    // A fault only in the disposable catalog's read path. The live runtime and
    // settings row remain usable.
    rusqlite::Connection::open(temp.path().join("events.sqlite"))
        .unwrap()
        .execute_batch("DROP TABLE deleted_runs")
        .unwrap();
    let boot = bootstrap(&primary, true).unwrap();
    assert!(
        boot.conversations.is_none(),
        "failure must not become an authoritative empty list"
    );
    let saved = save_config(config.clone(), &primary).unwrap();
    assert!(
        serde_json::to_value(&saved).unwrap().get("conversations").is_none(),
        "settings saves do not build the catalog"
    );
    assert_eq!(saved.config.model, "mock/model");
    let disk = primary.runtime.lock().unwrap().store.settings().unwrap().unwrap().config;
    assert_eq!(disk.model, config.model);
    crate::store::forget_catalog(&temp.path().join("events.sqlite"));
}

#[test]
fn concurrent_lookups_of_one_identity_share_one_writer() {
    let temp = tempfile::tempdir().unwrap();
    let primary = primary(temp.path());
    let barrier = Arc::new(std::sync::Barrier::new(8));
    let lookups: Vec<_> = (0..8)
        .map(|_| {
            let primary = primary.clone();
            let barrier = barrier.clone();
            thread::spawn(move || {
                barrier.wait();
                service_for_run(&primary, "same-conversation", true).unwrap()
            })
        })
        .collect();
    let services: Vec<_> = lookups
        .into_iter()
        .map(|lookup| lookup.join().unwrap())
        .collect();
    assert!(services
        .iter()
        .all(|service| Arc::ptr_eq(service, &services[0])));
    invalidate_service_cache(temp.path(), None);
}

#[test]
fn run_lookup_opens_cold_history_while_unrelated_projections_remain_locked() {
    let temp = tempfile::tempdir().unwrap();
    let primary = primary(temp.path());
    stored_run(&primary, "existing");
    let busy = service_for_run(&primary, "busy", true).unwrap();
    let primary_guard = primary.runtime.lock().unwrap();
    let busy_guard = busy.runtime.lock().unwrap();
    let reader = primary.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    let lookup = thread::spawn(move || {
        tx.send(service_for_run(&reader, "existing", false))
            .unwrap()
    });
    let result = rx.recv_timeout(Duration::from_secs(3));
    drop((primary_guard, busy_guard));
    lookup.join().unwrap();
    let opened = result
        .expect("must not wait for either projection")
        .unwrap();
    assert_eq!(snapshot(&opened).unwrap().run_id, "existing");
    invalidate_service_cache(temp.path(), None);
}

#[test]
fn run_lookup_scoped_snapshots_fence_a_switch_after_routing() {
    let temp = tempfile::tempdir().unwrap();
    let primary = primary(temp.path());
    stored_run(&primary, "A");
    stored_run(&primary, "B");
    primary.runtime.lock().unwrap().load_run("A").unwrap();
    let body = serde_json::json!({"runId":"A", "version":"A:previous", "delta":true, "detail":"metadata"});
    let routed = api_service(&primary, "snapshot_if_changed", &body).unwrap();
    primary.runtime.lock().unwrap().load_run("B").unwrap();
    let poll = dispatch(&routed, "snapshot_if_changed", body.clone()).unwrap();
    assert_eq!(poll["busy"], true);
    assert_eq!(poll["version"], "A:previous");
    assert!(poll["snapshot"].is_null() && poll["delta"].is_null());
    assert_eq!(dispatch(&routed, "snapshot", serde_json::json!({"runId":"A"})).unwrap_err().code, ErrorCode::RunLookupBusy);
    let snapshot = serde_json::json!({"runId":"A", "detail":"metadata", "withVersion":true});
    assert_eq!(dispatch(&routed, "snapshot", snapshot).unwrap()["runId"], "A");
    assert_eq!(dispatch(&primary, "snapshot", serde_json::json!({})).unwrap()["runId"], "B");
}

#[test]
fn run_lookup_classifies_workspace_wide_contention_as_retryable() {
    let temp = tempfile::tempdir().unwrap();
    let primary = primary(temp.path());
    stored_run(&primary, "cold");
    let gate = construction_gate(&primary).unwrap();
    let clear = gate.write().unwrap();
    let error = service_for_run(&primary, "cold", false).err().unwrap();
    let (status, body) = api_transport::error_response(error, "lookup-request");
    assert_eq!(status, 503);
    assert_eq!(body["errorInfo"]["code"], "RUN_LOOKUP_BUSY");
    assert_eq!(body["errorInfo"]["retryable"], true);
    drop(clear);
    assert!(service_for_run(&primary, "cold", false).is_ok());
    invalidate_service_cache(temp.path(), None);
}

#[test]
fn run_lookup_reuses_a_locked_renamed_writer_and_releases_the_old_key() {
    let temp = tempfile::tempdir().unwrap();
    let primary = primary(temp.path());
    let busy = service_for_run(&primary, "original-alias", true).unwrap();
    let mut held = busy.runtime.lock().unwrap();
    assert!(held.unbound_state_mut().is_err());
    held.replace_state(Snapshot { run_id: "durable-identity".into(), ..Default::default() }).unwrap();
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": temp.path(), "model": "mock/model", "maxParallel": 1
    }))
    .unwrap();
    held.emit(EventKind::Created {
        goal: String::new(),
        graph: Graph::default(),
        config,
        planning_id: None,
        planning: None,
    })
    .unwrap();
    let other_primary = primary.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    let lookup = thread::spawn(move || {
        tx.send(service_for_run(&other_primary, "durable-identity", false))
            .unwrap();
    });
    let result = rx.recv_timeout(Duration::from_secs(2));
    let primary_available = primary.runtime.try_lock().is_ok();
    drop(held);
    lookup.join().unwrap();
    assert!(primary_available);
    let resolved = result
        .expect("must resolve the identity without its projection lock")
        .unwrap();
    assert!(Arc::ptr_eq(&resolved, &busy));
    let old = service_for_run(&primary, "original-alias", true).unwrap();
    assert!(!Arc::ptr_eq(&old, &busy));
    // Do not move a different writer onto an already owned identity.
    let mut runtime = old.runtime.lock().unwrap();
    let prior = runtime.state.run_id.clone();
    assert!(runtime
        .replace_state(Snapshot {
            run_id: "durable-identity".into(),
            ..Default::default()
        })
        .is_err());
    assert_eq!(runtime.state.run_id, prior);
    assert!(Arc::ptr_eq(&old, &service_for_run(&primary, &prior, true).unwrap()));
    assert!(Arc::ptr_eq(&busy, &service_for_run(&primary, "durable-identity", false).unwrap()));
    invalidate_service_cache(temp.path(), None);
}

#[test]
fn sse_event_stream_coalesces_outputs_and_suppresses_mid_stream_snapshot_storms() {
    let temp = tempfile::tempdir().unwrap();
    let mut stream = subscribe_runtime_events();
    let mut connected_buf = [0u8; 64];
    let n = std::io::Read::read(&mut stream, &mut connected_buf).unwrap();
    assert_eq!(&connected_buf[..n], b": connected\n\n");

    let mut runtime = Runtime::open_lazy(temp.path()).unwrap();
    runtime.state.run_id = "sse-run".into();
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": temp.path(), "model": "mock/model", "maxParallel": 1
    }))
    .unwrap();
    runtime
        .emit(EventKind::Created {
            goal: "test sse".into(),
            graph: Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "node-1".into(),
                    task: "work".into(),
                }],
                edges: vec![],
            },
            config,
            planning_id: None,
            planning: None,
        })
        .unwrap();
    runtime
        .emit(EventKind::Started {
            message_sequences: None,
            fresh_restart: false,
            execution: Execution {
                merger_target: None,
                id: "exec-1".into(),
                node: "node-1".into(),
                revision: 1,
                attempt: 1,
                session_id: "sess-1".into(),
                worktree: temp.path().to_string_lossy().into_owned(),
                before: String::new(),
                workspace_lineage: vec![],
                after: None,
                input: None,
                result: None,
                status: "running".into(),
                output: String::new(),
                output_bytes: 0,
                pid: None,
                started_at: now(),
                completed_at: None,
                metrics: None,
            },
        })
        .unwrap();
    // First output chunk (0 -> 6 bytes) emits both snapshot_changed and output_available.
    runtime
        .emit_outputs(vec![EventKind::Output {
            execution_id: "exec-1".into(),
            text: "first\n".into(),
        }])
        .unwrap();

    // The bus is process-wide: parallel Run tests can legitimately publish
    // other frames, and one transport read is not a complete coalesced batch.
    fn own_frames(stream: &mut SseStreamReceiver, expected: &str) -> String {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let mut pending = String::new();
        let mut own = String::new();
        while !own.contains(expected) {
            assert!(
                std::time::Instant::now() < deadline,
                "Missing {expected}: {own}"
            );
            let mut bytes = vec![0; 64 * 1024];
            let count = std::io::Read::read(stream, &mut bytes).unwrap();
            assert!(count > 0);
            pending.push_str(&String::from_utf8_lossy(&bytes[..count]));
            while let Some(end) = pending.find("\n\n") {
                let frame: String = pending.drain(..end + 2).collect();
                if frame.contains("\"runId\":\"sse-run\"") {
                    own.push_str(&frame);
                }
            }
        }
        own
    }
    let frame1 = own_frames(&mut stream, "\"totalBytes\":6");
    assert!(
        frame1.contains("event: snapshot_changed"),
        "Creation, start and first output byte must emit snapshot_changed: {frame1}"
    );
    assert!(
        frame1.contains("\"executionId\":\"exec-1\"") && frame1.contains("\"totalBytes\":6"),
        "First output chunk must emit output_available with totalBytes=6: {frame1}"
    );

    // Subsequent burst of output chunks (>0 -> >0 bytes) must coalesce into one
    // output_available with the final byte count and MUST NOT emit snapshot_changed.
    runtime
        .emit_outputs(vec![
            EventKind::Output {
                execution_id: "exec-1".into(),
                text: "second\n".into(),
            },
            EventKind::Output {
                execution_id: "exec-1".into(),
                text: "third\n".into(),
            },
        ])
        .unwrap();

    let frame2 = own_frames(&mut stream, "\"totalBytes\":19");
    assert!(
        !frame2.contains("event: snapshot_changed"),
        "Mid-stream output chunks must not trigger snapshot_changed storms: {frame2}"
    );
    assert!(
        frame2.contains("event: output_available")
            && frame2.contains("\"totalBytes\":19")
            && frame2.contains("\"settled\":false"),
        "Burst chunks must coalesce to totalBytes=19: {frame2}"
    );

    // Terminal event emits both snapshot_changed and output_available with settled=true.
    runtime
        .emit(EventKind::Finished {
            execution_id: "exec-1".into(),
            head: String::new(),
            output: String::new(),
            output_bytes: 19,
            metrics: None,
        })
        .unwrap();
    let frame3 = own_frames(&mut stream, "\"settled\":true");
    assert!(frame3.contains("event: snapshot_changed"));
    assert!(frame3.contains("\"settled\":true"));

    drop(stream);
}

#[test]
fn a_usage_bearing_output_chunk_refreshes_snapshot_watchers() {
    let temp = tempfile::tempdir().unwrap();
    let mut stream = subscribe_runtime_events();
    let mut connected_buf = [0u8; 64];
    let n = std::io::Read::read(&mut stream, &mut connected_buf).unwrap();
    assert_eq!(&connected_buf[..n], b": connected\n\n");

    let mut runtime = Runtime::open_lazy(temp.path()).unwrap();
    runtime.state.run_id = "sse-usage-run".into();
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": temp.path(), "model": "mock/model", "maxParallel": 1
    }))
    .unwrap();
    runtime
        .emit(EventKind::Created {
            goal: "live usage".into(),
            graph: Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "node-1".into(),
                    task: "work".into(),
                }],
                edges: vec![],
            },
            config,
            planning_id: None,
            planning: None,
        })
        .unwrap();
    runtime
        .emit(EventKind::Started {
            message_sequences: None,
            fresh_restart: false,
            execution: Execution {
                merger_target: None,
                id: "exec-usage".into(),
                node: "node-1".into(),
                revision: 1,
                attempt: 1,
                session_id: "sess-usage".into(),
                worktree: temp.path().to_string_lossy().into_owned(),
                before: String::new(),
                workspace_lineage: vec![],
                after: None,
                input: None,
                result: None,
                status: "running".into(),
                output: String::new(),
                output_bytes: 0,
                pid: None,
                started_at: now(),
                completed_at: None,
                metrics: None,
            },
        })
        .unwrap();

    // Same framing helper as above, scoped to this Run's frames.
    fn usage_frames(stream: &mut SseStreamReceiver, expected: &str) -> String {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let mut pending = String::new();
        let mut own = String::new();
        while !own.contains(expected) {
            assert!(
                std::time::Instant::now() < deadline,
                "Missing {expected}: {own}"
            );
            let mut bytes = vec![0; 64 * 1024];
            let count = std::io::Read::read(stream, &mut bytes).unwrap();
            assert!(count > 0);
            pending.push_str(&String::from_utf8_lossy(&bytes[..count]));
            while let Some(end) = pending.find("\n\n") {
                let frame: String = pending.drain(..end + 2).collect();
                if frame.contains("\"runId\":\"sse-usage-run\"") {
                    own.push_str(&frame);
                }
            }
        }
        own
    }

    let first = "first\n";
    // The first byte crossing zero already refreshes watchers.
    runtime
        .emit(EventKind::Output {
            execution_id: "exec-usage".into(),
            text: first.into(),
        })
        .unwrap();
    let frame1 = usage_frames(&mut stream, &format!("\"totalBytes\":{}", first.len()));
    assert!(frame1.contains("event: snapshot_changed"), "{frame1}");

    // A line that merely mentions a metric marker (here inside streamed tool
    // output) must not refresh watchers, because it moves no counter.
    let fake = "noise \"message_end\"\n";
    runtime
        .emit(EventKind::Output {
            execution_id: "exec-usage".into(),
            text: fake.into(),
        })
        .unwrap();
    let fake_total = first.len() + fake.len();
    let frame2 = usage_frames(&mut stream, &format!("\"totalBytes\":{fake_total}"));
    assert!(
        !frame2.contains("event: snapshot_changed"),
        "Marker text that does not move metrics must stay output-only: {frame2}"
    );

    // A usage-bearing record must refresh watchers before the terminal event,
    // so session token details do not wait for the watchdog poll.
    runtime
        .emit(EventKind::Output {
            execution_id: "exec-usage".into(),
            text: "{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"usage\":{\"input\":100,\"cacheRead\":900,\"cacheWrite\":50,\"output\":10,\"totalTokens\":1060}}}\n".into(),
        })
        .unwrap();
    let frame3 = usage_frames(&mut stream, "event: snapshot_changed");
    assert!(
        frame3.contains("event: snapshot_changed"),
        "A usage-bearing chunk must refresh snapshot watchers: {frame3}"
    );
    assert!(
        frame3.contains("event: output_available"),
        "The transcript fast path must still be notified: {frame3}"
    );

    let usage = runtime
        .state
        .run_metrics
        .as_ref()
        .expect("live metrics must refresh Run totals")
        .session_usage
        .get("sess-usage")
        .expect("usage must be bucketed by session");
    assert_eq!(usage.consumed_tokens, 160);

    drop(stream);
}
