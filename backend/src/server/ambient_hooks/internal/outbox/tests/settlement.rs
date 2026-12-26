use super::*;

#[test]
fn ambient_outbox_watcher_retries_unreadable_startup_history_without_new_input() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open_lazy(&root).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: root.join("unused"),
    });
    let (store, db, _inbox) = setup(&root);
    let mut state = Snapshot {
        run_id: "run".into(),
        ..Default::default()
    };
    dispatch("run", vec!["a".into()], || {
        store.append(&mut state, created(vec![])).unwrap()
    });
    let source = Connection::open(root.join("events.sqlite")).unwrap();
    // An invalid u64 timestamp makes replay fail while the outbox stays readable.
    source
        .execute("UPDATE events SET timestamp=-1", [])
        .unwrap();
    assert!(store.load("run").is_err());
    let stop = Arc::new(AtomicBool::new(false));
    watch(&service, &root, 1234, stop.clone()).unwrap();
    assert_eq!(store.unsealed(TURN).unwrap(), [("run".into(), 1)]);
    source.execute("UPDATE events SET timestamp=1", []).unwrap();

    let deadline = Instant::now() + Duration::from_secs(6);
    while pending(&db).is_empty() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
    }
    stop.store(true, Ordering::Release);
    changes::pending(&root);
    assert_eq!(pending(&db), [("turn:run:1".into(), "b".into())]);
}

#[test]
fn ambient_outbox_startup_retry_skips_deleted_and_superseded_turns() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (store, db, _inbox) = setup(root);
    let start = |run: &str| {
        let mut state = Snapshot {
            run_id: run.into(),
            ..Default::default()
        };
        store.append(&mut state, created(vec![])).unwrap();
        state
    };
    let mut state = start("run");
    start("deleted");
    let source = Connection::open(root.join("events.sqlite")).unwrap();
    source
        .execute("UPDATE events SET timestamp=-1", [])
        .unwrap();
    start("healthy");
    let mut recovery = recover(&store, root).unwrap();
    assert_eq!(recovery.pending.len(), 2);
    forward(&store, &db, 32).unwrap();
    assert_eq!(pending(&db).len(), 2);

    source.execute("UPDATE events SET timestamp=1", []).unwrap();
    store.delete_run("deleted").unwrap();
    store.append(&mut state, EventKind::Settled).unwrap();
    recovery.retry_at = Instant::now();
    recovery.retry_due(&store, root);
    assert!(recovery.pending.is_empty());
    assert_eq!(store.unsealed(TURN).unwrap(), [("run".into(), 4)]);
    assert!(store.deliveries(TURN, 32).unwrap().is_empty());
    seal(&store, root, &state, false).unwrap();
    forward(&store, &db, 32).unwrap();
    assert_eq!(pending(&db).len(), 4);
}

fn fail_seal(db: &Connection) {
    db.execute_batch(
        "CREATE TRIGGER reject_seal BEFORE UPDATE OF seal ON event_outbox
        WHEN OLD.sequence=1 BEGIN SELECT RAISE(ABORT,'seal unavailable'); END;",
    )
    .unwrap();
}

#[test]
fn ambient_outbox_failed_seal_survives_next_turn_and_restart_in_order() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let path = root.join("events.sqlite");
    let (store, db, inbox) = setup(root);
    let source = Connection::open(&path).unwrap();
    let mut state = Snapshot {
        run_id: "run".into(),
        ..Default::default()
    };
    fail_seal(&source);
    dispatch("run", vec!["a".into()], || {
        store.append(&mut state, created(vec![])).unwrap()
    });
    assert!(seal(&store, root, &state, true)
        .unwrap_err()
        .contains("seal unavailable"));
    assert!(inbox.take(std::time::Duration::ZERO).drain);
    // A later terminal event must not coalesce an already finalized turn.
    dispatch("run", vec!["b".into()], || {
        store
            .append(
                &mut state,
                EventKind::PlannerTurnAborted {
                    planning: Default::default(),
                },
            )
            .unwrap()
    });
    seal(&store, root, &state, false).unwrap();
    completed(&store, root, "unrelated");
    drop(store);
    let reopened = Store::open_outbox(&path).unwrap();
    recover(&reopened, root).unwrap();
    assert!(forward(&reopened, &db, 32)
        .unwrap_err()
        .contains("seal unavailable"));
    assert!(reopened.next_outbox_retry().unwrap().is_some());
    assert_eq!(pending(&db).len(), 2);
    assert!(pending(&db)
        .iter()
        .all(|(id, _)| id.starts_with("turn:unrelated:")));
    source
        .execute_batch("DROP TRIGGER reject_seal; UPDATE outbox_faults SET next_retry_at=0")
        .unwrap();
    assert!(forward(&reopened, &db, 1).unwrap());
    assert_eq!(reopened.unsealed(CAUSE).unwrap(), [("run".into(), 2)]);
    assert!(!forward(&reopened, &db, 32).unwrap());
    let turns: Vec<(String, String, String)> = db
        .prepare(
            "SELECT event,hook,json_extract(body,'$.payload.status') FROM internal_pending
         WHERE event LIKE 'turn:run:%' ORDER BY rowid",
        )
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(
        turns,
        [
            ("turn:run:1".into(), "b".into(), "stopped".into()),
            ("turn:run:2".into(), "a".into(), "failed".into()),
        ]
    );
    assert!(reopened.next_outbox_retry().unwrap().is_none());
    assert_eq!(
        source
            .query_row("SELECT COUNT(*) FROM outbox_pending_seals", [], |r| r
                .get::<_, usize>(0))
            .unwrap(),
        0
    );
}

