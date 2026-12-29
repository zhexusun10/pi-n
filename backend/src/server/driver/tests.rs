use super::*;
use std::time::Duration;

fn runtime(root: &std::path::Path, repository: &std::path::Path, ids: &[&str], private: bool) -> Runtime {
    let mut rt = Runtime::open(root).unwrap();
    let config = serde_json::json!({
        "isolatedWorkspacesEnabled":true, "repository":repository, "model":"mock/model", "maxParallel":1, "postTaskReview":false
    });
    #[cfg(feature = "fixture")]
    let config = {
        let mut config = config;
        config["engine"] = crate::fixture::ENGINE.into();
        config
    };
    let config = serde_json::from_value(config).unwrap();
    rt.create_with_goal(
        "pipeline".into(),
        Graph {
            nodes: ids
                .iter()
                .map(|&id| Node {
                    isolated_workspace: Some(private),
                    id: id.into(),
                    task: id.into(),
                })
                .collect(),
            edges: vec![],
        },
        config,
    )
    .unwrap();
    rt
}

fn service(rt: Runtime) -> Arc<Service> {
    Arc::new(Service {
        runtime: Mutex::new(rt),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    })
}

#[test]
fn releasing_an_unscheduled_planner_wakes_the_driver_without_requesting_work() {
    let temp = tempfile::tempdir().unwrap();
    let service = service(runtime(temp.path(), temp.path(), &["task"], false));
    let run = service.runtime.lock().unwrap().state.run_id.clone();
    let turn = planning_turn::Lifecycle::acquire_revision(&service, &run).unwrap();
    let (ready, waiting) = mpsc::channel();
    let waiter = {
        let service = service.clone();
        thread::spawn(move || {
            let (signal, wake) = &service.drive_signal;
            let generation = signal.lock().unwrap();
            // The releaser must acquire this mutex after we enter wait.
            ready.send(()).unwrap();
            let (generation, timeout) = wake.wait_timeout(generation, Duration::from_secs(5)).unwrap();
            assert!(!timeout.timed_out(), "Planner drop left the driver asleep");
            assert_eq!(*generation, 0, "release is not an extra admission request");
        })
    };
    waiting.recv_timeout(Duration::from_secs(5)).unwrap();
    drop(turn);
    waiter.join().unwrap();
    assert!(!service.planning.load(Ordering::SeqCst));
}

#[test]
fn stale_publication_error_cannot_fail_a_retry_of_identical_heads() {
    let temp = tempfile::tempdir().unwrap();
    let mut rt = runtime(temp.path(), temp.path(), &["task"], false);
    let owner = rt.state.run_id.clone();
    let start = || EventKind::PublicationStarted {
        repository: temp.path().to_string_lossy().into_owned(),
        heads: vec!["same-head".into()],
    };
    rt.emit(start()).unwrap();
    let old = PublicationTask::capture(&rt, &owner).unwrap();
    rt.emit_outputs(vec![
        EventKind::PublicationFailed { error: "first failed".into() },
        start(),
    ]).unwrap();
    let current = PublicationTask::capture(&rt, &owner).unwrap();
    assert_ne!(current.start(), old.start());
    let service = service(rt);
    let stale = old.start();
    let result = old.publish(&service);
    assert!(result.unwrap_err().contains("Stale publication worker"));
    let mut rt = service.runtime.lock().unwrap();
    let cursor = rt.state.event_cursor();
    rt.fail_publication_attempt(&owner, stale, "stale completion".into()).unwrap();
    assert_eq!(rt.state.event_cursor(), cursor);
    assert_eq!(rt.state.phase, RunPhase::Publishing);
    rt.fail_publication_attempt(&owner, current.start(), "current failure".into()).unwrap();
    let replay = rt.store.load(&owner).unwrap();
    assert_eq!(replay.phase, RunPhase::PublicationFailed);
    assert_eq!(replay.mode.compile_view().publication.clone().unwrap().error.as_deref(), Some("current failure"));
}

