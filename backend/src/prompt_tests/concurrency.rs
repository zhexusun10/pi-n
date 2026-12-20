use super::*;

#[cfg(feature = "fixture")]
#[test]
fn independent_runs_execute_concurrently_without_replacing_old_session() {
    let temp = tempfile::TempDir::new().unwrap();
    let root = temp.path();
    let repository = crate::fixture::repository(root).unwrap();
    let primary = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(root).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: root.join("unused.ts"),
    });
    let make_run = |name: &str, graph_route: bool| {
        let release = root.join(format!("release-{name}"));
        let started = root.join(format!("started-{name}"));
        let script = root.join(format!("worker-{name}.sh"));
        fs::write(&script, format!(r#"cat >/dev/null
touch '{}'
while [ ! -f '{}' ]; do sleep 0.02; done
printf '%s\n' '{{"type":"message_end","message":{{"role":"assistant","content":[{{"type":"text","text":"Completed"}}]}}}}'
"#, started.display(), release.display())).unwrap();
        let id = Uuid::new_v4().to_string();
        let service = service_for_run(&primary, &id, true).unwrap();
        {
            let mut runtime = service.runtime.lock().unwrap();
            runtime
                .create_with_goal(
                    name.into(),
                    Graph {
                        nodes: vec![Node {
                            isolated_workspace: None,
                            id: "task".into(),
                            task: "wait".into(),
                        }],
                        edges: vec![],
                    },
                    Config {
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
                        model: "test".into(),
                        thinking_level: "medium".into(),
                        max_parallel: 1,
                        max_feedback: 0,
                        auto_approve: false,
                        role_models: Default::default(),
                    },
                )
                .unwrap();
            assert_eq!(runtime.state.run_id, id);
            if graph_route {
                runtime.set_route("graph").unwrap();
            }
            runtime.approve().unwrap();
        }
        drive(service.clone());
        (service, started, release)
    };
    let (first, started_first, release_first) = make_run("first", true);
    let mut deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    while !started_first.exists() && std::time::Instant::now() < deadline {
        thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(started_first.exists(), "first run never started");
    let (second, started_second, release_second) = make_run("second", true);
    deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    while !started_second.exists() && std::time::Instant::now() < deadline {
        thread::sleep(std::time::Duration::from_millis(20));
    }
    // Release on failure so tests never strand a worker.
    let both_started = started_second.exists();
    fs::write(&release_second, "go").unwrap();
    assert!(
        both_started,
        "second run did not start while first was active"
    );
    deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    while second.driving.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
        thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(first.driving.load(Ordering::SeqCst));
    let first_id = first.runtime.lock().unwrap().state.run_id.clone();
    let second_id = second.runtime.lock().unwrap().state.run_id.clone();
    let first_api = api_service(
        &primary,
        "snapshot_if_changed",
        &serde_json::json!({"runId":first_id}),
    )
    .unwrap();
    let second_api = api_service(
        &primary,
        "snapshot_if_changed",
        &serde_json::json!({"runId":second_id}),
    )
    .unwrap();
    assert_eq!(
        dispatch(
            &first_api,
            "snapshot_if_changed",
            serde_json::json!({"detail":"metadata"})
        )
        .unwrap()["snapshot"]["runId"],
        first_id
    );
    assert_eq!(
        dispatch(
            &second_api,
            "snapshot_if_changed",
            serde_json::json!({"detail":"metadata"})
        )
        .unwrap()["snapshot"]["runId"],
        second_id
    );
    assert_eq!(
        first.runtime.lock().unwrap().state.nodes["task"].status,
        "running"
    );
    fs::write(&release_first, "go").unwrap();
    deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    while first.driving.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
        thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(!first.driving.load(Ordering::SeqCst));
    assert!(!second.driving.load(Ordering::SeqCst));

    let (third, started_third, release_third) = make_run("third", true);
    let (fourth, started_fourth, release_fourth) = make_run("fourth", true);
    deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    while (!started_third.exists() || !started_fourth.exists())
        && std::time::Instant::now() < deadline
    {
        thread::sleep(std::time::Duration::from_millis(20));
    }
    let both_started = started_third.exists() && started_fourth.exists();
    if both_started {
        let fourth_id = fourth.runtime.lock().unwrap().state.run_id.clone();
        control(
            "stop".into(),
            None,
            None,
            Some(fourth_id),
            None,
            None,
            &fourth,
        )
        .unwrap();
    }
    fs::write(&release_fourth, "go").unwrap();
    deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    while fourth.driving.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
        thread::sleep(std::time::Duration::from_millis(20));
    }
    let third_still_running = third.runtime.lock().unwrap().state.nodes["task"].status == "running";
    fs::write(&release_third, "go").unwrap();
    assert!(
        both_started && third_still_running,
        "stopping one Run affected another"
    );
    deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    while third.driving.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
        thread::sleep(std::time::Duration::from_millis(20));
    }
    assert_eq!(
        third.runtime.lock().unwrap().state.nodes["task"].status,
        "completed"
    );

    // Serial is only an execution route, not a session concurrency limit.
    let (serial_a, started_a, release_a) = make_run("serial-a", false);
    deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    while !started_a.exists() && std::time::Instant::now() < deadline {
        thread::sleep(std::time::Duration::from_millis(20));
    }
    let (serial_b, started_b, release_b) = make_run("serial-b", false);
    deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    while !started_b.exists() && std::time::Instant::now() < deadline {
        thread::sleep(std::time::Duration::from_millis(20));
    }
    let both_serial_started = started_a.exists() && started_b.exists();
    fs::write(&release_a, "go").unwrap();
    fs::write(&release_b, "go").unwrap();
    deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    while (serial_a.driving.load(Ordering::SeqCst) || serial_b.driving.load(Ordering::SeqCst))
        && std::time::Instant::now() < deadline
    {
        thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(both_serial_started, "serial model sessions were serialized");
    assert!(!serial_a.driving.load(Ordering::SeqCst) && !serial_b.driving.load(Ordering::SeqCst));

    let runtime = primary.runtime.lock().unwrap();
    assert_eq!(
        runtime
            .store
            .load(&first.runtime.lock().unwrap().state.run_id)
            .unwrap()
            .nodes["task"]
            .status,
        "completed"
    );
    assert_eq!(
        runtime
            .store
            .load(&second.runtime.lock().unwrap().state.run_id)
            .unwrap()
            .nodes["task"]
            .status,
        "completed"
    );
}

#[cfg(feature = "fixture")]
#[test]
fn fast_sibling_releases_slot_for_downstream_before_slow_sibling() {
    let temp = tempfile::TempDir::new().unwrap();
    let root = temp.path();
    let repository = crate::fixture::repository(root).unwrap();
    let release = root.join("release-slow");
    let script = root.join("worker.sh");
    fs::write(&script, format!(r#"cat >/dev/null
case "$PWD" in
  */a_slow|*/a_slow-*) while [ ! -f '{}' ]; do sleep 0.02; done; echo completed > slow.txt ;;
  */z_fast|*/z_fast-*) echo completed > fast.txt ;;
  *) echo completed > downstream.txt ;;
esac
printf '%s\n' '{{"type":"message_end","message":{{"role":"assistant","content":[{{"type":"text","text":"Completed"}}]}}}}'
"#, release.display())).unwrap();
    let mut runtime = Runtime::open(root).unwrap();
    create_private_run(
        &mut runtime,
        Graph {
            nodes: ["a_slow", "z_fast", "after_fast"]
                .into_iter()
                .map(|name| Node {
                    isolated_workspace: None,
                    id: name.into(),
                    task: "Write your result".into(),
                })
                .collect(),
            edges: vec![Edge {
                from: "z_fast".into(),
                to: "after_fast".into(),
                feedback: false,
            }],
        },
        Config {
            environment: None,
            repository: repository.to_string_lossy().into(),
            engine: "pi".into(),
            pi_command: "/bin/sh".into(),
            pi_args: vec![script.to_string_lossy().into()],
            model: "test".into(),
            thinking_level: "medium".into(),
            max_parallel: 4,
            max_feedback: 2,
            feedback_enabled: false,
            isolate_parallel_nodes: true,
            strict_workspace_isolation: false,
            post_task_review: false,
            planner_write_tools: true,
            auto_approve: false,
            role_models: Default::default(),
        },
    )
    .unwrap();
    runtime.approve().unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: root.join("unused.ts"),
    });
    drive(service.clone());
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    let observed = loop {
        let state = service.runtime.lock().unwrap().state.clone();
        if state.nodes["after_fast"].status == "completed" || std::time::Instant::now() > deadline {
            break state;
        }
        thread::sleep(std::time::Duration::from_millis(20));
    };
    // The driver is waiting on the slow worker. A new API event must still
    // dispatch the follow-up without waiting for that worker to finish.
    if observed.nodes["after_fast"].status == "completed" {
        control(
            "intervene".into(),
            Some("z_fast".into()),
            Some("again".into()),
            None,
            None,
            None,
            &service,
        )
        .unwrap();
    }
    let rerun_deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    let rerun_observed = loop {
        let state = service.runtime.lock().unwrap().state.clone();
        if state
            .executions
            .iter()
            .filter(|e| e.node == "z_fast" && e.status == "completed")
            .count()
            == 2
            || std::time::Instant::now() > rerun_deadline
        {
            break state;
        }
        thread::sleep(std::time::Duration::from_millis(20));
    };
    // Always release and drain before assertions, even on a regression.
    fs::write(&release, "release").unwrap();
    while service.driving.load(Ordering::SeqCst) {
        thread::sleep(std::time::Duration::from_millis(20));
    }
    assert_eq!(
        rerun_observed
            .executions
            .iter()
            .filter(|e| e.node == "z_fast" && e.status == "completed")
            .count(),
        2
    );
    assert_eq!(rerun_observed.nodes["a_slow"].status, "running");
    assert_eq!(observed.nodes["z_fast"].status, "completed");
    assert_eq!(observed.nodes["a_slow"].status, "running");
    assert_eq!(observed.nodes["after_fast"].status, "completed");
    let fast = observed
        .executions
        .iter()
        .find(|e| e.node == "z_fast")
        .unwrap();
    assert!(fast.completed_at.is_some());
    let runtime = service.runtime.lock().unwrap();
    let replayed = runtime.store.load(&runtime.state.run_id).unwrap();
    assert_eq!(
        replayed
            .executions
            .iter()
            .find(|e| e.node == "z_fast")
            .unwrap()
            .completed_at,
        fast.completed_at
    );
    assert_eq!(replayed.phase, "completed");
}

