use super::*;

#[test]
fn terminal_prose_is_not_a_metric_even_when_split_across_pages() {
    let log = concat!(
        "{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"usage\":{\"totalTokens\":7}}}\r\n",
        "\x1b[2m── Final response ──\x1b[0m\r\n",
        "{\"type\":\"pi_n_planning_source\",\"planningId\":\"example\"}\n",
        "{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"usage\":{\"totalTokens\":100}}}\n",
        "{\"type\":\"tool_execution_start\",\"toolName\":\"write\"}",
    );
    let expected = parse_execution_metrics(log, 0, 1);
    assert_eq!((expected.usage.total_tokens, expected.tools), (7, 0));
    for (split, _) in log.char_indices() {
        let mut stream = MetricStream::default();
        stream.push(&log[..split]);
        stream.push(&log[split..]);
        assert_eq!(stream.bytes, log.len());
        assert_eq!(stream.finish("", 0, 1), expected, "split at {split}");
    }
}

#[test]
fn execution_metrics_track_the_prompt_size_of_the_newest_turn() {
    let output = concat!(
            "{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"usage\":{\"input\":100,\"cacheRead\":900,\"output\":50,\"totalTokens\":1050}}}\n",
            "{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"usage\":{\"input\":40,\"cacheRead\":1960,\"output\":10,\"totalTokens\":2010}}}\n",
            // Pi compacted the context, so the newest prompt is smaller again.
            "{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"usage\":{\"input\":400,\"cacheRead\":100,\"output\":5,\"totalTokens\":505}}}\n",
            // A failed turn reports usage without a prompt; it must not reset
            // the session's context to zero.
            "{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"usage\":{\"input\":0,\"output\":7,\"totalTokens\":7}}}\n",
        );
    let metrics = parse_execution_metrics(output, 0, 0);
    assert_eq!(metrics.context_tokens, 505);
    assert_eq!(metrics.context_peak, 2_010);

    // Totals stay additive: they count cache re-reads the context cannot.
    assert_eq!(metrics.usage.input, 540);
    assert_eq!(metrics.usage.cache_read, 2_960);
    assert_eq!(metrics.usage.total_tokens, 3_572);
    assert_eq!(metrics.usage.consumed_tokens, 612);
}

#[test]
fn live_tool_names_follow_overlapping_calls() {
    let mut execution = session_execution("live", "session-a", 0, 0, (0, 0));
    for line in [
        r#"{"type":"tool_execution_start","toolName":"read","toolCallId":"a"}"#,
        r#"{"type":"tool_execution_start","toolName":"bash","toolCallId":"b"}"#,
        r#"{"type":"tool_execution_end","toolCallId":"a","isError":true}"#,
    ] {
        append_live_output(&mut execution, &format!("{line}\n"));
    }
    let metrics = execution.metrics.as_ref().unwrap();
    assert_eq!(metrics.active_tools.len(), 1);
    assert_eq!(metrics.active_tools["b"], "bash");
    append_live_output(&mut execution, concat!(
        r#"{"type":"tool_execution_end","toolCallId":"b","isError":false,"result":{"isError":true}}"#,
        "\n",
    ));
    let metrics = execution.metrics.unwrap();
    assert!(metrics.active_tools.is_empty());
    assert_eq!(metrics.tool_errors, 1, "only the top-level verdict is authoritative");
}