#[test]
fn ambient_outbox_failed_seal_freezes_the_original_log_boundary() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let (store, db, _inbox) = setup(&root);
    let run = Uuid::new_v4().to_string();
    let encoded = json!({"repository":"project", "definition":{
        "name":"inspect", "wakeEvent":EVENT, "source":{"type":"internal"}, "triggerScript":"scripts/log.cjs"
    }}).to_string();
    changes::subscription(&root, "inspect", Some(("project", &encoded, true)));
    let dir = root.join("planner-sessions").join(&run);
    fs::create_dir_all(&dir).unwrap();
    let file = dir.join(format!("pi_{run}.jsonl"));
    fs::write(&file, "first\n").unwrap();
    let source = Connection::open(root.join("events.sqlite")).unwrap();
    fail_seal(&source);
    let mut state = Snapshot {
        run_id: run,
        ..Default::default()
    };
    store.append(&mut state, created(vec![])).unwrap();
    assert!(seal(&store, &root, &state, false).is_err());
    fs::write(&file, "first\nnext\n").unwrap();
    source.execute_batch("DROP TRIGGER reject_seal").unwrap();
    // Recovery may have read this provisional row just before the live seal froze.
    store.resolve_outbox(&state.run_id, TURN, 1, None).unwrap();
    assert!(!store
        .resolve_outbox(&state.run_id, TURN, 1, Some("{}"))
        .unwrap());
    let reopened = Store::open_outbox(&root.join("events.sqlite")).unwrap();
    recover(&reopened, &root).unwrap();
    forward(&reopened, &db, 32).unwrap();
    let path: String = db
        .query_row(
            "SELECT path FROM internal_pending WHERE hook='inspect'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        Origin::from_queue(&path).unwrap().source_log,
        Some((crate::native::host_path(&file), 6))
    );
}

#[test]
fn ambient_outbox_failed_seal_retries_without_another_turn_and_deletion_cancels_it() {
    for delete in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let (store, db, _inbox) = setup(root);
        let source = Connection::open(root.join("events.sqlite")).unwrap();
        fail_seal(&source);
        let mut state = Snapshot {
            run_id: "run".into(),
            ..Default::default()
        };
        store.append(&mut state, created(vec![])).unwrap();
        assert!(seal(&store, root, &state, false).is_err());
        if delete {
            store.delete_run("run").unwrap();
        }
        source.execute_batch("DROP TRIGGER reject_seal").unwrap();
        assert!(!forward(&store, &db, 32).unwrap());
        assert_eq!(pending(&db).len(), if delete { 0 } else { 2 });
        assert_eq!(
            source
                .query_row("SELECT COUNT(*) FROM outbox_pending_seals", [], |r| r
                    .get::<_, usize>(0))
                .unwrap(),
            0
        );
    }
}