#[cfg(feature = "fixture")]
#[test]
fn feedback_drains_its_component_then_exhaustion_releases_consumers() {
    let temp = tempfile::TempDir::new().unwrap();
    let root = temp.path();
    let repository = crate::fixture::repository(root).unwrap();
    let release = root.join("release-slow");
    let release_related = root.join("release-related");
    // Synthetic worker routing only; production notices are user-authored.
    fs::create_dir_all(root.join("prompts")).unwrap();
    fs::write(root.join("prompts/feedback-returned.md"), "{{node}}").unwrap();
    fs::write(root.join("prompts/feedback-updated.md"), "{{node}}").unwrap();
    let slow_started = root.join("slow-started");
    let related_started = root.join("related-started");

    // This is an ordering/barrier contract, not a wall-clock performance test.
    // Workspace preparation and unrelated parallel tests must not consume the
    // next phase's budget. Never release `slow` merely to satisfy a timeout.
    fn wait_for_state(
        service: &Arc<Service>,
        label: &str,
        ready: impl Fn(&Snapshot) -> bool,
    ) -> Snapshot {
        // CI can spend tens of seconds in Git publication after all test gates
        // are released. This is an ordering barrier, not a publication-latency
        // budget, so keep a generous ceiling while still failing on a deadlock.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(120);
        loop {
            let state = service.runtime.lock().unwrap().state.clone();
            if ready(&state) {
                return state;
            }
            let nodes: Vec<_> = state
                .nodes
                .iter()
                .map(|(name, node)| (name, &node.status))
                .collect();
            let executions: Vec<_> = state
                .executions
                .iter()
                .map(|e| (&e.node, e.attempt, &e.status))
                .collect();
            assert!(
                std::time::Instant::now() < deadline,
                "Timed out waiting for {label}: phase={}, driving={}, nodes={nodes:?}, executions={executions:?}, feedback={:?}",
                state.phase, service.driving.load(Ordering::SeqCst), state.feedback_counts
            );
            thread::sleep(std::time::Duration::from_millis(20));
        }
    }

    struct Cleanup {
        service: Arc<Service>,
        gates: Vec<PathBuf>,
        run_id: String,
    }
    impl Drop for Cleanup {
        fn drop(&mut self) {
            // Also run on assertion failure, before TempDir removes the gates.
            for gate in &self.gates {
                let _ = fs::write(gate, "release");
            }
            if thread::panicking() {
                let _ = control(
                    "stop".into(),
                    None,
                    None,
                    Some(self.run_id.clone()),
                    None,
                    None,
                    &self.service,
                );
            }
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
            while self.service.driving.load(Ordering::SeqCst)
                && std::time::Instant::now() < deadline
            {
                thread::sleep(std::time::Duration::from_millis(20));
            }
            if self.service.driving.load(Ordering::SeqCst) {
                crate::engine::terminate_run(&self.run_id);
                eprintln!(
                    "Feedback test cleanup: driver for {} did not settle",
                    self.run_id
                );
            }
        }
    }

    let script = root.join("worker.sh");
    fs::write(&script, format!(r#"task=$(cat)
case "$task" in
  slow) echo started > '{slow_started}'; while [ ! -f '{release}' ]; do sleep 0.02; done; echo completed > slow.txt ;;
  # Feedback continuations append a delivery marker after the task label.
  related*) echo started > '{related_started}'; while [ ! -f '{release_related}' ]; do sleep 0.02; done; echo completed > related.txt ;;
  review*) while [ ! -f '{related_started}' ]; do sleep 0.02; done; printf '%s\n' '{{"type":"message_end","message":{{"role":"assistant","content":[{{"type":"text","text":"Fix owner.\n<FEEDBACK>"}}]}}}}'; exit 0 ;;
  consumer) printf '%s\n' "$task" > consumer-input.txt; echo completed > consumer.txt ;;
  *) echo completed > owner.txt ;;
