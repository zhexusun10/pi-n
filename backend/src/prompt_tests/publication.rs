use super::*;

#[cfg(feature = "fixture")]
#[test]
fn completed_graph_is_published_by_driver() {
    // This exercises real Git/filesystem I/O, not a 15-second performance SLA.
    // Keep fixture data alive until the detached driver has actually drained,
    // including when an assertion fails before publication finishes.
    struct DrivenFixture {
        service: Arc<Service>,
        temp: Option<tempfile::TempDir>,
    }
    impl Drop for DrivenFixture {
        fn drop(&mut self) {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
            while self.service.driving.load(Ordering::SeqCst)
                && std::time::Instant::now() < deadline
            {
                thread::sleep(std::time::Duration::from_millis(20));
            }
            if self.service.driving.load(Ordering::SeqCst) {
                if let Some(temp) = self.temp.take() {
                    eprintln!(
                        "Publication test driver still active; preserving fixture at {}",
                        temp.keep().display()
                    );
                }
            }
        }
    }

    let temp = tempfile::TempDir::new().unwrap();
    let root = temp.path().to_path_buf();
    let mut runtime = Runtime::open(&root).unwrap();
    let source = crate::fixture::repository(&root).unwrap();
    let config = Config {
        feedback_enabled: false,
        environment: None,
        repository: source.to_string_lossy().into_owned(),
        engine: crate::fixture::ENGINE.into(),
        pi_command: String::new(),
        post_task_review: false,
        isolated_workspaces_enabled: true,
        pi_args: Vec::new(),
        model: String::new(),
        thinking_level: "medium".into(),
        max_parallel: 4,
        max_feedback: 1,
        auto_approve: false,
        role_models: Default::default(),
    };
    runtime
        .create_with_goal(
            "Publish an isolated batch of independent outcomes".into(),
            Graph {
                nodes: ["first", "middle", "last", "extra"]
                    .into_iter()
                    .map(|name| Node {
                        isolated_workspace: Some(true),
                        id: name.into(),
                        task: name.into(),
                    })
                    .collect(),
                edges: Vec::new(),
            },
            config,
        )
        .unwrap();
    runtime.approve().unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused-extension.ts"),
    });
    let fixture = DrivenFixture {
        service,
        temp: Some(temp),
    };
    let service = &fixture.service;
    drive(service.clone());
    let started = std::time::Instant::now();
    let mut stage = 0;
    let mut stage_deadline = started + std::time::Duration::from_secs(30);
    let mut observed = String::from("runtime not yet observed");
    loop {
        // Do not block the timeout/diagnostics on a mutex held by slow I/O.
        match service.runtime.try_lock() {
            Ok(runtime) => {
                let state = &runtime.state;
                let next_stage = if state.mode.compile_view().published.head.is_some() {
                    2
                } else if state.nodes.values().all(|node| node.status == crate::model::NodePhase::Completed) {
                    1
                } else {
                    0
                };
                if next_stage > stage {
                    stage = next_stage;
                    stage_deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
                }
                observed = format!(
                    "phase={}, driving={}, nodes={:?}, executions={:?}, publication={:?}, last_event={:?}",
                    state.phase, service.driving.load(Ordering::SeqCst),
                    state.nodes.iter().map(|(name, node)| (name, &node.status)).collect::<Vec<_>>(),
                    state.executions.iter().map(|execution| (&execution.node, &execution.status)).collect::<Vec<_>>(),
                    state.mode.compile_view().publication, state.events.last(),
                );
                assert!(
                    !state
                        .executions
                        .iter()
                        .any(|execution| execution.status == "failed")
                        && state.phase != "publication_failed",
                    "Driver failed before successful publication: {observed}"
                );
                if !service.driving.load(Ordering::SeqCst) {
                    break;
                }
            }
            Err(std::sync::TryLockError::WouldBlock) => {}
            Err(error) => panic!("Driver runtime poisoned: {error}; last observed: {observed}"),
        }
        let now = std::time::Instant::now();
        assert!(
            now < stage_deadline
                && now.duration_since(started) < std::time::Duration::from_secs(90),
            "Driver stalled in {} after {:.2}s; runtime_busy={}; last observed: {observed}",
            ["node execution", "publication", "driver cleanup"][stage],
            now.duration_since(started).as_secs_f64(),
            service.runtime.try_lock().is_err(),
        );
        thread::sleep(std::time::Duration::from_millis(20));
    }
    let runtime = service.runtime.lock().unwrap();
    assert_eq!(runtime.state.phase, "completed", "{observed}");
    let replayed = runtime.store.load(&runtime.state.run_id).unwrap();
    assert_eq!(
        replayed.phase, "completed",
        "publication must survive event replay"
    );
    assert!(
        replayed
            .events
            .iter()
            .any(|event| matches!(event.kind, EventKind::PublicationCompleted { .. })),
        "completed phase requires durable publication evidence"
    );
    assert_eq!(replayed.mode.compile_view().config.as_ref().unwrap().repository, source.to_string_lossy());
    assert!(source.join("first.md").exists());
    assert!(source.join("middle.md").exists());
    assert!(source.join("last.md").exists());
    assert!(source.join("extra.md").exists());
    assert_eq!(
        crate::workspace::git(&source, &["rev-list", "--count", "HEAD"]).unwrap(),
        "1"
    );
    assert!(
        crate::workspace::git(&source, &["diff", "--cached", "--name-only"])
            .unwrap()
            .is_empty()
    );
    assert!(crate::workspace::git(&source, &["status", "--porcelain"])
        .unwrap()
        .contains("first.md"));
    drop(runtime);
    // The fixture streams output chunks, then Finished seals the transcript;
    // the redundant chunks must not accumulate in the event store.
    let db = rusqlite::Connection::open(root.join("events.sqlite")).unwrap();
    let chunks: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM events WHERE kind='output'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(chunks, 0);
    let transcripts: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM events WHERE kind='finished'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(transcripts >= 2);
}

#[test]
fn merger_continuation_before_treats_a_reclaimed_snapshot_as_absent() {
    let temp = tempfile::TempDir::new().unwrap();
    let source = temp.path().join("source");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("a.txt"), "a").unwrap();
    // A plain folder without a snapshot has no `before` commit.
    assert_eq!(merger_continuation_before(&source).unwrap(), "");
    let head = crate::workspace::materialize_shadow_repo(&source, &[]).unwrap();
    assert_eq!(merger_continuation_before(&source).unwrap(), head);
    // A concurrent reclaim of the temporary snapshot reads as absent, not an
    // error that would fail the continuation request.
    crate::workspace::remove_shadow_repo(&source).unwrap();
    assert_eq!(merger_continuation_before(&source).unwrap(), "");
    let git_source = temp.path().join("git-source");
    fs::create_dir_all(&git_source).unwrap();
    fs::write(git_source.join("a.txt"), "a").unwrap();
    crate::workspace::git(&git_source, &["init", "-q"]).unwrap();
    let git_head = crate::workspace::snapshot_repository(&git_source).unwrap();
    assert_eq!(merger_continuation_before(&git_source).unwrap(), git_head);
}
