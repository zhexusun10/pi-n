use super::*;

#[test]
fn codemode_usage_survives_hidden_receipts_without_recounting_nested_calls() {
    use serde_json::json;
    let log = [
        json!({"type":"message_end","message":{"role":"assistant","model":"m",
            "usage":{"input":100,"totalTokens":100}}}),
        json!({"type":"tool_execution_end","parentToolCallId":"bg","result":{"usage":{"input":7,"totalTokens":7}}}),
        // The engine replaces a hidden launch receipt with its usage alone.
        json!({"type":"entry_appended","entry":{"type":"usage","kind":"codemode",
            "usage":{"input":7,"output":3,"totalTokens":10}}}),
        json!({"type":"entry_appended","entry":{"type":"usage","kind":"codemode",
            "usage":{"input":16,"output":4,"totalTokens":20}}}),
        json!({"type":"entry_appended","entry":{"type":"usage","kind":"bash",
            "usage":{"input":4,"totalTokens":4}}}),
        json!({"type":"message_end","message":{"role":"toolResult","toolName":"codemode",
            "usage":{"input":5,"cacheRead":2,"totalTokens":7}}}),
        json!({"type":"entry_appended","entry":{"type":"usage","kind":"nested","usage":{"input":17,"totalTokens":17}}}),
        json!({"type":"entry_appended","entry":{"type":"usage","kind":"cache_warm","usage":{"input":99}}}),
    ]
    .map(|event| event.to_string())
    .join("\n");
    let direct = crate::model::parse_execution_metrics(&log, 0, 1);
    let planner = parse_planning_role_metrics("m", &log);
    assert_eq!(direct.usage, planner.usage);
    assert_eq!(direct.usage.total_tokens, 158);
    assert_eq!(direct.usage.consumed_tokens, 156);
    assert_eq!((direct.context_tokens, planner.context_tokens), (100, 100));
    assert_eq!((direct.assistant_messages, planner.assistant_messages), (1, 1));
}

#[test]
fn live_planner_metrics_fold_matches_the_whole_log_parse() {
    let log = concat!(
        "{\"type\":\"pi_n_process_started\",\"sessionId\":\"planner-session\",\"timestamp\":1726300000000}\n",
        // A timestamp-only delta carries no counter and must not publish.
        "{\"type\":\"text_delta\",\"text\":\"thinking\",\"timestamp\":1726300000001}\n",
        "{\"type\":\"tool_execution_start\",\"toolName\":\"bash\"}\n",
        "{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"usage\":{\"input\":100,\"cacheRead\":900,\"cacheWrite\":50,\"output\":10,\"totalTokens\":1060}}}\n",
    );
    let mut live = PlanningRoleMetrics::default();
    let advanced: Vec<bool> = log
        .lines()
        .map(|line| accumulate_planning_role_line(&mut live, line))
        .collect();
    // Only the session-id and usage records publish a progress update; the
    // text delta and tool boundary move counters but are not shown live.
    assert_eq!(advanced, vec![true, false, false, true]);

    let parsed = parse_planning_role_metrics("m", log);
    assert_eq!(live.session_id, parsed.session_id);
    assert_eq!(live.assistant_messages, parsed.assistant_messages);
    assert_eq!(live.tools, parsed.tools);
    assert_eq!(live.usage, parsed.usage);
    assert_eq!(live.context_tokens, parsed.context_tokens);
    assert_eq!(live.context_peak, parsed.context_peak);
    assert_eq!(live.usage.consumed_tokens, 160);
}

#[test]
fn planner_turn_progress_publishes_live_session_metrics() {
    let mut state = Snapshot {
        run_id: "run".into(),
        lifecycle: crate::model::RunState::fixture("running", false),
        ..Default::default()
    };
    let planning = PlanningSummary {
        planning_id: "plan-1".into(),
        status: Some("running".into()),
        roles: [(
            "planner".to_string(),
            PlanningRoleMetrics {
                model: "m".into(),
                session_id: Some("sess-1".into()),
                usage: TokenUsage {
                    input: 100,
                    output: 10,
                    cache_write: 50,
                    consumed_tokens: 160,
                    ..Default::default()
                },
                context_tokens: 500,
                context_peak: 500,
                ..Default::default()
            },
        )]
        .into_iter()
        .collect(),
        ..Default::default()
    };
    apply(
        &mut state,
        &Event {
            sequence: 1,
            timestamp: 0,
            kind: EventKind::PlannerTurnProgress { planning },
        },
    );

    assert_eq!(
        state.mode.compile_view().planning.as_ref().unwrap().roles["planner"]
            .usage
            .consumed_tokens,
        160
    );
    let run = state
        .run_metrics
        .as_ref()
        .expect("progress must refresh Run metrics");
    assert_eq!(run.session_usage["sess-1"].consumed_tokens, 160);
    assert_eq!(run.session_context["sess-1"].tokens, 500);
    // A progress record is history, not a settled turn: the phase is untouched.
    assert_eq!(state.phase, "running");
}

