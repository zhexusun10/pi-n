use super::*;

mod delivery;
mod isolation;
mod settlement;

fn forward(store: &Store, db: &Connection, limit: usize) -> Result<bool, String> {
    super::forward(store, db, limit, |_| true)
}

fn inspect_subscription(repository: &str) -> String {
    let definition = test_definition(json!({
        "name":"inspect","on":"pi:conversation.turn.ended","handler":"scripts/log.cjs"
    }));
    json!({"repository":repository,"definition":definition}).to_string()
}

fn setup(root: &Path) -> (Store, Connection, Arc<changes::Inbox>) {
    let mut store = Store::open(&root.join("events.sqlite")).unwrap();
    store.producer = Some(Box::new(Turns(root.into())));
    let db = initialize_database(root).unwrap();
    let inbox = changes::Inbox::register(root);
    for id in ["a", "b"] {
        let encoded = json!({"repository":"project","definition":test_definition(json!({
            "name":id,"on":"pi:conversation.turn.ended","prompt":"Review"
        }))}).to_string();
        db.execute("INSERT INTO file_hooks VALUES(?1,?2)", params![id, encoded])
            .unwrap();
        changes::subscription(root, id, Some(("project", &encoded, false)));
    }
    (store, db, inbox)
}

fn created(nodes: Vec<Node>) -> EventKind {
    EventKind::Created {
        goal: "test".into(),
        graph: Graph {
            nodes,
            edges: vec![],
        },
        config: serde_json::from_value(json!({"repository":"project","model":"test/model"}))
            .unwrap(),
        planning_id: None,
        planning: None,
    }
}

fn completed(store: &Store, root: &Path, id: &str) -> Snapshot {
    let mut state = Snapshot {
        run_id: id.to_owned(),
        ..Default::default()
    };
    store.append(&mut state, created(vec![])).unwrap();
    seal(store, root, &state).unwrap();
    state
}

fn pending(db: &Connection) -> Vec<(String, String)> {
    db.prepare("SELECT event,hook FROM internal_pending ORDER BY event,hook")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

#[test]
fn direct_hook_opening_rolls_back_with_its_cause_and_only_completion_notifies() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let project = tempfile::tempdir().unwrap();
    let repo = project.path().to_str().unwrap();
    let mut runtime = Runtime::open_lazy(&root).unwrap();
    runtime.store.producer = Some(Box::new(Turns(root.clone())));
    let run = Uuid::new_v4().to_string();
    runtime.unbound_state_mut().unwrap().run_id = run.clone();
    runtime.store.select_run(Some("previous")).unwrap();
    let db = initialize_database(&root).unwrap();
    let _inbox = changes::Inbox::register(&root);
    for id in ["a", "b"] {
        let encoded = json!({"repository":repo,"definition":test_definition(json!({
            "name":id,"on":"pi:conversation.turn.ended","prompt":"Review"
        }))}).to_string();
        db.execute("INSERT INTO file_hooks VALUES(?1,?2)", params![id, encoded]).unwrap();
        changes::subscription(&root, id, Some((repo, &encoded, false)));
    }
    let source = Connection::open(root.join("events.sqlite")).unwrap();
    source.execute_batch(
        "CREATE TRIGGER reject_cause BEFORE INSERT ON event_outbox
         WHEN NEW.topic='ambient.input' BEGIN SELECT RAISE(ABORT,'reject cause'); END;",
    ).unwrap();
    dispatch(&run, vec!["a".into()], || {
        let config = serde_json::from_value::<crate::model::Config>(
            json!({"repository":repo,"model":"test/model"})
        ).unwrap();
        let result = runtime.open_direct_fixture("work".into(), config.clone(), None);
        assert!(result.unwrap_err().contains("reject cause"));
        assert_eq!(runtime.store.selected_run().unwrap().as_deref(), Some("previous"));
        assert!(runtime.state.events.is_empty());
        assert!(!runtime.store.contains_run(&run).unwrap());
        assert!(runtime.store.unsealed(CAUSE).unwrap().is_empty());
        source.execute_batch("DROP TRIGGER reject_cause").unwrap();
        runtime.open_direct_fixture("work".into(), config, None).unwrap();
    });
    assert_eq!(runtime.store.unsealed(CAUSE).unwrap(), [(run.clone(), runtime.state.event_cursor())]);
    assert!(runtime.state.mode.compile_view().config.is_none() && runtime.state.mode.compile_view().graph.nodes.is_empty());
    assert_eq!(runtime.state.repository(), Some(repo));
    assert!(runtime.store.unsealed(TURN).unwrap().is_empty());
    assert!(pending(&db).is_empty());
    let first = runtime.jobs().unwrap().remove(0);
    runtime.finish_test_turn(&first, "done");
    assert!(runtime.jobs().unwrap().is_empty());
    let (seq, _) = runtime.store.provisional(&run, TURN).unwrap().unwrap();
    seal_turn(&runtime).unwrap();
    forward(&runtime.store, &db, 32).unwrap();
    forward(&runtime.store, &db, 32).unwrap();
    assert_eq!(pending(&db), [(format!("pi:turn:{run}:{seq}"), "b".into())]);
}

