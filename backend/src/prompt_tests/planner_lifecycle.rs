use super::*;

#[cfg(feature = "fixture")]
#[test]
fn planner_auto_approve_only_when_enabled() {
    let temp = tempfile::TempDir::new().unwrap();
    let repo = crate::fixture::repository(temp.path()).unwrap();
    let script = temp.path().join("auto-approve.sh");
    fs::write(&script, r#"cat >/dev/null
printf '%s' '{"nodes":[{"id":"work","task":"work"}],"edges":[]}' > "$PI_N_GRAPH_PATH"
printf '%s\n' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Planned"}]}}'
"#).unwrap();
    let config = Config {
        feedback_enabled: false,
        isolate_parallel_nodes: true,
        strict_workspace_isolation: false,
        post_task_review: false,
        planner_write_tools: true,
        environment: None,
        repository: repo.to_string_lossy().into(),
        engine: "pi".into(),
        pi_command: "/bin/sh".into(),
        pi_args: vec![script.to_string_lossy().into()],
        model: "mock/model".into(),
        thinking_level: "medium".into(),
        max_parallel: 2,
        max_feedback: 1,
        auto_approve: false,
        role_models: Default::default(),
    };
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(&temp.path().join("runtime")).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let plan = |config: Config, revision: Option<String>| {
        let inject_summary_failure = revision.is_some();
        fixture_graph("test".into(), config)
            .revision(revision)
            .observe(
                &service,
                PlannerCallbacks {
                    started: &mut |_, _| {},
                    route: &mut |_| {},
                    line: &mut |_| {
                        if inject_summary_failure {
                            let runtime = service.runtime.lock().unwrap();
                            let id = runtime.state.planning_id.as_ref().unwrap();
                            fs::create_dir_all(
                                runtime
                                    .root
                                    .join("planning")
                                    .join(id)
                                    .join("summary.pending"),
                            )
                            .unwrap();
                        }
                    },
                    preview: None,
                },
            )
            .unwrap()
    };
    let draft = plan(config.clone(), None);
    assert_eq!(draft.phase, "awaiting_approval");
    assert_eq!(draft.graph.nodes[0].isolated_workspace, Some(false));
    assert!(!draft.approved);
    assert!(!service.driving.load(Ordering::SeqCst));
    let mut enabled = config;
    enabled.auto_approve = true;
    let approved = plan(enabled, Some(draft.run_id.clone()));
    assert!(approved.approved);
    assert_eq!(approved.run_id, draft.run_id);
    assert!(temp.path().join("runtime/planning").join(approved.planning_id.as_ref().unwrap()).join("summary.pending").is_dir());
    assert_eq!(approved.planning.as_ref().unwrap().status.as_deref(), Some("success"));
    let replay = service
        .runtime
        .lock()
        .unwrap()
        .store
        .load(&draft.run_id)
        .unwrap();
    assert_eq!(
        replay
            .events
            .iter()
            .filter(|event| matches!(event.kind, EventKind::Approved { .. }))
            .count(),
        1
    );
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while service.driving.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
        thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(!service.runtime.lock().unwrap().state.executions.is_empty());
}

#[cfg(feature = "fixture")]
#[test]
fn draft_planner_revision_stays_unapproved_and_approvable() {
    let temp = tempfile::TempDir::new().unwrap();
    let repo = crate::fixture::repository(temp.path()).unwrap();
    let script = temp.path().join("revise-draft.sh");
    fs::write(&script, r#"test "$(cat)" = "Update the draft" || exit 14
printf '%s' '{"nodes":[{"id":"keep","task":"keep"},{"id":"added","task":"added"}],"edges":[]}' > "$PI_N_GRAPH_PATH"
printf '%s\n' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Revised"}]}}'
"#).unwrap();
    let root = temp.path().join("runtime");
    let mut runtime = Runtime::open(&root).unwrap();
    let config = Config {
        feedback_enabled: false,
        isolate_parallel_nodes: true,
        strict_workspace_isolation: false,
        post_task_review: false,
        planner_write_tools: true,
        environment: None,
        repository: repo.to_string_lossy().into(),
        engine: "pi".into(),
        pi_command: "/bin/sh".into(),
        pi_args: vec![script.to_string_lossy().into()],
        model: "mock/model".into(),
        thinking_level: "medium".into(),
        max_parallel: 2,
        max_feedback: 1,
        auto_approve: false,
        role_models: Default::default(),
    };
    runtime
        .create_with_goal(
            "test".into(),
            Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "keep".into(),
                    task: "keep".into(),
                }],
                edges: vec![],
            },
            config.clone(),
        )
        .unwrap();
    runtime.set_route("graph").unwrap();
    let run_id = runtime.state.run_id.clone();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    for rejected in [false, true] {
        if rejected {
            service
                .runtime
                .lock()
                .unwrap()
                .emit(EventKind::Rejected)
                .unwrap();
        }
        let snapshot = fixture_graph("Update the draft".into(), config.clone())
            .revision(Some(run_id.clone()))
            .run(&service)
            .unwrap();
        assert_eq!(snapshot.phase, "awaiting_approval");
        assert!(!snapshot.approved);
        assert!(snapshot.executions.is_empty());
        let replay = service.runtime.lock().unwrap().store.load(&run_id).unwrap();
        assert_eq!(replay.phase, "awaiting_approval");
        assert!(!replay.approved);
        assert!(replay.events.iter().all(|e| !matches!(
            e.kind,
            EventKind::Approved { .. } | EventKind::Started { .. }
        )));
        let planning_id = snapshot.planning_id.clone();
        let planning = snapshot.planning.clone();
        let mut edited = snapshot.graph.clone();
        edited.nodes[0].task = "manually edited prompt".into();
        let edited_snapshot = save_graph(
            None,
            edited.clone(),
            config.clone(),
            Some((run_id.clone(), snapshot.events.last().unwrap().sequence)),
            &service,
        )
        .unwrap();
        assert_eq!(edited_snapshot.run_id, run_id);
        assert_eq!(edited_snapshot.planning_id, planning_id);
        assert_eq!(edited_snapshot.planning, planning);
        let edited_replay = service.runtime.lock().unwrap().store.load(&run_id).unwrap();
        assert_eq!(edited_replay.graph, edited);
        assert_eq!(edited_replay.planning_id, planning_id);
    }
    service.runtime.lock().unwrap().approve().unwrap();
    assert!(service.runtime.lock().unwrap().state.approved);
}