#[test]
fn planning_metrics_parsing_and_persistence() {
    let sample_log = r#"{"type":"pi_n_process_started","sessionId":"planner-session","timestamp":1726300000000}
{"type":"tool_execution_start","toolName":"bash"}
{"type":"tool_execution_end","toolName":"bash","isError":true}
{"type":"tool_execution_start","toolName":"read"}
{"type":"tool_execution_end","toolName":"read","isError":false}
{"type":"message_end","message":{"role":"assistant","usage":{"input":200,"output":300,"cacheRead":50,"cacheWrite":0,"reasoning":100,"totalTokens":500}}}
{"type":"pi_n_process_exited","elapsedMs":12345,"success":true,"timestamp":1726300012345}
"#;
    let metrics = parse_planning_role_metrics("test-model", sample_log);
    assert_eq!(metrics.model, "test-model");
    // A resumed Planner turn reports the conversation it appends to.
    assert_eq!(metrics.session_id.as_deref(), Some("planner-session"));
    assert_eq!(metrics.assistant_messages, 1);
    assert_eq!(metrics.tools, 2);
    assert_eq!(metrics.tool_errors, 1);
    assert_eq!(metrics.duration_seconds, 12.345);
    assert_eq!(metrics.usage.input, 200);
    assert_eq!(metrics.usage.output, 300);
    assert_eq!(metrics.usage.total_tokens, 500);
    assert_eq!(metrics.usage.consumed_tokens, 500);
    // Without a projected snapshot Pi uses the last provider total, including output.
    assert_eq!(metrics.context_tokens, 500);
    assert_eq!(metrics.context_peak, 500);

    let temp = tempfile::TempDir::new().unwrap();
    let mut runtime = Runtime::open(temp.path()).unwrap();
    let config = Config {
        feedback_enabled: false,
        environment: None,
        repository: String::new(),
        #[cfg(feature = "fixture")]
        engine: "fixture".into(),
        #[cfg(feature = "fixture")]
        pi_command: String::new(),
        #[cfg(feature = "fixture")]
        pi_args: Vec::new(),
        model: "test-model".into(),
        post_task_review: false,
        isolated_workspaces_enabled: false,
        thinking_level: "medium".into(),
        max_parallel: 4,
        max_feedback: 1,
        auto_approve: false,
        role_models: Default::default(),
    };
    let mut roles = std::collections::BTreeMap::new();
    roles.insert("planner".to_string(), metrics);
    let summary = PlanningSummary {
        planning_id: "test-plan-id".into(),
        roles,
        total_planning_duration: 15.0,
        model_duration: 12.345,
        status: Some("success".into()),
        error: None,
        created_at: None,
        repository: None,
        ..Default::default()
    };
    runtime
        .create_with_planning(
            "Test plan persistence".into(),
            Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "task".into(),
                    task: "Run task".into(),
                }],
                edges: Vec::new(),
            },
            config,
            Some("test-plan-id".into()),
            Some(summary.clone()),
        )
        .unwrap();
    assert_eq!(runtime.state.mode.compile_view().planning_id.as_deref(), Some("test-plan-id"));
    assert_eq!(runtime.state.mode.compile_view().planning.as_ref(), Some(&summary));

    // Replay from store to ensure durability across reload
    let loaded = runtime.store.load(&runtime.state.run_id).unwrap();
    assert_eq!(loaded.mode.compile_view().planning_id.as_deref(), Some("test-plan-id"));
    assert_eq!(loaded.mode.compile_view().planning.as_ref(), Some(&summary));
}

#[test]
fn execution_metrics_record_the_model_that_answered_without_a_model_change_event() {
    // Pi's JSON stream does not forward the session's startup model selection.
    let output = r#"
{"type":"pi_n_process_started","pid":123,"timestamp":1726300000000}
{"type":"message_start","message":{"role":"assistant","provider":"antigravity","model":"gemini-3.8-flash","stopReason":"pending"}}
{"type":"message_end","message":{"role":"assistant","provider":"antigravity","model":"gemini-3.8-flash","thinkingLevel":"high","usage":{"input":10,"output":20,"totalTokens":30}}}
{"type":"pi_n_process_exited","elapsedMs":1250,"success":true,"timestamp":1726300001250}
"#;
    let metrics = crate::model::parse_execution_metrics(output, 1726300000000, 1726300001250);
    assert_eq!(
        metrics.model.as_deref(),
        Some("antigravity/gemini-3.8-flash")
    );
    assert_eq!(metrics.thinking_level.as_deref(), Some("high"));
    assert_eq!(metrics.assistant_messages, 1);
}

