use super::*;

#[test]
fn busy_background_poll_is_retryable_instead_of_a_client_error() {
    let result = busy_snapshot_poll(
        true,
        "run:7",
        ErrorCode::RunLookupBusy,
    )
    .unwrap();
    assert_eq!(result["version"], "run:7");
    assert_eq!(result["busy"], true);
    assert!(result["snapshot"].is_null());
    assert!(busy_snapshot_poll(false, "", ErrorCode::RunLookupBusy).is_none());
    assert!(busy_snapshot_poll(true, "", ErrorCode::Conflict).is_none());
}

#[test]
fn snapshot_poll_reports_transient_activity_without_waiting_for_the_run_mutex() {
    let temp = tempfile::TempDir::new().unwrap();
    let mut runtime = Runtime::open(temp.path()).unwrap();
    let run_id = Uuid::new_v4().to_string();
    runtime.state.run_id = run_id.clone();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let capture = ActivityGuard::begin(&run_id, "capture", "source_capture", "");
    let left = ActivityGuard::begin(&run_id, "left", "workspace_prepare", "left");
    let right = ActivityGuard::begin(&run_id, "right", "workspace_prepare", "right");
    let duplicate = ActivityGuard::begin(&run_id, "left-other", "workspace_prepare", "left");
    let locked = service.runtime.lock().unwrap();
    let events = locked.state.events.len();
    let worker = service.clone();
    let request_id = run_id.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    let thread = std::thread::spawn(move || {
        let result = dispatch(
            &worker,
            "snapshot_if_changed",
            serde_json::json!({
                "runId": request_id, "version": "unchanged"
            }),
        );
        let _ = tx.send(result);
    });
    let result = rx.recv_timeout(std::time::Duration::from_secs(2));
    drop(locked);
    thread.join().unwrap();
    let value = result
        .expect("snapshot poll waited for the Run mutex")
        .unwrap();
    assert_eq!(value["version"], "unchanged");
    assert!(value["snapshot"].is_null());
    assert_eq!(
        value["busy"], true,
        "a busy Run mutex must ask the client to retry soon"
    );
    assert_eq!(
        value["activity"],
        serde_json::json!([
            { "kind": "source_capture", "nodes": [] },
            { "kind": "workspace_prepare", "nodes": ["left", "right"] }
        ])
    );
    drop((capture, left, right, duplicate));
    let value = dispatch(
        &service,
        "snapshot_if_changed",
        serde_json::json!({ "runId": run_id }),
    )
    .unwrap();
    assert_eq!(value["activity"], serde_json::json!([]));
    assert_eq!(service.runtime.lock().unwrap().state.events.len(), events);
    let cached = dispatch(
        &service,
        "snapshot_if_changed",
        serde_json::json!({
            "runId": run_id, "version": value["version"]
        }),
    )
    .unwrap();
    assert!(cached["snapshot"].is_null());
    assert!(
        cached["busy"].is_null(),
        "an unchanged poll is not a busy response"
    );
    assert_eq!(cached["activity"], serde_json::json!([]));
}

#[test]
fn activity_is_reported_without_blocking_on_a_busy_run_lock() {
    let temp = tempfile::TempDir::new().unwrap();
    let runtime = Runtime::open(temp.path()).unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let run = "activity-run";
    set_activity(
        run,
        "prepare-foundation",
        "workspace_prepare",
        "foundation_contract",
    );
    set_activity(
        run,
        "prepare-signals",
        "workspace_prepare",
        "temporal_signal_design",
    );
    set_activity(run, "approve", "source_capture", "");
    {
        // A long filesystem pass holds the Run mutex while the browser polls.
        let _held = service.runtime.lock().unwrap();
        let reply = dispatch(
            &service,
            "snapshot_if_changed",
            serde_json::json!({"version": "stale", "runId": run}),
        )
        .unwrap();
        assert!(reply["snapshot"].is_null());
        assert_eq!(reply["version"], "stale");
        let activity = reply["activity"].as_array().unwrap();
        assert_eq!(activity.len(), 2);
        let prepare = activity
            .iter()
            .find(|entry| entry["kind"] == "workspace_prepare")
            .unwrap();
        assert_eq!(
            prepare["nodes"],
            serde_json::json!(["foundation_contract", "temporal_signal_design"])
        );
        let capture = activity
            .iter()
            .find(|entry| entry["kind"] == "source_capture")
            .unwrap();
        assert_eq!(capture["nodes"], serde_json::json!([]));
    }
    clear_activity(run, "prepare-foundation");
    clear_activity(run, "prepare-signals");
    clear_activity(run, "approve");
    let idle = dispatch(
        &service,
        "snapshot_if_changed",
        serde_json::json!({"runId": run}),
    )
    .unwrap();
    assert_eq!(idle["activity"], serde_json::json!([]));
}

