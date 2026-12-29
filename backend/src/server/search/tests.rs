use super::*;
use crate::model::{Config, Execution, Graph, Node, PlanningSummary};
use crate::store::Store;
use crate::snapshot_view::snapshot_metadata;
use serde_json::json;

fn test_config(repo: &str) -> Config {
    serde_json::from_value(serde_json::json!({
        "repository": repo,
        "model": "test/model",
        "maxParallel": 1
    }))
    .unwrap()
}

fn test_execution(id: &str, node: &str, started_at: u64, completed_at: Option<u64>) -> Execution {
    serde_json::from_value(serde_json::json!({
        "id": id,
        "node": node,
        "attempt": 1,
        "revision": 1,
        "sessionId": "",
        "before": "",
        "after": null,
        "worktree": "",
        "status": "completed",
        "startedAt": started_at,
        "completedAt": completed_at
    }))
    .unwrap()
}

#[test]
#[ignore = "local projection timing probe; run with --ignored --nocapture"]
fn conversation_projection_baseline() {
    use std::time::Instant;

    let root = tempfile::tempdir().unwrap();
    let db = root.path().join("events.sqlite");
    let mut store = Store::open(&db).unwrap();
    let mut state = Snapshot {
        run_id: "long".into(),
        ..Default::default()
    };
    let mut events = vec![EventKind::Created {
        goal: "opening".into(),
        graph: Graph::default(),
        config: test_config("/repo"),
        planning_id: None,
        planning: None,
    }];
    for i in 0..256 {
        let mut planning = PlanningSummary {
            planning_id: format!("turn-{i}"),
            goal: Some(format!("follow-up {i}")),
            ..Default::default()
        };
        planning.roles.insert("planner".into(), crate::model::PlanningRoleMetrics {
            session_id: Some("resumed".into()), ..Default::default()
        });
        events.push(EventKind::PlannerWorkspaceSelected { planning: planning.clone() });
        events.push(EventKind::PlannerTurnProgress { planning: planning.clone() });
        planning.roles.get_mut("planner").unwrap().assistant_messages = 1;
        events.push(EventKind::GraphRevised {
            graph: None, planning_id: planning.planning_id.clone(), planning,
            invalidated: vec![], source_head: None,
        });
    }
    store.append_batch(&mut state, events).unwrap();
    Connection::open(&db)
        .unwrap()
        .execute("DELETE FROM checkpoints", [])
        .unwrap();
    let mut search = Vec::new();
    let mut replay = Vec::new();
    for round in 0..21 {
        forget_search_index(&db);
        crate::store::forget_catalog(&db);
        let start = Instant::now();
        let result = search_workspace_root(root.path(), "/repo", "follow-up 255", RoleFilter::User, 1)
            .unwrap();
        let search_us = start.elapsed().as_micros();
        assert_eq!(result.matches[0].snippet_match, "follow-up 255");
        let start = Instant::now();
        let loaded = store.load("long").unwrap();
        let replay_us = start.elapsed().as_micros();
        assert_eq!(loaded.events.len(), state.events.len());
        assert_eq!(loaded.run_metrics, state.run_metrics);
        if round > 0 {
            search.push(search_us);
            replay.push(replay_us);
        }
    }
    forget_search_index(&db);
    crate::store::forget_catalog(&db);
    for (name, mut samples) in [("cold_user_search", search), ("full_replay", replay)] {
        samples.sort_unstable();
        println!("{name} median_us={} p95_us={}", (samples[9] + samples[10]) / 2, samples[18]);
    }
}

#[test]
fn warmup_yields_between_logs_in_one_run() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let db = root.join("events.sqlite");
    let _store = Store::open(&db).unwrap();
    let index = Mutex::new(SearchIndex::open(&db).unwrap());
    let mut query = SearchRead::new(&index);
    let run = loading::Run { id: "run", revision: None };
    let data = RunSearchData {
        user_messages: vec![],
        executions: ["first", "second"]
            .map(|id| ExecSearchTarget {
                execution_id: id.into(),
                source_kind: "node",
                node: None,
                end_offset: None,
                recorded_bytes: 0,
                timestamp: None,
            })
            .into(),
        planners: ["plan-a", "plan-b"]
            .map(|id| PlannerSearchTarget {
                id: id.into(),
                timestamp: None,
                end_offset: None,
            })
            .into(),
    };
    for target in &data.planners {
        let id = &target.id;
        fs::create_dir(root.join(id)).unwrap();
        fs::write(root.join(id).join("planner.jsonl"), "").unwrap();
    }
    for (allowed, executions, planners) in [(1, 1, 0), (3, 2, 1), (4, 2, 2)] {
        let mut remaining = 0..allowed;
        warm_run_logs(&mut query, run, &data, Some(root), true, || {
            remaining.next().is_none()
        }).unwrap();
        let index = index.lock().unwrap();
        assert_eq!(
            (index.executions.len(), index.planners.len()),
            (executions, planners)
        );
    }
}

#[test]
fn search_cache_budget_includes_run_messages_and_keeps_oversized_results_searchable() {
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("events.sqlite");
    let store = Store::open(&db).unwrap();
    let repo = temp.path().join("repo");
    fs::create_dir(&repo).unwrap();
    let repo = repo.to_string_lossy().to_string();
    let planning_id = "cache-budget-planner";
    let mut state = Snapshot {
        run_id: "cache-budget-run".into(),
        ..Default::default()
    };
    store
        .append(
            &mut state,
            EventKind::Created {
                goal: format!("userneedle {}", "x".repeat(4096)),
                graph: Graph {
                    nodes: vec![Node {
                        isolated_workspace: None,
                        id: "task".into(),
                        task: "work".into(),
                    }],
                    edges: vec![],
                },
                config: test_config(&repo),
                planning_id: Some(planning_id.into()),
                planning: Some(PlanningSummary {
                    planning_id: planning_id.into(),
                    ..Default::default()
                }),
            },
        )
        .unwrap();
    store
        .append(
            &mut state,
            EventKind::Started {
                execution: test_execution("cache-budget-exec", "task", 1, Some(2)),
                message_sequences: None,
                fresh_restart: false,
            },
        )
        .unwrap();
    let log = |needle: &str| {
        format!(
            "{}\n",
            serde_json::json!({"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":format!("{needle} {}", "x".repeat(4096))}]}})
        )
    };
    store
        .append(
            &mut state,
            EventKind::Output {
                execution_id: "cache-budget-exec".into(),
                text: log("executionneedle"),
            },
        )
        .unwrap();
    let planning = temp.path().join("planning").join(planning_id);
    fs::create_dir_all(&planning).unwrap();
    fs::write(planning.join("planner.jsonl"), log("plannerneedle")).unwrap();
    let index = search_index_for(&db).unwrap();
    index.lock().unwrap().cache_budget = 1024;
    for needle in ["userneedle", "executionneedle", "plannerneedle"] {
        let result =
            search_workspace_root(temp.path(), &repo, needle, RoleFilter::All, 50).unwrap();
        assert_eq!(
            result.matches.len(),
            1,
            "eviction must not hide the current {needle} result"
        );
        assert!(
            index.lock().unwrap().cached_bytes <= 1024,
            "every retained cache category must obey the shared budget"
        );
    }
    // Several individually cacheable Runs must participate in eviction too;
    // rejecting only a single oversized entry does not bound this case.
    index.lock().unwrap().cache_budget = 8192;
    for i in 0..32 {
        let mut small = Snapshot {
            run_id: format!("small-cache-{i}"),
            ..Default::default()
        };
        store
            .append(
                &mut small,
                EventKind::Created {
                    goal: format!("smallneedle {}", "x".repeat(128)),
                    graph: Graph {
                        nodes: vec![],
                        edges: vec![],
                    },
                    config: test_config(&repo),
                    planning_id: None,
                    planning: None,
                },
            )
            .unwrap();
    }
    let small =
        search_workspace_root(temp.path(), &repo, "smallneedle", RoleFilter::User, 50).unwrap();
    assert_eq!(small.matches.len(), 32);
    let used = index.lock().unwrap().cached_bytes;
    assert!(
        used > 0 && used <= 8192,
        "small entries must remain cached within budget"
    );
    forget_search_index(&db);
    crate::store::forget_catalog(&db);
}

#[test]
fn extractor_keeps_only_assistant_plain_text_and_ignores_tools_and_thinking() {
    let log = [
            r#"{"type":"message_start","message":{"role":"user","content":"secret_user_prompt"}}"#,
            r#"{"type":"message_start","message":{"role":"assistant","content":[]}}"#,
            r#"{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"secret_thinking_token"}}"#,
            r#"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"<think>inline_secret_thought</think>Hello "}}"#,
            r#"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Pi^n!"}}"#,
            r#"{"type":"tool_execution_start","toolCallId":"t1","toolName":"bash","args":{"command":"echo secret_tool_arg"}}"#,
            r#"{"type":"tool_execution_end","toolCallId":"t1","toolName":"bash","result":{"content":[{"type":"text","text":"secret_tool_output"}]}}"#,
            r#"{"type":"message_end","message":{"role":"assistant","content":[{"type":"thinking","thinking":"secret_thinking_block"},{"type":"text","text":"<think>inline_secret_thought</think>Hello Pi^n!"},{"type":"toolCall","id":"t1","name":"bash","arguments":{"command":"echo secret_tool_arg"}}]}}"#,
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"t1","toolName":"bash","content":[{"type":"text","text":"secret_tool_result"}]}}"#,
            r#"{"type":"extension_error","message":"secret_extension_error"}"#,
            r#"[stderr] secret_stderr_line"#,
            r#"raw_stdout_not_json"#,
            r#"── Final response ──"#,
            r#"Hello Pi^n!"#,
        ]
        .join("\n");

    let mut extractor = AssistantTextExtractor::default();
    for line in log.lines() {
        extractor.push_line(line);
    }
    let texts = extractor.finish();
    assert_eq!(texts, vec!["Hello Pi^n!"]);
}

#[test]
fn extractor_keeps_thinking_tag_examples_in_markdown_code() {
    let mut extractor = AssistantTextExtractor::default();
    let chunks = [
        "| `", "<think>", "` | result |\n`", "``xml\n<thought>\n```\n",
        "<think>private `</think>` still private</think>done",
    ];
    for delta in chunks {
        let event = serde_json::json!({
            "type": "message_update",
            "assistantMessageEvent": { "type": "text_delta", "delta": delta },
        });
        extractor.push_line(&event.to_string());
    }
    let expected = "| `<think>` | result |\n```xml\n<thought>\n```\ndone";
    assert_eq!(extractor.finish(), vec![expected]);
    assert_eq!(InlineText::visible_text(chunks.concat()), expected);
}

#[test]
fn extractor_keeps_inline_examples_but_not_reasoning_across_frame_boundaries() {
    let code = "中文\n```markdown\n    ```\n<thought>\n```\n```<think>``` ";
    let source = format!("{code}<think>private `</think>` note</think>answer <th");
    let expected = format!("{code}answer <th");
    let mut extractor = AssistantTextExtractor::default();
    for ch in source.chars() {
        let event = serde_json::json!({
            "type": "message_update",
            "assistantMessageEvent": { "type": "text_delta", "delta": ch },
        });
        extractor.push_line(&event.to_string());
    }
    assert_eq!(extractor.finish(), vec![expected.as_str()]);
    assert_eq!(InlineText::visible_text(source), expected);
}

#[test]
fn extractor_resolves_partial_tags_before_indexing_terminal_or_fallback_text() {
    let mut extractor = AssistantTextExtractor::default();
    for line in [
        r#"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"<thi"}}"#,
        r#"{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"<think>private</think>"}]}}"#,
        "── Final response ──",
        "<think>```xml",
        "</think>",
        "```</think>Visible `<think>`",
    ] {
        extractor.push_line(line);
    }
    assert_eq!(extractor.finish(), vec!["Visible `<think>`"]);
}