#[test]
fn ambient_outbox_rolls_back_with_mixed_batch_and_recovers_before_settlement() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (mut store, db, inbox) = setup(root);
    let path = root.join("events.sqlite");
    let source = Connection::open(&path).unwrap();
    let mut state = Snapshot {
        run_id: "run".into(),
        ..Default::default()
    };
    source
        .execute_batch(
            "CREATE TRIGGER reject_turn BEFORE INSERT ON event_outbox
        WHEN NEW.topic='ambient.turn' BEGIN SELECT RAISE(ABORT,'reject turn'); END;",
        )
        .unwrap();
    let batch = || {
        vec![
            EventKind::Output {
                execution_id: "exec".into(),
                text: "text".into(),
            },
            created(vec![]),
            EventKind::ConversationRenamed {
                title: "title".into(),
            },
        ]
    };
    dispatch("run", vec!["a".into()], || {
        assert!(store
            .append_batch(&mut state, batch())
            .unwrap_err()
            .contains("reject turn"));
        assert!(state.events.is_empty());
        assert!(!store.contains_run("run").unwrap());
        assert_eq!(store.log_bytes("run", "exec").unwrap(), 0);
        assert!(store.unsealed(CAUSE).unwrap().is_empty());
        source.execute_batch("DROP TRIGGER reject_turn").unwrap();
        // The failed attempt did not consume the dispatch context.
        store.append_batch(&mut state, batch()).unwrap();
    });
    assert_eq!(store.unsealed(CAUSE).unwrap(), [("run".into(), 1)]);
    assert_eq!(store.unsealed(TURN).unwrap(), [("run".into(), 1)]);
    assert!(store.deliveries(TURN, 1).unwrap().is_empty());
    drop((source, store, inbox)); // Crash before the driver/planner notified settlement.
    let store = Store::open_outbox(&path).unwrap();
    recover(&store, root).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_pending BEFORE INSERT ON internal_pending
        BEGIN SELECT RAISE(ABORT,'receiver unavailable'); END;",
    )
    .unwrap();
    assert!(forward(&store, &db, 32)
        .unwrap_err()
        .contains("receiver unavailable"));
    assert!(pending(&db).is_empty());
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM internal_turns", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert!(store.next_outbox_retry().unwrap().is_some());
    Connection::open(&path)
        .unwrap()
        .execute("UPDATE outbox_faults SET next_retry_at=0", [])
        .unwrap();
    assert_eq!(store.deliveries(TURN, 1).unwrap().len(), 1);
    db.execute_batch("DROP TRIGGER reject_pending").unwrap();
    forward(&store, &db, 32).unwrap();
    assert_eq!(pending(&db), [("pi:turn:run:1".into(), "b".into())]);
    let path: String = db
        .query_row("SELECT path FROM internal_pending", [], |r| r.get(0))
        .unwrap();
    assert_eq!(Origin::from_queue(&path).unwrap().lineage, ["a", "b"]);
    assert!(store.unsealed(CAUSE).unwrap().is_empty());
    assert!(store.deliveries(TURN, 1).unwrap().is_empty());
}

