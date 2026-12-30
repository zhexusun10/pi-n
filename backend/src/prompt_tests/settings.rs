use super::*;

#[test]
fn direct_preflight_checks_model_format_without_a_planner() {
    let mut config = Config {
        feedback_enabled: false,
        environment: None,
        repository: "/tmp/fake".into(),
        post_task_review: false,
        isolated_workspaces_enabled: false,
        model: "".into(),
        thinking_level: "medium".into(),
        max_parallel: 4,
        max_feedback: 3,
        auto_approve: false,
        #[cfg(feature = "fixture")]
        engine: "pi".into(),
        #[cfg(feature = "fixture")]
        pi_command: "node".into(),
        #[cfg(feature = "fixture")]
        pi_args: vec![],
        role_models: Default::default(),
    };

    // 1. Empty model fails preflight
    let err = direct::validate_models(&crate::model::ExecutionConfig::from(&config), opening::provider_catalog).unwrap_err();
    assert!(err.contains("is not configured"));

    // 2. Model without provider prefix fails preflight
    config.model = "qwen3.8-flash".into();
    let err = direct::validate_models(&crate::model::ExecutionConfig::from(&config), opening::provider_catalog).unwrap_err();
    assert!(err.contains("provider/model"));

    // 3. Model with valid provider prefix passes preflight format check
    config.model = "openai/gpt-4o".into();
    assert!(direct::validate_models(&crate::model::ExecutionConfig::from(&config), opening::provider_catalog).is_ok());
}

#[cfg(not(feature = "fixture"))]
#[test]
fn opening_preflight_requires_a_model_after_the_longest_provider_id() {
    let id = "http://127.0.0.1:8080/v1";
    let catalog = std::cell::OnceCell::new();
    let fetch = || Some(serde_json::json!({ "result": { "providers": [
        { "id": "http:", "configured": true },
        { "id": id, "configured": true }
    ] } }));
    for role in [PiRole::NodeAgent, PiRole::Planner] {
        let check = |model: &str| validate_role_model_preflight(role, model, &catalog, &fetch);
        check(&format!("{id}/family/local")).unwrap();
        check("unknown/family/local").unwrap();
        for invalid in [id.to_owned(), format!("{id}/"), format!("{id}/  "), "example/".into()] {
            assert!(check(&invalid).unwrap_err().contains("provider/model"));
        }
    }
}

#[cfg(not(feature = "fixture"))]
#[test]
fn planning_preflight_fetches_catalog_only_once_for_both_roles() {
    let config = Config {
        feedback_enabled: false,
        environment: None,
        repository: "/tmp/fake".into(),
        post_task_review: false,
        isolated_workspaces_enabled: false,
        model: "example/test".into(),
        thinking_level: "medium".into(),
        max_parallel: 2,
        max_feedback: 0,
        auto_approve: false,
        role_models: [(
            "nodeAgent".to_string(),
            RoleModelConfig {
                model: "example/node".into(),
                thinking_level: Some("low".into()),
            },
        )]
        .into_iter()
        .collect(),
    };
    let calls = std::cell::Cell::new(0);
    let fetch = || {
        calls.set(calls.get() + 1);
        Some(serde_json::json!({ "result": { "providers": [] } }))
    };
    validate_planning_models_preflight(&config, fetch).unwrap();
    assert_eq!(calls.get(), 1);

    calls.set(0);
    let unavailable = || {
        calls.set(calls.get() + 1);
        None
    };
    validate_planning_models_preflight(&config, unavailable).unwrap();
    assert_eq!(calls.get(), 1); // A failed lookup is also reused.

    calls.set(0);
    let planner_model = PiModelConfig::resolve(PiRole::Planner, &config).model;
    let provider = planner_model.split('/').next().unwrap();
    let unauthenticated = || {
        calls.set(calls.get() + 1);
        Some(
            serde_json::json!({ "result": { "providers": [{ "id": provider, "configured": false }] } }),
        )
    };
    let error =
        validate_planning_models_preflight(&config, unauthenticated).unwrap_err();
    assert!(error.contains("not authenticated"));
    assert!(error.contains(&planner_model));
    assert_eq!(calls.get(), 1);

    let slash_provider = "http://127.0.0.1:8080/v1";
    let slash_model = format!("{slash_provider}/local");
    let slash_catalog = std::cell::OnceCell::new();
    let unauthenticated_slash = || {
        Some(serde_json::json!({
            "result": { "providers": [{ "id": slash_provider, "configured": false }] }
        }))
    };
    let error = validate_role_model_preflight(
        PiRole::NodeAgent,
        &slash_model,
        &slash_catalog,
        &unauthenticated_slash,
    )
    .unwrap_err();
    assert!(error.contains("not authenticated"));
    assert!(error.contains(slash_provider));

    let catalog = std::cell::OnceCell::new();
    validate_role_model_preflight(PiRole::Planner, "invalid", &catalog, &fetch).unwrap_err();
    assert!(catalog.get().is_none()); // Invalid format still fails before the lookup.
}