#[test]
fn extractor_keeps_source_examples_inside_the_final_answer() {
    let answer = concat!(
        "Example\n",
        r#"{"type":"pi_n_planning_source","planningId":"example"}"#, "\n",
        r#"{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"inner"}]}}"#,
    );
    for streamed in [true, false] {
        let mut extractor = AssistantTextExtractor::default();
        if streamed {
            extractor.push_line(&serde_json::json!({"type":"message_end",
                "message":{"role":"assistant","content":[{"type":"text","text":answer}]}}).to_string());
        }
        extractor.push_line(crate::transcript::FINAL_RESPONSE_MARKER);
        for line in answer.lines() { extractor.push_line(line); }
        assert_eq!(extractor.finish(), [answer]);
    }
}

#[test]
fn extractor_keeps_partial_streamed_text_when_aborted_without_message_end() {
    let log = [
            r#"{"type":"message_start","message":{"role":"assistant","content":[]}}"#,
            r#"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Partial answer "}}"#,
            r#"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"before abort"}}"#,
            r#"{"type":"pi_n_process_exited","code":1}"#,
        ]
        .join("\n");

    let mut extractor = AssistantTextExtractor::default();
    for line in log.lines() {
        extractor.push_line(line);
    }
    assert_eq!(extractor.finish(), vec!["Partial answer before abort"]);
}

#[test]
fn clean_user_message_strips_attachments_but_preserves_quoted_markers() {
    let raw = concat!(
            "@/tmp/data/attachment-inputs/11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222/spec.pdf ",
            "帮我检查这个逻辑\n\n",
            "<pi-n-steer-id>11111111-1111-1111-1111-111111111111</pi-n-steer-id>"
        );
    assert_eq!(
        clean_user_message(raw),
        "帮我检查这个逻辑\n\n<pi-n-steer-id>11111111-1111-1111-1111-111111111111</pi-n-steer-id>"
    );
}

#[test]
fn clean_user_message_preserves_literal_markers_in_long_pasted_text() {
    let emails = "用户@example.org <name> @team ".repeat(2048);
    let raw = format!("{emails}<file name=\"data\">hidden@domain</file> 末尾 <file name=\"unfinished\"");
    assert_eq!(clean_user_message(&raw), raw);
}

#[test]
fn clean_user_message_keeps_file_and_mention_boundaries_independent() {
    let path = "@/tmp/attachment-inputs/11111111-1111-1111-1111-111111111111/a.txt";
    let file = "<file name=\"a\">hidden@domain</file>";
    let raw = format!("前@{file}中 {path} {file}后 <file name=\"literal\" {path} @用户");
    assert_eq!(clean_user_message(&raw), format!("前@{file}中 {file}后 <file name=\"literal\" @用户"));
}

#[test]
fn search_log_lines_join_chunks_and_respect_utf8_edit_boundaries() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("events.sqlite");
    let _store = Store::open(&path).unwrap();
    let db = Connection::open(&path).unwrap();
    let mut offset = 0;
    for text in ["首行\n跨", "块\n尾部"] {
        db.execute(
            "INSERT INTO execution_logs(run_id,execution_id,offset,bytes,text) VALUES('r','e',?1,?2,?3)",
            params![offset, text.len(), text],
        ).unwrap();
        offset += text.len();
    }
    let lines = |end| {
        let mut lines = Vec::new();
        visit_execution_lines(&db, "r", "e", end, |line| lines.push(line.to_owned())).unwrap();
        lines
    };
    assert_eq!(lines(None), ["首行", "跨块", "尾部"]);
    assert_eq!(lines(Some(offset - 1)), ["首行", "跨块", "尾"]);
}

#[test]
fn search_scopes_to_workspace_and_searches_user_and_assistant_plain_text_only() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let db = root.join("events.sqlite");
    let store = Store::open(&db).unwrap();

    let repo_a = temp.path().join("workspace-a");
    let repo_b = temp.path().join("workspace-b");
    fs::create_dir_all(&repo_a).unwrap();
    fs::create_dir_all(&repo_b).unwrap();
    let repo_a_str = repo_a.to_string_lossy().to_string();
    let repo_b_str = repo_b.to_string_lossy().to_string();

    // Run 1 in workspace A (graph with planner + node + execution log)
    let mut s1 = Snapshot {
        run_id: "run-a-1".into(),
        ..Default::default()
    };
    let planning_id = "11111111-1111-1111-1111-111111111111".to_string();
    store
        .append(
            &mut s1,
            EventKind::Created {
                goal: "<file name=\"a.txt\">ignored_attachment_word</file>\n\n优化数据库查询性能".into(),
                graph: Graph {
                    nodes: vec![Node {
                        isolated_workspace: None,
                        id: "db-opt".into(),
                        task: "ignored_node_task_word".into(),
                    }],
                    edges: vec![],
                },
                config: test_config(&repo_a_str),
                planning_id: Some(planning_id.clone()),
                planning: Some(PlanningSummary {
                    planning_id: planning_id.clone(),
                    goal: Some("优化数据库查询性能".into()),
                    ..Default::default()
                }),
            },
        )
        .unwrap();
    store
        .append(
            &mut s1,
            EventKind::Started {
                execution: test_execution("exec-a-1", "db-opt", 1000, Some(2000)),
                message_sequences: None,
                fresh_restart: false,
            },
        )
        .unwrap();
    store
        .append(
            &mut s1,
            EventKind::Steered {
                identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
                execution_id: "exec-a-1".into(),
                node: "db-opt".into(),
                instruction: "请顺便加上复合索引".into(),
                request_id: "req-1".into(),
                images: None,
            },
        )
        .unwrap();
    // Automated feedback (human: false) must NOT be indexed as user text.
    store
        .append(
            &mut s1,
            EventKind::Invalidated {
                identity: None,
                replaces_sequence: None,
                prepared_session: None,
                nodes: vec!["db-opt".into()],
                target: "db-opt".into(),
                instruction: "automated_feedback_only_word".into(),
                literal_slash: false,
                human: false,
                request_id: None,
                images: None,
                workspace: None,
                source_direct: false,
            },
        )
        .unwrap();
    store
            .append(
                &mut s1,
                EventKind::Output {
                    execution_id: "exec-a-1".into(),
                    text: [
                        r#"{"type":"message_end","message":{"role":"assistant","content":[{"type":"thinking","thinking":"secret_thinking_only"},{"type":"text","text":"已完成索引优化，查询耗时降低了 80%。"},{"type":"toolCall","id":"c1","name":"bash","arguments":{"command":"secret_tool_only"}}]}}"#,
                        r#"{"type":"tool_execution_end","toolCallId":"c1","toolName":"bash","result":{"content":[{"type":"text","text":"secret_tool_result_only"}]}}"#,
                    ]
                    .join("\n")
                        + "\n",
                },
            )
            .unwrap();

    // Planner log for run-a-1
    let plan_dir = root.join("planning").join(&planning_id);
    fs::create_dir_all(&plan_dir).unwrap();
    fs::write(
            plan_dir.join("planner.jsonl"),
            r#"{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"我已规划好数据库优化节点。"}]}}"#,
        )
        .unwrap();
    // Partition log must be ignored!
    fs::write(
            plan_dir.join("partition.jsonl"),
            r#"{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"partition_only_word"}]}}"#,
        )
        .unwrap();

    // Run 2 in workspace B (must NOT leak into workspace A search)
    let mut s2 = Snapshot {
        run_id: "run-b-1".into(),
        ..Default::default()
    };
    store
        .append(
            &mut s2,
            EventKind::Created {
                goal: "优化数据库查询性能 workspace B".into(),
                graph: Graph {
                    nodes: vec![],
                    edges: vec![],
                },
                config: test_config(&repo_b_str),
                planning_id: None,
                planning: None,
            },
        )
        .unwrap();

    // Search in workspace A for "数据库" -> returns one conversation candidate for run-a-1, NOT workspace B
    let res = search_workspace_root(root, &repo_a_str, "数据库", RoleFilter::All, 50).unwrap();
    assert_eq!(res.matched_conversations, 1);
    assert_eq!(res.matches.len(), 1);
    assert_eq!(res.matches[0].run_id, "run-a-1");
    assert!(!res.truncated);

    // Search for user-only phrase (from steer) and assistant-only phrase (from node reply & planner reply)
    let user_hit =
        search_workspace_root(root, &repo_a_str, "复合索引", RoleFilter::All, 50).unwrap();
    assert_eq!(user_hit.matches.len(), 1);
    assert_eq!(user_hit.matches[0].run_id, "run-a-1");
    assert_eq!(user_hit.matches[0].role, "user");

    let node_reply_hit =
        search_workspace_root(root, &repo_a_str, "查询耗时降低了", RoleFilter::All, 50).unwrap();
    assert_eq!(node_reply_hit.matches.len(), 1);
    assert_eq!(node_reply_hit.matches[0].run_id, "run-a-1");
    assert_eq!(node_reply_hit.matches[0].role, "assistant");

    let planner_reply_hit = search_workspace_root(
        root,
        &repo_a_str,
        "规划好数据库优化节点",
        RoleFilter::All,
        50,
    )
    .unwrap();
    assert_eq!(planner_reply_hit.matches.len(), 1);
    assert_eq!(planner_reply_hit.matches[0].run_id, "run-a-1");
    assert_eq!(planner_reply_hit.matches[0].role, "assistant");

    assert_eq!(search_workspace_root(root, &repo_a_str, "ignored_attachment_word", RoleFilter::User, 50)
        .unwrap().matches.len(), 1, "literal XML is authored text");
    for ignored in [
        "ignored_node_task_word",
        "automated_feedback_only_word",
        "secret_thinking_only",
        "secret_tool_only",
        "secret_tool_result_only",
        "partition_only_word",
    ] {
        let empty = search_workspace_root(root, &repo_a_str, ignored, RoleFilter::All, 50).unwrap();
        assert!(
            empty.matches.is_empty(),
            "expected no matches for ignored content `{ignored}`, got {:?}",
            empty.matches
        );
    }

    // Role filter: user only vs assistant only
    let user_only = search_workspace_root(root, &repo_a_str, "索引", RoleFilter::User, 50).unwrap();
    assert_eq!(user_only.matches.len(), 1);
    assert_eq!(user_only.matches[0].role, "user");

    let assistant_only =
        search_workspace_root(root, &repo_a_str, "索引", RoleFilter::Assistant, 50).unwrap();
    assert_eq!(assistant_only.matches.len(), 1);
    assert_eq!(assistant_only.matches[0].role, "assistant");

    crate::store::forget_catalog(&db);
}

#[test]
fn search_excludes_withdrawn_steers_and_deleted_runs() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let db = root.join("events.sqlite");
    let store = Store::open(&db).unwrap();

    let repo = temp.path().join("workspace-c");
    fs::create_dir_all(&repo).unwrap();
    let repo_str = repo.to_string_lossy().to_string();

    let mut s1 = Snapshot {
        run_id: "run-c-1".into(),
        ..Default::default()
    };
    store
        .append(
            &mut s1,
            EventKind::DirectOpened {
                goal: "修复登录按钮样式".into(),
                config: test_config(&repo_str).into(),
                origin: crate::model::DirectOrigin::Standalone,
                literal_slash: false,
                images: None,
            },
        )
        .unwrap();
    store
        .append(
            &mut s1,
            EventKind::Started {
                execution: test_execution("exec-c-1", "task", 1000, None),
                message_sequences: None,
                fresh_restart: false,
            },
        )
        .unwrap();
    store
        .append(
            &mut s1,
            EventKind::Steered {
                identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
                execution_id: "exec-c-1".into(),
                node: "task".into(),
                instruction: "withdrawn_secret_steer".into(),
                request_id: "req-w".into(),
                images: None,
            },
        )
        .unwrap();
    let steer_seq = s1.events.last().unwrap().sequence;
    store
        .append(
            &mut s1,
            EventKind::SteersWithdrawn {
                execution_id: "unrelated".into(),
                message_sequences: vec![steer_seq],
            },
        )
        .unwrap();
    assert_eq!(
        search_workspace_root(
            root,
            &repo_str,
            "withdrawn_secret_steer",
            RoleFilter::All,
            50
        )
        .unwrap()
        .matches
        .len(),
        1,
        "another execution cannot withdraw this request"
    );
    store.append(&mut s1, EventKind::NodeSteerStatus {
        execution_id: "exec-c-1".into(), request_id: "req-w".into(),
        status: DeliveryStatus::Withdrawn, error: None,
    }).unwrap();
    store
        .append(
            &mut s1,
            EventKind::SteersWithdrawn {
                execution_id: "exec-c-1".into(),
                message_sequences: vec![steer_seq],
            },
        )
        .unwrap();

    let withdrawn = search_workspace_root(
        root,
        &repo_str,
        "withdrawn_secret_steer",
        RoleFilter::All,
        50,
    )
    .unwrap();
    assert!(withdrawn.matches.is_empty());

    let serial = search_workspace_root(root, &repo_str, "登录按钮", RoleFilter::All, 50).unwrap();
    assert_eq!(serial.matches.len(), 1);
    assert_eq!(serial.matches[0].source_kind, "serial");
    assert_eq!(serial.matches[0].node, None);

    store.delete_run("run-c-1").unwrap();
    let after_delete =
        search_workspace_root(root, &repo_str, "登录按钮", RoleFilter::All, 50).unwrap();
    assert!(after_delete.matches.is_empty());

    crate::store::forget_catalog(&db);
}