#[test]
fn ambient_outbox_quarantines_binary_keys_without_touching_the_text_run() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (store, db, _inbox) = setup(root);
    let source = Connection::open(root.join("events.sqlite")).unwrap();
    completed(&store, root, "bad");
    dispatch("healthy", vec!["a".into()], || {
        completed(&store, root, "healthy")
    });
    // A BLOB can have invalid UTF-8 or even the same bytes and sequence as
    // a real TEXT key. Neither may occupy a delivery slot indefinitely.
    source
        .execute_batch(
            "UPDATE event_outbox SET run_id=X'80' WHERE run_id='bad';
             INSERT INTO event_outbox(run_id,topic,sequence,payload,seal)
                 SELECT CAST(run_id AS BLOB),topic,sequence,payload,seal
                 FROM event_outbox WHERE run_id='healthy';",
        )
        .unwrap();
    assert!(forward(&store, &db, 1).unwrap());
    assert!(!forward(&store, &db, 32).unwrap());
    assert!(store.deliveries(TURN, 32).unwrap().is_empty());
    assert_eq!(pending(&db), [("turn:healthy:2".into(), "b".into())]);
    let quarantined: usize = source
        .query_row(
            "SELECT COUNT(*) FROM outbox_faults WHERE typeof(run_id)='blob' AND next_retry_at IS NULL",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(quarantined, 2);
    let causes: usize = source
        .query_row(
            "SELECT COUNT(*) FROM event_outbox WHERE topic=?1",
            [CAUSE],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(causes, 0);
}

#[test]
fn ambient_outbox_invalid_utf8_is_quarantined_per_row_not_per_query() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (store, db, _inbox) = setup(root);
    let source = Connection::open(root.join("events.sqlite")).unwrap();
    for id in ["payload", "seal", "identity"] {
        completed(&store, root, id);
    }
    dispatch("cause", vec!["a".into()], || {
        completed(&store, root, "cause")
    });
    completed(&store, root, "healthy");
    source.execute_batch("
        UPDATE event_outbox SET payload=CAST(X'80' AS TEXT) WHERE run_id='payload' OR topic='ambient.input';
        UPDATE event_outbox SET seal=CAST(X'80' AS TEXT) WHERE run_id='seal';
        UPDATE event_outbox SET run_id=CAST(X'80' AS TEXT) WHERE run_id='identity';
    ").unwrap();
    assert!(!forward(&store, &db, 32).unwrap());
    assert!(store.deliveries(TURN, 32).unwrap().is_empty());
    assert_eq!(pending(&db).len(), 2);
    assert!(pending(&db)
        .iter()
        .all(|(id, _)| id.starts_with("turn:healthy:")));
    let count = || {
        source
            .query_row(
                "SELECT COUNT(*) FROM outbox_faults WHERE next_retry_at IS NULL",
                [],
                |r| r.get::<_, usize>(0),
            )
            .unwrap()
    };
    assert_eq!(count(), 4);
    store.clear().unwrap();
    assert_eq!(count(), 0);
}

#[test]
fn ambient_outbox_startup_retry_excludes_the_next_planner_turn() {
    for legacy in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let (store, db, _inbox) = setup(&root);
        let run = Uuid::new_v4().to_string();
        let encoded = json!({
            "repository": "project",
            "definition": {
                "name": "inspect",
                "wakeEvent": EVENT,
                "source": {"type": "internal"},
                "triggerScript": "scripts/log.cjs"
            }
        })
        .to_string();
        changes::subscription(&root, "inspect", Some(("project", &encoded, true)));
        let dir = root.join("planner-sessions").join(&run);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join(format!("pi_{run}.jsonl"));
        fs::write(&file, "first\n").unwrap();
        let source = Connection::open(root.join("events.sqlite")).unwrap();

        let mut state = Snapshot {
            run_id: run,
            ..Default::default()
        };
        store.append(&mut state, created(vec![])).unwrap();

        if legacy {
            source
                .execute(
                    "UPDATE event_outbox SET payload=json_remove(payload,'$.recovery_log')
                     WHERE topic=?1",
                    [TURN],
                )
                .unwrap();
        }
        source
            .execute("UPDATE events SET timestamp=-1", [])
            .unwrap();
        let mut recovery = recover(&store, &root).unwrap();
        assert_eq!(recovery.pending.len(), 1);
        source.execute("UPDATE events SET timestamp=1", []).unwrap();
        store
            .append(
                &mut state,
                EventKind::PlannerWorkspaceSelected {
                    planning: crate::model::PlanningSummary {
                        status: Some("running".into()),
                        ..Default::default()
                    },
                },
            )
            .unwrap();
        fs::write(&file, "first\nnext\n").unwrap();
        recovery.retry_at = Instant::now();
        recovery.retry_due(&store, &root);
        forward(&store, &db, 32).unwrap();
        let path: String = db
            .query_row(
                "SELECT path FROM internal_pending WHERE hook='inspect'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            Origin::from_queue(&path).unwrap().source_log,
            (!legacy).then(|| (crate::native::host_path(&file), 6))
        );
    }
}