#[cfg(feature = "fixture")]
#[test]
fn saving_node_model_settings_targets_failed_and_unstarted_nodes_only_in_the_requested_run() {
    let temp = tempfile::tempdir().unwrap();
    let repository = temp.path().join("source");
    fs::create_dir(&repository).unwrap();
    fs::write(repository.join("task.txt"), "source").unwrap();
    crate::workspace::git(&repository, &["init", "-q"]).unwrap();
    crate::workspace::git(&repository, &["add", "-A"]).unwrap();
    crate::workspace::git(&repository, &["commit", "-q", "-m", "base"]).unwrap();
    let primary = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(&temp.path().join("runtime")).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": repository, "model": "old/model", "thinkingLevel": "off", "maxParallel": 2
    }))
    .unwrap();
    let make_failed = || {
        let id = Uuid::new_v4().to_string();
        let service = service_for_run(&primary, &id, true).unwrap();
        {
            let mut runtime = service.runtime.lock().unwrap();
            runtime
                .emit(EventKind::Created {
                    goal: String::new(),
                    graph: Graph {
                        nodes: vec![
                            Node {
                                isolated_workspace: None,
                                id: "task".into(),
                                task: "test".into(),
                            },
                            Node {
                                isolated_workspace: None,
                                id: "pending".into(),
                                task: "wait for task".into(),
                            },
                        ],
                        edges: vec![Edge {
                            from: "task".into(),
                            to: "pending".into(),
                            feedback: false,
                        }],
                        ..Graph::default()
                    },
                    config: config.clone(),
                    planning_id: None,
                    planning: None,
                })
                .unwrap();
            runtime.set_route("graph").unwrap();
            runtime.approve().unwrap();
            let job = runtime.jobs().unwrap().remove(0);
            runtime
                .finish(&job.execution, Err("Provider quota exhausted".into()))
                .unwrap();
            runtime.jobs().unwrap();
        }
        (id, service)
    };
    let (_first_id, first) = make_failed();
    let (second_id, second) = make_failed();
    let first_before = serde_json::to_value(&first.runtime.lock().unwrap().state).unwrap();
    let primary_before = primary.runtime.lock().unwrap().snapshot_version();
    let mut updated = config.clone();
    updated.role_models = serde_json::from_value(serde_json::json!({
        "nodeAgent": { "model": "new/coder", "thinkingLevel": "high" }
    }))
    .unwrap();
    let body = serde_json::json!({"runId": second_id, "config": updated, "detail": "metadata"});
    let selected = api_service(&primary, "save_config", &body).unwrap();
    assert!(Arc::ptr_eq(&selected, &second));
    let result = dispatch(&selected, "save_config", body.clone()).unwrap();
    assert_eq!(result["snapshot"]["runId"], second_id);
    assert_eq!(result["snapshot"]["canResume"], true);
    assert_eq!(result["snapshot"]["nodes"]["task"]["status"], "failed");
    assert_eq!(
        result["snapshot"]["nodes"]["task"]["modelConfig"]["model"],
        "new/coder"
    );
    assert!(result["snapshot"]["nodes"]["task"].get("modelRetry").is_none());
    assert_eq!(result["snapshot"]["nodes"]["pending"]["status"], "blocked");
    assert_eq!(
        result["snapshot"]["nodes"]["pending"]["modelConfig"]["model"],
        "new/coder"
    );
    assert!(result["snapshot"]["nodes"]["pending"].get("modelRetry").is_none());
    assert_eq!(
        result["snapshot"]["executions"].as_array().unwrap().len(),
        1
    );
    assert_eq!(result["snapshot"]["config"]["model"], "old/model");
    assert_eq!(
        result["snapshot"]["modelConfig"]["roleModels"]["nodeAgent"]["model"],
        "new/coder"
    );
    assert!(
        !second.driving.load(Ordering::SeqCst),
        "saving is not Continue"
    );
    assert_eq!(
        serde_json::to_value(&first.runtime.lock().unwrap().state).unwrap(),
        first_before
    );
    assert_eq!(
        primary.runtime.lock().unwrap().snapshot_version(),
        primary_before
    );
    let reloaded = dispatch(
        &selected,
        "history",
        serde_json::json!({
            "runId": second_id, "detail": "metadata"
        }),
    )
    .unwrap();
    assert_eq!(
        reloaded["modelConfig"]["roleModels"]["nodeAgent"]["model"], "new/coder",
        "a reloaded conversation must project the saved model selection"
    );
    let saved = second.runtime.lock().unwrap().store.settings_payload().unwrap();
    let saved_defaults: Config = serde_json::from_str(&saved).unwrap();
    assert_eq!(
        saved_defaults.model, "old/model",
        "a conversation save must not replace the global model defaults"
    );
    let mut mismatched = body;
    mismatched["config"]["repository"] = serde_json::json!(temp.path().join("other"));
    assert!(dispatch(&selected, "save_config", mismatched)
        .unwrap_err().message
        .contains("repository"));
    assert_eq!(second.runtime.lock().unwrap().store.settings_payload().unwrap(), saved);
}