#[test]
fn search_respects_conversation_edited_output_prefix_and_excludes_abandoned_suffix() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let db = root.join("events.sqlite");
    let store = Store::open(&db).unwrap();

    let repo = temp.path().join("workspace-d");
    fs::create_dir_all(&repo).unwrap();
    let repo_str = repo.to_string_lossy().to_string();

    let mut s1 = Snapshot {
        run_id: "run-d-1".into(),
        ..Default::default()
    };
    store
        .append(
            &mut s1,
            EventKind::DirectOpened {
                goal: "第一轮提问".into(),
                config: test_config(&repo_str).into(),
                origin: crate::model::DirectOrigin::Standalone,
                literal_slash: false,
                images: None,
            },
        )
        .unwrap();
    store
        .append(
            &mut s1,
            EventKind::Started {
                execution: test_execution("exec-d-1", "task", 1000, Some(2000)),
                message_sequences: None,
                fresh_restart: false,
            },
        )
        .unwrap();
    let turn1 = "{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"保留的第一轮回复\"}]}}\n";
    let turn2 = "{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"被编辑替换掉的旧回复\"}]}}\n";
    // The event owns the receipt set even if the logged text was transformed.
    let user = "{\"type\":\"message_start\",\"message\":{\"role\":\"user\",\"content\":\"changed\"},\"piNRequestId\":\"kept\"}\n";
    store.append(&mut s1, EventKind::Steered {
        identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
        execution_id: "exec-d-1".into(), node: "task".into(), request_id: "kept".into(),
        instruction: "retained-original".into(), images: None,
    }).unwrap();
    let kept_sequence = s1.events.last().unwrap().sequence;
    let cutoff = user.len() + turn1.len();
    store
        .append(
            &mut s1,
            EventKind::Output {
                execution_id: "exec-d-1".into(),
                text: format!("{user}{turn1}{turn2}"),
            },
        )
        .unwrap();
    store
        .append(
            &mut s1,
            EventKind::Steered {
                identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
                execution_id: "exec-d-1".into(),
                node: "task".into(),
                instruction: "被替换的旧追问".into(),
                request_id: "req-old".into(),
                images: None,
            },
        )
        .unwrap();
    let old_seq = s1.events.last().unwrap().sequence;
    store
        .append(
            &mut s1,
            EventKind::ConversationEdited {
                literal_slash: false,
                nodes: vec!["task".into()],
                target: "task".into(),
                instruction: "编辑后的新追问".into(),
                images: None,
                writer_execution_id: None,
                session_cut: None,
                from_execution_id: "exec-d-1".into(),
                from_event_sequence: old_seq,
                from_output_offset: Some(cutoff),
                retained_steer_sequences: vec![kept_sequence],
                old_instruction: "被替换的旧追问".into(),
                first_turn: false,
                selected_version: None,
                source_direct: false,
            },
        )
        .unwrap();

    let mut invalid = serde_json::to_value(&s1.events.last().unwrap().kind).unwrap();
    invalid.as_object_mut().unwrap().remove("retained_steer_sequences");
    assert!(serde_json::from_value::<EventKind>(invalid).is_err());
    assert_eq!(search_workspace_root(root, &repo_str, "retained-original", RoleFilter::User, 50)
        .unwrap().matches.len(), 1);
    let kept =
        search_workspace_root(root, &repo_str, "保留的第一轮回复", RoleFilter::All, 50).unwrap();
    assert_eq!(kept.matches.len(), 1);
    assert_eq!(kept.matches[0].role, "assistant");

    // Edited replacement user message IS searchable
    let edited =
        search_workspace_root(root, &repo_str, "编辑后的新追问", RoleFilter::All, 50).unwrap();
    assert_eq!(edited.matches.len(), 1);
    assert_eq!(edited.matches[0].role, "user");

    // Abandoned suffix and old replaced steer are NOT searchable
    let abandoned_reply =
        search_workspace_root(root, &repo_str, "被编辑替换掉的旧回复", RoleFilter::All, 50)
            .unwrap();
    assert!(abandoned_reply.matches.is_empty());
    let abandoned_user =
        search_workspace_root(root, &repo_str, "被替换的旧追问", RoleFilter::All, 50).unwrap();
    assert!(abandoned_user.matches.is_empty());

    crate::store::forget_catalog(&db);
}

#[test]
fn search_and_publication_keep_only_retained_execution_steers_after_replay() {
    use crate::server::publication_driver::merger_query;
    let root = tempfile::tempdir().unwrap();
    let db = root.path().join("events.sqlite");
    let store = Store::open(&db).unwrap();
    let mut state = Snapshot { run_id: "cuts".into(), ..Default::default() };
    store.append(&mut state, EventKind::Created {
        goal: "opening".into(),
        graph: Graph {
            nodes: vec![Node { isolated_workspace: None, id: "task".into(), task: "opening".into() }],
            ..Default::default()
        },
        config: test_config("/repo"), planning_id: None, planning: None,
    }).unwrap();
    let start = |s: &mut Snapshot, id: &str, session: &str, fresh_restart| {
        let mut execution = test_execution(id, "task", 10, Some(20));
        execution.session_id = session.into();
        store.append(s, EventKind::Started { execution, message_sequences: None, fresh_restart }).unwrap();
        s.events.last().unwrap().sequence
    };
    let send = |s: &mut Snapshot, owner: &str, request: &str, text: &str| {
        store.append(s, EventKind::Steered {
            identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
            execution_id: owner.into(), node: "task".into(), request_id: request.into(),
            instruction: text.into(), images: None,
        }).unwrap();
        s.events.last().unwrap().sequence
    };
    let edit = |s: &mut Snapshot, id: &str, start, end, retained| {
        store.append(s, EventKind::ConversationEdited {
            literal_slash: false, target: "task".into(), nodes: vec!["task".into()],
            instruction: format!("edit-{id}"), images: None,
            writer_execution_id: None, session_cut: None, from_execution_id: id.into(),
            from_event_sequence: start, from_output_offset: Some(end),
            retained_steer_sequences: retained, old_instruction: "same".into(),
            first_turn: false, selected_version: None, source_direct: false,
        }).unwrap();
    };
    let check = |s: &Snapshot, present: &[&str], absent: &[&str]| {
        let query = merger_query(s);
        assert_eq!(query, merger_query(&store.load(&s.run_id).unwrap()));
        for text in present.iter().chain(absent) {
            let found = search_workspace_root(root.path(), "/repo", text, RoleFilter::User, 5).unwrap();
            assert_eq!(!found.matches.is_empty(), present.contains(text), "search: {text}");
            assert_eq!(query.contains(text), present.contains(text), "{text}: {query}");
        }
    };

    let a = start(&mut state, "a", "origin", true);
    send(&mut state, "a", "queued", "overtaken");
    send(&mut state, "a", "follow", "prior-delivery");
    let prior = send(&mut state, "a", "priority", "prior-delivery");
    let later = send(&mut state, "a", "second", "later-delivery");
    let withdrawn = send(&mut state, "a", "recalled", "recalled-input");
    let receipt = |owner: &str, id: &str, status| EventKind::NodeSteerStatus {
        execution_id: owner.into(), request_id: id.into(), error: None, status,
    };
    store.append(&mut state, receipt("a", "priority", DeliveryStatus::Consumed)).unwrap();
    store.append(&mut state, receipt("a", "priority", DeliveryStatus::Failed)).unwrap();
    store.append(&mut state, EventKind::SteersWithdrawn {
        execution_id: "other".into(), message_sequences: vec![prior, later],
    }).unwrap();
    store.append(&mut state, receipt("a", "recalled", DeliveryStatus::Withdrawn)).unwrap();
    store.append(&mut state, EventKind::SteersWithdrawn {
        execution_id: "a".into(), message_sequences: vec![a, -1, prior, withdrawn, withdrawn, 500],
    }).unwrap();
    send(&mut state, "a", "priority", "duplicate");
    let mut retained = vec![prior, later, withdrawn];
    for (id, status) in [("failed-input", DeliveryStatus::Failed), ("handled-input", DeliveryStatus::Handled)] {
        retained.push(send(&mut state, "a", id, id));
        store.append(&mut state, EventKind::NodeSteerStatus {
            execution_id: "a".into(), request_id: id.into(), error: None, status,
        }).unwrap();
    }
    // No log is needed to project a recorded receipt set.
    edit(&mut state, "a", a, 500, retained);
    check(&state, &["prior-delivery", "later-delivery"],
        &["overtaken", "recalled-input", "failed-input", "handled-input"]);

    let b = start(&mut state, "b", "origin", false);
    let next = send(&mut state, "b", "priority", "next-delivery");
    let reply = "{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"nested-reply\"}]}}\n";
    store.append(&mut state, EventKind::Output { execution_id: "b".into(), text: reply.into() }).unwrap();
    edit(&mut state, "b", b, reply.len(), vec![next]);
    check(&state, &["prior-delivery", "later-delivery", "next-delivery"], &["overtaken"]);
    let reply_visible = || !search_workspace_root(root.path(), "/repo", "nested-reply", RoleFilter::All, 5)
        .unwrap().matches.is_empty();
    assert!(reply_visible());

    // A Steer overtook the earlier equal-text Follow-up. The edit reader
    // selects by raw user cursor, not by submission order or string length.
    let turn = |id| format!("{}\n", json!({
        "type":"message_start", "piNRequestId":id, "message":{"role":"user","content":"same"}
    }));
    let prefix = turn("priority") + &reply.replace("nested-reply", "保留 🦆");
    let log = prefix.clone() + &turn("follow") + &reply.replace("nested-reply", "discarded");
    store.append(&mut state, EventKind::Output { execution_id: "a".into(), text: log }).unwrap();
    let page = |id| store.execution_log_page("cuts", id, 0, 4096).unwrap().content;
    let users = crate::session_branch::execution_users(&page("a")).unwrap();
    assert_eq!(users[1].request_id.as_deref(), Some("follow"));
    assert_eq!(users[1].offset, prefix.len());
    edit(&mut state, "a", a, users[1].offset, vec![prior]);
    assert!(!reply_visible(), "the later prefix and its cached reply were abandoned");
    start(&mut state, "fork", "different-file", false);
    send(&mut state, "fork", "priority", "live");
    send(&mut state, "fork", "returned", "status-only");
    store.append(&mut state, receipt("fork", "returned", DeliveryStatus::Withdrawn)).unwrap();
    check(&state, &["prior-delivery", "live"], &["later-delivery", "next-delivery", "overtaken", "status-only", "discarded"]);
    let db_read = Connection::open(&db).unwrap();
    // A clock correction cannot move a replacement ahead of its source.
    db_read.execute("UPDATE events SET timestamp=100-sequence", []).unwrap();
    let replay = store.load("cuts").unwrap();
    assert_eq!(replay.execution_branch().retained_end("a"), Some(prefix.len()));
    let requests: Vec<_> = replay.prompt_submissions().map(|event| {
        let key = event.kind.delivery().unwrap().0;
        (key.target.id(), key.request_id)
    }).collect();
    assert_eq!(requests, [("a", "priority"), ("fork", "priority")]);
    assert_eq!(merger_query(&replay), "opening\n\n<user further request>\nprior-delivery\n\nlive\n</user further request>");
    let data = load_run_search_data(&db_read, "cuts").unwrap().unwrap();
    assert_eq!(data.user_messages.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(),
        ["opening", "prior-delivery", "edit-a", "live"]);
    assert_eq!(data.executions.iter().map(|e| (e.execution_id.as_str(), e.end_offset)).collect::<Vec<_>>(),
        [("fork", None), ("a", Some(prefix.len()))]);

    let graph = state.mode.compile_view().graph.clone();
    store.append(&mut state, EventKind::DraftEdited {
        graph: Graph::default(), config: test_config("/repo"), invalidated: Some(vec![]),
    }).unwrap();
    store.append(&mut state, EventKind::ManualGraphRevised { graph, invalidated: vec![], source_head: None }).unwrap();
    let new = start(&mut state, "new", "other", false);
    let input = send(&mut state, "new", "priority", "new-input");
    check(&state, &["new-input"], &["prior-delivery", "live", "edit-a"]);
    let fixture = root.path().join("execution-history.json");
    let mut trace = json!(&replay);
    crate::snapshot_view::project_entry(&replay, &mut trace);
    fs::write(&fixture, json!({
        "snapshot": snapshot_metadata(&replay).unwrap(), "trace": trace,
        "retired": snapshot_metadata(&store.load("cuts").unwrap()).unwrap(),
        "logs": {"a":page("a"), "b":page("b"), "fork":page("fork"), "new":page("new")}
    }).to_string()).unwrap();
    let output = std::process::Command::new("node")
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap())
        .args(["--import", "tsx", "scripts/fixtures/execution-history.mjs"])
        .arg(fixture).env("PI_OFFLINE", "1").output().unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    edit(&mut state, "new", new, 50, vec![input]);
    check(&state, &["new-input"], &[]);
    start(&mut state, "restart", "from-zero", true);
    check(&state, &[], &["prior-delivery", "later-delivery", "next-delivery", "new-input"]);
    forget_search_index(&db);
    crate::store::forget_catalog(&db);
}