#[test]
fn pending_publication_dominates_a_parallel_driver_failure_during_drain() {
    let temp = tempfile::tempdir().unwrap();
    let mut rt = runtime(temp.path(), temp.path(), &["task"], false);
    let owner = rt.state.run_id.clone();
    rt.emit(EventKind::PublicationStarted {
        repository: temp.path().to_string_lossy().into_owned(), heads: vec!["installed".into()],
    }).unwrap();
    let start = rt.state.event_cursor();
    let service = service(rt);
    service.driving.store(true, Ordering::SeqCst);
    let (output, _reader) = output_channel();
    let mut driver = Driver::new(&service, &owner, temp.path().to_owned(), output, WriterFailure::default());
    driver.flights.publication = Some(start);
    driver.halt("sibling failed".into());
    driver.complete(Completion::Publication(Ok(
        crate::runtime::PublicationCommit::Pending("confirm installation".into()),
    ))).unwrap();
    driver.halt("another failure".into());
    assert!(driver.flights.idle());
    let reason = driver.halt.take().unwrap();
    assert!(matches!(reason, Halt::VerifyPublication(_)));
    drop(driver);
    settlement::finish(&service, &owner, Err(reason), true);
    assert!(!service.driving.load(Ordering::SeqCst));
    let rt = service.runtime.lock().unwrap();
    let replay = rt.store.load(&owner).unwrap();
    assert_eq!(replay.phase, RunPhase::Publishing);
    assert_eq!(replay.event_cursor(), start);
}

#[cfg(feature = "fixture")]
fn private_run(root: &std::path::Path, probe: Option<Vec<String>>) -> Runtime {
    let project = crate::fixture::repository(root).unwrap();
    let mut rt = runtime(root, &project, &["a", "b", "c", "d"], true);
    let mut config = rt.state.mode.compile_view().config.clone().unwrap();
    config.max_parallel = 4;
    if let Some(command) = probe {
        let mut policy = crate::environment_automatic::resolve(&project, false)
            .unwrap().0.unwrap();
        policy.baseline = command;
        config.environment = Some(policy);
    }
    rt.edit_draft_graph(rt.state.mode.compile_view().graph.clone(), config).unwrap();
    if rt.state.mode.compile_view().config.as_ref().unwrap().environment.is_none() {
        rt.emit(EventKind::EnvironmentPolicyRequested).unwrap();
    }
    rt.approve().unwrap();
    rt
}

#[cfg(feature = "fixture")]
#[test]
fn private_preflight_releases_run_lock_and_honors_pause_before_dispatch() {
    let temp = tempfile::tempdir().unwrap();
    let started = temp.path().join("probe-started");
    let release = temp.path().join("probe-release");
    // Block a real baseline command, not the test thread holding the Run mutex.
    let probe = vec![
        crate::native::trusted_node().unwrap().to_string_lossy().into_owned(),
        "-e".into(),
        r#"const fs = require('node:fs');
        fs.writeFileSync(process.argv[1], 'ready');
        const until = Date.now() + 15000;
        while (!fs.existsSync(process.argv[2])) {
            if (Date.now() > until) process.exit(1);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }"#.into(),
        started.to_string_lossy().into_owned(),
        release.to_string_lossy().into_owned(),
    ];
    let service = service(private_run(temp.path(), Some(probe)));
    drive(service.clone());
    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    while !started.exists() {
        assert!(service.driving.load(Ordering::SeqCst) && std::time::Instant::now() < deadline);
        thread::sleep(Duration::from_millis(10));
    }
    let paused = service.runtime.try_lock().map(|mut rt| rt.pause(true));
    fs::write(release, "continue").unwrap();
    paused.expect("probe must not hold Runtime").unwrap();
    while service.driving.load(Ordering::SeqCst) {
        assert!(std::time::Instant::now() < deadline);
        thread::sleep(Duration::from_millis(10));
    }
    let rt = service.runtime.lock().unwrap();
    let state = rt.store.load(&rt.state.run_id).unwrap();
    assert!(state.paused);
    assert!(state.executions.is_empty());
    assert!(state.executions.is_empty());
    assert!(state.mode.compile_view().environment_baseline.is_none());
    assert!(!state.events.iter().any(|e| matches!(e.kind, EventKind::ExecutionBatchStarted { .. })));
    let versions = rt.root.join("environments").join(&state.run_id).join("files/versions");
    assert!(!versions.exists() || fs::read_dir(versions).unwrap().next().is_none());
}