#[test]
fn save_config_updates_bootstrap_and_persists() {
    let temp_dir = tempfile::tempdir().unwrap();
    let runtime = crate::runtime::Runtime::open(temp_dir.path()).unwrap();
    let service = Arc::new(Service {
        runtime: std::sync::Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp_dir.path().to_path_buf(),
    });

    // 1. Initial bootstrap has empty model
    let initial = bootstrap(&service, false).unwrap();
    assert!(!initial.hide_compile_mode);
    assert_eq!(initial.config.model, "");
    assert_eq!(initial.config.max_parallel, DEFAULT_MAX_PARALLEL);
    assert_eq!(initial.config.max_feedback, DEFAULT_MAX_FEEDBACK);
    assert!(initial.config.auto_approve);
    assert!(initial.config.post_task_review);
    assert!(!initial.config.isolated_workspaces_enabled);
    assert!(!initial.config.feedback_enabled);
    let mut legacy = serde_json::to_value(&initial.config).unwrap();
    assert!(legacy.get("isolateParallelNodes").is_none());
    assert!(legacy.get("strictWorkspaceIsolation").is_none());
    legacy.as_object_mut().unwrap().remove("autoApprove");
    assert!(
        serde_json::from_value::<Config>(legacy)
            .unwrap()
            .auto_approve
    );
    assert_eq!(initial.effective_role_models.get("planner").unwrap(), "");

    // 2. Save new config with valid model
    let new_config = Config {
        feedback_enabled: false,
        environment: None,
        repository: temp_dir.path().to_string_lossy().into(),
        model: "openai/gpt-4o".into(),
        role_models: Default::default(),
        thinking_level: "high".into(),
        max_parallel: 2,
        max_feedback: 3,
        auto_approve: true,
        post_task_review: false,
        isolated_workspaces_enabled: true,
        #[cfg(feature = "fixture")]
        engine: "pi".into(),
        #[cfg(feature = "fixture")]
        pi_command: "node".into(),
        #[cfg(feature = "fixture")]
        pi_args: vec![],
    };
    // Saving defaults while a serial execution is active must not mutate its
    // binding, model, projection version, or durable event history.
    let (before, wire, version) = {
        let mut runtime = service.runtime.lock().unwrap();
        runtime
            .create(
                Graph {
                    nodes: vec![Node {
                        isolated_workspace: None,
                        id: "task".into(),
                        task: "test".into(),
                    }],
                    ..Graph::default()
                },
                initial.config.clone(),
            )
            .unwrap();
        runtime
            .emit(EventKind::Approved {
                base: "base".into(),
            })
            .unwrap();
        (
            serde_json::to_value(&runtime.state).unwrap(),
            snapshot_wire(&runtime.state, false).unwrap(),
            runtime.snapshot_version(),
        )
    };
    service.driving.store(true, Ordering::SeqCst);
    let updated = save_config(new_config.clone(), &service).unwrap();
    service.driving.store(false, Ordering::SeqCst);
    assert!(updated.snapshot.is_null(), "a global save never borrows a Run");
    let boot = bootstrap(&service, false).unwrap();
    assert_eq!(boot.snapshot, wire);
    {
        let runtime = service.runtime.lock().unwrap();
        assert_eq!(runtime.snapshot_version(), version);
        assert_eq!(
            serde_json::to_value(runtime.store.load(&runtime.state.run_id).unwrap()).unwrap(),
            before
        );
    }
    assert_eq!(updated.config.model, "openai/gpt-4o");
    assert_eq!(updated.config.thinking_level, "high");
    assert!(updated.config.auto_approve);
    assert_eq!(
        boot.effective_role_models.get("planner").unwrap(),
        "openai/gpt-4o"
    );
    assert_eq!(
        boot.effective_role_models.get("nodeAgent").unwrap(),
        "openai/gpt-4o"
    );

    // Verify the current durable preferences independently of the HTTP reply.
    let payload = service.runtime.lock().unwrap().store.settings_payload().unwrap();
    let saved: serde_json::Value = serde_json::from_str(&payload).unwrap();
    assert!(!temp_dir.path().join("config.json").exists());
    assert!(saved.get("isolateParallelNodes").is_none());
    assert!(saved.get("strictWorkspaceIsolation").is_none());
    assert!(saved.get("plannerWriteTools").is_none());
    let saved_disk: Config = serde_json::from_value(saved).unwrap();
    assert_eq!(saved_disk.model, "openai/gpt-4o");
    assert_eq!(saved_disk.thinking_level, "high");
    assert!(saved_disk.auto_approve);
    assert!(
        saved_disk.isolated_workspaces_enabled,
        "Workspace settings must persist"
    );

    // 4. Verify new bootstrap reloads the persisted config
    let reloaded = bootstrap(&service, false).unwrap();
    assert_eq!(reloaded.config.model, "openai/gpt-4o");
    assert_eq!(reloaded.config.thinking_level, "high");
    assert_eq!(reloaded.config.max_parallel, 2);
    assert_eq!(reloaded.config.max_feedback, 3);
    assert!(reloaded.config.auto_approve);
    assert!(reloaded.config.isolated_workspaces_enabled);
    assert!(!reloaded.config.feedback_enabled);
    assert_eq!(
        reloaded.effective_role_models.get("planner").unwrap(),
        "openai/gpt-4o"
    );

    // 5. Verify bounds (min 2, max 40) and distinct defaults for 0.
    for (input, expected_parallel, expected_feedback) in [
        (0, 20, 4),
        (1, 2, 2),
        (8, 8, 8),
        (20, 20, 20),
        (24, 24, 24),
        (40, 40, 40),
        (100, 40, 40),
    ] {
        let mut bounded = new_config.clone();
        bounded.max_parallel = input;
        bounded.max_feedback = input;
        let saved = save_config(bounded, &service).unwrap();
        assert_eq!(
            saved.config.max_parallel, expected_parallel,
            "parallel input={input}"
        );
        assert_eq!(
            saved.config.max_feedback, expected_feedback,
            "feedback input={input}"
        );
        let boot = bootstrap(&service, false).unwrap();
        assert_eq!(
            boot.config.max_parallel, expected_parallel,
            "bootstrap parallel input={input}"
        );
        assert_eq!(
            boot.config.max_feedback, expected_feedback,
            "bootstrap feedback input={input}"
        );
    }

    // The global switch survives bootstrap without leaking into strict Run configs.
    for hidden in [true, false] {
        let request = serde_json::json!({"config": new_config, "hideCompileMode": hidden});
        let response = dispatch(&service, "save_config", request).unwrap();
        assert_eq!(response["hideCompileMode"], hidden);
        assert!(response["config"].get("hideCompileMode").is_none());
        assert_eq!(bootstrap(&service, false).unwrap().hide_compile_mode, hidden);
    }
}