#[test]
fn projected_history_keeps_only_claims_on_the_surviving_dispatch() {
    let message = || EventKind::NodeMessaged {
        identity: None,
        node: "task".into(), instruction: "same".into(), images: None,
        queued: true, literal_slash: false, request_id: None,
    };
    let first = test_execution("first", "task", 1, Some(2));
    let second = test_execution("second", "task", 3, None);
    let start = |execution, ids| EventKind::Started {
        execution, fresh_restart: false, message_sequences: Some(ids),
    };
    let events = [
        // The discarded first queue entry shares text with both real claims.
        message(), message(), message(), start(first.clone(), vec![2]), start(second.clone(), vec![3]),
    ].into_iter().enumerate().map(|(i, kind)| Event { sequence: i as i64 + 1, timestamp: 1, kind }).collect();
    let mut state = Snapshot { events, executions: vec![first, second], ..Default::default() };
    let removed = |s: &Snapshot| snapshot_metadata(s).unwrap()["executionHistory"]["removedInputSequences"].clone();
    assert_eq!(removed(&state), json!([1]));
    state.superseded_execution_ids.push("first".into());
    assert_eq!(removed(&state), json!([1, 2]));
    let pending = serde_json::from_value(json!({"sequence":2, "instruction":"same"})).unwrap();
    state.nodes.entry("task".into()).or_default().pending_messages.push(pending);
    assert_eq!(removed(&state), json!([1]), "a restored queue still owns the input");
}

#[test]
fn projected_history_never_reopens_an_unavailable_log() {
    let execution = test_execution("exec", "task", 1, Some(2));
    let steer = |request_id| EventKind::Steered {
        identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
        execution_id: execution.id.clone(), node: "task".into(), request_id,
        instruction: "same".into(), images: None,
    };
    let edit = |from_output_offset| EventKind::ConversationEdited {
        literal_slash: false, target: "task".into(), nodes: vec!["task".into()],
        instruction: "edited".into(), images: None, writer_execution_id: None, session_cut: None,
        from_execution_id: execution.id.clone(), from_event_sequence: 4, from_output_offset,
        retained_steer_sequences: vec![], old_instruction: "same".into(),
        first_turn: false, selected_version: None, source_direct: false,
    };
    for offset in [None, Some(0)] {
        let removed = json!([2, 3, 4, 6]);
        let events = [
            EventKind::Started { execution: execution.clone(), message_sequences: None, fresh_restart: false },
            steer("first".into()), steer("request".into()), steer("third".into()), edit(offset), steer("last".into()),
        ].into_iter().enumerate().map(|(i, kind)| Event { sequence: i as i64 + 1, timestamp: 1, kind }).collect();
        let mut state = Snapshot { events, executions: vec![execution.clone()],
            superseded_execution_ids: vec![execution.id.clone()], ..Default::default() };
        let view = snapshot_metadata(&state).unwrap();
        assert_eq!(view["executionHistory"]["prefixes"][0]["endOffset"], 0);
        assert_eq!(view["executionHistory"]["removedInputSequences"], removed);
        assert_eq!(state.prompt_submissions().count(), 0, "display text is not delivery proof");

        state.events.push(Event { sequence: 7, timestamp: 1, kind: edit(offset.is_none().then_some(0)) });
        let recut = snapshot_metadata(&state).unwrap();
        assert_eq!(recut["executionHistory"]["removedInputSequences"], json!([2, 3, 4, 5, 6]),
            "an explicit empty cut wins in either order");
    }
}

#[test]
fn replayed_worker_cuts_cannot_grow_either_cursor_or_grant_new_receipts() {
    let mut state = Snapshot::default();
    let execution = test_execution("exec", "task", 80, None);
    state.executions.push(execution.clone());
    state.events.push(Event {
        sequence: 1, timestamp: 80,
        kind: EventKind::Started { execution, message_sequences: None, fresh_restart: false },
    });
    for (sequence, request_id) in [(2, "first"), (3, "second")] {
        state.events.push(Event {
            sequence, timestamp: 80,
            kind: EventKind::Steered {
                identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
                execution_id: "exec".into(), node: "task".into(), request_id: request_id.into(),
                instruction: request_id.into(), images: None,
            },
        });
    }
    let cut = |s: &mut Snapshot, end, entry: Option<usize>, ids| {
        s.events.push(Event {
            sequence: s.events.len() as i64 + 1, timestamp: 70,
            kind: EventKind::ConversationEdited {
                literal_slash: false, target: "task".into(), nodes: vec!["task".into()],
                instruction: "next".into(), images: None, writer_execution_id: None,
                session_cut: entry.map(|entry_index| NodeSessionCut {
                    entry_index, writer_bytes: 100, writer_seal: [0; 20], marker: "edit\n".into(),
                }),
                from_execution_id: "exec".into(), from_event_sequence: 1, from_output_offset: end,
                retained_steer_sequences: ids, old_instruction: "same".into(),
                first_turn: false, selected_version: None, source_direct: false,
            },
        });
    };
    let superseded = HashSet::from(["exec"]);
    cut(&mut state, Some(120), Some(5), vec![2, 10]);
    for (end, entry) in [(90, Some(8)), (90, None), (110, Some(7))] {
        cut(&mut state, Some(end), entry, vec![2, 3]);
        let branch = state.execution_branch();
        assert_eq!(branch.retained_end("exec"), Some(90));
        assert_eq!(branch.retained_entry_end("exec"), Some(5));
        assert!(branch.steer_active(&superseded, "exec", 2));
        assert!(!branch.steer_active(&superseded, "exec", 3));
        assert!(!branch.steer_active(&superseded, "exec", 10));
    }
    cut(&mut state, Some(50), Some(2), vec![]);
    let branch = state.execution_branch();
    assert_eq!(branch.retained_entry_end("exec"), Some(2));
    assert!(!branch.steer_active(&superseded, "exec", 2));

    cut(&mut state, None, None, vec![]);
    cut(&mut state, Some(10), Some(1), vec![2]);
    let branch = state.execution_branch();
    assert_eq!(branch.retained_end("exec"), None);
    assert!(!branch.steer_active(&superseded, "exec", 2));
}

#[test]
fn delivery_search_and_publication_follow_the_first_valid_receipts_after_reload() {
    use crate::server::publication_driver::merger_query;
    use DeliveryStatus::*;
    let root = tempfile::tempdir().unwrap();
    let db = root.path().join("events.sqlite");
    let mut store = Store::open(&db).unwrap();
    let mut state = Snapshot { run_id: "receipts".into(), ..Default::default() };
    let steer = |owner: &str, id: &str, text: &str| EventKind::Steered {
        identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
        execution_id: owner.into(), node: "task".into(), request_id: id.into(),
        instruction: text.into(), images: None,
    };
    let status = |owner: &str, id: &str, status| EventKind::NodeSteerStatus {
        execution_id: owner.into(), request_id: id.into(), status, error: None,
    };
    let planner = |status| EventKind::PlannerSteerStatus {
        planning_id: "a".into(), request_id: "same".into(), status, error: None, user_turn_offset: None,
    };
    let visible = |text| !search_workspace_root(root.path(), "/repo", text, RoleFilter::User, 5)
        .unwrap().matches.is_empty();
    let raw = "<file name=\"a\">private-body</file>late-turn";
    store.append_batch(&mut state, vec![
        EventKind::Created {
            goal: "opening".into(), graph: Graph::default(), config: test_config("/repo"),
            planning_id: None, planning: None,
        },
        status("a", "same", Consumed), // orphan
        steer("a", "same", raw),
        status("a", "same", Failed),
        status("a", "same", Queued), // cannot undo a rejection
        steer("a", "same", "duplicate-turn"),
        steer("b", "same", "other-owner"),
        status("b", "same", Accepted),
        status("b", "same", Handled),
        planner(Withdrawn), // same owner label and request, different role, no admission yet
        EventKind::PlannerSteerSubmitted {
            identity: crate::model::InputIdentity::fixture(crate::model::InputAction::SteerPlanner),
            planning_id: "a".into(), request_id: "same".into(), instruction: "planner-turn".into(),
            images: None, receipt_in_metadata: true,
        },
        planner(Unknown), planner(Queued), planner(Failed),
        steer("b", "recalled", "recalled-turn"),
        status("b", "recalled", Withdrawn),
        status("b", "recalled", Consumed),
        steer("b", "one", "repeated-turn"),
        steer("b", "two", "repeated-turn"),
    ]).unwrap();
    let late = state.events[2].sequence;
    let second = state.events.last().unwrap().sequence;
    assert!(!visible("late-turn"));
    assert!(!merger_query(&state).contains("late-turn"));
    store.append_batch(&mut state, vec![
        status("a", "same", Consumed),
        status("a", "same", Failed),
        EventKind::SteersWithdrawn { execution_id: "a".into(), message_sequences: vec![late, second] },
        status("b", "two", Withdrawn),
        EventKind::SteersWithdrawn { execution_id: "b".into(), message_sequences: vec![second] },
    ]).unwrap();
    let replay = store.load(&state.run_id).unwrap();
    let expected = format!(
        "opening\n\n<user further request>\n{raw}\n\nother-owner\n\nplanner-turn\n\nrepeated-turn\n</user further request>"
    );
    assert_eq!(merger_query(&replay), expected);
    assert_eq!(merger_query(&state), expected);
    for word in ["private-body", "other-owner", "planner-turn", "repeated-turn", "late-turn"] {
        assert!(visible(word), "{word}");
    }
    for word in ["duplicate-turn", "recalled-turn"] {
        assert!(!visible(word), "{word}");
    }

    // Filtering the branch before admission would resurrect the same request.
    let original = state.events.iter()
        .find(|e| matches!(e.kind, EventKind::PlannerSteerSubmitted { .. })).unwrap();
    let duplicate = original.kind.clone();
    let cut = PlannerCut {
        removed_input_sequences: BTreeSet::from([original.sequence]),
        ..Default::default()
    };
    store.append_batch(&mut state, vec![
        EventKind::PlannerConversationEdited {
            literal_slash: false, old_instruction: "planner-turn".into(), instruction: "replacement".into(),
            first_turn: false, selected_version: None, from_message_timestamp: None, from_occurrence: None,
            planner_cut: cut.for_attempt("replacement"),
        },
        duplicate,
        EventKind::PlannerSteerSubmitted {
            identity: crate::model::InputIdentity::fixture(crate::model::InputAction::SteerPlanner),
            planning_id: "foreign".into(), request_id: "same".into(), instruction: "planner-turn".into(),
            images: None, receipt_in_metadata: true,
        },
    ]).unwrap();
    let replay = store.load(&state.run_id).unwrap();
    assert!(!replay.planner_branch().logs().any(|(id, _, _)| id == "foreign"));
    assert_eq!(DeliveryTarget::Planner("foreign").request("same").status(&replay), None);
    assert!(!visible("planner-turn"));
    assert!(!merger_query(&store.load(&state.run_id).unwrap()).contains("planner-turn"));
    forget_search_index(&db);
    crate::store::forget_catalog(&db);
}