#[test]
fn prepare_activity_reports_a_phase_only_when_all_nodes_agree() {
    let run = "phase-run";
    set_activity(run, "prepare-a", "workspace_prepare", "a");
    set_activity(run, "prepare-b", "workspace_prepare", "b");
    // An unknown operation must not create a dangling entry no guard clears.
    set_prepare_phase(run, "missing", "conflict");

    // Different concurrent stages must not mislabel either node.
    set_prepare_phase(run, "a", "compose");
    set_prepare_phase(run, "b", "conflict");
    let mixed = run_activity(run);
    assert_eq!(
        mixed.len(),
        1,
        "only the two real preparations are reported"
    );
    assert_eq!(mixed[0].kind, "workspace_prepare");
    assert_eq!(mixed[0].nodes, vec!["a".to_string(), "b".to_string()]);
    assert!(
        mixed[0].phase.is_none(),
        "mixed stages fall back to the generic label"
    );

    // When every node agrees, the phase is reported.
    set_prepare_phase(run, "a", "conflict");
    let agreed = run_activity(run);
    assert_eq!(agreed[0].phase.as_deref(), Some("conflict"));
    assert_eq!(
        serde_json::to_value(&agreed[0]).unwrap()["phase"],
        serde_json::json!("conflict")
    );

    // A phase-less operation omits the field so existing payloads are unchanged.
    set_activity(run, "capture", "source_capture", "");
    let capture = run_activity(run)
        .into_iter()
        .find(|entry| entry.kind == "source_capture")
        .unwrap();
    assert!(serde_json::to_value(&capture)
        .unwrap()
        .get("phase")
        .is_none());

    clear_activity(run, "prepare-a");
    clear_activity(run, "prepare-b");
    clear_activity(run, "capture");
    assert!(run_activity(run).is_empty());
}

#[test]
fn snapshot_poll_reports_source_materialize_activity() {
    let temp = tempfile::TempDir::new().unwrap();
    let mut runtime = Runtime::open(temp.path()).unwrap();
    let run_id = Uuid::new_v4().to_string();
    runtime.state.run_id = run_id.clone();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let activity = ActivityGuard::begin(&run_id, "materialize-task", "source_materialize", "task");
    let locked = service.runtime.lock().unwrap();
    let worker = service.clone();
    let request_id = run_id.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    let thread = std::thread::spawn(move || {
        let result = dispatch(
            &worker,
            "snapshot_if_changed",
            serde_json::json!({ "runId": request_id }),
        );
        let _ = tx.send(result);
    });
    let result = rx.recv_timeout(std::time::Duration::from_secs(2));
    drop(locked);
    thread.join().unwrap();
    let value = result
        .expect("source_materialize poll waited for the Run mutex")
        .unwrap();
    assert_eq!(
        value["activity"],
        serde_json::json!([{ "kind": "source_materialize", "nodes": ["task"] }])
    );
    drop(activity);
    let value = dispatch(
        &service,
        "snapshot_if_changed",
        serde_json::json!({ "runId": run_id }),
    )
    .unwrap();
    assert_eq!(value["activity"], serde_json::json!([]));
}