#[test]
fn ambient_outbox_startup_retry_freezes_direct_state_before_accepting_followups() {
    for active_at_startup in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let project = tempfile::tempdir().unwrap();
        let repo = project.path().to_str().unwrap();
        let mut runtime = Runtime::open(&root).unwrap();
        runtime.store.producer = Some(Box::new(Turns(root.clone())));
        let file = root.join("events.sqlite");
        let store = Store::open_outbox(&file).unwrap();
        let db = initialize_database(&root).unwrap();
        let _inbox = changes::Inbox::register(&root);
        let encoded = json!({"repository":repo, "definition":{
            "name":"inspect", "wakeEvent":EVENT, "source":{"type":"internal"}, "triggerScript":"scripts/log.cjs"
        }}).to_string();
        changes::subscription(&root, "inspect", Some((repo, &encoded, true)));
        let graph = Graph {
            nodes: vec![Node {
                isolated_workspace: None,
                id: "task".into(),
                task: "test".into(),
            }],
            edges: vec![],
        };
        let config =
            serde_json::from_value(json!({"repository":repo,"model":"test/model"})).unwrap();
        runtime.create(graph, config).unwrap();
        let run = runtime.state.run_id.clone();
        runtime.set_route("serial").unwrap();
        runtime.approve().unwrap();
        let first = runtime.jobs().unwrap().remove(0);
        let dir = root.join("sessions").join(&first.execution.id);
        fs::create_dir_all(&dir).unwrap();
        let log = dir.join(format!("pi_{}.jsonl", first.execution.session_id));
        fs::write(&log, "first\n").unwrap();
        runtime
            .finish(&first.execution, Ok((String::new(), "first".into())))
            .unwrap();
        runtime.jobs().unwrap();
        let (seq, _) = store.provisional(&run, TURN).unwrap().unwrap();
        assert_eq!(terminal(&runtime.state, false), Some((seq, "completed")));

        let follow_up = |rt: &mut Runtime| {
            rt.intervene("task", "next turn").unwrap();
            let next = rt.jobs().unwrap().remove(0);
            assert_eq!(first.execution.session_id, next.execution.session_id);
            assert_eq!(store.provisional(&run, TURN).unwrap().unwrap().0, seq);
            fs::write(&log, "first\nnext\n").unwrap();
            next
        };
        let next = active_at_startup.then(|| follow_up(&mut runtime));
        let source = Connection::open(file).unwrap();
        source
            .execute("UPDATE events SET timestamp=-1 WHERE sequence=?1", [seq])
            .unwrap();
        let mut recovery = recover(&store, &root).unwrap();
        assert_eq!(recovery.pending, [(run.clone(), seq)]);
        source
            .execute("UPDATE events SET timestamp=1 WHERE sequence=?1", [seq])
            .unwrap();
        let next = next.unwrap_or_else(|| follow_up(&mut runtime));
        assert!(runtime.active());
        recovery.retry_at = Instant::now();
        recovery.retry_due(&store, &root);
        forward(&store, &db, 32).unwrap();
        assert!(recovery.pending.is_empty());
        if active_at_startup {
            // A newer execution already existed at the crash. Replaying only
            // through the candidate would falsely settle a busy Run.
            assert!(pending(&db).is_empty());
        } else {
            assert_eq!(
                pending(&db),
                [(format!("turn:{run}:{seq}"), "inspect".into())]
            );
            let path: String = db
                .query_row("SELECT path FROM internal_pending", [], |r| r.get(0))
                .unwrap();
            assert_eq!(
                Origin::from_queue(&path).unwrap().source_log,
                Some((crate::native::host_path(&log), 6))
            );
        }

        runtime
            .finish(&next.execution, Ok((String::new(), "second".into())))
            .unwrap();
        runtime.jobs().unwrap();
        let (next_seq, _) = store.provisional(&run, TURN).unwrap().unwrap();
        assert!(next_seq > seq);
        seal(&store, &root, &runtime.state, false).unwrap();
        forward(&store, &db, 32).unwrap();
        assert!(pending(&db).contains(&(format!("turn:{run}:{next_seq}"), "inspect".into())));
    }
}