#[cfg(feature = "fixture")]
#[test]
fn private_preflight_rechecks_revision_and_commits_one_baseline_before_started() {
    let temp = tempfile::tempdir().unwrap();
    let mut rt = private_run(temp.path(), None);
    let mut preflight = crate::runtime::BatchPreflight::default();
    let collect = |rt: &mut Runtime, slot: &mut crate::runtime::BatchPreflight| {
        let mut jobs = Vec::new();
        rt.collect_dispatch(DispatchMode::Normal, &[], &mut jobs, None, Some(slot)).unwrap();
        jobs
    };
    assert!(collect(&mut rt, &mut preflight).is_empty());
    assert!(preflight.run_pending());
    rt.update_unstarted_node_task("a", "a", "revised").unwrap();
    // Same Run and batch width: the edit alone must invalidate the first result.
    assert!(collect(&mut rt, &mut preflight).is_empty());
    assert!(rt.state.mode.compile_view().environment_baseline.is_none());
    assert!(rt.state.executions.is_empty());
    assert!(preflight.run_pending());
    let jobs = collect(&mut rt, &mut preflight);
    assert!(!preflight.run_pending());
    assert_eq!(jobs.len(), 4);
    assert_eq!(jobs.iter().find(|job| job.execution.node == "a").unwrap().task, "revised");
    assert!(jobs.iter().all(|job| job.plan.environment.selected.is_some() && !job.in_source()));
    let state = rt.store.load(&rt.state.run_id).unwrap();
    let mut initialized = state.events.iter().filter(|e| matches!(e.kind, EventKind::EnvironmentInitialized { .. }));
    let first = state.events.iter().find(|e| matches!(e.kind, EventKind::Started { .. })).unwrap();
    assert!(initialized.next().unwrap().sequence < first.sequence);
    assert!(initialized.next().is_none());
    let versions = rt.root.join("environments").join(&state.run_id).join("files/versions");
    let baseline = state.mode.compile_view().environment_baseline.clone().unwrap();
    assert!(versions.join(format!("{}.json", baseline.environment_ref)).is_file());
    assert_eq!(fs::read_dir(versions).unwrap().count(), 1, "superseded baseline leaked");
}

#[cfg(feature = "fixture")]
#[test]
fn halted_driver_releases_completed_preflight_before_unrelated_work_drains() {
    let temp = tempfile::tempdir().unwrap();
    let rt = private_run(temp.path(), None);
    let owner = rt.state.run_id.clone();
    let versions = rt.root.join("environments").join(&owner).join("files/versions");
    let service = service(rt);
    let (output, _reader) = output_channel();
    let mut driver = Driver::new(&service, &owner, temp.path().to_owned(), output, WriterFailure::default());
    let pass = driver.collect();
    assert!(pass.dispatch.jobs.is_empty());
    assert!(driver.flights.preflight.run_pending());
    assert_eq!(fs::read_dir(&versions).unwrap().count(), 1);
    driver.flights.publication = Some(42);
    driver.halt("independent writer failed".into());
    let pass = driver.collect();
    assert!(!driver.launch(pass.dispatch, pass.publication));
    assert!(!driver.flights.idle(), "publication has not drained");
    assert_eq!(fs::read_dir(versions).unwrap().count(), 0);
    assert!(service.runtime.lock().unwrap().state.mode.compile_view().environment_baseline.is_none());
}