#[test]
fn completion_keeps_the_prelaunch_model_when_the_transcript_recorded_none() {
    let mut state = Snapshot::default();
    state.nodes.insert("task".into(), NodeState::default());
    state.executions.push(Execution {
        merger_target: None,
        id: "exec-model".into(),
        node: "task".into(),
        revision: 1,
        attempt: 1,
        session_id: "session-model".into(),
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
        started_at: 1726300000000,
        completed_at: None,
        metrics: Some(ExecutionMetrics {
            model: Some("antigravity/gemini-3.8-flash".into()),
            thinking_level: Some("high".into()),
            ..Default::default()
        }),
    });
    apply(
        &mut state,
        &Event {
            sequence: 1,
            timestamp: 1726300002000,
            kind: EventKind::Finished {
                execution_id: "exec-model".into(),
                head: "head".into(),
                output: String::new(),
                output_bytes: 0,
                metrics: Some(ExecutionMetrics::default()),
            },
        },
    );
    let metrics = state.executions[0].metrics.as_ref().unwrap();
    assert_eq!(
        metrics.model.as_deref(),
        Some("antigravity/gemini-3.8-flash")
    );
    assert_eq!(metrics.thinking_level.as_deref(), Some("high"));
}

#[test]
fn execution_and_run_metrics_parsing_and_persistence() {
    let sample_output = r#"
{"type":"pi_n_process_started","pid":123,"timestamp":1726300000000}
{"type":"model_change","provider":"actual","modelId":"provider/model"}
{"type":"thinking_level_change","thinkingLevel":"xhigh"}
{"type":"tool_execution_start","toolName":"read"}
{"type":"tool_execution_end","toolName":"read","isError":false}
{"type":"tool_execution_start","toolName":"bash"}
{"type":"tool_execution_end","toolName":"bash","isError":true}
{"type":"message_end","message":{"role":"assistant","usage":{"input":150,"output":250,"cacheRead":20,"cacheWrite":10,"reasoning":80,"totalTokens":400}}}
{"type":"pi_n_process_exited","elapsedMs":8500,"success":true,"timestamp":1726300008500}
"#;
    let exec_metrics =
        crate::model::parse_execution_metrics(sample_output, 1726300000000, 1726300008500);
    assert_eq!(exec_metrics.duration_seconds, 8.5);
    assert_eq!(exec_metrics.assistant_messages, 1);
    assert_eq!(exec_metrics.tools, 2);
    assert_eq!(exec_metrics.tool_errors, 1);
    assert_eq!(exec_metrics.usage.input, 150);
    assert_eq!(exec_metrics.usage.output, 250);
    assert_eq!(exec_metrics.usage.total_tokens, 400);
    assert_eq!(exec_metrics.usage.consumed_tokens, 410);
    assert_eq!(exec_metrics.model.as_deref(), Some("actual/provider/model"));
    assert_eq!(exec_metrics.thinking_level.as_deref(), Some("xhigh"));

    // Multi-process restart / protocol repair case: duration must accumulate rather than overwrite
    let multi_process_output = r#"
{"type":"pi_n_process_started","pid":100,"timestamp":1726300000000}
{"type":"message_end","message":{"role":"assistant","usage":{"input":100,"output":200,"cacheRead":0,"cacheWrite":0,"reasoning":0,"totalTokens":300}}}
{"type":"pi_n_process_exited","elapsedMs":2400000,"success":true,"timestamp":1726302400000}
{"type":"pi_n_process_started","pid":101,"timestamp":1726302400100}
{"type":"message_end","message":{"role":"assistant","usage":{"input":50,"output":50,"cacheRead":0,"cacheWrite":0,"reasoning":0,"totalTokens":100}}}
{"type":"pi_n_process_exited","elapsedMs":20000,"success":true,"timestamp":1726302420100}
"#;
    let multi_metrics =
        crate::model::parse_execution_metrics(multi_process_output, 1726300000000, 1726302420100);
    assert_eq!(multi_metrics.duration_seconds, 2420.0);
    assert_eq!(multi_metrics.assistant_messages, 2);
    assert_eq!(multi_metrics.usage.total_tokens, 400);
    assert_eq!(multi_metrics.usage.consumed_tokens, 400);

    let temp = tempfile::TempDir::new().unwrap();
    let mut runtime = Runtime::open(temp.path()).unwrap();
    let config = Config {
        environment: None,
        repository: String::new(),
        #[cfg(feature = "fixture")]
        engine: "fixture".into(),
        #[cfg(feature = "fixture")]
        pi_command: String::new(),
        #[cfg(feature = "fixture")]
        pi_args: Vec::new(),
        model: "test-model".into(),
        role_models: Default::default(),
        thinking_level: "medium".into(),
        feedback_enabled: false,
        max_parallel: 2,
        max_feedback: 1,
        auto_approve: false,
        post_task_review: false,
        isolated_workspaces_enabled: false,
    };
    runtime
        .create_with_goal(
            "Test execution metrics".into(),
            Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "worker".into(),
                    task: "Run worker".into(),
                }],
                edges: Vec::new(),
            },
            config,
        )
        .unwrap();

    let execution = Execution {
        merger_target: None,
        id: "exec-1".into(),
        node: "worker".into(),
        revision: 1,
        attempt: 1,
        session_id: "session-1".into(),
        worktree: "".into(),
        before: "base-head".into(),
        workspace_lineage: vec![],
        after: None,
        input: None,
        result: None,
        status: "running".into(),
        output: String::new(),
        output_bytes: 0,
        pid: None,
        started_at: 1726300000000,
        completed_at: None,
        metrics: None,
    };
    runtime
        .emit(EventKind::Started {
            execution: execution.clone(),
            message_sequences: Some(vec![]),
            fresh_restart: false,
        })
        .unwrap();
    // Process records arrive through the execution log; finish receives only
    // the final assistant text, not another copy of the JSONL stream.
    runtime.emit(EventKind::Output {
        execution_id: execution.id.clone(),
        text: sample_output.into(),
    }).unwrap();
    runtime.finish(&execution, Ok(("finished-head".into(), "done".into()))).unwrap();

    // Execution metrics should be populated
    let execution = &runtime.state.executions[0];
    assert_eq!(execution.status, "completed");
    let m = execution
        .metrics
        .as_ref()
        .expect("Execution metrics must be parsed");
    assert_eq!(m.duration_seconds, 8.5);
    assert_eq!(m.tools, 2);
    assert_eq!(m.tool_errors, 1);
    assert_eq!(m.usage.total_tokens, 400);

    // RunMetrics should be updated in snapshot
    let run_m = runtime
        .state
        .run_metrics
        .as_ref()
        .expect("Run metrics must be present");
    assert_eq!(run_m.execution_usage.total_tokens, 400);
    assert_eq!(run_m.total_usage.total_tokens, 400);
    assert_eq!(run_m.total_usage.consumed_tokens, 410);
    assert_eq!(run_m.tools, 2);

    // Snapshot metadata projection should include metrics and runMetrics
    let meta = crate::snapshot_view::snapshot_metadata(&runtime.state).unwrap();
    assert!(meta.get("runMetrics").is_some());
    assert_eq!(meta["executions"][0]["metrics"]["durationSeconds"], 8.5);

    // Replay from sqlite store
    let replayed = runtime.store.load(&runtime.state.run_id).unwrap();
    assert_eq!(replayed.executions[0].metrics, execution.metrics);
    assert!(replayed.run_metrics.is_some());
}