/// A compiled Graph Run waiting for approval, plus its binding and config.
fn pending_graph_run(
    auto_approve: bool,
) -> (tempfile::TempDir, PathBuf, Arc<Service>, Config, String) {
    let temp = tempfile::TempDir::new().unwrap();
    let repository = temp.path().join("repo");
    fs::create_dir_all(&repository).unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(&temp.path().join("runtime")).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": repository, "model": "test/model", "thinkingLevel": "medium",
        "maxParallel": 1, "autoApprove": auto_approve
    }))
    .unwrap();
    let run_id = {
        let mut runtime = service.runtime.lock().unwrap();
        let graph = Graph {
            nodes: vec![Node {
                isolated_workspace: None,
                id: "work".into(),
                task: "work".into(),
            }],
            ..Graph::default()
        };
        runtime.create(graph, config.clone()).unwrap();
        runtime.set_route("graph").unwrap();
        assert!(runtime.state.run_projection().capabilities.approve.allowed);
        assert_eq!(runtime.state.phase, "awaiting_approval");
        assert!(!runtime.state.approved());
        runtime.state.run_id.clone()
    };
    (temp, repository, service, config, run_id)
}

#[test]
fn settings_event_failure_cannot_publish_defaults_or_approve_the_draft() {
    let (temp, _, service, config, run_id) = pending_graph_run(false);
    let root = temp.path().join("runtime");
    service.runtime.lock().unwrap().save_default_config(&config).unwrap();
    let before = service.runtime.lock().unwrap().store.settings_payload().unwrap();
    let cursor = service.runtime.lock().unwrap().state.event_cursor();
    let db = rusqlite::Connection::open(root.join("events.sqlite")).unwrap();
    db.execute_batch("CREATE TRIGGER reject_event BEFORE INSERT ON events
        BEGIN SELECT RAISE(ABORT,'failed model commit'); END;").unwrap();
    let mut next = config.clone();
    next.model = "test/replacement".into();
    next.auto_approve = true;
    next.max_parallel = 7;
    let result = dispatch(&service, "save_config", serde_json::json!({
        "runId": run_id, "config": next, "hideCompileMode": true,
    }));
    let error = result.unwrap_err();
    assert_eq!(error.code, ErrorCode::InternalError);
    assert!(error.message.contains("failed model commit"));
    assert_eq!(service.runtime.lock().unwrap().store.settings_payload().unwrap(), before);
    let runtime = service.runtime.lock().unwrap();
    assert!(!runtime.state.approved());
    assert_eq!(runtime.state.event_cursor(), cursor);
    assert_eq!(runtime.store.load(&run_id).unwrap().event_cursor(), cursor);
}

#[test]
fn save_config_enabling_auto_approve_approves_pending_graph() {
    let (_temp, _repository, service, config, run_id) = pending_graph_run(false);
    // Hold the driver so this test owns only the approval transition.
    service.driving.store(true, Ordering::SeqCst);
    let mut enabled = config.clone();
    enabled.auto_approve = true;
    let updated = save_config_projection(enabled, Some(run_id), &service, false).unwrap();
    service.driving.store(false, Ordering::SeqCst);
    assert_eq!(
        updated.snapshot["approved"], true,
        "enabling Auto Approve approves the waiting Graph"
    );
    assert_eq!(updated.snapshot["phase"], "running");
    assert!(updated.config.auto_approve);
}

#[test]
fn disabling_auto_approve_while_approval_waits_for_source_wins() {
    let (_temp, repo, service, config, id) = pending_graph_run(false);
    let source = source_lock(&repo).unwrap();
    let guard = source.lock().unwrap();
    thread::scope(|scope| {
        let enabling = scope.spawn(|| {
            let mut enabled = config.clone();
            enabled.auto_approve = true;
            save_config_projection(enabled, Some(id.clone()), &service, false).unwrap();
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while saved_auto_approve(&service.runtime.lock().unwrap()) != Some(true) {
            assert!(std::time::Instant::now() < deadline);
            thread::yield_now();
        }
        save_config_projection(config.clone(), Some(id.clone()), &service, false).unwrap();
        drop(guard);
        enabling.join().unwrap();
    });
    assert!(!service.runtime.lock().unwrap().state.approved());
}

#[test]
fn save_config_approves_a_waiting_graph_when_auto_approve_was_already_on() {
    // A Run can be waiting with Auto Approve on (e.g. the setting was turned off
    // for a review, then back on). Saving settings with it on must still start it.
    let (_temp, _repository, service, config, run_id) = pending_graph_run(true);
    service.driving.store(true, Ordering::SeqCst);
    let updated = save_config_projection(config, Some(run_id), &service, false).unwrap();
    service.driving.store(false, Ordering::SeqCst);
    assert_eq!(updated.snapshot["approved"], true);
    assert_eq!(updated.snapshot["phase"], "running");
}

#[test]
fn save_config_keeps_the_setting_when_auto_approve_cannot_start_the_run() {
    let (_temp, repository, service, config, run_id) = pending_graph_run(false);
    // The binding disappears after the Run was created, so approval cannot
    // snapshot the source. The save must still persist and return the true
    // (still waiting) state instead of failing after the write.
    fs::remove_dir_all(&repository).unwrap();
    let mut enabled = config;
    enabled.auto_approve = true;
    let updated = save_config_projection(enabled, Some(run_id), &service, false).unwrap();
    assert!(
        updated.config.auto_approve,
        "the setting is persisted even when approval fails"
    );
    assert_eq!(updated.snapshot["approved"], false);
    assert_eq!(updated.snapshot["phase"], "awaiting_approval");
}

#[test]
fn save_config_while_planning_does_not_require_a_committed_binding() {
    let temp = tempfile::TempDir::new().unwrap();
    let repository = temp.path().join("repo");
    fs::create_dir_all(&repository).unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(&temp.path().join("runtime")).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let run_id = {
        let mut runtime = service.runtime.lock().unwrap();
        // A Planner turn publishes its identity before the Run commits config.
        runtime.state.run_id = "planning-run".into();
        runtime.state.lifecycle = RunState::fixture("planning", false);
        runtime.state.run_id.clone()
    };
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": repository, "model": "test/model", "thinkingLevel": "medium",
        "maxParallel": 1, "autoApprove": true
    }))
    .unwrap();
    let updated = save_config_projection(config, Some(run_id), &service, false).unwrap();
    assert!(updated.config.auto_approve);
    assert_eq!(updated.snapshot["phase"], "planning");
    assert_eq!(updated.snapshot["planType"], "graph");
    assert_eq!(updated.snapshot["approved"], false);
}