#[cfg(feature = "fixture")]
#[test]
fn private_preflight_cancelled_automatic_run_cleans_up_on_deletion() {
    let temp = tempfile::tempdir().unwrap();
    let mut rt = private_run(temp.path(), None);
    let id = rt.state.run_id.clone();
    let directory = rt.root.join("environments").join(&id);
    let mut slot = crate::runtime::BatchPreflight::default();
    let mut jobs = Vec::new();
    rt.collect_dispatch(DispatchMode::Normal, &[], &mut jobs, None, Some(&mut slot)).unwrap();
    assert!(slot.run_pending());
    rt.pause(true).unwrap();
    rt.collect_dispatch(DispatchMode::Normal, &[], &mut jobs, None, Some(&mut slot)).unwrap();
    assert!(!slot.run_pending());
    assert!(jobs.is_empty() && rt.state.mode.compile_view().environment_baseline.is_none());
    rt.delete_run(&id).unwrap();
    assert!(!directory.exists(), "deletion lost ownership of uncommitted environment files");
}

#[cfg(feature = "fixture")]
#[test]
fn private_preflight_rechecks_project_kind_after_probe() {
    let temp = tempfile::tempdir().unwrap();
    let project = crate::fixture::repository(temp.path()).unwrap();
    let mut rt = runtime(temp.path(), &project, &["a", "b", "c", "d"], true);
    let mut config = rt.state.mode.compile_view().config.clone().unwrap();
    config.engine = "pi".into(); // Never recreate .git during admission.
    config.max_parallel = 4;
    rt.edit_draft_graph(rt.state.mode.compile_view().graph.clone(), config).unwrap();
    rt.emit(EventKind::EnvironmentPolicyRequested).unwrap();
    rt.approve().unwrap();
    let mut slot = crate::runtime::BatchPreflight::default();
    let mut jobs = Vec::new();
    rt.collect_dispatch(DispatchMode::Normal, &[], &mut jobs, None, Some(&mut slot)).unwrap();
    assert!(slot.run_pending());
    fs::rename(project.join(".git"), temp.path().join("previous-git")).unwrap();
    assert!(!crate::workspace::is_standard_git(&project));
    rt.collect_dispatch(DispatchMode::Normal, &[], &mut jobs, None, Some(&mut slot)).unwrap();
    assert!(jobs.is_empty(), "accepted Git-only environment after project became a plain folder");
    assert!(slot.run_pending());
    rt.collect_dispatch(DispatchMode::Normal, &[], &mut jobs, None, Some(&mut slot)).unwrap();
    assert_eq!(jobs.len(), 4);
    assert!(jobs.iter().all(|job| job.config.environment.is_none()));
}

#[cfg(feature = "fixture")]
#[test]
fn private_preflight_rechecks_replaced_directory_at_same_git_path() {
    let temp = tempfile::tempdir().unwrap();
    let mut rt = private_run(temp.path(), None);
    let project = crate::fixture::repository(temp.path()).unwrap();
    let mut slot = crate::runtime::BatchPreflight::default();
    let mut jobs = Vec::new();
    rt.collect_dispatch(DispatchMode::Normal, &[], &mut jobs, None, Some(&mut slot)).unwrap();
    assert!(slot.run_pending());
    fs::rename(&project, temp.path().join("old-project")).unwrap();
    assert_eq!(crate::fixture::repository(temp.path()).unwrap(), project);
    rt.collect_dispatch(DispatchMode::Normal, &[], &mut jobs, None, Some(&mut slot)).unwrap();
    assert!(jobs.is_empty() && rt.state.mode.compile_view().environment_baseline.is_none());
    assert!(slot.run_pending());
    rt.collect_dispatch(DispatchMode::Normal, &[], &mut jobs, None, Some(&mut slot)).unwrap();
    assert_eq!(jobs.len(), 4);
}