#[test]
fn codemode_live_metrics_ignore_store_and_cache_entries() {
    let mut execution = session_execution("live", "session-a", 0, 0, (0, 0));
    execution.metrics = None;
    for line in [
        r#"{"type":"entry_appended","entry":{"type":"custom","customType":"pi-n:code-mode","data":"only"}}"#,
        r#"{"type":"entry_appended","entry":{"type":"custom","customType":"codemode-store","data":{"set":{"usage":"codemode"}}}}"#,
        r#"{"type":"entry_appended","entry":{"type":"usage","kind":"cache_warm","usage":{"input":99}}}"#,
    ] {
        assert!(!append_live_output(&mut execution, &format!("{line}\n")));
        assert!(execution.metrics.is_none());
    }
    assert!(append_live_output(&mut execution, concat!(
        r#"{"type":"entry_appended","entry":{"type":"usage","kind":"codemode","usage":{"input":7,"totalTokens":7}}}"#,
        "\n",
    )));
    assert!(append_live_output(&mut execution, concat!(
        r#"{"type":"entry_appended","entry":{"type":"usage","kind":"bash","usage":{"input":5,"totalTokens":5}}}"#,
        "\n",
    )));
    assert!(append_live_output(&mut execution, concat!(
        r#"{"type":"entry_appended","entry":{"type":"usage","kind":"nested","usage":{"input":17,"totalTokens":17}}}"#,
        "\n",
    )));
    let metrics = execution.metrics.unwrap();
    assert_eq!(metrics.usage.total_tokens, 29);
    assert_eq!(metrics.assistant_messages, 0);
    assert_eq!(metrics.context_tokens, 0);
}

#[test]
fn live_output_updates_session_usage_before_the_terminal_event() {
    let mut state = Snapshot::default();
    let mut execution = session_execution("live", "session-a", 0, 0, (0, 0));
    execution.status = "running".into();
    execution.metrics = None;
    state.executions.push(execution);

    let lines = [
            "{\"type\":\"message_start\",\"message\":{\"role\":\"assistant\",\"provider\":\"p\",\"model\":\"m\",\"thinkingLevel\":\"high\"}}\n",
            "{\"type\":\"tool_execution_start\",\"toolName\":\"read\"}\n",
            "{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"usage\":{\"input\":100,\"cacheRead\":900,\"cacheWrite\":50,\"output\":10,\"totalTokens\":1060}}}\n",
            // A later turn accumulates usage while context follows its prompt.
            "{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"usage\":{\"input\":10,\"cacheRead\":1990,\"output\":5,\"totalTokens\":2005}}}\n",
        ];
    for (index, text) in lines.into_iter().enumerate() {
        apply(
            &mut state,
            &Event {
                sequence: index as i64 + 1,
                timestamp: (index as u64 + 1) * 1_000,
                kind: EventKind::Output {
                    execution_id: "live".into(),
                    text: text.into(),
                },
            },
        );
    }

    let metrics = state.executions[0].metrics.as_ref().unwrap();
    assert_eq!(metrics.model.as_deref(), Some("p/m"));
    assert_eq!(metrics.thinking_level.as_deref(), Some("high"));
    assert_eq!(metrics.assistant_messages, 2);
    assert_eq!(metrics.tools, 1);
    assert_eq!(metrics.usage.input, 110);
    assert_eq!(metrics.usage.cache_read, 2_890);
    assert_eq!(metrics.usage.cache_write, 50);
    assert_eq!(metrics.usage.output, 15);
    assert_eq!(metrics.usage.consumed_tokens, 175);
    assert_eq!(metrics.context_tokens, 2_005);
    assert_eq!(metrics.context_peak, 2_005);

    // Session details read these buckets while the terminal event is absent.
    let run = state
        .run_metrics
        .as_ref()
        .expect("live metrics must refresh Run totals");
    assert_eq!(run.session_usage["session-a"].input, 110);
    assert_eq!(run.session_usage["session-a"].consumed_tokens, 175);
    assert_eq!(run.session_context["session-a"].tokens, 2_005);
    assert_eq!(run.total_usage.consumed_tokens, 175);
    // Streaming chunks still must not become business history.
    assert!(state.events.is_empty());
}