#[test]
fn independent_role_settings_persist_and_invalid_levels_do_not_replace_saved_config() {
    let temp = tempfile::tempdir().unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(temp.path()).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": temp.path(), "model": "legacy/default", "thinkingLevel": "medium", "maxParallel": 2,
        "roleModels": {
            "planner": {"model": "example/large", "thinkingLevel": "high"},
            "nodeAgent": {"model": "example/coder", "thinkingLevel": "low"}
        }
    })).unwrap();
    save_config(config.clone(), &service).unwrap();
    let reloaded = bootstrap(&service, false).unwrap();
    assert_eq!(reloaded.config.role_models, config.role_models);
    let saved = service.runtime.lock().unwrap().store.settings_payload().unwrap();
    let from_disk: Config = serde_json::from_str(&saved).unwrap();
    assert_eq!(from_disk.role_models, config.role_models);
    let mut invalid = config.clone();
    invalid
        .role_models
        .get_mut("planner")
        .unwrap()
        .thinking_level = Some("invalid".into());
    assert!(save_config(invalid, &service)
        .err()
        .unwrap().message
        .contains("planner thinking level"));
    assert_eq!(service.runtime.lock().unwrap().store.settings_payload().unwrap(), saved);

    let mut runtime = service.runtime.lock().unwrap();
    runtime
        .create(
            Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "task".into(),
                    task: "test".into(),
                }],
                ..Graph::default()
            },
            config.clone(),
        )
        .unwrap();
    let replayed = runtime.store.load(&runtime.state.run_id).unwrap();
    assert_eq!(replayed.mode.compile_view().config.clone().unwrap().role_models, config.role_models);
}