#[cfg(feature = "fixture")]
#[test]
fn private_preflight_planner_metrics_do_not_restart_a_stable_probe() {
    let temp = tempfile::tempdir().unwrap();
    let mut rt = private_run(temp.path(), None);
    let mut slot = crate::runtime::BatchPreflight::default();
    let mut jobs = Vec::new();
    let mode = DispatchMode::Normal;
    let mut planning = PlanningSummary {
        planning_id: "turn".into(), status: Some("running".into()), ..Default::default()
    };
    rt.emit(EventKind::PlannerWorkspaceSelected { planning: planning.clone() }).unwrap();
    rt.collect_dispatch(mode, &[], &mut jobs, None, Some(&mut slot)).unwrap();
    assert!(slot.run_pending());
    planning.model_duration = 1.25;
    rt.emit(EventKind::PlannerTurnProgress { planning }).unwrap();
    rt.emit(EventKind::ConversationRenamed { title: "new title".into() }).unwrap();
    rt.collect_dispatch(mode, &[], &mut jobs, None, Some(&mut slot)).unwrap();
    assert_eq!(jobs.len(), 4, "Planner usage updates must not restart a stable probe");
    assert!(!slot.run_pending());
}

#[cfg(feature = "fixture")]
#[test]
fn private_preflight_drops_stale_error_but_reports_current_failure_on_retained_batch() {
    let temp = tempfile::tempdir().unwrap();
    let probe = vec![
        crate::native::trusted_node().unwrap().to_string_lossy().into_owned(),
        "-e".into(),
        "process.exit(23)".into(),
    ];
    let mut rt = private_run(temp.path(), Some(probe));
    let mut slot = crate::runtime::BatchPreflight::default();
    let mut jobs = Vec::new();
    rt.collect_dispatch(DispatchMode::Normal, &[], &mut jobs, None, Some(&mut slot)).unwrap();
    assert!(slot.run_pending());
    rt.pause(true).unwrap();
    rt.resume_scheduling().unwrap();
    // Even returning to the same phase and batch cannot revive an old error.
    rt.collect_dispatch(DispatchMode::Normal, &[], &mut jobs, None, Some(&mut slot)).unwrap();
    assert!(slot.run_pending());
    assert!(rt.collect_dispatch(DispatchMode::Normal, &[], &mut jobs, None, Some(&mut slot)).is_err());
    assert!(!slot.run_pending());
    assert!(jobs.is_empty() && rt.state.executions.is_empty());
    assert!(rt.state.mode.compile_view().environment_baseline.is_none());
    assert!(rt.state.executions.is_empty());
}