#[cfg(feature = "fixture")]
#[test]
fn manual_graph_edits_after_reject_create_approvable_graph_drafts() {
    let temp = tempfile::TempDir::new().unwrap();
    let repo = crate::fixture::repository(temp.path()).unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(&temp.path().join("runtime")).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let config = Config {
        feedback_enabled: false,
        environment: None,
        repository: repo.to_string_lossy().into(),
        engine: "pi".into(),
        pi_command: "/bin/sh".into(),
        pi_args: vec![],
        isolate_parallel_nodes: true,
        strict_workspace_isolation: false,
        post_task_review: false,
        planner_write_tools: true,
        model: "mock/model".into(),
        thinking_level: "medium".into(),
        max_parallel: 2,
        max_feedback: 1,
        auto_approve: false,
        role_models: Default::default(),
    };
    let graph = Graph {
        nodes: vec![Node {
            isolated_workspace: None,
            id: "task".into(),
            task: "original prompt".into(),
        }],
        edges: vec![],
    };
    let initial = save_graph(Some("Opening".into()), graph.clone(), config.clone(), None, &service).unwrap();
    assert_eq!(initial.plan_type.as_deref(), Some("graph"));
    let run_id = initial.run_id.clone();
    let reject = |snapshot: &Snapshot| {
        let seen = snapshot.event_cursor();
        let mut runtime = service.runtime.lock().unwrap();
        runtime.emit(EventKind::Rejected).unwrap();
        let reopened = runtime.state.event_cursor();
        drop(runtime);
        // Only an editor opened after the rejection may restore the draft.
        let stale = save_graph(
            None, snapshot.graph.clone(), config.clone(), Some((run_id.clone(), seen)), &service,
        ).unwrap_err();
        assert_eq!(stale.code, ErrorCode::Conflict);
        assert_eq!(service.runtime.lock().unwrap().state.event_cursor(), reopened);
        reopened
    };
    let mut sequence = reject(&initial);
    // Saving Graph IR or editing a node prompt must update the same Run.
    for task in ["edited IR", "edited node prompt"] {
        let mut edited = graph.clone();
        edited.nodes[0].task = task.into();
        let snapshot = save_graph(
            None,
            edited.clone(),
            config.clone(),
            Some((run_id.clone(), sequence)),
            &service,
        )
        .unwrap();
        assert_eq!(snapshot.run_id, run_id);
        assert_eq!(snapshot.graph, edited);
        assert_eq!(snapshot.plan_type.as_deref(), Some("graph"));
        assert_eq!(snapshot.phase, "awaiting_approval");
        assert!(!snapshot.approved);
        assert!(snapshot.executions.is_empty());
        let runtime = service.runtime.lock().unwrap();
        let replay = runtime.store.load(&run_id).unwrap();
        assert_eq!(replay.original_goal, "Opening");
        assert_eq!(replay.graph, edited);
        assert_eq!(replay.phase, "awaiting_approval");
        assert_eq!(replay.plan_type.as_deref(), Some("graph"));
        assert_eq!(runtime.store.runs().unwrap().len(), 1);
        drop(runtime);
        sequence = reject(&snapshot);
    }
    assert!(save_graph(
        None,
        graph.clone(),
        config.clone(),
        Some(("wrong-run".into(), sequence)),
        &service
    )
    .is_err());
    assert_eq!(
        service.runtime.lock().unwrap().store.runs().unwrap().len(),
        1
    );
    service.runtime.lock().unwrap().approve().unwrap_err(); // Still rejected until edited again.
    let restored = save_graph(None, graph, config.clone(), Some((run_id.clone(), sequence)), &service).unwrap();
    assert_eq!(restored.run_id, run_id);
    let sequence = restored.event_cursor();
    service.runtime.lock().unwrap().approve().unwrap();
    assert!(save_graph(None, restored.graph, config, Some((run_id.clone(), sequence)), &service).is_err());
    assert_eq!(
        service.runtime.lock().unwrap().store.runs().unwrap().len(),
        1
    );
}

