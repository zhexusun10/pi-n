use super::*;

#[test]
fn ambient_mixed_hook_can_review_the_turn_it_requested_without_reentry() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let project = tempfile::tempdir().unwrap();
    let repo = project.path().to_str().unwrap();
    let mut rt = Runtime::open(&root).unwrap();
    rt.create_with_goal(
        "work".into(),
        Graph {
            nodes: vec![Node {
                id: "task".into(),
                task: "work".into(),
                isolated_workspace: None,
            }],
            edges: vec![],
        },
        serde_json::from_value(json!({"repository":repo,"model":"test/model"})).unwrap(),
    )
    .unwrap();
    rt.set_route("serial").unwrap();
    rt.approve().unwrap();
    let run = rt.state.run_id.clone();
    let service = Arc::new(Service {
        runtime: Mutex::new(rt),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: root.join("unused"),
    });
    register_primary(&service).unwrap();
    let db = initialize_database(&root).unwrap();
    let _inbox = changes::Inbox::register(&root);
    let manifest =
        json!({"on":["job","pi:conversation.turn.ended"],"prompt":"inspect","target":run});
    let active = ActiveHook {
        repository: repo.into(),
        definition: compact::parse(&serde_json::to_vec(&manifest).unwrap(), None).unwrap(),
    };
    let encoded = serde_json::to_string(&active).unwrap();
    db.execute("INSERT INTO file_hooks VALUES('review',?1)", [&encoded])
        .unwrap();
    changes::subscription(&root, "review", Some((repo, &encoded, false)));

    // Submit through the shared HTTP/stdout path. Only the first delivery
    // should queue an instruction; polling its receipt must not do so again.
    let send = || {
        receive_external(
            database(&root).unwrap(),
            &service,
            "review",
            active.clone(),
            &encoded,
            &root,
            HookEvent::decode(br#"{"id":"start","type":"job","payload":{}}"#).unwrap(),
            false,
        )
        .unwrap()
    };
    assert_eq!(send().0, 202);
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let (code, receipt) = send();
        assert_eq!(code, 200);
        if receipt["status"] == "submitted" {
            break;
        }
        assert_eq!(receipt["status"], "accepted", "{receipt}");
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(20));
    }

    // Complete the queued job without invoking a model. The same Hook must
    // see that turn's outcome before deciding whether to wake anyone again.
    let mut rt = service.runtime.lock().unwrap();
    let job = rt.jobs().unwrap().remove(0);
    rt.finish(&job.execution, Ok((String::new(), "done".into())))
        .unwrap();
    rt.jobs().unwrap();
    let (seq, _) = rt.store.provisional(&run, TURN).unwrap().unwrap();
    seal_turn(&rt).unwrap();
    forward(&rt.store, &db, 32).unwrap();
    assert_eq!(
        pending(&db),
        [(format!("pi:turn:{run}:{seq}"), "review".into())]
    );
}

#[test]
fn ambient_reentry_admits_new_turns_without_growing_lineage_or_replaying_receipts() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (store, db, _inbox) = setup(root);
    for (id, enabled) in [("repeat", true), ("default", false)] {
        let mut manifest = json!({"on":"pi:conversation.turn.ended", "prompt":"x"});
        if enabled {
            manifest["reentrant"] = json!(true);
        }
        let active = ActiveHook {
            repository: "project".into(),
            definition: compact::parse(&serde_json::to_vec(&manifest).unwrap(), None).unwrap(),
        };
        let encoded = serde_json::to_string(&active).unwrap();
        assert_eq!(
            encoded.contains("reentrant"),
            enabled,
            "preserve old snapshots"
        );
        changes::subscription(root, id, Some(("project", &encoded, false)));
    }
    let mut state = Snapshot {
        run_id: "run".into(),
        ..Default::default()
    };
    let mut path = vec!["repeat".into(), "default".into(), "a".into()];
    for seq in 1..=3 {
        let input = if seq == 1 {
            created(vec![])
        } else {
            EventKind::PlannerTurnAborted {
                planning: Default::default(),
            }
        };
        dispatch("run", path, || store.append(&mut state, input).unwrap());
        seal(&store, root, &state).unwrap();
        forward(&store, &db, 32).unwrap();
        forward(&store, &db, 32).unwrap();
        assert_eq!(
            pending(&db),
            [
                (format!("pi:turn:run:{seq}"), "b".into()),
                (format!("pi:turn:run:{seq}"), "repeat".into()),
            ]
        );
        let origin: String = db
            .query_row(
                "SELECT path FROM internal_pending WHERE hook='repeat'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        path = Origin::from_queue(&origin).unwrap().lineage;
        assert_eq!(path, ["a", "default", "repeat"]);
        db.execute("DELETE FROM internal_pending", []).unwrap();
    }
}