#[test]
fn harness_settings_preserve_defaults_and_explicit_choices() {
    let legacy: Config = serde_json::from_value(serde_json::json!({
        "repository": "repo", "model": "provider/model", "maxParallel": 1
    }))
    .unwrap();
    assert!(legacy.auto_approve);
    assert!(!legacy.isolated_workspaces_enabled);
    assert!(legacy.post_task_review);
    assert!(!legacy.feedback_enabled);
    let missing_defaults: Config = serde_json::from_value(serde_json::json!({
        "repository": "repo", "model": "provider/model"
    }))
    .unwrap();
    assert_eq!(missing_defaults.max_parallel, DEFAULT_MAX_PARALLEL);
    assert_eq!(missing_defaults.max_feedback, DEFAULT_MAX_FEEDBACK);
    assert_eq!(normalize_max_parallel(0), 20);
    assert_eq!(normalize_max_parallel(1), 2);
    assert_eq!(normalize_max_parallel(2), 2);
    assert_eq!(normalize_max_parallel(8), 8);
    assert_eq!(normalize_max_parallel(20), 20);
    assert_eq!(normalize_max_parallel(24), 24);
    assert_eq!(normalize_max_parallel(40), 40);
    assert_eq!(normalize_max_parallel(99), 40);
    assert_eq!(normalize_max_feedback(0), 4);
    assert_eq!(normalize_max_feedback(1), 2);
    assert_eq!(normalize_max_feedback(2), 2);
    assert_eq!(normalize_max_feedback(8), 8);
    assert_eq!(normalize_max_feedback(24), 24);
    assert_eq!(normalize_max_feedback(40), 40);
    assert_eq!(normalize_max_feedback(99), 40);
    let disabled: Config = serde_json::from_value(serde_json::json!({
        "repository": "repo", "model": "provider/model", "maxParallel": 1,
        "autoApprove": false, "isolatedWorkspacesEnabled": true,
        "postTaskReview": false,
        "feedbackEnabled": true
    }))
    .unwrap();
    let restored: Config = serde_json::from_value(serde_json::to_value(disabled).unwrap()).unwrap();
    assert!(!restored.auto_approve);
    assert!(restored.isolated_workspaces_enabled);
    assert!(serde_json::to_value(&restored).unwrap().get("plannerWriteTools").is_none());
    assert!(!restored.post_task_review);
    assert!(restored.feedback_enabled);
}

#[test]
fn streaming_output_is_not_retained_as_business_history() {
    let mut state = Snapshot::default();
    let mut roles = BTreeMap::new();
    roles.insert(
        "planner".into(),
        PlanningRoleMetrics {
            duration_seconds: 2.0,
            ..Default::default()
        },
    );
    let planning = PlanningSummary {
        total_planning_duration: 3.0,
        roles,
        ..Default::default()
    };
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository":"repo", "model":"test/model"
    })).unwrap();
    let mut direct = Snapshot::default();

    for (sequence, timestamp, kind) in [
        (
            1,
            1_000,
            EventKind::PlanningStarted {
                goal: "test".into(),
                config: config.clone(),
                planning,
                plan_type: Some("graph".into()),
            },
        ),
        (
            2,
            2_500,
            EventKind::Output {
                execution_id: "node".into(),
                text: "first".into(),
            },
        ),
        (
            3,
            3_000,
            EventKind::Output {
                execution_id: "node".into(),
                text: "second".into(),
            },
        ),
        // Preserve the existing fallback for non-monotonic persisted timestamps.
        (
            4,
            500,
            EventKind::Output {
                execution_id: "node".into(),
                text: "third".into(),
            },
        ),
    ] {
        let opening = if sequence == 1 {
            EventKind::DirectOpened {
                goal: "test".into(), config: (&config).into(), images: None,
                literal_slash: false, origin: DirectOrigin::Standalone,
            }
        } else {
            kind.clone()
        };
        apply(&mut direct, &Event { sequence, timestamp, kind: opening });
        apply(&mut state, &Event { sequence, timestamp, kind });
        assert_eq!(state.run_metrics, Some(state.compute_run_metrics()));
        assert_eq!(direct.run_metrics, Some(direct.compute_run_metrics()));
    }
    assert_eq!(direct.events.len(), 1);
    assert_eq!(direct.run_metrics.unwrap().total_duration_seconds, 0.0);
    assert_eq!(state.events.len(), 1);
    assert_eq!(state.run_metrics.unwrap().total_duration_seconds, 0.0);
}

fn planning_turn(id: &str, input: usize, messages: usize) -> PlanningSummary {
    let mut summary = PlanningSummary {
        planning_id: id.into(),
        total_planning_duration: 1.0,
        ..Default::default()
    };
    summary.roles.insert(
        "planner".into(),
        PlanningRoleMetrics {
            assistant_messages: messages,
            usage: TokenUsage {
                input,
                total_tokens: input,
                consumed_tokens: input,
                ..Default::default()
            },
            ..Default::default()
        },
    );
    summary
}