#[test]
fn search_orders_retries_by_start_event_and_keeps_the_fresh_workers_queued_claim() {
    let root = tempfile::tempdir().unwrap();
    let db = root.path().join("events.sqlite");
    let mut store = Store::open(&db).unwrap();
    let mut state = Snapshot { run_id: "retry".into(), ..Default::default() };
    let graph = Graph {
        nodes: vec![Node { isolated_workspace: None, id: "task".into(), task: "opening".into() }],
        ..Default::default()
    };
    let message = |instruction: &str| EventKind::NodeMessaged {
        identity: None,
        node: "task".into(), instruction: instruction.into(), queued: true, literal_slash: false,
        images: None, request_id: None,
    };
    store.append(&mut state, EventKind::Created {
        goal: "opening".into(), graph: graph.clone(), config: test_config("/repo"),
        planning_id: None, planning: None,
    }).unwrap();
    store.append(&mut state, message("old-claim")).unwrap();
    let old = state.events.last().unwrap().sequence;
    let bind = |id: &str, text: &str| EventKind::NodeInputBound {
        node: "task".into(), turn_id: uuid::Uuid::new_v4(), channel: crate::model::NodeChannel::User,
        execution_id: id.into(), replay_of: None, session_bytes: Some(0),
        literal_slash: false, instruction: text.into(), images: None,
    };
    for (id, time, messages) in [("first", 500, vec![old]), ("retry", 10, vec![])] {
        store.append_batch(&mut state, vec![
            bind(id, "old-claim"),
            EventKind::Started {
                execution: test_execution(id, "task", time, None),
                message_sequences: Some(messages), fresh_restart: false,
            },
            EventKind::NodeInputDelivered { execution_id: id.into() },
            EventKind::Output {
                execution_id: id.into(),
                text: r#"{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"both-replies"}]}}"#.into(),
            },
        ]).unwrap();
    }
    let search = |text| search_workspace_root(root.path(), "/repo", text, RoleFilter::All, 5).unwrap().matches;
    assert_eq!(search("both-replies")[0].execution_id.as_deref(), Some("retry"));
    assert_eq!(search("old-claim").len(), 1);

    store.append(&mut state, message("new-claim")).unwrap();
    let new = state.events.last().unwrap().sequence;
    store.append(&mut state, EventKind::ManualGraphRevised {
        graph, invalidated: vec!["task".into()], source_head: None,
    }).unwrap();
    assert!(search("old-claim").is_empty());
    assert_eq!(search("new-claim").len(), 1, "pending through invalidation");
    store.append_batch(&mut state, vec![bind("fresh", "new-claim"), EventKind::Started {
        execution: test_execution("fresh", "task", 1, None),
        message_sequences: Some(vec![new]), fresh_restart: true,
    }]).unwrap();
    assert!(search("both-replies").is_empty() && search("old-claim").is_empty());
    assert_eq!(search("new-claim").len(), 1);
    forget_search_index(&db);
    crate::store::forget_catalog(&db);
}

#[test]
fn search_worker_graph_reset_and_pre_cursor_edit_do_not_reopen_cached_history() {
    use crate::server::publication_driver::merger_query;
    let root = tempfile::tempdir().unwrap();
    let db = root.path().join("events.sqlite");
    let mut store = Store::open(&db).unwrap();
    let graph = Graph {
        nodes: vec![Node { isolated_workspace: None, id: "task".into(), task: "opening".into() }],
        ..Default::default()
    };
    let mut state = Snapshot { run_id: "reset".into(), ..Default::default() };
    let reply = "{\"type\":\"message\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"old-answer\"}]}}\n";
    let start = |id: &str| EventKind::Started {
        execution: test_execution(id, "task", 1, None), message_sequences: None, fresh_restart: false,
    };
    let steer = |id: &str, text: &str| EventKind::Steered {
        identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
        execution_id: id.into(), node: "task".into(), request_id: "same-id".into(),
        instruction: text.into(), images: None,
    };
    store.append_batch(&mut state, vec![
        EventKind::Created { goal: "opening".into(), graph: graph.clone(), config: test_config("/repo"),
            planning_id: None, planning: None },
        start("old"), steer("old", "old-request"),
        EventKind::Output { execution_id: "old".into(), text: reply.into() },
    ]).unwrap();
    let seq = state.events[2].sequence;
    let edit = |id: &str, seq, end: Option<usize>, instruction: &str| EventKind::ConversationEdited {
        literal_slash: false, target: "task".into(), nodes: vec!["task".into()],
        instruction: instruction.into(), images: None, writer_execution_id: None, session_cut: None,
        from_execution_id: id.into(), from_event_sequence: seq, from_output_offset: end,
        retained_steer_sequences: end.map_or_else(Vec::new, |_| vec![seq]), old_instruction: "same".into(),
        first_turn: false, selected_version: None, source_direct: false,
    };
    store.append(&mut state, edit("old", seq, Some(reply.len()), "old-edit")).unwrap();
    let visible = |text| !search_workspace_root(root.path(), "/repo", text, RoleFilter::All, 5)
        .unwrap().matches.is_empty();
    assert!(visible("old-answer") && visible("old-request") && visible("old-edit"));
    store.append_batch(&mut state, vec![
        // A historical draft reset carried no explicit invalidation vector.
        EventKind::DraftEdited { graph: Graph::default(), config: test_config("/repo"), invalidated: Some(vec![]) },
        EventKind::ManualGraphRevised { graph, invalidated: vec![], source_head: None },
        start("new"), steer("new", "new-request"),
        EventKind::Output { execution_id: "new".into(), text: reply.replace("old", "new") },
    ]).unwrap();
    assert!(visible("new-answer") && visible("new-request"));
    assert!(!visible("old-answer") && !visible("old-request") && !visible("old-edit"));
    let replay = store.load(&state.run_id).unwrap();
    assert_eq!(replay.execution_branch().retained_end("old"), None);
    assert!(!merger_query(&replay).contains("old-request") && merger_query(&replay).contains("new-request"));

    let new = state.events.last().unwrap().sequence;
    store.append(&mut state, edit("new", new, None, "current-edit")).unwrap();
    for _ in 0..2 {
        assert!(visible("current-edit") && !visible("new-answer") && !visible("new-request"));
        forget_search_index(&db);
        crate::store::forget_catalog(&db);
    }
    assert_eq!(merger_query(&store.load(&state.run_id).unwrap()), "opening");
    assert_eq!(store.execution_log_page(&state.run_id, "old", 0, reply.len()).unwrap().content, reply);
}

#[test]
fn search_mixed_planner_edits_keep_the_same_branch_warm_cold_and_after_publication_replay() {
    let root = tempfile::tempdir().unwrap();
    let db = root.path().join("events.sqlite");
    let mut store = Store::open(&db).unwrap();
    let mut state = Snapshot { run_id: "mixed".into(), ..Default::default() };
    let plan = "66666666-6666-6666-6666-666666666666";
    let next = "77777777-7777-7777-7777-777777777777";
    let send = |owner: &str, text: &str| EventKind::PlannerSteerSubmitted {
        identity: crate::model::InputIdentity::fixture(crate::model::InputAction::SteerPlanner),
        planning_id: owner.into(), request_id: text.into(), instruction: text.into(),
        images: None, receipt_in_metadata: true,
    };
    let summary = |owner: &str, goal: &str| EventKind::PlannerTurnAborted {
        planning: PlanningSummary { planning_id: owner.into(), goal: Some(goal.into()), ..Default::default() },
    };
    let edit = |old: &str, text: &str, attempt: &str, planner_cut: PlannerCut| EventKind::PlannerConversationEdited {
        literal_slash: false, old_instruction: old.into(), instruction: text.into(),
        first_turn: false, selected_version: None, from_occurrence: None, from_message_timestamp: None,
        planner_cut: planner_cut.for_attempt(attempt),
    };
    let reply = |text: &str| format!("{}\n", serde_json::json!({
        "type":"message_end", "message":{"role":"assistant","content":[{"type":"text","text":text}]}
    }));
    let prefix = reply("retained-reply");
    let raw = prefix.clone() + &reply("abandoned-reply");
    let log = root.path().join("planning").join(plan).join("planner.jsonl");
    fs::create_dir_all(log.parent().unwrap()).unwrap();
    fs::write(&log, &raw).unwrap();
    store.append_batch(&mut state, vec![
        EventKind::Created { goal: "opening".into(), graph: Graph::default(), config: test_config("/repo"),
            planning_id: None, planning: None },
        send(plan, "removed-early"), send(plan, "kept-send"),
        summary(plan, "<file name=\"input\">private</file> followup"),
    ]).unwrap();
    let visible = |text| !search_workspace_root(root.path(), "/repo", text, RoleFilter::All, 5)
        .unwrap().matches.is_empty();
    warm_workspace_index(root.path(), "/repo").unwrap();
    assert!(visible("abandoned-reply") && visible("removed-early"));

    // The first observed input orders the attempt; removing it is not
    // removing the goal. Even an empty modern delta never matches by text.
    let removed = state.events[1].sequence;
    store.append_batch(&mut state, vec![
        edit("followup", "modern-version", next, PlannerCut {
            removed_input_sequences: BTreeSet::from([removed]),
            prefix: Some(PlannerPrefix {
                planning_id: plan.into(), request_id: None, end_offset: Some(prefix.len() as u64),
            }), ..Default::default()
        }),
        send(next, "discarded-next"), summary(next, "stale-summary"),
        edit("modern-version", "pending-version", "pending", PlannerCut::default()),
    ]).unwrap();
    assert!(visible("modern-version") && visible("pending-version") && visible("followup"));
    assert!(visible("retained-reply") && !visible("abandoned-reply"));
    assert!(!visible("removed-early") && !visible("stale-summary"));
    let marker = state.events[4].sequence;
    let cut = PlannerCut {
        removed_planning_ids: [next.to_owned()].into(),
        removed_input_sequences: [marker, state.events.last().unwrap().sequence].into(),
        ..Default::default()
    };
    store.append(&mut state, edit("modern-version", "latest-version", "latest", cut)).unwrap();
    for cold in [false, true] {
        if cold {
            forget_search_index(&db);
            crate::store::forget_catalog(&db);
        }
        for text in ["modern-version", "pending-version", "discarded-next", "removed-early", "abandoned-reply"] {
            assert!(!visible(text), "cold={cold}: {text}");
        }
        assert!(visible("latest-version") && visible("kept-send") && visible("retained-reply"));
    }
    let replay = store.load(&state.run_id).unwrap();
    let branch = replay.planner_branch();
    assert!(!branch.planning_active(next) && !branch.input_active(marker));
    assert_eq!(branch.end_offset(plan), Some(prefix.len() as u64));
    let query = crate::server::publication_driver::merger_query(&replay);
    assert!(query.contains("kept-send") && !query.contains("discarded-next") && !query.contains("removed-early"));

    let cut = PlannerCut {
        removed_planning_ids: [plan.to_owned()].into(),
        removed_input_sequences: [state.events.last().unwrap().sequence].into(),
        ..Default::default()
    };
    store.append(&mut state, edit("followup", "final-version", "final", cut)).unwrap();
    assert!(visible("final-version") && !visible("latest-version"));
    assert!(!visible("kept-send") && !visible("retained-reply"));
    assert!(!state.planner_branch().planning_active(plan));
    // A late duplicate summary cannot override the recorded cut.
    store.append(&mut state, summary(plan, "<file name=\"input\">private</file> followup")).unwrap();
    let metadata = crate::snapshot_view::snapshot_metadata(&state).unwrap();
    let events = metadata["events"].as_array().unwrap();
    assert!(events[3]["planning"].get("goal").is_none());
    assert!(events.last().unwrap()["planning"]["goal"].as_str().unwrap().ends_with("followup"));
    assert_eq!(fs::read_to_string(&log).unwrap(), raw);
    forget_search_index(&db);
    crate::store::forget_catalog(&db);
}

