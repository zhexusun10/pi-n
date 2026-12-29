use super::*;

#[test]
fn deleting_and_clearing_runs_invalidates_cached_services() {
    let temp = tempfile::TempDir::new().unwrap();
    let runtime = Runtime::open_lazy(temp.path()).unwrap();
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": temp.path(), "model":"test", "maxParallel":1
    }))
    .unwrap();
    for id in ["first", "second", "third"] {
        let mut state = Snapshot {
            run_id: id.into(),
            ..Default::default()
        };
        runtime
            .store
            .append(
                &mut state,
                EventKind::Created {
                    goal: String::new(),
                    graph: Graph::default(),
                    config: config.clone(),
                    planning_id: None,
                    planning: None,
                },
            )
            .unwrap();
    }
    let primary = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused"),
    });
    let first = service_for_run(&primary, "first", false).unwrap();
    let same = service_for_run(&primary, "first", false).unwrap();
    assert!(Arc::ptr_eq(&first, &same));
    service_for_run(&primary, "second", false).unwrap();
    service_for_run(&primary, "third", false).unwrap();
    assert_eq!(hot_count(&primary), 2);
    delete_run("first".into(), &first).unwrap();
    // External references deliberately keep the stale service alive. Lookup
    // still must consult the DB instead of resurrecting the deleted Run.
    assert!(service_for_run(&primary, "first", false).is_err());
    clear_history(&primary).unwrap();
    assert!(service_for_run(&primary, "second", false).is_err());
    assert_eq!(hot_count(&primary), 0);
}

#[cfg(not(feature = "fixture"))]
#[test]
fn a_pending_direct_launch_pins_its_service_only_while_the_exact_pi_survives() {
    use std::time::Duration;
    let (temp, _, primary, ids) = workspace_deletion_fixture();
    let run = &ids[0];
    let exit = temp.path().join("exit");
    let target = service_for_run(&primary, run, false).unwrap();
    let first = crate::engine::home::FirstTurnBinding::test_pending(run, &exit);
    target.runtime.lock().unwrap().adopt_direct(first);
    let weak = Arc::downgrade(&target);
    drop(target);
    // Remove all ordinary strong owners. Maintenance cannot evict a quiet
    // launch even when the hot cache no longer remembers this Service.
    let root = primary.runtime.lock().unwrap().root.clone();
    invalidate_service_cache(&root, None);
    reap_exited_launches(&primary);
    let alive = weak.upgrade().expect("launch pin lost");
    let busy = alive.runtime.lock().unwrap();
    fs::write(exit, "").unwrap();
    reap_exited_launches(&primary); // busy owners never block the sweep
    drop(busy);
    drop(alive);
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while weak.strong_count() != 0 {
        assert!(std::time::Instant::now() < deadline, "dead launch leaked its Run pin");
        reap_exited_launches(&primary);
        thread::sleep(Duration::from_millis(10));
    }
    let reopened = service_for_run(&primary, run, false).unwrap();
    assert_eq!(&reopened.runtime.lock().unwrap().state.run_id, run);
}

#[cfg(not(feature = "fixture"))]
#[test]
fn rejected_run_deletion_preserves_its_parked_services() {
    struct Cleanup(String);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            crate::engine::stop_lingering_for_run(&self.0);
        }
    }

    let (_temp, _source, primary, ids) = workspace_deletion_fixture();
    let target = service_for_run(&primary, &ids[0], false).unwrap();
    let _cleanup = Cleanup(ids[0].clone());
    let tree = crate::engine::park_test_shell(&ids[0], &Uuid::new_v4().to_string());
    let set_phase = |phase: &str| {
        let mut runtime = target.runtime.lock().unwrap();
        let mut next = runtime.state.clone();
        next.phase = phase.into();
        runtime.replace_state(next).unwrap();
    };
    set_phase("planning");
    assert!(delete_run(ids[0].clone(), &target).is_err());
    assert!(
        tree.has_live_members(),
        "a rejected deletion must preserve the Run's services"
    );
    assert!(target
        .runtime
        .lock()
        .unwrap()
        .store
        .contains_run(&ids[0])
        .unwrap());

    set_phase("draft");
    delete_run(ids[0].clone(), &target).unwrap();
    assert!(
        !tree.has_live_members(),
        "committed deletion must stop services"
    );
    let root = primary.runtime.lock().unwrap().root.clone();
    invalidate_service_cache(&root, None);
}