#[test]
fn ambient_corrupt_pending_receipts_are_safe_for_activity_and_external_ids() {
    let data = tempfile::tempdir().unwrap();
    let root = data.path().canonicalize().unwrap();
    let project = tempfile::tempdir().unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open_lazy(&root).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: root.join("unused"),
    });
    let draft = draft(&json!({"repository":project.path()}), &service).unwrap();
    let file = PathBuf::from(draft["definitionPath"].as_str().unwrap());
    let id = file
        .parent()
        .unwrap()
        .file_name()
        .unwrap()
        .to_str()
        .unwrap();
    let db = database(&root).unwrap();
    let store = Store::open_outbox(&root.join("events.sqlite")).unwrap();
    let active = ActiveHook {
        repository: project.path().to_string_lossy().into_owned(),
        definition: compact::parse(
            br#"{"on":["pi:*","*"],"prompt":"{{payload.required}}"}"#,
            None,
        )
        .unwrap(),
    };
    let encoded = serde_json::to_string(&active).unwrap();
    db.execute(
        "UPDATE file_hooks SET active_definition=?1 WHERE id=?2",
        params![encoded, id],
    )
    .unwrap();
    // SQLite accepts this string as JSON, but it cannot be displayed as UTF-8.
    // A mixed Hook must not mistake a corrupt queue row for an external event.
    db.execute(
        r#"INSERT INTO internal_pending VALUES
        (?1,'pi:turn:source:1',?2,'{"type":"' || CAST(x'FF' AS TEXT) || '"}','[]'),
        (?1,'sender-1',?2,'{"id":"sender-1","type":"PRIVATE","payload":{}}','[]'),
        (?1,'pi:turn:source:2',?2,'{"id":"pi:turn:source:2","type":"PRIVATE","payload":{}}','[]')"#,
        params![id, encoded],
    )
    .unwrap();
    // Simulate a crash between writing the diagnostic and removing its row.
    db.execute_batch(
        "CREATE TRIGGER reject_remove BEFORE DELETE ON internal_pending
        WHEN OLD.event='sender-1' BEGIN SELECT RAISE(ABORT,'retry removal'); END;",
    )
    .unwrap();
    assert!(drain(&db, &service, &root, &store, |_| true)
        .unwrap_err()
        .contains("retry removal"));
    db.execute_batch("DROP TRIGGER reject_remove").unwrap();
    drain(&db, &service, &root, &store, |_| true).unwrap();
    assert!(pending(&db).is_empty());
    let clean: usize = db
        .query_row(
            "SELECT count(*) FROM deliveries WHERE hook=?1 AND body='{}'",
            [id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(clean, 3);
    db.execute(
        r#"UPDATE deliveries SET body='{"type":"' || CAST(x'FF' AS TEXT) || '"}'
        WHERE hook=?1 AND event='pi:turn:source:1'"#,
        [id],
    )
    .unwrap();
    let groups = artifacts::list(
        &json!({"repository":project.path(),"hookIds":[id]}),
        &service,
    )
    .unwrap();
    let activity = groups[0]["activity"].as_array().unwrap();
    assert_eq!(activity.len(), 3);
    assert!(activity
        .iter()
        .all(|item| item["error"] == INVALID_PENDING && item["event"].is_null()));
    assert!(previous_receipt(&db, id, "sender-1", "{}")
        .unwrap()
        .is_none());
}

#[test]
fn ambient_reconcile_pause_between_queue_read_and_claim_keeps_the_turn() {
    let data = tempfile::tempdir().unwrap();
    let root = data.path().canonicalize().unwrap();
    let project = tempfile::tempdir().unwrap();
    let service = crate::server::service_responsiveness_tests::primary(&root);
    let draft = draft(&json!({"repository":project.path()}), &service).unwrap();
    let file = PathBuf::from(draft["definitionPath"].as_str().unwrap());
    let id = file.parent().unwrap().file_name().unwrap().to_str().unwrap();
    let db = database(&root).unwrap();
    let store = Store::open_outbox(&root.join("events.sqlite")).unwrap();
    let encoded = inspect_subscription(project.path().to_str().unwrap());
    db.execute("UPDATE file_hooks SET active_definition=?1 WHERE id=?2", params![encoded, id]).unwrap();
    let seal = Seal {
        repository: project.path().to_string_lossy().into_owned(),
        status: "completed".into(),
        source_log: None,
    };
    enqueue(&db, "source", 1, &seal, vec![(id.into(), encoded)], BTreeSet::new()).unwrap();

    // Freeze the watcher's read of the batch. The separate claim connection
    // must see the pause, just as if it committed after the SELECT.
    db.execute_batch("CREATE TEMP TABLE file_hooks AS SELECT * FROM main.file_hooks").unwrap();
    artifacts::set_paused(
        &json!({"repository":project.path(),"hookId":id,"paused":true}), &service,
    ).unwrap();
    drain(&db, &service, &root, &store, |_| true).unwrap();
    assert_eq!(pending(&db), [("pi:turn:source:1".into(), id.into())]);
    assert_eq!(db.query_row("SELECT count(*) FROM deliveries", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
}

#[test]
fn ambient_finishing_or_malformed_backlog_does_not_hide_other_hooks() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (store, db, _inbox) = setup(root);
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open_lazy(root).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: root.join("unused"),
    });
    // A mixed subscription may use an external field missing on a turn.
    // Count failed admissions without starting any scripts or conversations.
    let active = ActiveHook {
        repository: root.to_string_lossy().into_owned(),
        definition: compact::parse(
            br#"{"on":["pi:*","*"],"prompt":"{{payload.private_field}}"}"#,
            None,
        )
        .unwrap(),
    };
    let encoded = serde_json::to_string(&active).unwrap();
    let blocked = Uuid::new_v4().to_string();
    let ready = Uuid::new_v4().to_string();
    for (id, count) in [(&blocked, 32), (&ready, 1)] {
        db.execute(
            "INSERT INTO hooks VALUES(?1,'p','repo','token',NULL)",
            [id],
        )
        .unwrap();
        db.execute("INSERT INTO file_hooks VALUES(?1,?2)", params![id, encoded])
            .unwrap();
        for n in 0..count {
            let event = format!("pi:turn:source:{n}");
            let body = json!({"id":event,"type":"pi:conversation.turn.ended","payload":{"runId":"source","status":"completed"}});
            db.execute(
                "INSERT INTO internal_pending VALUES(?1,?2,?3,?4,?5)",
                params![id, event, encoded, body.to_string(), json!(Origin::default()).to_string()],
            )
            .unwrap();
        }
    }
    db.execute(
        "INSERT INTO internal_pending VALUES(?1,CAST(x'FF' AS TEXT),?2,'{}','[]'),
                   (?1,'bad',?2,'{\"id\":\"bad\"}',CAST(x'FF' AS TEXT))",
        params![ready, encoded],
    )
    .unwrap();
    let permit = completion::Permit::reserve(&blocked).unwrap();
    assert!(drain(&db, &service, root, &store, |_| true).unwrap());
    let remaining = pending(&db);
    assert_eq!(remaining.len(), 32);
    assert!(remaining.iter().all(|(_, id)| id == &blocked));
    let failed = |id: &str, reason: &str| {
        db.query_row(
            "SELECT count(*) FROM deliveries WHERE hook=?1 AND status='failed' AND error=?2",
            params![id, reason],
            |r| r.get::<_, usize>(0),
        )
        .unwrap()
    };
    let missing = "Missing Hook field required by the prompt";
    assert_eq!(failed(&ready, missing), 1);
    assert_eq!(failed(&ready, INVALID_PENDING), 2);
    drop(permit); // A failed final handoff must not lose the parked events.
    drain(&db, &service, root, &store, |_| true).unwrap();
    assert!(pending(&db).is_empty());
    assert_eq!(failed(&blocked, missing), 32);
}