#[cfg(feature = "fixture")]
#[test]
fn private_preflight_rolls_back_baseline_when_retained_batch_commit_fails() {
    let temp = tempfile::tempdir().unwrap();
    let mut rt = private_run(temp.path(), None);
    let db = rusqlite::Connection::open(temp.path().join("events.sqlite")).unwrap();
    db.execute_batch("CREATE TRIGGER reject_batch BEFORE INSERT ON events
        WHEN NEW.kind='execution_batch_started' BEGIN SELECT RAISE(ABORT, 'batch rejected'); END;")
        .unwrap();
    let mut slot = crate::runtime::BatchPreflight::default();
    let mut jobs = Vec::new();
    rt.collect_dispatch(DispatchMode::Normal, &[], &mut jobs, None, Some(&mut slot)).unwrap();
    assert!(slot.run_pending());
    let error = rt.collect_dispatch(DispatchMode::Normal, &[], &mut jobs, None, Some(&mut slot)).unwrap_err();
    assert!(error.contains("batch rejected"), "{error}");
    assert!(jobs.is_empty());
    assert!(!slot.run_pending());
    let versions = rt.root.join("environments").join(&rt.state.run_id).join("files/versions");
    assert!(!versions.exists() || fs::read_dir(versions).unwrap().next().is_none(),
        "a failed batch transaction left an unreferenced version");
    let replay = rt.store.load(&rt.state.run_id).unwrap();
    for state in [&rt.state, &replay] {
        assert!(state.mode.compile_view().environment_baseline.is_none());
        assert!(state.mode.compile_view().config.as_ref().unwrap().environment.is_none());
        assert!(state.executions.is_empty());
        assert!(state.executions.is_empty());
    }
}

fn reject_logs(root: &std::path::Path) {
    rusqlite::Connection::open(root.join("events.sqlite")).unwrap().execute_batch(
        "CREATE TRIGGER reject_logs BEFORE INSERT ON execution_logs BEGIN SELECT RAISE(ABORT, 'simulated disk failure'); END;"
    ).unwrap();
}

#[test]
fn deferred_sidecar_never_holds_the_projection_while_waiting_for_io() {
    let temp = tempfile::tempdir().unwrap();
    let service = service(runtime(temp.path(), temp.path(), &["task"], false));
    let run = service.runtime.lock().unwrap().state.run_id.clone();
    let gate = crate::file_changes::sidecar_write_lock(temp.path(), &run).unwrap();
    let writer = gate.lock().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let worker = {
        let service = service.clone();
        thread::spawn(move || service.commit_worker(|rt| {
            rt.emit(EventKind::Failed {
                node: "task".into(), execution_id: Some("failed".into()),
                error: "test failure".into(), output_bytes: 0, metrics: None,
            })?;
            tx.send(()).unwrap();
            Ok(())
        }))
    };
    rx.recv_timeout(Duration::from_secs(5)).unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while service.runtime.try_lock().is_err() {
        assert!(std::time::Instant::now() < deadline);
        thread::yield_now();
    }
    assert!(!worker.is_finished());
    drop(writer);
    worker.join().unwrap().unwrap();
}

#[test]
fn runtime_pipeline_writer_notifies_before_flush_and_fails_all_barriers() {
    let temp = tempfile::tempdir().unwrap();
    let service = service(runtime(temp.path(), temp.path(), &["task"], false));
    reject_logs(temp.path());
    let failure = WriterFailure::default();
    let (tx, rx) = output_channel();
    let worker = {
        let service = service.clone();
        let failure = failure.clone();
        thread::spawn(move || persist_outputs(service, rx, failure))
    };
    tx.send(OutputMessage::Text {
        execution_id: "x".into(),
        text: "first".into(),
    })
    .unwrap();
    let (generation, cv) = &service.drive_signal;
    let (signal, _) = cv
        .wait_timeout_while(generation.lock().unwrap(), Duration::from_secs(5), |g| {
            *g == 0
        })
        .unwrap();
    assert_eq!(*signal, 1);
    drop(signal);
    let error = failure.get().unwrap();
    assert_eq!(error.kind(), FailureKind::Persistence);
    assert!(error.as_str().contains("simulated disk failure"));
    for _ in 0..2 {
        let (reply, ack) = std::sync::mpsc::channel();
        tx.send(OutputMessage::Flush(reply)).unwrap();
        let flushed = ack.recv_timeout(Duration::from_secs(2)).unwrap().unwrap_err();
        assert_eq!(flushed.kind(), FailureKind::Persistence);
        assert_eq!(flushed.as_str(), error.as_str());
    }
    drop(tx);
    worker.join().unwrap();
}

#[test]
#[cfg(feature = "fixture")]
fn runtime_pipeline_write_fault_halts_independent_work_and_persists_infrastructure_failure() {
    let temp = tempfile::tempdir().unwrap();
    let project = crate::fixture::repository(temp.path()).unwrap();
    let mut rt = runtime(temp.path(), &project, &["first", "second"], false);
    rt.set_route("graph").unwrap();
    rt.approve().unwrap();
    reject_logs(temp.path());
    let service = service(rt);
    drive(service.clone());
    let start = std::time::Instant::now();
    while service.driving.load(Ordering::SeqCst) {
        assert!(start.elapsed() < Duration::from_secs(20));
        thread::sleep(Duration::from_millis(20));
    }
    let rt = service.runtime.lock().unwrap();
    let snapshot = rt.store.load(&rt.state.run_id).unwrap();
    assert!(snapshot.paused);
    assert_eq!(snapshot.executions.len(), 1);
    assert_eq!(
        snapshot.nodes["first"].failure_kind,
        Some(FailureKind::Persistence)
    );
    assert_eq!(snapshot.nodes["second"].status, "waiting");
}

#[test]
fn runtime_pipeline_log_bounds_live_preview_and_commits_only_real_delivery_evidence() {
    let temp = tempfile::tempdir().unwrap();
    let mut rt = runtime(temp.path(), temp.path(), &["task"], false);
    let exec: Execution = serde_json::from_value(serde_json::json!({
        "id":"x", "node":"task", "sessionId":"x", "worktree":"", "startedAt":1,
        "revision":1, "attempt":1, "before":"", "status":"running", "output":""
    }))
    .unwrap();
    rt.emit(EventKind::Started {
        execution: exec.clone(),
        message_sequences: None,
        fresh_restart: false,
    })
    .unwrap();
    for id in ["a", "b", "c"] {
        rt.emit(EventKind::Steered {
            identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
            execution_id: "x".into(),
            node: "task".into(),
            instruction: "same".into(),
            request_id: id.into(),
            images: None,
        })
        .unwrap();
    }
    let output = |text: String| EventKind::Output {
        execution_id: "x".into(),
        text,
    };
    let data = "输出".repeat(60_000);
    rt.emit_outputs(vec![
        output("{\"type\":\"tool_execution_".into()),
        output("start\",\"toolName\":\"bash\"}\n".into()),
        output(format!("{data}\n")),
    ])
    .unwrap();
    let frames = [
        serde_json::json!({"type":"response","command":"prompt","success":true,"id":"unrelated"}),
        serde_json::json!({"type":"message_start","piNRequestId":"a","message":{"role":"user"}}),
        serde_json::json!({"type":"response","command":"prompt","success":true,"id":"a"}),
        serde_json::json!({"type":"response","command":"prompt","success":false,"id":"b","error":"rejected"}),
    ];
    rt.emit_outputs(frames.iter().map(|v| output(format!("{v}\n"))).collect())
        .unwrap();
    let live = &rt.state.executions[0];
    assert!(live.output_bytes > data.len());
    assert!(live.output.len() <= 256 * 1024);
    assert_eq!(live.metrics.as_ref().unwrap().tools, 1);
    let answer = r#"Example:
{"type":"message_end","message":{"role":"assistant","model":"demo","usage":{"totalTokens":100}}}
{"type":"tool_execution_start","toolCallId":"x","toolName":"write","args":{"path":"demo.txt","content":"example"}}
{"type":"tool_execution_end","toolCallId":"x","toolName":"write","isError":false}
{"type":"message_start","piNRequestId":"c","message":{"role":"user"}}"#;
    rt.finish(&exec, Ok(("ok".into(), answer.into()))).unwrap();
    let state = rt.store.load(&rt.state.run_id).unwrap();
    let log = rt
        .store
        .execution_log_page(&state.run_id, "x", 0, usize::MAX)
        .unwrap();
    assert!(log.content.contains(&data));
    assert!(log.content.ends_with(&format!("{answer}\n")));
    let metrics = state.executions[0].metrics.as_ref().unwrap();
    assert_eq!((metrics.tools, metrics.assistant_messages, metrics.usage.total_tokens), (1, 0, 0));
    let changes = crate::file_changes::parse_jsonl_file_changes(&log.content, Some(&crate::model::Actor::Task("n".into())), "e", "/repo", "/repo", false);
    assert!(changes.files.is_empty());
    assert!(crate::file_changes::file_diff::compute_transcript_file_diff(
        &log.content, "demo.txt", "/repo", "/repo", false, 100,
    ).is_none());
    let statuses: Vec<_> = state
        .events
        .iter()
        .filter_map(|e| match &e.kind {
            EventKind::NodeSteerStatus {
                request_id, status, ..
            } => Some((request_id.as_str(), *status)),
            _ => None,
        })
        .collect();
    assert_eq!(
        statuses,
        [
            ("a", DeliveryStatus::Consumed),
            ("b", DeliveryStatus::Failed),
            ("c", DeliveryStatus::Unknown)
        ]
    );
}