#[test]
fn planning_summaries_require_current_metadata_and_filter_without_backfilling() {
    let temp = tempfile::tempdir().unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open_lazy(temp.path()).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let mut current_ids = Vec::new();
    for repository in ["/project/a", "/project/b"] {
        let id = Uuid::new_v4().to_string();
        let directory = temp.path().join("planning").join(&id);
        fs::create_dir_all(&directory).unwrap();
        write_planning_summary(
            &directory,
            &PlanningSummary {
                planning_id: id.clone(),
                run_id: Some(Uuid::new_v4().to_string()),
                repository: Some(repository.into()),
                goal: Some("goal".into()),
                status: Some("failed".into()),
                ..Default::default()
            },
        )
        .unwrap();
        current_ids.push(id);
    }
    let old_id = Uuid::new_v4().to_string();
    let directory = temp.path().join("planning").join(&old_id);
    fs::create_dir_all(&directory).unwrap();
    let original = serde_json::to_vec(&PlanningSummary {
        planning_id: old_id.clone(),
        ..Default::default()
    })
    .unwrap();
    fs::write(directory.join("summary.json"), &original).unwrap();
    fs::write(directory.join("request.json"),serde_json::json!({"repository":"/project/a","runId":Uuid::new_v4().to_string(),"goal":"old"}).to_string()).unwrap();
    assert_eq!(
        list_plannings(&service, Some("/project/a".into()))
            .unwrap()
            .iter()
            .map(|s| s.planning_id.as_str())
            .collect::<Vec<_>>(),
        vec![current_ids[0].as_str()]
    );
    assert_eq!(list_plannings(&service, None).unwrap().len(), 2);
    assert!(get_planning(old_id, &service).is_err());
    assert_eq!(fs::read(directory.join("summary.json")).unwrap(), original);
}