#[test]
fn planner_steer_search_indexes_submitted_text_without_the_metadata_receipt() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let db = root.join("events.sqlite");
    let mut store = Store::open(&db).unwrap();
    let repo = root.join("repo");
    fs::create_dir(&repo).unwrap();
    let repo = repo.to_str().unwrap();
    let id = "12345678-1234-4234-8234-123456789abc";
    let quoted = "12345678-1234-4234-8234-123456789def";
    let instruction = format!("inspect\n\n<pi-n-steer-id>{quoted}</pi-n-steer-id>");
    let planning_id = "33333333-3333-3333-3333-333333333333";
    let mut state = Snapshot { run_id: "old".into(), ..Default::default() };
    store.append_batch(&mut state, vec![
        EventKind::Created {
            goal: "opening".into(), graph: Graph::default(), config: test_config(repo),
            planning_id: None, planning: None,
        },
        EventKind::PlannerSteerSubmitted {
            identity: crate::model::InputIdentity::fixture(crate::model::InputAction::SteerPlanner),
            receipt_in_metadata: true, planning_id: planning_id.into(),
            request_id: id.into(), instruction: instruction.clone(), images: None,
        },
        EventKind::PlannerSteerStatus {
            user_turn_offset: None,
            planning_id: planning_id.into(), request_id: id.into(), status: DeliveryStatus::Consumed, error: None,
        },
    ]).unwrap();
    let planning = root.join("planning").join(planning_id);
    fs::create_dir_all(&planning).unwrap();
    let row = serde_json::json!({
        "type":"message_start", "piNRequestId":id,
        "message":{"role":"user", "content":instruction, "piNPlannerSteerId":id}
    });
    fs::write(planning.join("planner.jsonl"), format!("{row}\n")).unwrap();
    let search = |text| search_workspace_root(root, repo, text, RoleFilter::All, 10).unwrap().matches;
    assert_eq!(search(quoted).len(), 1);
    assert!(search(id).is_empty());
    forget_search_index(&db);
    crate::store::forget_catalog(&db);
}

#[test]
fn search_and_publication_respect_planner_cut_without_reopening_an_unresolved_prefix() {
    let root = tempfile::tempdir().unwrap();
    let db = root.path().join("events.sqlite");
    let store = Store::open(&db).unwrap();
    let id = "33333333-3333-3333-3333-333333333333";
    let mut state = Snapshot { run_id: "planner-cut".into(), ..Default::default() };
    store.append(&mut state, EventKind::Created {
        goal: "goal".into(), graph: Graph::default(), config: test_config("/repo"),
        planning_id: Some(id.into()), planning: None,
    }).unwrap();
    let plan = root.path().join("planning").join(id);
    fs::create_dir_all(&plan).unwrap();
    fs::write(plan.join("planner.jsonl"),
        r#"{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"discarded-answer"}]}}"#,
    ).unwrap();
    let visible = |text| !search_workspace_root(root.path(), "/repo", text, RoleFilter::All, 5)
        .unwrap().matches.is_empty();
    assert!(visible("discarded-answer"));
    for request in ["removed-request", "retained-request", "handled-request"] {
        store.append(&mut state, EventKind::PlannerSteerSubmitted {
            identity: crate::model::InputIdentity::fixture(crate::model::InputAction::SteerPlanner),
            planning_id: id.into(), request_id: request.into(), instruction: request.into(),
            images: None, receipt_in_metadata: true,
        }).unwrap();
    }
    let removed = state.events[1].sequence;
    store.append(&mut state, EventKind::PlannerSteerStatus {
        planning_id: id.into(), request_id: "handled-request".into(), status: DeliveryStatus::Handled,
        error: None, user_turn_offset: None,
    }).unwrap();
    // The old displayed text happens to equal a *different*, retained send.
    // A missing log boundary says nothing about the indexed input sequences.
    store.append(&mut state, EventKind::PlannerConversationEdited {
        literal_slash: false, old_instruction: "retained-request".into(),
        instruction: "replacement".into(), first_turn: false, selected_version: None,
        from_message_timestamp: None, from_occurrence: None,
        planner_cut: PlannerCut {
            removed_input_sequences: BTreeSet::from([removed]),
            prefix: Some(PlannerPrefix {
                planning_id: id.into(), request_id: Some("removed-request".into()), end_offset: None,
            }),
            ..Default::default()
        }.for_attempt("replacement"),
    }).unwrap();
    let query = crate::server::publication_driver::merger_query(&store.load(&state.run_id).unwrap());
    assert!(visible("retained-request") && query.contains("retained-request"));
    for text in ["discarded-answer", "removed-request", "handled-request"] {
        assert!(!visible(text) && !query.contains(text), "{text}");
    }
    forget_search_index(&db);
    crate::store::forget_catalog(&db);
}

#[test]
fn search_excludes_withdrawn_planner_steers_abandoned_planner_edits_and_survives_invalid_utf8() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let db = root.join("events.sqlite");
    let store = Store::open(&db).unwrap();

    let repo = temp.path().join("workspace-e");
    fs::create_dir_all(&repo).unwrap();
    let repo_str = repo.to_string_lossy().to_string();

    let pid_old = "33333333-3333-3333-3333-333333333333".to_string();
    let pid_new = "44444444-4444-4444-4444-444444444444".to_string();

    let mut s1 = Snapshot {
        run_id: "run-e-1".into(),
        ..Default::default()
    };
    store
        .append(
            &mut s1,
            EventKind::Created {
                goal: "初始规划目标".into(),
                graph: Graph {
                    nodes: vec![],
                    edges: vec![],
                },
                config: test_config(&repo_str),
                planning_id: Some(pid_old.clone()),
                planning: Some(PlanningSummary {
                    planning_id: pid_old.clone(),
                    goal: Some("初始规划目标".into()),
                    ..Default::default()
                }),
            },
        )
        .unwrap();
    store
        .append(
            &mut s1,
            EventKind::PlannerSteerSubmitted {
                identity: crate::model::InputIdentity::fixture(crate::model::InputAction::SteerPlanner),
                receipt_in_metadata: true,
                planning_id: pid_old.clone(),
                request_id: "p-req-withdrawn".into(),
                instruction: "撤回的规划插话".into(),
                images: None,
            },
        )
        .unwrap();
    store
        .append(
            &mut s1,
            EventKind::PlannerSteerStatus {
                user_turn_offset: None,
                planning_id: pid_old.clone(),
                request_id: "p-req-withdrawn".into(),
                status: DeliveryStatus::Withdrawn,
                error: None,
            },
        )
        .unwrap();
    store
        .append(
            &mut s1,
            EventKind::PlannerConversationEdited {
                literal_slash: false,
                old_instruction: "初始规划目标".into(),
                instruction: "编辑后的规划目标".into(),
                first_turn: true,
                selected_version: None,
                from_message_timestamp: None,
                from_occurrence: None,
                planner_cut: PlannerCut { removed_planning_ids: [pid_old.clone()].into(), ..Default::default() }.for_attempt(&pid_new),
            },
        )
        .unwrap();
    store
        .append(
            &mut s1,
            EventKind::GraphRevised {
                graph: Some(Graph {
                    nodes: vec![],
                    edges: vec![],
                }),
                planning_id: pid_new.clone(),
                planning: PlanningSummary {
                    planning_id: pid_new.clone(),
                    goal: Some("编辑后的规划目标".into()),
                    ..Default::default()
                },
                invalidated: vec![],
                source_head: None,
            },
        )
        .unwrap();

    let old_dir = root.join("planning").join(&pid_old);
    fs::create_dir_all(&old_dir).unwrap();
    fs::write(
            old_dir.join("planner.jsonl"),
            r#"{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"被放弃的旧规划回复"}]}}"#,
        )
        .unwrap();

    // Include invalid UTF-8 bytes in an earlier tool output line before a valid assistant reply!
    let new_dir = root.join("planning").join(&pid_new);
    fs::create_dir_all(&new_dir).unwrap();
    let mut bytes = Vec::new();
    bytes.extend_from_slice(b"{\"type\":\"tool_execution_end\",\"result\":\"");
    bytes.extend_from_slice(&[0xff, 0xfe]);
    bytes.extend_from_slice(b"\"}\n");
    bytes.extend_from_slice(
            r#"{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"UTF8恢复后的新规划回复"}]}}"#.as_bytes(),
        );
    bytes.push(b'\n');
    fs::write(new_dir.join("planner.jsonl"), bytes).unwrap();

    // Withdrawn planner steer must NOT match
    assert!(
        search_workspace_root(root, &repo_str, "撤回的规划插话", RoleFilter::All, 50)
            .unwrap()
            .matches
            .is_empty()
    );

    // Abandoned old planner goal & reply must NOT match
    assert!(
        search_workspace_root(root, &repo_str, "初始规划目标", RoleFilter::All, 50)
            .unwrap()
            .matches
            .is_empty()
    );
    assert!(
        search_workspace_root(root, &repo_str, "被放弃的旧规划回复", RoleFilter::All, 50)
            .unwrap()
            .matches
            .is_empty()
    );

    // New edited planner goal & reply after invalid UTF-8 line MUST match
    assert_eq!(
        search_workspace_root(root, &repo_str, "编辑后的规划目标", RoleFilter::All, 50)
            .unwrap()
            .matches
            .len(),
        1
    );
    assert_eq!(
        search_workspace_root(
            root,
            &repo_str,
            "UTF8恢复后的新规划回复",
            RoleFilter::All,
            50
        )
        .unwrap()
        .matches
        .len(),
        1
    );

    // Ordinary path text mentioning attachment-inputs without UUID is preserved
    assert_eq!(
        clean_user_message("检查 @/foo/attachment-inputs/bar 路径"),
        "检查 @/foo/attachment-inputs/bar 路径"
    );

    crate::store::forget_catalog(&db);
}

#[test]
fn search_refuses_foreign_store_identity_on_open_and_refresh() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("events.sqlite");
    let _store = Store::open(&path).unwrap();
    let mut index = SearchIndex::open(&path).unwrap();
    assert!(index.sync_db_version().unwrap());
    let stamp = index.data_version;
    let external = Connection::open(&path).unwrap();
    external.pragma_update(None, "application_id", 0).unwrap();
    assert!(SearchIndex::open(&path).is_err());
    assert!(index.sync_db_version().is_err());
    assert_eq!(index.data_version, stamp);
}

#[test]
fn search_refreshes_only_changed_heads_and_removes_older_deleted_runs() {
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("events.sqlite");
    let store = Store::open(&db).unwrap();
    let index = Mutex::new(SearchIndex::open(&db).unwrap());
    let mut reader = SearchRead::new(&index);
    let sync = || index.lock().unwrap().sync_db_version().unwrap();
    let create = |id: &str| {
        let mut state = Snapshot { run_id: id.into(), ..Default::default() };
        store.append(&mut state, EventKind::Created {
            goal: id.into(),
            graph: Graph::default(),
            config: test_config("/repo"), planning_id: None, planning: None,
        }).unwrap();
        state
    };
    let mut a = create("a");
    create("b");
    assert!(sync());
    let (pin, b) = reader.run_data("b").unwrap().unwrap();
    let first = index.lock().unwrap().heads;
    store.append(&mut a, EventKind::Output { execution_id: "live".into(), text: "chunk".into() }).unwrap();
    assert!(sync());
    assert_eq!(index.lock().unwrap().heads, first);
    store.append(&mut a, EventKind::ConversationRenamed { title: "new".into() }).unwrap();
    assert!(sync());
    assert_eq!(index.lock().unwrap().max_seq_by_run["a"], a.events.last().unwrap().sequence);
    assert!(Arc::ptr_eq(&b, &reader.run_data("b").unwrap().unwrap().1));
    // Repairing an event in place does not change MAX(sequence) or COUNT(*).
    let external = Connection::open(&db).unwrap();
    assert!(pin.current(&index.lock().unwrap()));
    assert_eq!(crate::store::conversation_summaries(&db).unwrap().conversations[0].title, "b");
    external.execute("UPDATE events SET payload=json_set(payload,'$.goal','repaired') WHERE run_id='b'", []).unwrap();
    assert!(sync());
    assert!(!pin.current(&index.lock().unwrap()), "a concurrent matcher must retire its old text");
    assert_eq!(reader.run_data("b").unwrap().unwrap().1.user_messages[0].text, "repaired");
    assert_eq!(crate::store::conversation_summaries(&db).unwrap().conversations[0].title, "repaired");
    crate::store::forget_catalog(&db);
    let newest = index.lock().unwrap().heads.unwrap().sequence;
    store.delete_run("b").unwrap();
    assert!(sync());
    assert_eq!(index.lock().unwrap().heads.unwrap().sequence, newest);
    assert!(reader.run_data("b").unwrap().is_none());
    assert!(!index.lock().unwrap().runs.contains_key("b"));
    assert!(!sync());
}