#[test]
fn explicit_node_model_is_checked_even_in_serial_preflight() {
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": "/tmp/fake", "model": "example/default", "maxParallel": 1,
        "roleModels": {"nodeAgent": {"model": "missing-provider", "thinkingLevel": "off"}}
    }))
    .unwrap();
    let error = direct::validate_models(&crate::model::ExecutionConfig::from(&config), || None).unwrap_err();
    assert!(error.contains("provider/model"));
}

#[cfg(feature = "fixture")]
#[test]
fn graph_planning_and_node_execution_receive_their_independent_cli_settings() {
    let temp = tempfile::tempdir().unwrap();
    let repository = temp.path().join("repository");
    fs::create_dir(&repository).unwrap();
    fs::write(repository.join("input.txt"), "initial").unwrap();
    let script = temp.path().join("roles.sh");
    fs::write(&script, r#"
cat > /dev/null
model=''
thinking=''
while [ "$#" -gt 0 ]; do
    case "$1" in
        --model) model="$2" ;;
        --thinking) thinking="$2" ;;
    esac
    shift
done
case "$PI_N_MODE" in
    planner)
        test "$model:$thinking" = 'example/large:high' || exit 22
        printf '%s' '{"nodes":[{"id":"worker","task":"test"}],"edges":[]}' > "$PI_N_GRAPH_PATH"
        text=planned
        ;;
    node)
        test "$model:$thinking" = 'example/coder:low' || exit 23
        text=completed
        ;;
    *) exit 24 ;;