fn workspace_deletion_fixture() -> (tempfile::TempDir, PathBuf, Arc<Service>, Vec<String>) {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("project unicode");
    let other = temp.path().join("project unicode-other");
    fs::create_dir_all(source.join("child")).unwrap();
    fs::create_dir(&other).unwrap();
    fs::write(source.join("user.txt"), "published source").unwrap();
    let runtime = Runtime::open_lazy(&temp.path().join("data")).unwrap();
    let mut ids = Vec::new();
    for repository in [&source, &source, &other] {
        let id = Uuid::new_v4().to_string();
        let mut state = Snapshot {
            run_id: id.clone(),
            ..Default::default()
        };
        let config = serde_json::from_value(serde_json::json!({
            "repository": repository, "model": "test", "maxParallel": 1
        }))
        .unwrap();
        runtime
            .store
            .append(
                &mut state,
                EventKind::Created {
                    goal: String::new(),
                    graph: Graph::default(),
                    config,
                    planning_id: None,
                    planning: None,
                },
            )
            .unwrap();
        runtime
            .store
            .append(
                &mut state,
                EventKind::Output {
                    execution_id: format!("{id}-output"),
                    text: "retained transcript".into(),
                },
            )
            .unwrap();
        let target = crate::cleanup::Target::data("sessions", &id);
        runtime
            .store
            .remember_cleanup_targets(&id, &BTreeSet::from([target]))
            .unwrap();
        let session = runtime.root.join("sessions").join(&id);
        fs::create_dir_all(&session).unwrap();
        fs::write(session.join("history.jsonl"), "owned conversation").unwrap();
        ids.push(id);
    }
    let primary = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused"),
    });
    (temp, source, primary, ids)
}

#[cfg(not(feature = "fixture"))]
#[test]
fn a_stalled_saved_command_cannot_hold_runtime_or_authorize_a_stale_writer() {
    use std::time::Duration;
    for action in ["catalog", "execute", "intervene"] {
        let (_temp, repo, primary, ids) = workspace_deletion_fixture();
        let direct = action == "intervene";
        let id = Uuid::new_v4().to_string();
        let run = if direct { &id } else { &ids[0] };
        let target = service_for_run(&primary, run, direct).unwrap();
        if direct {
            let mut runtime = target.runtime.lock().unwrap();
            let config = serde_json::from_value(serde_json::json!({
                "repository":repo,"model":"test/model"
            })).unwrap();
            runtime.open_direct_fixture("test".into(), config, None).unwrap();
            let execution_id = Uuid::new_v4().to_string();
            let execution = serde_json::from_value(serde_json::json!({
                "id":execution_id, "node":"task", "sessionId":run, "status":"running",
                "revision":1, "attempt":1, "startedAt":1, "worktree":repo, "before":""
            })).unwrap();
            runtime.emit_outputs(vec![
                EventKind::Started { execution, message_sequences: None, fresh_restart: false },
                EventKind::Finished { execution_id, head: String::new(), output: String::new(),
                    output_bytes: 0, metrics: None },
                EventKind::Settled,
            ]).unwrap();
        }
        let (request, responsive) = crate::engine::idle::tests::during_cancel(run, &repo, direct, |instance| {
            let body = serde_json::json!({"operation":action, "repository":repo, "mode":"graph",
                "instance":instance,"sessionRunId":run,"commandId":Uuid::new_v4(),"text":"/test"});
            let owner = target.clone();
            let id = run.clone();
            let (tx, unlocked) = std::sync::mpsc::channel();
            let request = thread::spawn(move || {
                crate::engine::BEFORE_HOST_LOCK.with(|slot| slot.replace(Some(tx)));
                if direct {
                    control_with_request_id(action.into(), Some("task".into()), Some("new input".into()),
                        Some(id), None, None, Some(Uuid::new_v4().to_string()), &owner).map(|_| ())
                } else {
                    composer::idle_command(&primary, &body).map(|_| ())
                }
            });
            // No observer can steal the setup gate. Pi remains stalled until
            // this closure returns, including when an assertion would fail.
            if unlocked.recv_timeout(Duration::from_secs(3)).is_err() || request.is_finished() {
                return (request, false);
            }
            let Ok(mut runtime) = target.runtime.try_lock() else { return (request, false) };
            if direct {
                let mut next = runtime.state.clone();
                next.nodes.get_mut("task").unwrap().revision += 1;
                runtime.replace_state(next).unwrap();
            } else {
                target.planning.store(true, Ordering::SeqCst);
            }
            (request, true)
        });
        let result = request.join().unwrap();
        target.planning.store(false, Ordering::SeqCst);
        crate::engine::stop_lingering_for_run(run);
        assert!(responsive, "{action} did not release Runtime under the session gate: {result:?}");
        assert_eq!(result.unwrap_err().code, ErrorCode::Conflict, "{action}");
        assert!(!target.driving.load(Ordering::SeqCst));
    }
}