#[test]
fn run_metrics_count_each_planning_turn() {
    let mut state = Snapshot::default();
    for (sequence, kind) in [
        (
            1,
            EventKind::PlannerWorkspaceSelected {
                planning: planning_turn("initial", 0, 0),
            },
        ),
        (
            2,
            EventKind::GraphRevised {
                graph: Some(Graph::default()),
                planning_id: "initial".into(),
                planning: planning_turn("initial", 100, 2),
                invalidated: Vec::new(),
                source_head: None,
            },
        ),
        (
            3,
            EventKind::PlannerReviewStarted {
                planning: planning_turn("review", 0, 0),
            },
        ),
        (
            4,
            EventKind::PlannerReviewFinished {
                planning: planning_turn("review", 50, 1),
                approval_required: false,
            },
        ),
    ] {
        apply(
            &mut state,
            &Event {
                sequence,
                timestamp: sequence as u64 * 1000,
                kind,
            },
        );
    }

    let metrics = state.run_metrics.as_ref().unwrap();
    assert_eq!(state.mode.compile_view().planning.as_ref().unwrap().planning_id, "review");
    assert_eq!(metrics.planning_usage.input, 150);
    assert_eq!(metrics.planning_usage.total_tokens, 150);
    assert_eq!(metrics.planning_usage.consumed_tokens, 150);
    assert_eq!(metrics.assistant_messages, 3);
    assert_eq!(metrics.planning_duration_seconds, 2.0);

    // Checkpoint replay reconstructs the same turn history from events.
    let mut replayed = Snapshot::default();
    for event in &state.events {
        apply(&mut replayed, event);
    }
    assert_eq!(replayed.compute_run_metrics(), (*metrics).clone());

    let mut loaded = state.clone();
    loaded.indexes.planning_turns.clear();
    loaded.rebuild_planning_turns();
    assert_eq!(loaded.compute_run_metrics(), (*metrics).clone());
}

fn session_execution(
    id: &str,
    session_id: &str,
    input: usize,
    output: usize,
    context: (usize, usize),
) -> Execution {
    Execution {
        merger_target: None,
        id: id.into(),
        node: "node".into(),
        revision: 1,
        attempt: 1,
        session_id: session_id.into(),
        worktree: String::new(),
        before: String::new(),
        workspace_lineage: Vec::new(),
        after: None,
        input: None,
        result: None,
        status: "completed".into(),
        output: String::new(),
        output_bytes: 0,
        pid: None,
        started_at: 0,
        completed_at: None,
        metrics: Some(ExecutionMetrics {
            usage: TokenUsage {
                input,
                output,
                total_tokens: input + output,
                consumed_tokens: input + output,
                ..Default::default()
            },
            context_tokens: context.0,
            context_peak: context.1,
            ..Default::default()
        }),
    }
}

fn session_planning_turn(id: &str, session_id: &str, input: usize, stamp: u64) -> PlanningSummary {
    let mut summary = planning_turn(id, input, 1);
    let role = summary.roles.get_mut("planner").unwrap();
    role.session_id = Some(session_id.into());
    role.last_event = Some(stamp.to_string());
    role.context_tokens = input;
    role.context_peak = input;
    summary
}

