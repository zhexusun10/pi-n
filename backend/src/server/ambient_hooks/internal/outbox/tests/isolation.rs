use super::*;

#[test]
fn ambient_outbox_poison_is_quarantined_without_leaking_lineage_or_blocking_other_runs() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (store, db, _inbox) = setup(root);
    let mut damaged = dispatch("damaged", vec!["a".into()], || {
        completed(&store, root, "damaged")
    });
    let source = Connection::open(root.join("events.sqlite")).unwrap();
    source
        .execute(
            "UPDATE event_outbox SET payload='{}' WHERE topic=?1",
            [TURN],
        )
        .unwrap();
    completed(&store, root, "healthy");
    store.append(&mut damaged, EventKind::Settled).unwrap();
    seal(&store, root, &damaged).unwrap();
    assert!(forward(&store, &db, 1).unwrap());
    assert!(!forward(&store, &db, 32).unwrap());
    assert_eq!(pending(&db).len(), 4);
    assert!(store.unsealed(CAUSE).unwrap().is_empty());
    assert!(store.deliveries(TURN, 32).unwrap().is_empty());
    let count = || {
        source
            .query_row(
                "SELECT COUNT(*) FROM outbox_faults WHERE next_retry_at IS NULL",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
    };
    assert_eq!(count(), 1);
    store.delete_run("damaged").unwrap();
    assert_eq!(count(), 0);
}

#[test]
fn ambient_outbox_transient_error_only_delays_the_affected_run_in_order() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (store, db, _inbox) = setup(root);
    let mut first = completed(&store, root, "first");
    store.append(&mut first, EventKind::Settled).unwrap();
    seal(&store, root, &first).unwrap();
    completed(&store, root, "second");
    db.execute_batch(
        "CREATE TRIGGER delay_first BEFORE INSERT ON internal_turns
        WHEN NEW.run='first' BEGIN SELECT RAISE(ABORT,'offline'); END;",
    )
    .unwrap();
    assert!(forward(&store, &db, 32).unwrap_err().contains("offline"));
    assert_eq!(pending(&db).len(), 2);
    assert!(pending(&db).iter().all(|(id, _)| id.contains("second")));
    let source = Connection::open(root.join("events.sqlite")).unwrap();
    source
        .execute(
            "UPDATE outbox_faults SET next_retry_at=?1",
            [now() + 60_000],
        )
        .unwrap();
    completed(&store, root, "third");
    let reopened = Store::open_outbox(&root.join("events.sqlite")).unwrap();
    assert!(forward(&reopened, &db, 1).unwrap());
    assert_eq!(pending(&db).len(), 4);
    db.execute_batch("DROP TRIGGER delay_first").unwrap();
    source
        .execute("UPDATE outbox_faults SET next_retry_at=0", [])
        .unwrap();
    assert!(!forward(&reopened, &db, 32).unwrap());
    assert_eq!(pending(&db).len(), 8);
    assert!(reopened.next_outbox_retry().unwrap().is_none());
}

#[test]
fn ambient_outbox_result_failure_is_sealed_before_the_api_returns() {
    use crate::environment::{CompositeResult, EnvironmentConfig, ResultDescriptor, ResultEntry};
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let (store, db, _inbox) = setup(&root);
    let run = Uuid::new_v4().to_string();
    // A stale baseline fails after admission. No actual business entry runs.
    let exe = std::env::current_exe().unwrap();
    let policy: EnvironmentConfig = serde_json::from_value(json!({
        "mode":"native-workspace", "platform":crate::environment::platform(),
        "arch":std::env::consts::ARCH, "scopes":[".env"], "layout":"fixed",
        "launch":{"entry":exe,"shell":exe,"path":[exe.parent().unwrap()]},
        "baseline":[exe,"--help"]
    }))
    .unwrap();
    let result: CompositeResult = serde_json::from_value(json!({
        "domain":{"platform":"stale","arch":"stale","baseline":"old","policy":"old","contract":"old"},
        "codeRef":"code","environmentRef":"env","launchRef":"launch","generation":"previous","layout":null,"selectedFrom":[]
    })).unwrap();
    let workspace = root.join("result").display().to_string();
    let descriptor = ResultDescriptor {
        schema: 1,
        run_id: run.clone(),
        result: result.clone(),
        config: policy.clone(),
        workspace: workspace.clone(),
        entries: vec![ResultEntry {
            name: "test".into(),
            result,
            workspace,
        }],
        default_entry: Some("test".into()),
    };
    let mut runtime = Runtime::open_lazy(&root).unwrap();
    runtime.unbound_state_mut().unwrap().run_id = run.clone();
    let mut start = created(vec![]);
    if let EventKind::Created { config, .. } = &mut start {
        config.environment = Some(policy);
    }
    runtime.emit(start).unwrap();
    runtime
        .emit(EventKind::ResultPublished { descriptor })
        .unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: root.join("unused"),
    });
    register_primary(&service).unwrap();
    assert!(
        crate::server::dispatch(&service, "launch_result", json!({"runId":run,"args":[]})).is_err()
    );
    assert_eq!(store.load(&run).unwrap().phase, "needs_attention");
    assert!(store.unsealed(TURN).unwrap().is_empty());
    forward(&store, &db, 32).unwrap();
    assert_eq!(pending(&db).len(), 2);
    let status: String = db
        .query_row(
            "SELECT json_extract(body,'$.payload.status') FROM internal_pending LIMIT 1",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(status, "failed");
}