#[test]
fn private_checkout_space_does_not_gate_graph_creation_or_draft_isolation() {
    let (_temp, source, primary, _ids) = workspace_deletion_fixture();
    // A sparse file exceeds the former limit without allocating its contents.
    #[cfg(unix)]
    fs::File::create(source.join("large.bin"))
        .unwrap()
        .set_len(16 << 30)
        .unwrap();
    let repository = source
        .join("child")
        .join("..")
        .to_string_lossy()
        .into_owned();
    assert!(
        detect_repository(Some(repository.clone()))
            .unwrap()
            .is_some(),
        "directory inspection accepts workspaces regardless of size"
    );
    let status = repository_status(repository.clone()).unwrap();
    assert_eq!(status["valid"], true);
    assert!(status.get("sizeLimitExceeded").is_none());
    assert_eq!(status["missing"], false);
    assert!(status["error"].is_null());

    let isolated_config: Config = serde_json::from_value(serde_json::json!({
        "repository": repository, "model": "mock/model", "maxParallel": 1,
        "isolatedWorkspacesEnabled": true
    }))
    .unwrap();
    let draft_service = service_for_run(&primary, "draft-space-check", true).unwrap();
    let draft_graph = crate::model::Graph {
        nodes: vec![crate::model::Node {
            isolated_workspace: None,
            id: "a".into(),
            task: "work".into(),
        }],
        edges: vec![],
    };
    let created = save_graph(
        None,
        draft_graph.clone(),
        isolated_config.clone(),
        None,
        &draft_service,
    )
    .unwrap();
    assert_eq!(created.phase, "awaiting_approval");
    let mut shared = isolated_config.clone();
    shared.isolated_workspaces_enabled = false;
    let shared_draft = save_graph(
        None,
        draft_graph.clone(),
        shared,
        Some((created.run_id.clone(), created.events.last().unwrap().sequence)),
        &draft_service,
    )
    .unwrap();
    let edited = save_graph(
        None,
        draft_graph.clone(),
        isolated_config.clone(),
        Some((created.run_id, shared_draft.events.last().unwrap().sequence)),
        &draft_service,
    )
    .unwrap();
    assert!(edited.mode.compile_view().config.clone().unwrap().isolated_workspaces_enabled);
    assert!(edited.executions.is_empty());
    assert!(crate::workspace::shadow_repo_if_exists(&source)
        .unwrap()
        .is_none());

    // Missing bindings still report an explicit error.
    fs::remove_dir_all(&source).unwrap();
    let error = save_graph(None, draft_graph, isolated_config, None, &draft_service).unwrap_err();
    assert!(error.message.contains("项目绑定已失效"));
    let status = repository_status(repository).unwrap();
    assert_eq!(status["valid"], false);
    assert_eq!(status["missing"], true);
    assert!(status.get("sizeLimitExceeded").is_none());
    let root = primary.runtime.lock().unwrap().root.clone();
    invalidate_service_cache(&root, None);
}

