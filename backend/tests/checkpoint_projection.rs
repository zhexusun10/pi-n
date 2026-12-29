use pi_n::{model::*, snapshot_view::snapshot_metadata};
use rusqlite::Connection;
use tempfile::TempDir;

fn execution(id: &str, node: &str) -> Execution {
    Execution {
        id: id.into(),
        node: node.into(),
        revision: 1,
        attempt: 1,
        session_id: id.into(),
        worktree: String::new(),
        before: String::new(),
        workspace_lineage: vec![],
        after: None,
        status: "running".into(),
        output: String::new(),
        output_bytes: 0,
        pid: None,
        input: None,
        result: None,
        started_at: 1,
        completed_at: None,
        metrics: None,
    }
}

#[test]
fn compact_checkpoints_preserve_business_history_without_materializing_streams() {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("events.sqlite");
    let mut runtime = pi_n::runtime::Runtime::open(temp.path()).unwrap();
    assert!(runtime.store.load("missing").is_err());
    runtime.unbound_state_mut().unwrap().run_id = "run".into();
    let config = serde_json::from_value(serde_json::json!({
        "repository": "/repo", "model": "test", "maxParallel": 1
    }))
    .unwrap();
    runtime
        .emit(EventKind::Created {
            goal: String::new(),
            graph: Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "task".into(),
                    task: "test".into(),
                }],
                ..Default::default()
            },
            config,
            planning_id: None,
            planning: None,
        })
        .unwrap();
    runtime
        .emit(EventKind::ConversationModelsUpdated {
            settings: RunModelConfig {
                model: "conversation/model".into(),
                ..Default::default()
            },
            nodes: vec![],
        })
        .unwrap();
    runtime
        .emit(EventKind::Started {
            execution: execution("node", "task"),
            message_sequences: Some(vec![]),
            fresh_restart: false,
        })
        .unwrap();
    runtime
        .emit(EventKind::MergerStarted {
            execution: execution("merge", "merge:task"),
        })
        .unwrap();
    let db = Connection::open(&path).unwrap();
    let mut sizes = Vec::new();
    for _ in 0..3 {
        runtime
            .emit_outputs(
                (0..128)
                    .map(|i| EventKind::Output {
                        execution_id: if i % 2 == 0 { "node" } else { "merge" }.into(),
                        text: "stream payload\n".repeat(1024),
                    })
                    .collect(),
            )
            .unwrap();
        let payload: String = db
            .query_row("SELECT payload FROM checkpoints", [], |r| r.get(0))
            .unwrap();
        sizes.push(payload.len());
        let projection: serde_json::Value = serde_json::from_str(&payload).unwrap();
        assert_eq!(projection["events"], serde_json::json!([]));
        assert_eq!(projection["executions"][0]["output"], "");
        assert_eq!(projection["mergers"][0]["output"], "");
        assert_eq!(projection["modelConfig"]["model"], "conversation/model");
        let loaded = runtime.store.load("run").unwrap();
        assert_eq!(loaded.events.len(), 4);
        assert!(loaded.executions[0].output.is_empty());
        assert_eq!(
            snapshot_metadata(&loaded).unwrap(),
            snapshot_metadata(&runtime.state).unwrap()
        );
    }
    assert!(sizes.iter().max().unwrap() - sizes.iter().min().unwrap() < 128);
    let output_bytes = runtime.store.log_bytes("run", "node").unwrap();
    let metrics = runtime.state.executions[0].metrics.clone();
    runtime
        .emit(EventKind::Finished {
            execution_id: "node".into(),
            head: "head".into(),
            output: String::new(),
            output_bytes,
            metrics,
        })
        .unwrap();
    runtime
        .emit(EventKind::MergerFailed {
            execution_id: "merge".into(),
            error: "conflict".into(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
    runtime
        .emit(EventKind::PublicationCompleted {
            head: "published".into(),
        })
        .unwrap();
    runtime.emit_outputs(Vec::new()).unwrap();
    for _ in 0..128 {
        runtime.emit(EventKind::Paused { paused: true }).unwrap();
    }
    let expected = snapshot_metadata(&runtime.state).unwrap();
    assert_eq!(
        snapshot_metadata(&runtime.store.load("run").unwrap()).unwrap(),
        expected
    );

    // Unsupported envelopes cannot be silently replayed or replaced.
    for invalid in [serde_json::to_string(&runtime.state).unwrap(), "invalid".into()] {
        db.execute("UPDATE checkpoints SET payload=?1", [&invalid]).unwrap();
        assert!(runtime.store.load("run").unwrap_err().contains("checkpoint"));
        let saved: String = db.query_row("SELECT payload FROM checkpoints", [], |row| row.get(0)).unwrap();
        assert_eq!(saved, invalid);
    }
    db.execute("DELETE FROM checkpoints", []).unwrap();
    assert_eq!(
        snapshot_metadata(&runtime.store.load("run").unwrap()).unwrap(),
        expected
    );
    runtime.store.delete_run("run").unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM checkpoints", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM execution_logs", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[test]
fn corrupted_checkpoint_recovers_delivered_heads_by_current_event_replay() {
    assert_current_delivered_heads_replayed();
}

fn assert_current_delivered_heads_replayed() {
    let temp = TempDir::new().unwrap();
    let mut runtime = pi_n::runtime::Runtime::open(temp.path()).unwrap();
    runtime.unbound_state_mut().unwrap().run_id = "run".into();
    runtime
        .emit(EventKind::Created {
            goal: String::new(),
            graph: Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "task".into(),
                    task: "test".into(),
                }],
                ..Default::default()
            },
            config: serde_json::from_value(serde_json::json!({
                "repository": "/repo", "model": "test", "maxParallel": 1
            }))
            .unwrap(),
            planning_id: None,
            planning: None,
        })
        .unwrap();
    let delivered = "a".repeat(40);
    runtime
        .emit(EventKind::PublicationStarted {
            repository: "/repo".into(),
            heads: vec![delivered.clone()],
        })
        .unwrap();
    runtime
        .emit(EventKind::PublicationCompleted {
            head: "b".repeat(40),
        })
        .unwrap();
    // Corruption must be reported without changing the event journal.
    runtime.store.select_run(Some("run")).unwrap();
    runtime
        .emit(EventKind::Failed {
            node: "task".into(),
            execution_id: None,
            error: "checkpoint".into(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
    drop(runtime);
    let connection = Connection::open(temp.path().join("events.sqlite")).unwrap();
    let payload: String = connection
        .query_row(
            "SELECT payload FROM checkpoints WHERE run_id='run'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let mut value: serde_json::Value = serde_json::from_str(&payload).unwrap();
    value.as_object_mut().unwrap().remove("publishedHeads");
    connection
        .execute(
            "UPDATE checkpoints SET payload=?1 WHERE run_id='run'",
            [value.to_string()],
        )
        .unwrap();
    let original_events: Vec<(i64, String)> = connection
        .prepare("SELECT sequence,payload FROM events ORDER BY sequence")
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    drop(connection);

    let error = pi_n::runtime::Runtime::open(temp.path()).err().expect("invalid checkpoint");
    assert!(error.contains("checkpoint"), "{error}");
    let db = Connection::open(temp.path().join("events.sqlite")).unwrap();
    let retained: String = db.query_row("SELECT payload FROM checkpoints", [], |r| r.get(0)).unwrap();
    assert_eq!(retained, value.to_string());
    // Explicitly remove the damaged fixture; only now can full replay run.
    db.execute("DELETE FROM checkpoints", []).unwrap();
    drop(db);
    let replayed = pi_n::runtime::Runtime::open(temp.path()).unwrap();
    assert_eq!(replayed.state.published.heads, vec![delivered]);
    let connection = Connection::open(temp.path().join("events.sqlite")).unwrap();
    let reopened_events: Vec<(i64, String)> = connection
        .prepare("SELECT sequence,payload FROM events ORDER BY sequence")
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(
        reopened_events, original_events,
        "repair must not rewrite history"
    );
}