#[cfg(feature = "fixture")]
#[test]
fn ambient_outbox_compile_settles_once_after_review_live_or_recovered() {
    for restart in [false, true] {
        for (enabled, verified) in [(true, true), (true, false), (false, false)] {
            check_compile_turn(restart, enabled, verified);
        }
    }
}

#[cfg(feature = "fixture")]
fn check_compile_turn(restart: bool, enabled: bool, verified: bool) {
    use crate::server::planner_review_tests::{setup as graph, wait_for_driver_exit};

    let (_temp, repo, service) = graph(enabled, true);
    let root = service.runtime.lock().unwrap().root.clone();
    let run = service.runtime.lock().unwrap().state.run_id.clone();
    let db = initialize_database(&root).unwrap();
    let _inbox = changes::Inbox::register(&root);
    let manifest = json!({"on":"pi:conversation.turn.ended","prompt":"inspect","target":run});
    let active = ActiveHook {
        repository: repo.to_str().unwrap().into(),
        definition: compact::parse(&serde_json::to_vec(&manifest).unwrap(), None).unwrap(),
    };
    let encoded = serde_json::to_string(&active).unwrap();
    db.execute("INSERT INTO file_hooks VALUES('review',?1)", [&encoded])
        .unwrap();
    changes::subscription(
        &root,
        "review",
        Some((repo.to_str().unwrap(), &encoded, false)),
    );
    {
        let mut rt = service.runtime.lock().unwrap();
        rt.store.producer = Some(Box::new(Turns(root.clone())));
        let job = rt.jobs().unwrap().remove(0);
        fs::write(repo.join("first.txt"), "published").unwrap();
        fs::write(repo.join("second.txt"), "continued").unwrap();
        if !verified {
            fs::write(repo.join("omit-evidence"), "").unwrap();
        }
        rt.finish(&job.execution, Ok((String::new(), "done".into())))
            .unwrap();
        assert!(rt.jobs().unwrap().is_empty());
        assert_eq!(rt.state.phase, "completed");
        assert_eq!(rt.pending_review().is_some(), enabled);
        assert!(rt.store.provisional(&run, TURN).unwrap().is_some());
        assert!(rt.store.deliveries(TURN, 1).unwrap().is_empty());
    }
    // Interrupt after delivery but before the driver can request a review.
    let service = if restart {
        drop(service);
        let mut rt = Runtime::open(&root).unwrap();
        rt.store.producer = Some(Box::new(Turns(root.clone())));
        Arc::new(Service {
            runtime: Mutex::new(rt),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), Condvar::new()),
            planning: AtomicBool::new(false),
            extension: root.join("unused.ts"),
        })
    } else {
        service
    };
    let view = || snapshot_metadata(&service.runtime.lock().unwrap().state).unwrap();
    let before = view();
    assert_eq!(
        before["reviewState"]["status"],
        if enabled { "pending" } else { "disabled" }
    );
    assert_eq!(before["reviewState"]["blocksCompletion"], enabled);
    let store = Store::open_outbox(&root.join("events.sqlite")).unwrap();
    if restart {
        recover(&store, &root).unwrap();
    }
    forward(&store, &db, 32).unwrap();
    if enabled {
        assert_eq!(before["turnOutcome"]["status"], "pending");
        assert!(pending(&db).is_empty(), "delivered before review");
    }
    if !restart {
        crate::server::drive(service.clone());
    } else if enabled {
        let seen = service.runtime.lock().unwrap().state.event_cursor();
        crate::server::dispatch(
            &service,
            "control",
            json!({
                "action":"resume", "runId":run, "recoverySequence":seen
            }),
        )
        .unwrap();
    }
    wait_for_driver_exit(&service);
    let after = view();
    forward(&store, &db, 32).unwrap();
    let expected = if !enabled {
        "disabled"
    } else if verified {
        "passed"
    } else {
        "unverified"
    };
    assert_eq!(after["reviewState"]["status"], expected);
    let sequence = after["turnOutcome"]["sequence"].as_i64().unwrap();
    let status = if !enabled || verified {
        "completed"
    } else {
        "failed"
    };
    assert_eq!(after["turnOutcome"]["status"], status);
    assert_eq!(
        pending(&db),
        [(format!("pi:turn:{run}:{sequence}"), "review".into())]
    );
    let delivered: String = db
        .query_row(
            "SELECT json_extract(body,'$.payload.status') FROM internal_pending",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(delivered, status);
}