esac
printf '%s\n' '{{"type":"message_end","message":{{"role":"assistant","content":[{{"type":"text","text":"Completed"}}]}}}}'
"#, release = release.display(), release_related = release_related.display(),
        slow_started = slow_started.display(), related_started = related_started.display())).unwrap();
    let mut runtime = Runtime::open(root).unwrap();
    create_private_run(
        &mut runtime,
        Graph {
            nodes: ["owner", "slow", "related", "review", "consumer"]
                .into_iter()
                .map(|name| Node {
                    isolated_workspace: None,
                    id: name.into(),
                    task: name.into(),
                })
                .collect(),
            edges: [
                ("owner", "review", false),
                ("owner", "related", false),
                ("review", "owner", true),
                ("review", "consumer", false),
            ]
            .into_iter()
            .map(|(from, to, feedback)| Edge {
                from: from.into(),
                to: to.into(),
                feedback,
            })
            .collect(),
        },
        Config {
            feedback_enabled: true,
            environment: None,
            repository: repository.to_string_lossy().into(),
            engine: "pi".into(),
            pi_command: "/bin/sh".into(),
            pi_args: vec![script.to_string_lossy().into()],
            model: "test".into(),
            role_models: Default::default(),
            thinking_level: "medium".into(),
            max_parallel: 4,
            max_feedback: 1,
            auto_approve: false,
            isolate_parallel_nodes: true,
            strict_workspace_isolation: false,
            post_task_review: false,
            planner_write_tools: true,
        },
    )
    .unwrap();
    runtime.approve().unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: root.join("unused"),
    });
    let _cleanup = Cleanup {
        service: service.clone(),
        gates: vec![release.clone(), release_related.clone()],
        run_id: service.runtime.lock().unwrap().state.run_id.clone(),
    };
    drive(service.clone());
    let before_release = wait_for_state(
        &service,
        "completed review with both workers started",
        |state| {
            state
                .executions
                .iter()
                .any(|e| e.node == "review" && e.status == "completed")
                && slow_started.is_file()
                && related_started.is_file()
        },
    );
    assert!(!release.is_file());
    assert!(!release_related.is_file());
    assert_eq!(before_release.nodes["slow"].status, "running");
    // Stop the affected worker immediately, but keep the verdict queued
    // until the unrelated private writer finishes and delivery can proceed.
    let observed = wait_for_state(
        &service,
        "in-scope worker stopped while the unrelated sibling is running",
        |state| state.nodes["related"].status == "failed",
    );
    assert!(
        !release_related.is_file(),
        "the stopped worker must not need its gate released"
    );
    assert!(!release.is_file());
    assert_eq!(observed.nodes["slow"].status, "running");
    assert!(observed
        .pending_feedback
        .iter()
        .any(|item| item.from == "review" && item.to == "owner" && !item.accepted));
    assert_eq!(observed.feedback_counts.get("review->owner"), None);
    assert!(
        !observed.executions.iter().any(|e| e.node == "consumer"),
        "feedback must not expose stale consumers"
    );
    assert!(
        !observed
            .executions
            .iter()
            .any(|e| e.node == "owner" && e.attempt > 1),
        "private repair must wait for all batch writers before delivery"
    );
    fs::write(&release, "release").unwrap();
    // The stopped sibling recomputes after delivery and repair; release its
    // gate only after its new attempt starts.
    let repaired = wait_for_state(
        &service,
        "related re-dispatched after the repair",
        |state| {
            state
                .executions
                .iter()
                .filter(|e| e.node == "related")
                .count()
                >= 2
                && state.nodes["related"].status == "running"
        },
    );
    assert_eq!(repaired.nodes["slow"].status, "completed");
    assert_eq!(repaired.feedback_counts.get("review->owner"), Some(&1));
    fs::write(&release_related, "release").unwrap();
    wait_for_state(
        &service,
        "driver settlement after releasing the unrelated sibling",
        |_| !service.driving.load(Ordering::SeqCst),
    );
    let runtime = service.runtime.lock().unwrap();
    assert_eq!(
        runtime
            .state
            .executions
            .iter()
            .filter(|e| e.node == "slow")
            .count(),
        1
    );
    assert_eq!(
        runtime
            .state
            .executions
            .iter()
            .filter(|e| e.node == "owner")
            .count(),
        2
    );
    let relateds: Vec<_> = runtime
        .state
        .executions
        .iter()
        .filter(|execution| execution.node == "related")
        .collect();
    assert_eq!(
        relateds.len(),
        2,
        "the stopped worker is recomputed once after the repair"
    );
    assert_eq!(
        relateds[0].status, "failed",
        "the first attempt was stopped by the verdict"
    );
    assert_eq!(relateds[1].status, "completed");
    assert_eq!(runtime.state.nodes["related"].status, "completed");
    let consumers: Vec<_> = runtime
        .state
        .executions
        .iter()
        .filter(|execution| execution.node == "consumer")
        .collect();
    assert_eq!(
        consumers.len(),
        1,
        "the consumer runs once after feedback is skipped, not on the stale verdict"
    );
    assert_eq!(consumers[0].status, "completed");
    assert_eq!(runtime.state.nodes["review"].status, "completed");
    assert_eq!(runtime.state.feedback_counts.get("review->owner"), Some(&1));
    let skipped = runtime.state.events.iter().find(|event| matches!(&event.kind,
        EventKind::FeedbackExhausted { from, to, count: 1, limit: 1, .. } if from == "review" && to == "owner"
    )).expect("exhaustion must be recorded, not accepted or failed");
    let consumer_started = runtime
        .state
        .events
        .iter()
        .find(|event| {
            matches!(&event.kind,
                EventKind::Started { execution, .. } if execution.node == "consumer"
            )
        })
        .unwrap();
    assert!(skipped.sequence < consumer_started.sequence);
    assert_eq!(runtime.state.phase, "completed");
    let input = fs::read_to_string(repository.join("consumer-input.txt")).unwrap();
    assert_eq!(
        input.trim_end(),
        "consumer",
        "the consumer receives only its own task, not upstream feedback or budget warnings"
    );
}