#[test]
fn workspace_deletion_removes_interrupted_cold_history_without_writing_recovery_events() {
    use crate::store::ACCESS_COUNTS;
    let (temp, source, primary, ids) = workspace_deletion_fixture();
    let root = temp.path().join("data");
    let run = Uuid::new_v4().to_string();
    // A previous process committed Started but never recorded a terminal event.
    {
        let runtime = primary.runtime.lock().unwrap();
        let mut state = Snapshot { run_id: run.clone(), ..Default::default() };
        let config: Config = serde_json::from_value(serde_json::json!({
            "repository": source, "model":"test/model", "maxParallel":1
        })).unwrap();
        let execution = serde_json::from_value(serde_json::json!({
            "id":Uuid::new_v4(), "node":"task", "revision":1, "attempt":1, "sessionId":"s",
            "startedAt":1, "worktree":"", "before":"", "status":"running"
        })).unwrap();
        for event in [
            EventKind::DirectOpened {
                goal: "test".into(), config: config.into(), images: None,
                literal_slash: false, origin: crate::model::DirectOrigin::Standalone,
            },
            EventKind::Started { execution, message_sequences: None, fresh_restart: false },
        ] {
            runtime.store.append(&mut state, event).unwrap();
        }
        assert!(Runtime::is_run_active(&runtime.store.load(&run).unwrap()));
    }
    register_primary(&primary).unwrap();
    let busy = service_for_run(&primary, &ids[0], false).unwrap();
    busy.driving.store(true, Ordering::SeqCst);
    assert!(delete_workspace(source.to_string_lossy().into_owned(), &primary).is_err());
    let state = primary.runtime.lock().unwrap().store.load(&run).unwrap();
    assert_eq!(state.executions[0].status, "running", "failed removal must not recover another Run");
    busy.driving.store(false, Ordering::SeqCst);
    drop(busy);
    invalidate_service_cache(&root, Some(&ids[0]));
    assert!(live_services(&root).unwrap().is_empty());
    // A failed final transaction must not leave synthetic recovery events,
    // new cleanup ownership or tombstones behind on any conversation.
    let db = rusqlite::Connection::open(root.join("events.sqlite")).unwrap();
    db.execute_batch("CREATE TRIGGER reject_removal BEFORE DELETE ON events
        BEGIN SELECT RAISE(ABORT,'removal interrupted'); END;").unwrap();
    let err = delete_workspace(source.to_string_lossy().into_owned(), &primary).unwrap_err();
    assert!(err.message.contains("removal interrupted"), "{err:?}");
    db.execute_batch("DROP TRIGGER reject_removal").unwrap();
    {
        let runtime = primary.runtime.lock().unwrap();
        let after = runtime.store.load(&run).unwrap();
        assert_eq!(after.events.len(), state.events.len());
        assert_eq!(after.executions[0].status, "running");
        assert!(!runtime.store.run_was_deleted(&run).unwrap());
        assert!(runtime.store.pending_cleanups().unwrap().is_empty());
    }
    ACCESS_COUNTS.take();
    let removed = delete_workspace(source.to_string_lossy().into_owned(), &primary).unwrap();
    let counts = ACCESS_COUNTS.take();
    assert_eq!(counts.replays, 3);
    assert_eq!(counts.writers, 1);
    assert_eq!(removed.len(), 3);
    assert!(removed.contains(&run));
    assert!(live_services(&root).unwrap().is_empty());
    let runtime = primary.runtime.lock().unwrap();
    assert!(runtime.store.run_was_deleted(&run).unwrap());
    assert!(runtime.store.contains_run(&ids[2]).unwrap());
    assert_eq!(runtime.store.pending_cleanups().unwrap().len(), 3);
}

#[test]
fn workspace_deletion_replays_32_cold_runs_once_with_one_writer() {
    use crate::store::ACCESS_COUNTS;
    let (_temp, source, primary, _) = workspace_deletion_fixture();
    let repository = source.to_string_lossy().into_owned();
    {
        let runtime = primary.runtime.lock().unwrap();
        // The fixture already has two conversations in this project.
        for _ in 2..32 {
            let mut state = Snapshot { run_id: Uuid::new_v4().to_string(), ..Default::default() };
            let config = serde_json::from_value(serde_json::json!({
                "repository": repository, "model": "test/model"
            })).unwrap();
            runtime.store.append(&mut state, EventKind::Created {
                goal: String::new(),
                graph: Graph::default(), config, planning_id: None, planning: None,
            }).unwrap();
        }
    }
    ACCESS_COUNTS.take();
    let deleted = delete_workspace(repository, &primary).unwrap();
    let counts = ACCESS_COUNTS.take();
    assert_eq!(deleted.len(), 32);
    assert_eq!(counts.initializations, 0);
    assert_eq!(counts.writers, 1);
    assert_eq!(counts.replays, 32);
    assert_eq!(primary.runtime.lock().unwrap().store.pending_cleanups().unwrap().len(), 32);
}

#[test]
fn workspace_deletion_fences_new_bindings_only_in_the_target_project() {
    let (temp, source, primary, ids) = workspace_deletion_fixture();
    let repository = source.to_string_lossy().into_owned();
    let gate = app_context(&primary).unwrap().binding_gate(&repository).unwrap();
    let admission = gate.read().unwrap();
    assert!(delete_workspace(repository.clone(), &primary).is_err());
    drop(admission);
    let removal = gate.write().unwrap();
    let service = service_for_run(&primary, &Uuid::new_v4().to_string(), true).unwrap();
    let mut runtime = service.runtime.lock().unwrap();
    let start = |project: &std::path::Path| EventKind::Created {
        goal: String::new(),
        graph: Graph::default(),
        config: serde_json::from_value(serde_json::json!({"repository":project, "model":"test/model"})).unwrap(),
        planning_id: None, planning: None,
    };
    assert!(runtime.emit(start(&source.join("child").join(".."))).is_err());
    assert!(runtime.state.events.is_empty());
    assert_eq!(runtime.store.runs_for_repository(&repository).unwrap().len(), 2);
    runtime.emit(start(&temp.path().join("project unicode-other"))).unwrap();
    let other_id = runtime.state.run_id.clone();
    drop(runtime);
    drop(removal);
    let deleted = delete_workspace(repository, &primary).unwrap();
    assert_eq!(deleted.len(), 2);
    assert!(deleted.iter().all(|id| ids.contains(id)));
    assert!(primary.runtime.lock().unwrap().store.contains_run(&other_id).unwrap());
}

#[test]
fn workspace_deletion_reserves_cold_runs_without_opening_or_evicting_services() {
    let (temp, source, primary, ids) = workspace_deletion_fixture();
    let other = Arc::downgrade(&service_for_run(&primary, &ids[2], false).unwrap());
    let locks = reserve_runs(&primary, &ids[..1]).unwrap();
    let guard = locks[0].lock().unwrap();
    assert!(delete_workspace(source.to_string_lossy().into_owned(), &primary).is_err());
    drop(guard);
    let root = temp.path().join("data");
    assert_eq!(live_services(&root).unwrap().len(), 1);
    assert_eq!(delete_workspace(source.to_string_lossy().into_owned(), &primary).unwrap().len(), 2);
    assert!(other.upgrade().is_some());
    {
        let runtime = primary.runtime.lock().unwrap();
        runtime.store.select_run(Some(&ids[2])).unwrap();
        assert!(runtime.store.select_run(Some(&ids[0])).is_err());
        assert_eq!(runtime.store.selected_run().unwrap().as_ref(), Some(&ids[2]));
    }
    drop(primary);
    assert!(other.upgrade().is_none(), "the hot cache must not pin the data lease");
    Runtime::open_lazy(&root).unwrap();
}

#[test]
fn workspace_deletion_uses_backend_ownership_and_invalidates_every_affected_service() {
    let (_temp, source, primary, ids) = workspace_deletion_fixture();
    let first = service_for_run(&primary, &ids[0], false).unwrap();
    let second = service_for_run(&primary, &ids[1], false).unwrap();
    let unrelated = service_for_run(&primary, &ids[2], false).unwrap();
    unrelated.driving.store(true, Ordering::SeqCst);
    let result = dispatch(
        &primary,
        "delete_workspace",
        serde_json::json!({
            "repository": source.join("child").join(".."),
        }),
    )
    .unwrap();
    let mut expected = ids[..2].to_vec();
    expected.sort();
    assert_eq!(result, serde_json::json!(expected));
    for (id, stale) in ids[..2].iter().zip([first, second]) {
        assert!(service_for_run(&primary, id, false).is_err());
        assert!(stale.runtime.lock().unwrap().state.run_id.is_empty());
        assert!(primary
            .runtime
            .lock()
            .unwrap()
            .root
            .join("sessions")
            .join(id)
            .exists());
        assert_eq!(
            primary
                .runtime
                .lock()
                .unwrap()
                .store
                .log_bytes(id, &format!("{id}-output"))
                .unwrap(),
            0
        );
    }
    let runtime = primary.runtime.lock().unwrap();
    assert_eq!(runtime.store.runs().unwrap(), vec![ids[2].clone()]);
    assert!(runtime.root.join("sessions").join(&ids[2]).exists());
    assert_eq!(
        runtime
            .store
            .log_bytes(&ids[2], &format!("{}-output", ids[2]))
            .unwrap(),
        "retained transcript".len()
    );
    assert_eq!(runtime.store.pending_cleanups().unwrap().len(), 2);
    let root = runtime.root.clone();
    drop(runtime);
    retry_cleanup_tasks_with_gc(&primary, false).unwrap();
    let store = crate::store::Store::open(&root.join("events.sqlite")).unwrap();
    assert!(store.pending_cleanups().unwrap().is_empty());
    for id in &ids[..2] {
        assert!(!root.join("sessions").join(id).exists());
    }
    assert!(root.join("sessions").join(&ids[2]).exists());
    assert_eq!(
        fs::read_to_string(source.join("user.txt")).unwrap(),
        "published source"
    );
    assert_eq!(
        dispatch(
            &primary,
            "delete_workspace",
            serde_json::json!({"repository": source})
        )
        .unwrap(),
        serde_json::json!([])
    );
    unrelated.driving.store(false, Ordering::SeqCst);
    invalidate_service_cache(&root, None);
}

#[test]
fn workspace_deletion_rejects_active_runs_without_partially_removing_other_conversations() {
    let (_temp, source, primary, ids) = workspace_deletion_fixture();
    let active = service_for_run(&primary, &ids[1], false).unwrap();
    active.planning.store(true, Ordering::SeqCst);
    assert!(
        delete_workspace(source.to_string_lossy().into_owned(), &primary)
            .unwrap_err().message
            .contains("active")
    );
    {
        let runtime = primary.runtime.lock().unwrap();
        for id in &ids {
            assert!(runtime.store.contains_run(id).unwrap());
            assert!(!runtime.store.run_was_deleted(id).unwrap());
            assert!(runtime.root.join("sessions").join(id).is_dir());
        }
        assert!(runtime.store.pending_cleanups().unwrap().is_empty());
    }
    for repository in ["", "  ", "relative-project"] {
        assert!(delete_workspace(repository.into(), &primary).is_err());
    }
    active.planning.store(false, Ordering::SeqCst);
    // A registered owner can have a live writer before its driver flag is set.
    // Never apply cold interruption recovery to that projection.
    {
        let mut runtime = active.runtime.lock().unwrap();
        let execution = serde_json::from_value(serde_json::json!({
            "id":Uuid::new_v4(), "node":"merger", "mergerTarget": crate::model::MergerTarget::Publication, "revision":1, "attempt":1, "sessionId":"s",
            "startedAt":1, "worktree":"", "before":"", "status":"running"
        })).unwrap();
        runtime.emit(EventKind::MergerStarted { execution }).unwrap();
    }
    assert!(delete_workspace(source.to_string_lossy().into_owned(), &primary).is_err());
    assert_eq!(active.runtime.lock().unwrap().state.mode.compile_view().mergers[0].status, "running");
    let root = primary.runtime.lock().unwrap().root.clone();
    invalidate_service_cache(&root, None);
}

#[test]
fn startup_recovers_historical_deleted_owners_without_cleanup_tasks() {
    let (_temp, source, primary, ids) = workspace_deletion_fixture();
    let merger_id = Uuid::new_v4().to_string();
    let root = {
        let runtime = primary.runtime.lock().unwrap();
        let merger = runtime.root.join("mergers").join(&merger_id);
        fs::create_dir_all(&merger).unwrap();
        fs::write(merger.join("output.jsonl"), "orphaned merger history").unwrap();
        runtime
            .store
            .remember_cleanup_targets(
                &ids[0],
                &BTreeSet::from([crate::cleanup::Target::data("mergers", &merger_id)]),
            )
            .unwrap();
        // Reproduce an older deletion that removed SQL history, but left
        // physical ownership behind without a durable filesystem task.
        for id in &ids[..2] {
            runtime.store.delete_run(id).unwrap();
        }
        assert!(runtime.store.pending_cleanups().unwrap().is_empty());
        let owners = runtime.store.orphaned_cleanup_owners().unwrap();
        assert!(ids[..2].iter().all(|id| owners.contains(id)));
        assert!(merger.is_dir());
        runtime.root.clone()
    };
    recover_cleanup_tasks(&primary).unwrap();
    let runtime = primary.runtime.lock().unwrap();
    for id in &ids[..2] {
        assert!(runtime.store.run_was_deleted(id).unwrap());
        assert!(runtime.store.owned_cleanup_targets(id).unwrap().is_empty());
        assert!(!root.join("sessions").join(id).exists());
    }
    assert!(!root.join("mergers").join(merger_id).exists());
    assert!(runtime.store.orphaned_cleanup_owners().unwrap().is_empty());
    assert!(runtime.store.pending_cleanups().unwrap().is_empty());
    assert!(runtime.store.contains_run(&ids[2]).unwrap());
    assert!(root.join("sessions").join(&ids[2]).exists());
    assert_eq!(
        fs::read_to_string(source.join("user.txt")).unwrap(),
        "published source"
    );
}

#[test]
fn active_service_guards_defer_shadow_gc() {
    // A non-driving service whose runtime lock is held (e.g. inside approve()
    // or add_manual_node()) or whose graph phase is active must defer shadow GC.
    let (_temp, _source, primary, _ids) = workspace_deletion_fixture();
    primary.planning.store(false, Ordering::SeqCst);
    primary.driving.store(false, Ordering::SeqCst);
    {
        let mut runtime = primary.runtime.lock().unwrap();
        runtime.state.lifecycle = crate::model::RunState::fixture("completed", true);
        // While runtime lock is held, `service_is_active_graph_or_planning`
        // must conservatively treat the service as active.
        assert!(service_is_active_graph_or_planning(&primary));
    }
    assert!(!service_is_active_graph_or_planning(&primary));
    {
        let mut runtime = primary.runtime.lock().unwrap();
        runtime.state.phase = "publishing".into();
    }
    assert!(service_is_active_graph_or_planning(&primary));
    let root = primary.runtime.lock().unwrap().root.clone();
    invalidate_service_cache(&root, None);
}