#[cfg(feature = "fixture")]
#[test]
fn planner_uses_source_cwd_and_creates_only_session_data_before_approval() {
    let temp = tempfile::TempDir::new().unwrap();
    let project = temp.path().join("project");
    let repo = crate::fixture::repository(&project).unwrap();
    fs::write(repo.join("source-marker"), "source only").unwrap();
    // Planning with isolation enabled must not measure the source tree. A
    // sparse file crosses the former admission limit without writing 16 GiB.
    #[cfg(unix)]
    fs::File::create(repo.join("large.bin"))
        .unwrap()
        .set_len(16 << 30)
        .unwrap();
    let script = temp.path().join("planning-source.sh");
    fs::write(&script, r#"cat >/dev/null
test -f source-marker || exit 17
case "$PI_N_MODE" in
  planner)
    printf '%s' "$PI_N_WORKSPACE_ROOT" > planner-cwd.txt
    printf '%s' '{"nodes":[{"id":"worker","task":"test"}],"edges":[]}' > "$PI_N_GRAPH_PATH"
    printf '%s\n' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Planned"}]}}'
    ;;
  *) exit 18 ;;
esac
"#).unwrap();
    let root = temp.path().join("runtime");
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(&root).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let config = Config {
        environment: None,
        repository: repo.to_string_lossy().into(),
        engine: "pi".into(),
        pi_command: "/bin/sh".into(),
        pi_args: vec![script.to_string_lossy().into()],
        model: "mock/model".into(),
        role_models: Default::default(),
        thinking_level: "off".into(),
        isolate_parallel_nodes: true,
        strict_workspace_isolation: false,
        max_parallel: 1,
        feedback_enabled: false,
        max_feedback: 0,
        auto_approve: false,
        post_task_review: false,
        planner_write_tools: true,
    };
    let snapshot = fixture_graph("test".into(), config).run(&service).unwrap();
    assert_eq!(snapshot.phase, "awaiting_approval");
    assert!(snapshot.executions.is_empty());
    let canonical = repo.canonicalize().unwrap();
    let cwd = fs::read_to_string(repo.join("planner-cwd.txt")).unwrap();
    assert_eq!(PathBuf::from(cwd).canonicalize().unwrap(), canonical);
    let attempt = root
        .join("planning")
        .join(snapshot.planning_id.as_ref().unwrap());
    assert!(root
        .join("planner-sessions")
        .join(&snapshot.run_id)
        .is_dir());
    assert!(attempt.join("graph.json").is_file());
    assert_eq!(
        PathBuf::from(fs::read_to_string(attempt.join("planner-workspace")).unwrap())
            .canonicalize()
            .unwrap(),
        canonical
    );
    for parent in [temp.path(), repo.parent().unwrap()] {
        assert!(!parent.join(".pi-n-workspaces").exists());
        assert!(!parent.join(".pi-n-worktrees").exists());
    }
    assert!(!repo.join("graph.json").exists());
}