#[test]
fn search_foreground_readers_release_the_index_while_holding_text() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let db = root.join("events.sqlite");
    let store = Store::open(&db).unwrap();
    let mut state = Snapshot { run_id: "shared".into(), ..Default::default() };
    store.append(&mut state, EventKind::Created {
        goal: "search needle".into(),
        graph: Graph::default(),
        config: test_config("/repo"), planning_id: None, planning: None,
    }).unwrap();
    let index = search_index_for(&db).unwrap();
    let mut reader = SearchRead::new(&index);
    reader.read(SearchIndex::sync_db_version).unwrap().unwrap();
    let (_, pinned) = reader.run_data("shared").unwrap().unwrap();
    assert!(index.try_lock().is_ok(), "text matching must not pin SQLite");
    std::thread::scope(|scope| {
        let other = scope.spawn(|| search_workspace_root(root, "/repo", "needle", RoleFilter::User, 1));
        assert_eq!(other.join().unwrap().unwrap().matches.len(), 1);
    });
    assert_eq!(index.lock().unwrap().cache_hits, 1);
    store.delete_run("shared").unwrap();
    reader.read(SearchIndex::sync_db_version).unwrap().unwrap();
    assert!(reader.run_data("shared").unwrap().is_none());
    assert_eq!(pinned.user_messages[0].text, "search needle");
    forget_search_index(&db);
    crate::store::forget_catalog(&db);
}

#[test]
fn search_retries_failed_log_length_and_partial_reads_without_a_new_cache_version() {
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("events.sqlite");
    let _store = Store::open(&db).unwrap();
    let writer = Connection::open(&db).unwrap();
    let reply = |text: &str| format!("{}\n", serde_json::json!({
        "type":"message_end", "message":{"role":"assistant","content":[{"type":"text","text":text}]}
    }));
    let first = reply("first");
    let second = reply("second");
    writer.execute(
        "INSERT INTO execution_logs(run_id,execution_id,offset,bytes,text) VALUES
         ('r','e',0,?1,?2), ('r','e',?1,-1,CAST(?3 AS BLOB))",
        params![first.len(), first, second],
    ).unwrap();
    let index = Mutex::new(SearchIndex::open(&db).unwrap());
    index.lock().unwrap().sync_db_version().unwrap();
    let mut reader = SearchRead::new(&index);
    let target = ExecSearchTarget {
        execution_id: "e".into(), source_kind: "node", node: None,
        end_offset: None, recorded_bytes: 0, timestamp: None,
    };
    let mut read = || reader.execution_texts(loading::Run { id: "r", revision: None }, &target).unwrap();
    // A bad tail length must not validate an empty cache entry.
    assert!(read().is_empty());
    assert!(index.lock().unwrap().executions.is_empty());
    writer.execute("UPDATE execution_logs SET bytes=?1 WHERE offset>0", [second.len()]).unwrap();
    // The first reply is readable, but the second row still isn't text.
    assert!(read().is_empty());
    assert!(index.lock().unwrap().executions.is_empty());
    assert_eq!(index.lock().unwrap().cached_bytes, 0);
    // Both rows decode, but a gap or a short final block must not be
    // cached under the full byte watermark, either.
    writer.execute("UPDATE execution_logs SET text=CAST(text AS TEXT), offset=offset+1 WHERE offset>0", []).unwrap();
    assert!(read().is_empty());
    assert!(index.lock().unwrap().executions.is_empty());
    writer.execute("UPDATE execution_logs SET offset=offset-1, bytes=bytes+1 WHERE offset>0", []).unwrap();
    assert!(read().is_empty());
    assert!(index.lock().unwrap().executions.is_empty());
    writer.execute("UPDATE execution_logs SET bytes=bytes-1 WHERE offset>0", []).unwrap();
    assert_eq!(read().as_ref(), ["first", "second"]);
    assert!(index.lock().unwrap().executions.contains_key("e"));
    // A previously cached shorter transcript cannot satisfy a later terminal
    // byte count or an edit that retained more bytes than are readable.
    let run = loading::Run { id: "r", revision: None };
    let missing = first.len() + second.len() + 1;
    let mut target = target;
    target.recorded_bytes = missing;
    assert!(reader.execution_texts(run, &target).unwrap().is_empty());
    target.end_offset = Some(missing);
    assert!(reader.execution_texts(run, &target).unwrap().is_empty());
    target.end_offset = Some(first.len());
    assert_eq!(reader.execution_texts(run, &target).unwrap().as_ref(), ["first"]);
}

#[test]
fn search_retries_unreadable_forks_without_hiding_other_conversations() {
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("events.sqlite");
    let store = Store::open(&db).unwrap();
    let mut state = Snapshot { run_id: "fork".into(), ..Default::default() };
    let opening = |origin| EventKind::DirectOpened {
        goal: "opening".into(), config: test_config("/repo").into(),
        origin, images: None, literal_slash: false,
    };
    store.append(&mut state, opening(crate::model::DirectOrigin::Imported)).unwrap();
    let line = r#"{"type":"message","message":{"role":"user","content":"follow-up"}}"#;
    store.append(&mut state, EventKind::Started {
        execution: test_execution("import", "task", 1, None),
        message_sequences: None, fresh_restart: false,
    }).unwrap();
    store.append(&mut state, EventKind::Finished {
        execution_id: "import".into(), head: String::new(), output: String::new(),
        output_bytes: line.len(), metrics: None,
    }).unwrap();
    store.append(&mut state, EventKind::Settled).unwrap();
    store.append(&mut state, EventKind::ConversationBranched {
        execution_id: "import".into(),
        planner_history_bytes: None,
        lineage: vec![crate::model::BranchPoint {
            parent: "parent".into(), ordinal: 1, entry_id: "point".into(),
        }],
        opening_timestamp: None, base_title: "fork".into(),
    }).unwrap();
    let mut other = Snapshot { run_id: "other".into(), ..Default::default() };
    store.append(&mut other, opening(crate::model::DirectOrigin::Standalone)).unwrap();
    let writer = Connection::open(&db).unwrap();
    let search = |text| search_workspace_root(temp.path(), "/repo", text, RoleFilter::User, 10).unwrap();
    assert!(search("follow-up").matches.is_empty());
    assert!(!search_index_for(&db).unwrap().lock().unwrap().runs.contains_key("fork"),
        "a missing imported transcript must not be cached as an empty prefix");
    writer.execute(
        "INSERT INTO execution_logs(run_id,execution_id,offset,bytes,text)
         VALUES('fork','import',0,?1,CAST(?2 AS BLOB))", params![line.len(), line],
    ).unwrap();
    assert!(search("opening").matches.iter().any(|hit| hit.run_id == "other"));
    assert!(!search_index_for(&db).unwrap().lock().unwrap().runs.contains_key("fork"));
    writer.execute("UPDATE execution_logs SET text=CAST(text AS TEXT)", []).unwrap();
    let results = search("follow-up");
    assert_eq!(results.matches[0].run_id, "fork");
    assert_eq!(results.matches[0].source_kind, "serial");
    writer.execute("UPDATE execution_logs SET text=replace(text,'follow-up','corrected')", []).unwrap();
    assert!(search("follow-up").matches.is_empty());
    assert_eq!(search("corrected").matches[0].run_id, "fork");
    forget_search_index(&db);
    crate::store::forget_catalog(&db);
}

#[test]
fn search_retries_planner_refresh_after_read_failure() {
    use std::io::{self, Read};
    struct Fault;
    impl Read for Fault {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            Err(io::Error::other("interrupted log read"))
        }
    }
    let reply = br#"{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"first"}]}}
"#;
    let len = reply.len() as u64;
    let reader = reply.as_slice().chain(Fault);
    assert!(extract_planner_assistant_texts(reader, len + 1).is_err());
    assert_eq!(extract_planner_assistant_texts(reply.as_slice(), len + 1).unwrap_err().kind(),
        io::ErrorKind::UnexpectedEof);
    let growing = reply.as_slice().chain(reply.as_slice());
    assert_eq!(extract_planner_assistant_texts(growing, len).unwrap(), ["first"]);

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let db = root.join("events.sqlite");
    let _store = Store::open(&db).unwrap();
    let index = Mutex::new(SearchIndex::open(&db).unwrap());
    index.lock().unwrap().sync_db_version().unwrap();
    let mut reader = SearchRead::new(&index);
    let run = loading::Run { id: "r", revision: None };
    let log = root.join("plan").join("planner.jsonl");
    fs::create_dir(root.join("plan")).unwrap();
    fs::write(&log, reply).unwrap();
    assert_eq!(
        reader
            .planner_texts(run, root, "plan", None, true)
            .unwrap()
            .as_ref(),
        ["first"]
    );
    fs::remove_file(&log).unwrap();
    assert!(reader
        .planner_texts(run, root, "plan", None, true)
        .unwrap()
        .is_empty());
    fs::write(&log, [reply.as_slice(), reply.as_slice()].concat()).unwrap();
    assert_eq!(
        reader
            .planner_texts(run, root, "plan", None, false)
            .unwrap()
            .as_ref(),
        ["first", "first"]
    );
}

#[test]
fn search_refreshes_logs_after_an_unrelated_query_observes_the_database_change() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let db = root.join("events.sqlite");
    let store = Store::open(&db).unwrap();
    let repo = root.join("workspace").to_string_lossy().into_owned();
    let mut state = Snapshot {
        run_id: "cache-invalidation".into(),
        ..Default::default()
    };
    store
        .append(
            &mut state,
            EventKind::Created {
                goal: "user goal".into(),
                graph: Graph {
                    nodes: vec![Node {
                        isolated_workspace: None,
                        id: "task".into(),
                        task: "work".into(),
                    }],
                    edges: vec![],
                },
                config: test_config(&repo),
                planning_id: None,
                planning: None,
            },
        )
        .unwrap();
    let mut execution = test_execution("live", "task", 1, None);
    execution.status = "running".into();
    store
        .append(
            &mut state,
            EventKind::Started {
                execution,
                message_sequences: None,
                fresh_restart: false,
            },
        )
        .unwrap();
    let output = |text: &str| EventKind::Output {
        execution_id: "live".into(),
        text: format!(
            "{}\n",
            serde_json::json!({
                "type": "message_end", "message": {"role": "assistant", "content": [{"type": "text", "text": text}]}
            })
        ),
    };
    store.append(&mut state, output("initial reply")).unwrap();
    assert_eq!(
        search_workspace_root(root, &repo, "initial reply", RoleFilter::Assistant, 10)
            .unwrap()
            .matches
            .len(),
        1
    );
    store.append(&mut state, output("new reply")).unwrap();

    // A user-only query syncs the shared DB version without reading any
    // assistant logs. It must not validate their older cached contents.
    assert_eq!(
        search_workspace_root(root, &repo, "user goal", RoleFilter::User, 10)
            .unwrap()
            .matches
            .len(),
        1
    );
    assert_eq!(
        search_workspace_root(root, &repo, "new reply", RoleFilter::Assistant, 10)
            .unwrap()
            .matches
            .len(),
        1
    );
    // A log repair can leave the tail offset and the Run sequence unchanged.
    let writer = Connection::open(&db).unwrap();
    writer.execute("UPDATE execution_logs SET text=replace(text,'new reply','fixed log')", []).unwrap();
    let search = |text| search_workspace_root(root, &repo, text, RoleFilter::Assistant, 10).unwrap();
    assert!(search("new reply").matches.is_empty());
    assert_eq!(search("fixed log").matches.len(), 1);
    forget_search_index(&db);
    crate::store::forget_catalog(&db);
}