esac
printf '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"%s"}]}}\n' "$text"
"#).unwrap();
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": repository, "model": "legacy/default", "thinkingLevel": "medium", "maxParallel": 1,
        "autoApprove": false, "postTaskReview": false,
        "engine": "pi", "piCommand": "/bin/sh", "piArgs": [script],
        "roleModels": {
            "planner": {"model": "example/large", "thinkingLevel": "high"},
            "nodeAgent": {"model": "example/coder", "thinkingLevel": "low"}
        }
    })).unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(&temp.path().join("data")).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let snapshot = fixture_graph("test".into(), config).run(&service).unwrap();
    assert_eq!(snapshot.plan_type(), Some("graph"));
    assert_eq!(snapshot.phase, "awaiting_approval");
    service.runtime.lock().unwrap().approve().unwrap();
    drive(service.clone());
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    while service.driving.load(Ordering::SeqCst) {
        assert!(
            std::time::Instant::now() < deadline,
            "Driver did not settle"
        );
        thread::sleep(std::time::Duration::from_millis(20));
    }
    let runtime = service.runtime.lock().unwrap();
    assert_eq!(runtime.state.phase, "completed");
    assert_eq!(runtime.state.executions.len(), 1);
    assert_eq!(runtime.state.executions[0].status, "completed");
}