#[test]
fn session_usage_accumulates_across_a_resumed_session() {
    // A follow-up resumes the same Pi session; an edit forks a new one.
    let mut state = Snapshot {
        executions: vec![
            session_execution("first", "session-a", 100, 10, (900, 900)),
            session_execution("follow-up", "session-a", 200, 20, (2_500, 2_500)),
            session_execution("forked", "session-b", 300, 30, (700, 700)),
        ],
        ..Snapshot::default()
    };
    for (id, input, stamp) in [("initial", 40, 1_000), ("review", 60, 2_000)] {
        state.indexes.planning_turns.insert(
            id.into(),
            session_planning_turn(id, "planner-session", input, stamp),
        );
    }

    let metrics = state.compute_run_metrics();
    assert_eq!(
        metrics.session_usage.len(),
        3,
        "{:?}",
        metrics.session_usage
    );

    let resumed = &metrics.session_usage["session-a"];
    assert_eq!(resumed.input, 300);
    assert_eq!(resumed.output, 30);
    assert_eq!(resumed.total_tokens, 330);
    assert_eq!(resumed.consumed_tokens, 330);

    let forked = &metrics.session_usage["session-b"];
    assert_eq!(forked.input, 300);
    assert_eq!(forked.total_tokens, 330);

    // One Planner conversation is resumed across turns, so both turns land
    // in the same session bucket.
    let planner = &metrics.session_usage["planner-session"];
    assert_eq!(planner.input, 100);
    assert_eq!(planner.consumed_tokens, 100);

    // Per-session buckets still add up to the Run totals.
    assert_eq!(metrics.total_usage.input, 700);
    assert_eq!(
        metrics
            .session_usage
            .values()
            .map(|usage| usage.total_tokens)
            .sum::<usize>(),
        metrics.total_usage.total_tokens
    );

    // Context is a per-turn snapshot: the resumed session reports its last
    // turn, not the sum of every prompt it re-read.
    assert_eq!(
        metrics.session_context.len(),
        3,
        "{:?}",
        metrics.session_context
    );
    assert_eq!(metrics.session_context["session-a"].tokens, 2_500);
    assert_eq!(metrics.session_context["session-a"].peak, 2_500);
    assert_eq!(metrics.session_context["session-b"].tokens, 700);
    // The Planner conversation keeps one session across turns.
    assert_eq!(metrics.session_context["planner-session"].tokens, 60);
    assert_eq!(metrics.session_context["planner-session"].peak, 60);
}

#[test]
fn cache_refreshes_are_itemized_once_without_changing_context_or_fork_usage() {
    let mut state = Snapshot {
        mode: crate::model::CompileState {
            planning: Some(session_planning_turn("p", "planner", 10, 1)),
            ..Default::default()
        }.into(),
        executions: vec![
            session_execution("first", "a", 100, 10, (900, 900)),
            session_execution("second", "a", 200, 20, (2500, 2500)),
            session_execution("fork", "b", 300, 30, (700, 700)),
        ],
        ..Snapshot::default()
    };
    let before = state.compute_run_metrics();
    for id in ["planner", "a", "unrelated"] {
        state.warm_usage.insert(id.into(), TokenUsage {
            input: 1, output: 1, cache_read: 20, total_tokens: 22, consumed_tokens: 2,
            warming: Some(CacheWarming { requests: 1, input_tokens: 21, cache_read: 20,
                total_tokens: 22, consumed_tokens: 2, cost_usd: Some(0.01) }),
            ..TokenUsage::default()
        });
    }
    let after = state.compute_run_metrics();
    assert_eq!(after.total_usage.total_tokens, before.total_usage.total_tokens + 44);
    assert_eq!(after.planning_usage.warming.unwrap().requests, 1);
    assert_eq!(after.execution_usage.warming.unwrap().requests, 1);
    assert_eq!(after.total_usage.warming.unwrap().cost_usd, Some(0.02));
    assert_eq!(after.assistant_messages, before.assistant_messages);
    assert_eq!(after.session_context, before.session_context);
    assert_eq!(after.session_usage["b"], before.session_usage["b"]);
    assert!(!after.session_usage.contains_key("unrelated"));
}

#[test]
fn session_context_keeps_the_newer_turn_after_a_compaction() {
    let mut state = Snapshot::default();
    let mut first = session_execution("first", "session-a", 100, 10, (40_000, 40_000));
    first.started_at = 1_000;
    first.completed_at = Some(2_000);
    let mut compacted = session_execution("compacted", "session-a", 100, 10, (12_000, 40_000));
    compacted.started_at = 3_000;
    compacted.completed_at = Some(4_000);
    let mut legacy = session_execution("legacy", "session-a", 50, 5, (0, 0));
    legacy.started_at = 5_000;
    legacy.completed_at = Some(6_000);
    state.executions = vec![compacted, first, legacy];

    let context = &state.compute_run_metrics().session_context["session-a"];
    assert_eq!(context.tokens, 12_000);
    assert_eq!(context.peak, 40_000);
    // No recorded model means no window, never a guessed one.
    assert_eq!(context.window, None);
}