#[cfg(feature = "fixture")]
#[test]
fn planner_failure_persists_history_without_compiling_or_approving_a_run() {
    let temp = tempfile::TempDir::new().unwrap();
    let repo = temp.path().join("repository");
    fs::create_dir_all(&repo).unwrap();
    fs::write(repo.join("README.md"), "Two independent modules").unwrap();
    let script = temp.path().join("failed-pi.sh");
    fs::write(&script, "echo 'provider unavailable' >&2\nexit 1\n").unwrap();
    let root = temp.path().join("runtime");
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(&root).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let before = service.runtime.lock().unwrap().state.run_id.clone();
    let result = fixture_graph(
        "Build two modules".into(),
        Config {
            feedback_enabled: false,
            isolate_parallel_nodes: true,
            strict_workspace_isolation: false,
            environment: None,
            repository: repo.to_string_lossy().into(),
            engine: "pi".into(),
            pi_command: "/bin/sh".into(),
            pi_args: vec![script.to_string_lossy().into()],
            model: "mock/model".into(),
            thinking_level: "medium".into(),
            max_parallel: 4,
            max_feedback: 3,
            post_task_review: false,
            planner_write_tools: true,
            auto_approve: false,
            role_models: Default::default(),
        },
    )
    .run(&service);
    assert!(result
        .unwrap_err()
        .0
        .message
        .contains("provider unavailable"));
    let runtime = service.runtime.lock().unwrap();
    assert_ne!(runtime.state.run_id, before);
    assert_eq!(runtime.state.phase, "planning_failed");
    assert!(runtime.store.contains_run(&runtime.state.run_id).unwrap());
    assert!(runtime.state.plan.is_none());
    assert!(runtime.state.graph.nodes.is_empty());
    assert!(runtime.state.executions.is_empty());
    assert!(!runtime.state.approved);
    assert!(!service.planning.load(Ordering::SeqCst));
    let directory = fs::read_dir(root.join("planning"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    assert!(fs::read_to_string(directory.join("planner.jsonl"))
        .unwrap()
        .contains("provider unavailable"));
    let summary_content = fs::read_to_string(directory.join("summary.json")).unwrap();
    let failure_summary: PlanningSummary = serde_json::from_str(&summary_content).unwrap();
    assert_eq!(failure_summary.status.as_deref(), Some("failed"));
    assert!(failure_summary.roles.contains_key("planner"));
}

#[cfg(feature = "fixture")]
#[test]
fn failed_planner_revision_keeps_graph_and_refreshes_source_for_later_nodes() {
    for standard_git in [true, false] {
        let temp = tempfile::TempDir::new().unwrap();
        let repository = temp.path().join("source");
        fs::create_dir(&repository).unwrap();
        fs::write(repository.join("tracked.txt"), "original").unwrap();
        if standard_git {
            crate::workspace::git(&repository, &["init", "-q"]).unwrap();
            crate::workspace::git(&repository, &["add", "-A"]).unwrap();
            crate::workspace::git(&repository, &["commit", "-q", "-m", "base"]).unwrap();
        }
        let script = temp.path().join("failed-revision.sh");
        fs::write(&script, "cat >/dev/null\nprintf 'failed revision source' > tracked.txt\nprintf 'new file' > new.txt\nexit 1\n").unwrap();
        let config = Config {
            feedback_enabled: false,
            isolate_parallel_nodes: true,
            strict_workspace_isolation: false,
            environment: None,
            repository: repository.to_string_lossy().into(),
            engine: "pi".into(),
            pi_command: "/bin/sh".into(),
            pi_args: vec![script.to_string_lossy().into()],
            model: "mock/model".into(),
            role_models: Default::default(),
            thinking_level: "off".into(),
            max_parallel: 1,
            max_feedback: 0,
            auto_approve: false,
            post_task_review: false,
            planner_write_tools: true,
        };
        let graph = Graph {
            nodes: vec![Node {
                isolated_workspace: None,
                id: "worker".into(),
                task: "original task".into(),
            }],
            edges: vec![],
        };
        let mut runtime = Runtime::open(&temp.path().join("runtime")).unwrap();
        create_private_run(&mut runtime, graph.clone(), config.clone()).unwrap();
        runtime.set_route("graph").unwrap();
        runtime.approve().unwrap();
        runtime.pause(true).unwrap(); // Keep the driver out of this snapshot assertion.
        let run_id = runtime.state.run_id.clone();
        let approval = runtime.state.base.clone();
        let service = Arc::new(Service {
            runtime: Mutex::new(runtime),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
            planning: AtomicBool::new(false),
            extension: temp.path().join("unused.ts"),
        });
        assert!(fixture_graph("revision".into(), config)
            .revision(Some(run_id.clone()))
            .run(&service)
            .is_err());
        let mut runtime = service.runtime.lock().unwrap();
        assert_eq!(runtime.state.graph, graph);
        assert_eq!(runtime.state.base, approval);
        // Before the first private dispatch, approval and Planner failure do
        // not collect either kind of source repository.
        let snapshotted = runtime
            .state
            .events
            .iter()
            .any(|event| matches!(event.kind, EventKind::SourceSnapshotted { .. }));
        assert!(!snapshotted);
        runtime.state = runtime.store.load(&run_id).unwrap();
        runtime.pause(false).unwrap();
        let mut job = runtime.jobs().unwrap().remove(0);
        if job.materialize_source {
            let exclusions = runtime.exclusions().unwrap();
            runtime.attach_job_source(&mut job, &exclusions).unwrap();
        }
        assert_ne!(job.execution.before, approval);
        let node = std::path::Path::new(&job.execution.worktree);
        crate::workspace::prepare_with_merger_expected_for_run(
            &repository,
            node,
            &job.execution.before,
            &[],
            &job.expected_source_head,
            Some(&run_id),
            || Err("unexpected conflict".into()),
        )
        .unwrap();
        assert_eq!(
            fs::read_to_string(node.join("tracked.txt")).unwrap(),
            "failed revision source"
        );
        assert_eq!(
            fs::read_to_string(node.join("new.txt")).unwrap(),
            "new file"
        );
        if !standard_git {
            fs::remove_dir_all(crate::workspace::shadow_repo_dir(&repository).unwrap()).unwrap();
        }
    }
}
