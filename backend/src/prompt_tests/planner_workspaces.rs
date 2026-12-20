use super::*;

#[cfg(feature = "fixture")]
#[test]
fn running_revision_uses_the_latest_workspace_without_draining_its_writer() {
    let temp = tempfile::TempDir::new().unwrap();
    let repo = crate::fixture::repository(temp.path()).unwrap();
    let script = temp.path().join("running-revise.sh");
    fs::write(&script, r#"cat >/dev/null
printf '%s' '{"nodes":[{"id":"change","task":"change"},{"id":"other","task":"other"},{"id":"added","task":"added"}],"edges":[]}' > "$PI_N_GRAPH_PATH"
printf '%s\n' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Updated"}]}}'
"#).unwrap();
    let config = Config {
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
        max_parallel: 2,
        max_feedback: 1,
        auto_approve: false,
        role_models: Default::default(),
        post_task_review: false,
        planner_write_tools: true,
    };
    let mut runtime = Runtime::open(&temp.path().join("runtime")).unwrap();
    create_private_run(
        &mut runtime,
        Graph {
            nodes: ["change", "other"]
                .into_iter()
                .map(|name| Node {
                    isolated_workspace: None,
                    id: name.into(),
                    task: name.into(),
                })
                .collect(),
            edges: vec![],
        },
        config.clone(),
    )
    .unwrap();
    runtime.set_route("graph").unwrap();
    runtime.approve().unwrap();
    let run_id = runtime.state.run_id.clone();
    let mut jobs = runtime.jobs().unwrap();
    // Pretend the driver owns already-started jobs in prepared directories.
    for job in &mut jobs {
        if job.materialize_source {
            let exclusions = runtime.exclusions().unwrap();
            runtime.attach_job_source(job, &exclusions).unwrap();
        }
        crate::workspace::prepare(
            &repo,
            std::path::Path::new(&job.execution.worktree),
            &job.execution.before,
            &[],
        )
        .unwrap();
        runtime
            .emit(EventKind::Prepared {
                execution_id: job.execution.id.clone(),
                head: job.execution.before.clone(),
            })
            .unwrap();
    }
    // The latest running writer is used directly; Planner does not drain it.
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(true),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let snapshot = plan_goal_internal(
        "Add a node while jobs run".into(),
        config,
        Some("graph"),
        None,
        Some(run_id),
        &service,
        |_| {},
        |_| {},
    )
    .unwrap();
    assert!(!snapshot.paused);
    assert_eq!(snapshot.nodes["change"].status, "running");
    assert_eq!(snapshot.nodes["other"].status, "running");
    assert_eq!(snapshot.nodes["added"].status, "waiting");
    let planning = snapshot.planning.as_ref().unwrap();
    assert_eq!(planning.workspace_execution_id, None);
    assert_eq!(
        PathBuf::from(planning.worktree.as_deref().unwrap())
            .canonicalize()
            .unwrap(),
        repo.canonicalize().unwrap()
    );
}

#[cfg(feature = "fixture")]
#[test]
fn planner_writes_source_immediately_and_nodes_inherit_the_approved_snapshot() {
    for standard_git in [true, false] {
        for fail in [false, true] {
            let temp = tempfile::TempDir::new().unwrap();
            let repository = temp.path().join("source");
            fs::create_dir(&repository).unwrap();
            fs::write(repository.join("tracked.txt"), "original").unwrap();
            fs::write(repository.join("deleted.txt"), "delete me").unwrap();
            if standard_git {
                crate::workspace::git(&repository, &["init", "-q"]).unwrap();
                crate::workspace::git(&repository, &["add", "-A"]).unwrap();
                crate::workspace::git(&repository, &["commit", "-q", "-m", "base"]).unwrap();
            }
            let started = temp.path().join("started");
            let release = temp.path().join("release");
            let script = temp.path().join("planner.sh");
            fs::write(&script, format!(r#"cat >/dev/null
pwd > cwd.txt
printf 'planner edit' > tracked.txt
mkdir -p nested
printf 'planner new file' > nested/new.txt
rm deleted.txt
touch '{}'
while [ ! -f '{}' ]; do sleep 0.02; done
{}
printf '%s' '{{"nodes":[{{"id":"worker","task":"test"}}],"edges":[]}}' > "$PI_N_GRAPH_PATH"
printf '%s\n' '{{"type":"message_end","message":{{"role":"assistant","content":[{{"type":"text","text":"Planned"}}]}}}}'
"#, started.display(), release.display(), if fail { "exit 1" } else { ":" })).unwrap();
            let config = Config {
                feedback_enabled: false,
                isolate_parallel_nodes: true,
                strict_workspace_isolation: false,
                post_task_review: false,
                planner_write_tools: true,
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
            };
            let service = Arc::new(Service {
                runtime: Mutex::new(Runtime::open(&temp.path().join("runtime")).unwrap()),
                driving: AtomicBool::new(false),
                drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
                planning: AtomicBool::new(false),
                extension: temp.path().join("unused.ts"),
            });
            let worker_service = service.clone();
            let worker = thread::spawn(move || {
                plan_goal_internal(
                    "test".into(),
                    config,
                    Some("graph"),
                    None,
                    None,
                    &worker_service,
                    |_| {},
                    |_| {},
                )
            });
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(25);
            while !started.exists() && std::time::Instant::now() < deadline {
                thread::sleep(std::time::Duration::from_millis(20));
            }
            assert!(started.exists(), "Planner did not start");
            // Check while Planner is still running, not after a deferred merge.
            let contents = fs::read_to_string(repository.join("tracked.txt"));
            fs::write(&release, "go").unwrap();
            let result = worker.join().unwrap();
            assert_eq!(contents.unwrap(), "planner edit");
            assert_eq!(
                fs::read_to_string(repository.join("nested/new.txt")).unwrap(),
                "planner new file"
            );
            assert!(!repository.join("deleted.txt").exists());
            assert!(!temp.path().join(".pi-n-workspaces").exists());
            if fail {
                assert!(result.is_err()); // Failed planning does not roll back native writes.
                continue;
            }
            assert_eq!(result.unwrap().phase, "awaiting_approval");
            let mut runtime = service.runtime.lock().unwrap();
            runtime.approve().unwrap();
            let mut job = runtime.jobs().unwrap().remove(0);
            if job.materialize_source {
                let exclusions = runtime.exclusions().unwrap();
                runtime.attach_job_source(&mut job, &exclusions).unwrap();
            }
            let node = std::path::Path::new(&job.execution.worktree);
            assert_eq!(node, repository.as_path(), "one-node batches reuse source");
            assert!(!job.materialize_source);
            assert_eq!(
                fs::read_to_string(node.join("tracked.txt")).unwrap(),
                "planner edit"
            );
            assert_eq!(
                fs::read_to_string(node.join("nested/new.txt")).unwrap(),
                "planner new file"
            );
            assert!(!node.join("deleted.txt").exists());
            if !standard_git {
                assert!(crate::workspace::shadow_repo_if_exists(&repository)
                    .unwrap()
                    .is_none());
            }
        }
    }
}

#[cfg(feature = "fixture")]
#[test]
fn same_project_planners_run_together_and_write_disjoint_source_files() {
    let temp = tempfile::TempDir::new().unwrap();
    let project = temp.path().join("project");
    fs::create_dir(&project).unwrap();
    let repository = crate::fixture::repository(&project).unwrap();
    let primary = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(&temp.path().join("runtime")).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let mut workers = Vec::new();
    let mut markers = Vec::new();
    for label in ["a", "b"] {
        let started = temp.path().join(format!("started-{label}"));
        let release = temp.path().join(format!("release-{label}"));
        let script = temp.path().join(format!("planner-{label}.sh"));
        fs::write(&script, format!(r#"cat >/dev/null
touch '{}'
while [ ! -f '{}' ]; do sleep 0.02; done
printf '%s' '{}' > '{}.txt'
printf '%s' '{{"nodes":[{{"id":"worker","task":"test"}}],"edges":[]}}' > "$PI_N_GRAPH_PATH"
printf '%s\n' '{{"type":"message_end","message":{{"role":"assistant","content":[{{"type":"text","text":"Planned"}}]}}}}'
"#, started.display(), release.display(), label, label)).unwrap();
        let config = Config {
            feedback_enabled: false,
            isolate_parallel_nodes: true,
            strict_workspace_isolation: false,
            post_task_review: false,
            planner_write_tools: true,
            environment: None,
            repository: repository.to_string_lossy().into(),
            engine: "pi".into(),
            pi_command: "/bin/sh".into(),
            pi_args: vec![script.to_string_lossy().into()],
            model: "mock/model".into(),
            role_models: Default::default(),
            thinking_level: "medium".into(),
            max_parallel: 1,
            max_feedback: 0,
            auto_approve: false,
        };
        let service = service_for_run(&primary, &Uuid::new_v4().to_string(), true).unwrap();
        workers.push(thread::spawn(move || {
            plan_goal_internal(
                "test".into(),
                config,
                Some("graph"),
                None,
                None,
                &service,
                |_| {},
                |_| {},
            )
        }));
        markers.push((started, release));
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while markers.iter().any(|(started, _)| !started.exists())
        && std::time::Instant::now() < deadline
    {
        thread::sleep(std::time::Duration::from_millis(20));
    }
    let both_started = markers.iter().all(|(started, _)| started.exists());
    for (_, release) in &markers {
        fs::write(release, "go").unwrap();
    }
    assert!(both_started, "same-project Planners were serialized");
    for worker in workers {
        assert!(worker.join().unwrap().is_ok());
    }
    assert_eq!(fs::read_to_string(repository.join("a.txt")).unwrap(), "a");
    assert_eq!(fs::read_to_string(repository.join("b.txt")).unwrap(), "b");
}

#[cfg(feature = "fixture")]
#[test]
fn independent_repositories_can_plan_concurrently() {
    let temp = tempfile::TempDir::new().unwrap();
    let root = temp.path().join("runtime");
    let primary = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(&root).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let mut workers = Vec::new();
    let mut markers = Vec::new();
    for label in ["a", "b"] {
        let project = temp.path().join(label);
        fs::create_dir(&project).unwrap();
        let repository = crate::fixture::repository(&project).unwrap();
        let started = temp.path().join(format!("started-{label}"));
        let release = temp.path().join(format!("release-{label}"));
        let script = temp.path().join(format!("planner-{label}.sh"));
        fs::write(&script, format!(r#"cat >/dev/null
touch '{}'
while [ ! -f '{}' ]; do sleep 0.02; done
printf '%s' '{{"nodes":[{{"id":"worker","task":"test"}}],"edges":[]}}' > "$PI_N_GRAPH_PATH"
printf '%s\n' '{{"type":"message_end","message":{{"role":"assistant","content":[{{"type":"text","text":"Planned"}}]}}}}'
"#, started.display(), release.display())).unwrap();
        let config = Config {
            feedback_enabled: false,
            isolate_parallel_nodes: true,
            strict_workspace_isolation: false,
            post_task_review: false,
            planner_write_tools: true,
            environment: None,
            repository: repository.to_string_lossy().into(),
            engine: "pi".into(),
            pi_command: "/bin/sh".into(),
            pi_args: vec![script.to_string_lossy().into()],
            model: "mock/model".into(),
            role_models: Default::default(),
            thinking_level: "medium".into(),
            max_parallel: 1,
            max_feedback: 0,
            auto_approve: false,
        };
        let service = service_for_run(&primary, &Uuid::new_v4().to_string(), true).unwrap();
        workers.push(thread::spawn(move || {
            plan_goal_internal(
                "test".into(),
                config,
                Some("graph"),
                None,
                None,
                &service,
                |_| {},
                |_| {},
            )
        }));
        markers.push((started, release));
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while markers.iter().any(|(started, _)| !started.exists())
        && std::time::Instant::now() < deadline
    {
        thread::sleep(std::time::Duration::from_millis(20));
    }
    let both_started = markers.iter().all(|(started, _)| started.exists());
    for (_, release) in &markers {
        fs::write(release, "go").unwrap();
    }
    assert!(
        both_started,
        "a global Planner lock prevented concurrent Runs"
    );
    let snapshots = workers
        .into_iter()
        .map(|worker| worker.join().unwrap().unwrap())
        .collect::<Vec<_>>();
    assert_ne!(snapshots[0].run_id, snapshots[1].run_id);
    assert!(snapshots
        .iter()
        .all(|snapshot| snapshot.phase == "awaiting_approval"));
}

#[test]
fn parallel_first_batch_materializes_the_plain_directory_once() {
    let temp = tempfile::TempDir::new().unwrap();
    let source = temp.path().join("source");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("a.txt"), "a").unwrap();
    let mut runtime = Runtime::open(&temp.path().join("runtime")).unwrap();
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": source,
        "model": "test",
        "maxParallel": 2,
        "maxFeedback": 0
    }))
    .unwrap();
    runtime
        .emit(EventKind::Created {
            goal: "test".into(),
            graph: Graph {
                nodes: vec![
                    Node {
                        isolated_workspace: None,
                        id: "left".into(),
                        task: "left".into(),
                    },
                    Node {
                        isolated_workspace: None,
                        id: "right".into(),
                        task: "right".into(),
                    },
                ],
                edges: vec![],
            },
            config,
            planning_id: None,
            planning: None,
        })
        .unwrap();
    runtime
        .emit(EventKind::WorkspaceIsolationSelected { isolated: true })
        .unwrap();
    runtime
        .emit(EventKind::PrivateBatchSelected {
            nodes: vec!["left".into(), "right".into()],
        })
        .unwrap();
    runtime
        .emit(EventKind::Approved {
            base: String::new(),
        })
        .unwrap();
    let root = runtime.root.clone();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let mut jobs = service.runtime.lock().unwrap().jobs().unwrap();
    assert_eq!(jobs.len(), 2);
    assert!(jobs.iter().all(|job| job.materialize_source));
    let mut left = jobs.remove(0);
    let mut right = jobs.remove(0);
    // Both workers race on the first batch; the source lock must let exactly
    // one of them collect the snapshot.
    let barrier = Arc::new(std::sync::Barrier::new(2));
    std::thread::scope(|scope| {
        let left_worker = scope.spawn(|| {
            barrier.wait();
            materialize_job_source(&service, &root, &mut left)
        });
        let right_worker = scope.spawn(|| {
            barrier.wait();
            materialize_job_source(&service, &root, &mut right)
        });
        left_worker.join().unwrap().unwrap();
        right_worker.join().unwrap().unwrap();
    });
    assert!(!left.expected_source_head.is_empty());
    assert_eq!(left.expected_source_head, right.expected_source_head);
    assert_eq!(left.execution.before, right.execution.before);
    let runtime = service.runtime.lock().unwrap();
    let snapshots = runtime
        .state
        .events
        .iter()
        .filter(|event| matches!(event.kind, EventKind::SourceSnapshotted { .. }))
        .count();
    assert_eq!(snapshots, 1);
    drop(runtime);
    assert_eq!(
        crate::workspace::repository_git(&source, &["rev-list", "--count", "HEAD"]).unwrap(),
        "1"
    );
}