#[test]
fn persisted_metrics_require_measured_counters_including_zero() {
    let current = serde_json::to_value(ExecutionMetrics::default()).unwrap();
    assert_eq!(serde_json::from_value::<ExecutionMetrics>(current.clone()).unwrap(), ExecutionMetrics::default());
    for (field, key) in [("", "contextTokens"), ("", "contextPeak"), ("", "usage"), ("/usage", "consumedTokens")] {
        let mut incomplete = current.clone();
        incomplete.pointer_mut(field).unwrap().as_object_mut().unwrap().remove(key).unwrap();
        assert!(serde_json::from_value::<ExecutionMetrics>(incomplete).is_err(), "{key}");
    }
}

#[test]
fn usage_derives_consumption_on_ingress_and_preserves_recorded_zero() {
    let usage = TokenUsage::from_message_usage(&serde_json::json!({
        "input":100, "output":50, "cacheWrite":10, "cacheRead":900
    }));
    assert_eq!(usage.consumed_tokens, 160);
    let mut total = TokenUsage::default();
    total.accumulate(&TokenUsage { consumed_tokens: 0, ..usage });
    assert_eq!(total.consumed_tokens, 0);
}

#[test]
fn record_context_usage_returns_false_when_values_are_unchanged() {
    let mut tokens = 0;
    let mut peak = 0;
    let mut snapshot = None;
    let sample = serde_json::json!({
        "type": "pi_n_context_usage",
        "tokens": 1000,
        "window": 512000,
    });
    assert!(record_context_usage(
        &sample,
        &mut tokens,
        &mut peak,
        &mut snapshot
    ));
    assert!(
        !record_context_usage(&sample, &mut tokens, &mut peak, &mut snapshot),
        "identical context usage must not trigger duplicate progress events"
    );
    let next = serde_json::json!({
        "type": "pi_n_context_usage",
        "tokens": 1500,
        "window": 512000,
    });
    assert!(record_context_usage(
        &next,
        &mut tokens,
        &mut peak,
        &mut snapshot
    ));
    assert_eq!(tokens, 1500);
    assert_eq!(peak, 1500);
}

#[test]
fn node_edit_replay_separates_the_cut_from_the_pending_writer() {
    let attempt = |id, session| session_execution(id, session, 0, 0, (0, 0));
    let mut peer = attempt("peer", "repair");
    peer.node = "other".into();
    let mut writer = attempt("writer", "repair");
    writer.before = "prepared".into();
    writer.after = Some("fixed".into());
    let mut state = Snapshot {
        lifecycle: RunState::fixture("completed", true),
        executions: vec![
            attempt("prefix", "old"),
            attempt("cut", "old"),
            peer,
            attempt("fork", "repair"),
            writer,
        ],
        ..Snapshot::default()
    };
    state.nodes.insert(
        "node".into(),
        NodeState {
            head: Some("fixed".into()),
            ..NodeState::default()
        },
    );
    let new = attempt("not-started", "new");
    assert_eq!(state.node_session_origin(&new).id, new.id);
    let edit = |sequence, end| serde_json::json!({
        "type":"conversation_edited", "sequence":sequence, "timestamp":1,
        "nodes":["node"], "target":"node", "instruction":"edited", "old_instruction":"old",
        "from_execution_id":"cut", "from_event_sequence":1, "from_output_offset":end,
        "writer_execution_id":"writer", "retained_steer_sequences":[], "first_turn":false
    });
    for (sequence, end) in [(10, 42), (11, 17)] {
        let mut event = edit(sequence, end);
        // A second edit cannot reclassify a still-pending graph dispatch.
        event["source_direct"] = (sequence == 11).into();
        apply(&mut state, &serde_json::from_value(event).unwrap());
        state = serde_json::from_slice(&serde_json::to_vec(&state).unwrap()).unwrap();
        assert!(!state.nodes["node"].turn.standalone());
        let writer = state.node_edit_writer("node").unwrap();
        assert_eq!(writer.id, "writer");
        assert_eq!(state.node_session_origin(writer).id, "fork");
        assert_eq!(state.nodes["node"].head.as_deref(), Some("fixed"));
        assert_eq!(state.latest_attempt("node").unwrap().id, "prefix");
        assert_eq!(state.superseded_execution_ids, ["cut", "fork", "writer"]);
        assert_eq!(state.execution_branch().retained_end("cut"), Some(end));
        assert_eq!(state.execution_branch().retained_end("writer"), None);
    }

    let mut stale = state.clone();
    stale.nodes.get_mut("node").unwrap().turn.edit("cut".into(), crate::model::TurnIntent::Scheduled);
    assert!(stale.node_edit_writer("node").is_none());

    for invalid in [Some("unknown"), Some("peer"), Some("fork"), None] {
        let mut broken = state.clone();
        let mut event = edit(12, 8);
        event["writer_execution_id"] = serde_json::json!(invalid);
        apply(&mut broken, &serde_json::from_value(event).unwrap());
        assert!(broken.node_edit_writer("node").is_none(), "{invalid:?}");
        assert_eq!(broken.execution_branch().retained_end("cut"), Some(8));
    }
    apply(
        &mut state,
        &Event {
            sequence: 12,
            timestamp: 1,
            kind: EventKind::Started {
                execution: attempt("next", "repair"),
                message_sequences: None,
                fresh_restart: false,
            },
        },
    );
    assert!(state.nodes["node"].turn.edit_execution_id().is_none());
    assert_eq!(state.node_edit_writer("node").unwrap().id, "next");
}

