use super::*;

#[test]
fn buffered_output_flushes_before_finish_and_replays() {
    let temp = tempfile::TempDir::new().unwrap();
    let root = temp.path().join("runtime");
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(&root).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let id = Uuid::new_v4().to_string();
    let execution = Execution {
        merger_target: None,
        id: id.clone(),
        node: "task".into(),
        revision: 1,
        attempt: 1,
        session_id: id.clone(),
        worktree: "".into(),
        before: "".into(),
        workspace_lineage: vec![],
        after: None,
        input: None,
        result: None,
        status: "running".into(),
        output: String::new(),
        output_bytes: 0,
        pid: None,
        started_at: now(),
        completed_at: None,
        metrics: None,
    };
    {
        let mut runtime = service.runtime.lock().unwrap();
        let config = serde_json::from_value(serde_json::json!({
            "repository": temp.path(), "model": "test", "maxParallel": 8, "maxFeedback": 0
        }))
        .unwrap();
        runtime
            .create_with_goal(
                "test".into(),
                Graph {
                    nodes: vec![Node {
                        isolated_workspace: None,
                        id: "task".into(),
                        task: "test".into(),
                    }],
                    edges: vec![],
                },
                config,
            )
            .unwrap();
        runtime
            .emit(EventKind::Started {
                execution: execution.clone(),
                message_sequences: None,
                fresh_restart: false,
            })
            .unwrap();
    }
    let (tx, rx) = driver::output_channel();
    let writer_service = service.clone();
    let writer = thread::spawn(move || persist_outputs(writer_service, rx, Default::default()));
    let producers: Vec<_> = (0..8)
        .map(|_| {
            let tx = tx.clone();
            let id = id.clone();
            thread::spawn(move || {
                for _ in 0..100 {
                    tx.send(OutputMessage::Text {
                        execution_id: id.clone(),
                        text: "x".into(),
                    })
                    .unwrap();
                }
                let (reply, ack) = std::sync::mpsc::channel();
                tx.send(OutputMessage::Flush(reply)).unwrap();
                ack.recv().unwrap().unwrap();
            })
        })
        .collect();
    for producer in producers {
        producer.join().unwrap();
    }
    // The flush barrier applied every streamed chunk to the projection before
    // Finished, so the sealed transcript contains the whole stream.
    {
        let runtime = service.runtime.lock().unwrap();
        assert_eq!(runtime.state.executions[0].output, "x".repeat(800));
    }
    service
        .runtime
        .lock()
        .unwrap()
        .finish(&execution, Ok(("completed".into(), "result".into())))
        .unwrap();
    drop(tx);
    writer.join().unwrap();
    let runtime = service.runtime.lock().unwrap();
    let replay = runtime.store.load(&runtime.state.run_id).unwrap();
    // Finished supersedes the streamed chunks; both the store and the in-memory
    // log drop them so a reload cannot resurrect unreachable history.
    assert_eq!(
        replay
            .events
            .iter()
            .filter(|e| matches!(e.kind, EventKind::Output { .. }))
            .count(),
        0
    );
    assert_eq!(
        replay
            .events
            .iter()
            .filter(|e| matches!(e.kind, EventKind::Finished { .. }))
            .count(),
        1
    );
    assert_eq!(
        replay.executions[0].output,
        runtime.state.executions[0].output
    );
    let page = runtime
        .store
        .execution_log_page(&runtime.state.run_id, &id, 0, usize::MAX)
        .unwrap();
    assert!(replay.executions[0].output.is_empty());
    assert!(page.content.contains(&"x".repeat(800)));
    assert!(page.content.contains("Final response"));
    assert!(page.content.contains("result"));
    assert_eq!(replay.executions[0].output_bytes, page.total_bytes);
    let finish = replay.events.last().unwrap();
    assert!(matches!(finish.kind, EventKind::Finished { .. }));
}