#[test]
fn ambient_outbox_ack_retry_does_not_requeue_or_consume_the_next_input() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (store, db, _inbox) = setup(root);
    let mut state = Snapshot {
        run_id: "run".into(),
        ..Default::default()
    };
    dispatch("run", vec!["a".into()], || {
        store.append(&mut state, created(vec![])).unwrap()
    });
    seal(&store, root, &state).unwrap();
    dispatch("run", vec!["b".into()], || {
        store
            .append(
                &mut state,
                EventKind::PlannerTurnAborted {
                    planning: PlanningSummary {
                        planning_id: "stopped".into(), status: Some("failed".into()),
                        stopped_by_user: true, ..Default::default()
                    },
                },
            )
            .unwrap();
    });
    seal(&store, root, &state).unwrap();
    store.append(&mut state, EventKind::Settled).unwrap();
    seal(&store, root, &state).unwrap();
    let source = Connection::open(root.join("events.sqlite")).unwrap();
    source
        .execute_batch(
            "CREATE TRIGGER reject_ack BEFORE DELETE ON event_outbox
        BEGIN SELECT RAISE(ABORT,'ack failed'); END;",
        )
        .unwrap();
    assert!(forward(&store, &db, 32).unwrap_err().contains("ack failed"));
    assert_eq!(pending(&db), [("pi:turn:run:1".into(), "b".into())]);
    // Even if the first delivery has already drained, its receiver cursor survives.
    db.execute("DELETE FROM internal_pending", []).unwrap();
    source
        .execute_batch("DROP TRIGGER reject_ack; UPDATE outbox_faults SET next_retry_at=0")
        .unwrap();
    assert!(forward(&store, &db, 1).unwrap());
    assert!(pending(&db).is_empty());
    assert_eq!(store.unsealed(CAUSE).unwrap(), [("run".into(), 2)]);
    assert!(!forward(&store, &db, 32).unwrap());
    assert_eq!(
        pending(&db),
        [
            ("pi:turn:run:2".into(), "a".into()),
            ("pi:turn:run:3".into(), "a".into()),
            ("pi:turn:run:3".into(), "b".into()),
        ]
    );
    let status: String = db.query_row("SELECT json_extract(body,'$.payload.status') FROM internal_pending WHERE event='pi:turn:run:2'", [], |r| r.get(0)).unwrap();
    assert_eq!(status, "stopped");
}

#[test]
fn ambient_outbox_service_waits_for_teardown_and_freezes_the_log_before_retry() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let db = initialize_database(&root).unwrap();
    let inbox = changes::Inbox::register(&root);
    let run = Uuid::new_v4().to_string();
    let mut runtime = Runtime::open_lazy(&root).unwrap();
    runtime.unbound_state_mut().unwrap().run_id = run.clone();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(true),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: root.join("unused"),
    });
    register_primary(&service).unwrap();
    let encoded = inspect_subscription("project");
    for id in ["inspect", "removed"] {
        changes::subscription(&root, id, Some(("project", &encoded, true)));
    }
    let log = root
        .join("planner-sessions")
        .join(&run)
        .join(format!("pi_{run}.jsonl"));
    fs::create_dir_all(log.parent().unwrap()).unwrap();
    fs::write(&log, "turn\n").unwrap();
    // Neither committing nor sealing should need the receiver's write lock.
    db.execute_batch("BEGIN IMMEDIATE").unwrap();
    service
        .runtime
        .lock()
        .unwrap()
        .emit(created(vec![]))
        .unwrap();
    let settle = || RunLifecycle::Settle.finalize(&service, service.runtime.lock().unwrap(), &run);
    settle();
    let store = Store::open_outbox(&root.join("events.sqlite")).unwrap();
    assert!(store.deliveries(TURN, 1).unwrap().is_empty());
    service.driving.store(false, Ordering::Release);
    settle();
    assert!(inbox.take(std::time::Duration::ZERO).drain);
    fs::write(&log, "turn\nnext\n").unwrap();
    settle();
    db.execute_batch("ROLLBACK").unwrap();
    super::forward(&store, &db, 32, |id| id != "removed").unwrap();
    assert_eq!(pending(&db), [(format!("pi:turn:{run}:1"), "inspect".into())]);
    let path: String = db
        .query_row("SELECT path FROM internal_pending", [], |r| r.get(0))
        .unwrap();
    assert_eq!(
        Origin::from_queue(&path).unwrap().source_log,
        Some((crate::native::host_path(&log), 5))
    );
}

#[test]
fn ambient_outbox_approval_is_not_a_turn_and_deleted_runs_never_replay() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (store, db, _inbox) = setup(root);
    let mut state = Snapshot {
        run_id: "run".into(),
        ..Default::default()
    };
    dispatch("run", vec!["a".into()], || {
        store
            .append(
                &mut state,
                created(vec![Node {
                    isolated_workspace: None,
                    id: "task".into(),
                    task: "work".into(),
                }]),
            )
            .unwrap();
    });
    recover(&store, root).unwrap();
    assert!(store.deliveries(TURN, 1).unwrap().is_empty());
    assert_eq!(store.unsealed(CAUSE).unwrap().len(), 1);
    store.append(&mut state, EventKind::Settled).unwrap();
    seal(&store, root, &state).unwrap();
    assert_eq!(store.deliveries(TURN, 1).unwrap().len(), 1);
    store.delete_run("run").unwrap();
    forward(&store, &db, 32).unwrap();
    assert!(pending(&db).is_empty());
    assert!(store.unsealed(CAUSE).unwrap().is_empty());
}