#[test]
fn search_refreshes_final_planner_output_after_a_user_only_query() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let db = root.join("events.sqlite");
    let store = Store::open(&db).unwrap();
    let repo = root.join("workspace").to_string_lossy().into_owned();
    let id = "11111111-1111-4111-8111-111111111111";
    let mut planning = PlanningSummary {
        planning_id: id.into(),
        goal: Some("user goal".into()),
        status: Some("running".into()),
        ..Default::default()
    };
    let mut state = Snapshot {
        run_id: "planner-cache-invalidation".into(),
        ..Default::default()
    };
    store
        .append(
            &mut state,
            EventKind::PlanningStarted {
                goal: "user goal".into(),
                config: test_config(&repo),
                planning: planning.clone(),
                plan_type: None,
            },
        )
        .unwrap();
    let log = root.join("planning").join(id).join("planner.jsonl");
    fs::create_dir_all(log.parent().unwrap()).unwrap();
    fs::write(&log, "").unwrap();
    assert!(
        search_workspace_root(root, &repo, "final reply", RoleFilter::Assistant, 10)
            .unwrap()
            .matches
            .is_empty()
    );
    fs::write(&log, "{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"final reply\"}]}}\n").unwrap();
    planning.status = Some("completed".into());
    store
        .append(
            &mut state,
            EventKind::Created {
                goal: "user goal".into(),
                graph: Graph::default(),
                config: test_config(&repo),
                planning_id: Some(id.into()),
                planning: Some(planning),
            },
        )
        .unwrap();
    assert_eq!(
        search_workspace_root(root, &repo, "user goal", RoleFilter::User, 10)
            .unwrap()
            .matches
            .len(),
        1
    );
    assert_eq!(
        search_workspace_root(root, &repo, "final reply", RoleFilter::Assistant, 10)
            .unwrap()
            .matches
            .len(),
        1
    );
    forget_search_index(&db);
    crate::store::forget_catalog(&db);
}

#[test]
fn search_handles_followup_planner_edit_review_exclusion_and_pagination_order() {
    check_planner_edit_search("被替换的第二轮追问");
}

#[test]
fn search_excludes_abandoned_image_only_planner_followup() {
    check_planner_edit_search("");
}

fn check_planner_edit_search(old_prompt: &str) {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let db = root.join("events.sqlite");
    let store = Store::open(&db).unwrap();

    let repo = temp.path().join("workspace-f");
    fs::create_dir_all(&repo).unwrap();
    let repo_str = repo.to_string_lossy().to_string();

    let pid1 = "55555555-5555-5555-5555-555555555555".to_string();
    let pid2_old = "66666666-6666-6666-6666-666666666666".to_string();
    let pid2_new = "77777777-7777-7777-7777-777777777777".to_string();
    let pid_review = "88888888-8888-8888-8888-888888888888".to_string();

    let mut s1 = Snapshot {
        run_id: "run-f-older".into(),
        ..Default::default()
    };
    store
        .append(
            &mut s1,
            EventKind::Created {
                goal: "共同关键词 第一轮目标".into(),
                graph: Graph {
                    nodes: vec![],
                    edges: vec![],
                },
                config: test_config(&repo_str),
                planning_id: Some(pid1.clone()),
                planning: Some(PlanningSummary {
                    planning_id: pid1.clone(),
                    goal: Some("共同关键词 第一轮目标".into()),
                    ..Default::default()
                }),
            },
        )
        .unwrap();
    // A same-text identified submission cannot claim the old edit instead
    // of its goal. The attempt also owns sends made before the graph commit.
    let send = |s: &mut Snapshot, id: &str, instruction: &str| {
        store.append(s, EventKind::PlannerSteerSubmitted {
            identity: crate::model::InputIdentity::fixture(crate::model::InputAction::SteerPlanner),
            receipt_in_metadata: true, planning_id: pid2_old.clone(), request_id: id.into(),
            instruction: instruction.into(), images: None,
        }).unwrap();
    };
    send(&mut s1, "early", "discarded-before-summary");
    store
        .append(
            &mut s1,
            EventKind::GraphRevised {
                graph: Some(Graph {
                    nodes: vec![],
                    edges: vec![],
                }),
                planning_id: pid2_old.clone(),
                planning: PlanningSummary {
                    planning_id: pid2_old.clone(),
                    goal: Some(old_prompt.into()),
                    ..Default::default()
                },
                invalidated: vec![],
                source_head: None,
            },
        )
        .unwrap();
    if !old_prompt.is_empty() {
        send(&mut s1, "same-text", old_prompt);
    }
    store
        .append(
            &mut s1,
            EventKind::PlannerConversationEdited {
                literal_slash: false,
                old_instruction: old_prompt.into(),
                instruction: "新的第二轮追问".into(),
                first_turn: false,
                selected_version: None,
                from_message_timestamp: None,
                from_occurrence: None,
                planner_cut: PlannerCut { removed_planning_ids: [pid2_old.clone()].into(), ..Default::default() }.for_attempt(&pid2_new),
            },
        )
        .unwrap();
    store
        .append(
            &mut s1,
            EventKind::GraphRevised {
                graph: Some(Graph {
                    nodes: vec![],
                    edges: vec![],
                }),
                planning_id: pid2_new.clone(),
                planning: PlanningSummary {
                    planning_id: pid2_new.clone(),
                    goal: Some("新的第二轮追问".into()),
                    ..Default::default()
                },
                invalidated: vec![],
                source_head: None,
            },
        )
        .unwrap();
    store
        .append(
            &mut s1,
            EventKind::PlannerReviewStarted {
                planning: PlanningSummary {
                    planning_id: pid_review.clone(),
                    goal: Some("automated_review_goal_ignored".into()),
                    review: Some(crate::model::ReviewDelivery { execution_id: "delivery".into() }),
                    ..Default::default()
                },
            },
        )
        .unwrap();

    for (pid, reply) in [
        (&pid1, "保留的第一轮规划回复"),
        (&pid2_old, "被放弃的第二轮规划回复"),
        (&pid2_new, "生效的新第二轮规划回复"),
        (&pid_review, "复核阶段纯文字结论"),
    ] {
        let dir = root.join("planning").join(pid);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
                dir.join("planner.jsonl"),
                format!(
                    r#"{{"type":"message_end","message":{{"role":"assistant","content":[{{"type":"text","text":"{reply}"}}]}}}}"#
                ),
            )
            .unwrap();
    }

    // Second newer conversation in the same workspace
    let mut s2 = Snapshot {
        run_id: "run-f-newer".into(),
        ..Default::default()
    };
    store
        .append(
            &mut s2,
            EventKind::Created {
                goal: "共同关键词 最新会话".into(),
                graph: Graph {
                    nodes: vec![Node {
                        isolated_workspace: None,
                        id: "task".into(),
                        task: "共同关键词 最新会话".into(),
                    }],
                    edges: vec![],
                },
                config: test_config(&repo_str),
                planning_id: None,
                planning: None,
            },
        )
        .unwrap();

    // Turn 1 retained, old follow-up dropped, new follow-up retained
    let replay = store.load(&s1.run_id).unwrap();
    let branch = replay.planner_branch();
    assert!(!branch.planning_active(&pid2_old));
    assert!(!branch.input_active(s1.events[1].sequence));
    assert!(!crate::server::publication_driver::merger_query(&replay).contains("discarded-before-summary"));
    assert!(search_workspace_root(root, &repo_str, "discarded-before-summary", RoleFilter::User, 50)
        .unwrap().matches.is_empty());
    assert_eq!(
        search_workspace_root(root, &repo_str, "保留的第一轮规划回复", RoleFilter::All, 50)
            .unwrap()
            .matches
            .len(),
        1
    );
    assert!(
        search_workspace_root(root, &repo_str, "被替换的第二轮追问", RoleFilter::All, 50)
            .unwrap()
            .matches
            .is_empty()
    );
    assert!(search_workspace_root(
        root,
        &repo_str,
        "被放弃的第二轮规划回复",
        RoleFilter::All,
        50
    )
    .unwrap()
    .matches
    .is_empty());
    assert_eq!(
        search_workspace_root(root, &repo_str, "新的第二轮追问", RoleFilter::All, 50)
            .unwrap()
            .matches
            .len(),
        1
    );
    assert_eq!(
        search_workspace_root(
            root,
            &repo_str,
            "生效的新第二轮规划回复",
            RoleFilter::All,
            50
        )
        .unwrap()
        .matches
        .len(),
        1
    );

    // Automated review goal is ignored as user text, while its assistant reply is searchable
    assert!(search_workspace_root(
        root,
        &repo_str,
        "automated_review_goal_ignored",
        RoleFilter::All,
        50
    )
    .unwrap()
    .matches
    .is_empty());
    assert_eq!(
        search_workspace_root(
            root,
            &repo_str,
            "复核阶段纯文字结论",
            RoleFilter::Assistant,
            50
        )
        .unwrap()
        .matches
        .len(),
        1
    );

    // Newest-first ordering & limit/truncated truthfulness
    let limited = search_workspace_root(root, &repo_str, "共同关键词", RoleFilter::All, 1).unwrap();
    assert_eq!(limited.matches.len(), 1);
    assert_eq!(limited.matches[0].run_id, "run-f-newer");
    assert!(limited.truncated);

    let all = search_workspace_root(root, &repo_str, "共同关键词", RoleFilter::All, 10).unwrap();
    assert_eq!(all.matches.len(), 2);
    assert_eq!(all.matches[0].run_id, "run-f-newer");
    assert_eq!(all.matches[1].run_id, "run-f-older");
    assert!(!all.truncated);

    // Verify incremental cache picks up newly appended execution logs and planner.jsonl writes
    let res_before =
        search_workspace_root(root, &repo_str, "增量追加新回复", RoleFilter::All, 10).unwrap();
    assert!(res_before.matches.is_empty());

    store
        .append(
            &mut s2,
            EventKind::Started {
                execution: test_execution("exec-f-live", "task", 1000, None),
                message_sequences: None,
                fresh_restart: false,
            },
        )
        .unwrap();
    store
            .append(
                &mut s2,
                EventKind::Output {
                    execution_id: "exec-f-live".into(),
                    text: "{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"这是增量追加新回复内容\"}]}}\n".into(),
                },
            )
            .unwrap();
    let res_after =
        search_workspace_root(root, &repo_str, "增量追加新回复", RoleFilter::All, 10).unwrap();
    assert_eq!(res_after.matches.len(), 1);
    assert_eq!(res_after.matches[0].run_id, "run-f-newer");
    assert_eq!(res_after.matches[0].snippet_match, "增量追加新回复");

    forget_search_index(&db);
    crate::store::forget_catalog(&db);
}

#[test]
fn unicode_and_ascii_case_insensitive_snippets_preserve_original_case() {
    assert_eq!(
        find_match_snippet("前文 ΟΣ τέλος", "ος").unwrap(),
        ("前文 ".into(), "ΟΣ".into(), " τέλος".into())
    );
    assert_eq!(
        find_match_snippet("字İSTANBUL后", "字i\u{307}stanbul")
            .unwrap()
            .1,
        "字İSTANBUL"
    );
    let needle = format!("{}z", "a".repeat(4095));
    let text = format!("{}{}", "A".repeat(100_000), needle.to_uppercase());
    assert_eq!(
        find_case_insensitive_range(&text, &needle, false),
        Some((100_000, 104_096))
    );
    assert_eq!(
        find_case_insensitive_range(&"A".repeat(100_000), &needle, false),
        None
    );
    let (before, matched, after) =
        find_match_snippet("Hello   İstanbul   WORLD!", "world").unwrap();
    assert_eq!(before, "Hello İstanbul ");
    assert_eq!(matched, "WORLD");
    assert_eq!(after, "!");

    let (before, matched, after) =
        find_match_snippet("前文内容 测试Mixed关键词 后文内容", "测试mixed").unwrap();
    assert_eq!(before, "前文内容 ");
    assert_eq!(matched, "测试Mixed");
    assert_eq!(after, "关键词 后文内容");
}