#[test]
fn metadata_and_output_pages_preserve_unicode_without_copying_logs_into_polls() {
    let temp = tempfile::TempDir::new().unwrap();
    let runtime = Runtime::open(temp.path()).unwrap();
    let text = format!(
        "{}{}\n",
        "a".repeat(256 * 1024 - 1),
        "规划输出".repeat(100_000)
    );
    let execution = Execution {
        merger_target: None,
        id: "large".into(),
        node: "worker".into(),
        revision: 1,
        attempt: 1,
        session_id: "fresh".into(),
        worktree: String::new(),
        before: String::new(),
        workspace_lineage: vec![],
        after: None,
        input: None,
        result: None,
        status: "running".into(),
        output: String::new(),
        output_bytes: 0,
        pid: None,
        started_at: now(),
        completed_at: None,
        metrics: None,
    };
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused"),
    });
    {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.state.run_id = "large-run".into();
        runtime.state.executions.push(execution);
        runtime
            .emit_outputs(vec![EventKind::Output {
                execution_id: "large".into(),
                text: text.clone(),
            }])
            .unwrap();
        runtime.state.events.push(Event {
            sequence: 1,
            timestamp: now(),
            kind: EventKind::Finished {
                execution_id: "large".into(),
                head: "head".into(),
                output: text.clone(),
                output_bytes: 0,
                metrics: None,
            },
        });
    }
    let metadata = dispatch(
        &service,
        "snapshot",
        serde_json::json!({"detail":"metadata"}),
    )
    .unwrap();
    assert!(metadata.to_string().len() < 2048);
    assert_eq!(metadata["executions"][0]["outputBytes"], text.len());
    let first = dispatch(
        &service,
        "snapshot_if_changed",
        serde_json::json!({"detail":"metadata", "compact":true}),
    )
    .unwrap();
    assert_eq!(
        first["snapshot"]["executions"][0]["outputBytes"],
        text.len()
    );
    let version = first["version"].as_str().unwrap();
    let unchanged = dispatch(
        &service,
        "snapshot_if_changed",
        serde_json::json!({"version":version, "detail":"metadata"}),
    )
    .unwrap();
    assert!(unchanged["snapshot"].is_null());
    {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.state.phase = "paused".into();
        runtime.touch();
    }
    let changed = dispatch(
        &service,
        "snapshot_if_changed",
        serde_json::json!({"version":version, "detail":"metadata"}),
    )
    .unwrap();
    assert_ne!(changed["version"], first["version"]);
    assert_eq!(changed["snapshot"]["phase"], "paused");
    let mut restored = String::new();
    let mut offset = 0;
    loop {
        let page = get_execution_output(
            &serde_json::json!({"runId":"large-run", "executionId":"large", "offset":offset}),
            &service,
        )
        .unwrap();
        let content = page["content"].as_str().unwrap();
        assert!(content.len() <= 256 * 1024);
        restored.push_str(content);
        offset = page["nextOffset"].as_u64().unwrap();
        if page["complete"] == true {
            break;
        }
    }
    assert_eq!(restored, text);
    let running_page = get_execution_output(
        &serde_json::json!({"runId":"large-run", "executionId":"large", "full":true}),
        &service,
    )
    .unwrap();
    assert!(running_page["content"].as_str().unwrap().len() <= 256 * 1024);
    service.runtime.lock().unwrap().state.executions[0].status = "completed".into();
    let full = get_execution_output(
        &serde_json::json!({"runId":"large-run", "executionId":"large", "full":true}),
        &service,
    )
    .unwrap();
    assert_eq!(full["content"], text);
    assert_eq!(full["complete"], true);
    assert!(get_execution_output(
        &serde_json::json!({"runId":"large-run", "executionId":"large", "offset":256*1024}),
        &service
    )
    .is_err());
    // Reading the full stored log must not hydrate the bounded live preview.
    let runtime = service.runtime.lock().unwrap();
    let execution = &runtime.state.executions[0];
    assert_eq!(execution.output_bytes, text.len());
    assert!(!execution.output.is_empty() && execution.output.len() <= 256 * 1024);
    assert!(text.ends_with(&execution.output));
}