#[test]
fn same_session_edit_uses_the_cut_attempt_and_requires_a_retained_index() {
    let mut state = Snapshot {
        executions: ["first", "second", "third"]
            .map(|id| session_execution(id, "same", 0, 0, (0, 0)))
            .into(),
        ..Snapshot::default()
    };
    state.nodes.insert("node".into(), NodeState::default());
    let mut payload = serde_json::json!({
        "type":"conversation_edited", "sequence":4, "timestamp":1,
        "nodes":["node"], "target":"node", "instruction":"edited", "old_instruction":"old",
        "from_execution_id":"second", "from_event_sequence":2, "first_turn":false
    });
    assert!(serde_json::from_value::<Event>(payload.clone()).is_err());
    payload["retained_steer_sequences"] = serde_json::json!([]);
    let edit: Event = serde_json::from_value(payload).unwrap();
    assert!(serde_json::to_value(&edit)
        .unwrap()
        .get("writer_execution_id")
        .is_none());
    apply(&mut state, &edit);
    let writer = state.node_edit_writer("node").unwrap();
    assert_eq!(writer.id, "second");
    assert_eq!(state.node_session_origin(writer).id, "first");
}

#[test]
fn graph_revised_omits_unchanged_graph_and_preserves_state_on_replay() {
    let event = EventKind::GraphRevised {
        graph: None,
        planning_id: "review-1".into(),
        planning: planning_turn("review-1", 50, 1),
        invalidated: vec![],
        source_head: None,
    };
    let encoded = serde_json::to_value(&event).unwrap();
    assert!(
        encoded.get("graph").is_none(),
        "unchanged graph_revised must omit graph JSON: {encoded}"
    );
    let decoded: EventKind = serde_json::from_value(encoded).unwrap();

    let original_graph = Graph {
        nodes: vec![Node {
            isolated_workspace: None,
            id: "worker".into(),
            task: "do work".into(),
        }],
        edges: vec![],
    };
    let mut state = Snapshot {
        mode: crate::model::CompileState {
            graph: original_graph.clone(),
            ..Default::default()
        }.into(),
        lifecycle: crate::model::RunState::fixture("completed", true),
        ..Snapshot::default()
    };
    state.nodes.insert(
        "worker".into(),
        NodeState {
            status: "completed".into(),
            ..NodeState::default()
        },
    );
    apply(
        &mut state,
        &Event {
            sequence: 10,
            timestamp: 100,
            kind: decoded,
        },
    );
    assert_eq!(state.mode.compile_view().graph, original_graph);
    assert_eq!(state.phase, "completed");
    assert_eq!(state.mode.compile_view().planning_id.as_deref(), Some("review-1"));
}
