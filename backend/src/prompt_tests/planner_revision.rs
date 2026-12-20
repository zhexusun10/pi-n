use super::*;

#[cfg(feature = "fixture")]
#[test]
fn planner_revision_updates_approved_run_without_reapproval() {
    let temp = tempfile::TempDir::new().unwrap();
    let repo = crate::fixture::repository(temp.path()).unwrap();
    let script = temp.path().join("revise.sh");
    fs::write(&script, r#"input="$(cat)"
printf '%s' "$input" | grep -q "You are now at " && exit 11
printf '%s' "$input" | grep -q 'Current graph node status:' && exit 13
printf '%s' "$input" | grep -q 'Add a node' || exit 12
printf '%s' '{"nodes":[{"id":"keep","task":"keep"},{"id":"added","task":"added"}],"edges":[]}' > "$PI_N_GRAPH_PATH"
printf '%s\n' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Revised"}]}}'
"#).unwrap();
    let root = temp.path().join("runtime");
    let mut runtime = Runtime::open(&root).unwrap();
    let config = Config {
        feedback_enabled: false,
        isolate_parallel_nodes: true,
        strict_workspace_isolation: false,
        post_task_review: false,
        planner_write_tools: true,
        environment: None,
        repository: repo.to_string_lossy().into(),
        engine: "pi".into(),
        pi_command: "/bin/sh".into(),
        pi_args: vec![script.to_string_lossy().into()],
        model: "mock/model".into(),
        thinking_level: "medium".into(),
        max_parallel: 2,
        max_feedback: 1,
        auto_approve: false,
        role_models: Default::default(),
    };
    runtime
        .create_with_goal(
            "test".into(),
            Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "keep".into(),
                    task: "keep".into(),
                }],
                edges: vec![],
            },
            config.clone(),
        )
        .unwrap();
    runtime.set_route("graph").unwrap();
    runtime.approve().unwrap();
    let run_id = runtime.state.run_id.clone();
    assert_eq!(
        planner_followup_prompt("New conversation", None, &runtime.state),
        "New conversation"
    );
    assert_eq!(
        planner_followup_prompt("Follow up", Some(&run_id), &runtime.state),
        format!("{PLANNER_REWORK_NOTE}\n\nFollow up")
    );
    let base = runtime.state.base.clone();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let snapshot = plan_goal_internal(
        "Add a node".into(),
        config,
        Some("graph"),
        None,
        Some(run_id.clone()),
        &service,
        |_| {},
        |_| {},
    )
    .unwrap();
    assert_eq!(snapshot.run_id, run_id);
    assert_eq!(snapshot.base, base);
    assert!(snapshot.approved);
    assert_eq!(snapshot.nodes["keep"].status, "waiting");
    assert_eq!(snapshot.nodes["added"].status, "waiting");
    let replay = service.runtime.lock().unwrap().store.load(&run_id).unwrap();
    assert!(replay.approved);
    assert!(replay.graph.nodes.iter().any(|node| node.id == "added"));
    assert_eq!(
        replay
            .events
            .iter()
            .filter(|e| matches!(e.kind, EventKind::Approved { .. }))
            .count(),
        1
    );
}

#[cfg(feature = "fixture")]
#[test]
fn planner_followup_after_shared_completion_reuses_the_session_and_schedules_new_roots() {
    let temp = tempfile::TempDir::new().unwrap();
    let repo = crate::fixture::repository(temp.path()).unwrap();
    let script = temp.path().join("followup-after-publication.sh");
    fs::write(
        &script,
        r#"cat >/dev/null
session=''
identity=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --session-dir) session="$2"; shift 2 ;;
    --session-id) identity="$2"; shift 2 ;;
    *) shift ;;
  esac
done
case "$PI_N_MODE" in
  planner)
    printf '%s|%s\n' "$session" "$identity" >> "$(dirname "$0")/session-trace.txt"
    if [ -f "$session/pi-n_${identity}.jsonl" ]; then
      printf '%s' '{"nodes":[{"id":"first","task":"first v2"},{"id":"after","task":"after"},{"id":"extra","task":"extra"}],"edges":[{"from":"first","to":"after","feedback":false}]}' > "$PI_N_GRAPH_PATH"
    else
      printf '%s' '{"nodes":[{"id":"first","task":"first"},{"id":"after","task":"after"}],"edges":[{"from":"first","to":"after","feedback":false}]}' > "$PI_N_GRAPH_PATH"
      mkdir -p "$session"
      cwd="$PWD"
      if command -v cygpath >/dev/null 2>&1; then cwd="$(cygpath -m "$PWD")"; fi
      printf '{"type":"session","version":3,"piNFormat":1,"piNRunId":"%s","id":"%s","cwd":"%s"}\n' "$PI_N_ACTIVE_RUN_ID" "$identity" "$cwd" > "$session/pi-n_${identity}.jsonl"
    fi
    ;;
  node)
    printf 'node ran\n' > "node-${PI_N_NODE_EXECUTION_ID}.txt"
    ;;
esac
printf '%s\n' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Planned"}]}}'
"#,
    )
    .unwrap();
    let config = Config {
        feedback_enabled: false,
        isolate_parallel_nodes: true,
        strict_workspace_isolation: false,
        post_task_review: false,
        planner_write_tools: true,
        environment: None,
        repository: repo.to_string_lossy().into(),
        engine: "pi".into(),
        pi_command: "/bin/sh".into(),
        pi_args: vec![script.to_string_lossy().into()],
        model: "mock/model".into(),
        thinking_level: "medium".into(),
        max_parallel: 2,
        max_feedback: 1,
        auto_approve: false,
        role_models: Default::default(),
    };
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(&temp.path().join("runtime")).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let settle = |service: &Arc<Service>| {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(45);
        loop {
            let phase = service.runtime.lock().unwrap().state.phase.clone();
            if matches!(
                phase.as_str(),
                "completed" | "needs_attention" | "publication_failed"
            ) {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "Run did not settle: {phase}"
            );
            thread::sleep(std::time::Duration::from_millis(20));
        }
        while service.driving.load(Ordering::SeqCst) {
            assert!(std::time::Instant::now() < deadline, "Driver did not stop");
            thread::sleep(std::time::Duration::from_millis(20));
        }
    };

    let first = plan_goal_internal(
        "initial".into(),
        config.clone(),
        Some("graph"),
        None,
        None,
        &service,
        |_| {},
        |_| {},
    )
    .unwrap();
    let run_id = first.run_id.clone();
    let first_planning_id = first.planning_id.clone().unwrap();
    service.runtime.lock().unwrap().approve().unwrap();
    drive(service.clone());
    settle(&service);
    {
        let runtime = service.runtime.lock().unwrap();
        assert_eq!(runtime.state.run_id, run_id);
        assert_eq!(runtime.state.phase, "completed");
        assert_eq!(runtime.state.isolated_workspaces, Some(false));
        assert!(runtime.state.published_head.is_none());
        for execution in &runtime.state.executions {
            assert_eq!(PathBuf::from(&execution.worktree), repo);
            assert!(repo.join(format!("node-{}.txt", execution.id)).is_file());
        }
    }

    // The shared-source turn is complete and its files are visible; a new message
    // must still continue the same conversation and revise the same Run.
    let revised = plan_goal_internal(
        "add another workstream".into(),
        config,
        Some("graph"),
        None,
        Some(run_id.clone()),
        &service,
        |_| {},
        |_| {},
    )
    .unwrap();
    assert_eq!(revised.run_id, run_id);
    assert!(revised.approved);
    assert_eq!(revised.phase, "running");
    assert_ne!(
        revised.planning_id.as_deref(),
        Some(first_planning_id.as_str())
    );
    let first_node = revised
        .graph
        .nodes
        .iter()
        .find(|node| node.id == "first")
        .unwrap();
    assert_eq!(first_node.task, "first v2");
    assert!(revised.graph.nodes.iter().any(|node| node.id == "extra"));
    assert!(matches!(
        revised.nodes["first"].status.as_str(),
        "waiting" | "dirty"
    ));
    assert!(matches!(
        revised.nodes["after"].status.as_str(),
        "waiting" | "dirty"
    ));
    assert_eq!(revised.nodes["extra"].status, "waiting");

    settle(&service);
    let final_snapshot = service.runtime.lock().unwrap().state.clone();
    assert_eq!(final_snapshot.phase, "completed");
    for node in ["first", "after", "extra"] {
        assert_eq!(final_snapshot.nodes[node].status, "completed");
    }
    assert_eq!(
        final_snapshot
            .executions
            .iter()
            .filter(|execution| execution.node == "first")
            .count(),
        2
    );
    assert_eq!(
        final_snapshot
            .executions
            .iter()
            .filter(|execution| execution.node == "extra")
            .count(),
        1
    );
    assert_eq!(
        crate::workspace::git(&repo, &["rev-list", "--count", "HEAD"]).unwrap(),
        "1"
    );
    assert!(
        crate::workspace::git(&repo, &["diff", "--cached", "--name-only"])
            .unwrap()
            .is_empty()
    );
    assert!(!crate::workspace::git(&repo, &["status", "--porcelain"])
        .unwrap()
        .is_empty());
    let trace = fs::read_to_string(temp.path().join("session-trace.txt")).unwrap();
    let lines: Vec<_> = trace.lines().collect();
    assert_eq!(lines.len(), 2, "{trace}");
    assert_eq!(lines[0], lines[1]);
    assert!(lines[0].ends_with(&format!("|{run_id}")));
}

#[cfg(feature = "fixture")]
#[test]
fn planner_revision_uses_the_planner_model_saved_for_its_own_turn() {
    let temp = tempfile::TempDir::new().unwrap();
    let repo = crate::fixture::repository(temp.path()).unwrap();
    let script = temp.path().join("model-trace.sh");
    fs::write(
        &script,
        r#"cat >/dev/null
session=''
identity=''
model=''
prev=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --session-dir) session="$2"; shift 2 ;;
    --session-id) identity="$2"; shift 2 ;;
    --model) model="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf '%s\n' "$model" >> "$(dirname "$0")/model-trace.txt"
case "$PI_N_MODE" in
  planner)
    if [ -f "$session/pi-n_${identity}.jsonl" ]; then
      printf '%s' '{"nodes":[{"id":"first","task":"first v2"},{"id":"extra","task":"extra"}],"edges":[{"from":"first","to":"extra","feedback":false}]}' > "$PI_N_GRAPH_PATH"
    else
      printf '%s' '{"nodes":[{"id":"first","task":"first"}],"edges":[]}' > "$PI_N_GRAPH_PATH"
      mkdir -p "$session"
      cwd="$PWD"
      if command -v cygpath >/dev/null 2>&1; then cwd="$(cygpath -m "$PWD")"; fi
      printf '{"type":"session","version":3,"piNFormat":1,"piNRunId":"%s","id":"%s","cwd":"%s"}\n' "$PI_N_ACTIVE_RUN_ID" "$identity" "$cwd" > "$session/pi-n_${identity}.jsonl"
    fi
    ;;
esac
printf '%s\n' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Planned"}],"stopReason":"stop"}}'
"#,
    )
    .unwrap();
    let config = |model: &str| -> Config {
        serde_json::from_value(serde_json::json!({
            "repository": repo, "engine": "pi", "piCommand": "/bin/sh",
            "piArgs": [script], "model": "mock/model", "thinkingLevel": "medium",
            "maxParallel": 1, "maxFeedback": 0, "autoApprove": false,
            "postTaskReview": false,
            "roleModels": { "planner": { "model": model, "thinkingLevel": "low" } }
        }))
        .unwrap()
    };
    let root = temp.path().join("runtime");
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(&root).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let first = plan_goal_internal(
        "test".into(),
        config("prov/first"),
        Some("graph"),
        None,
        None,
        &service,
        |_| {},
        |_| {},
    )
    .unwrap();
    // The user saved a different Planner model in settings after the first
    // plan; the follow-up revision turn must honor the newly saved model.
    let revised = plan_goal_internal(
        "add another workstream".into(),
        config("prov/second"),
        Some("graph"),
        None,
        Some(first.run_id.clone()),
        &service,
        |_| {},
        |_| {},
    )
    .unwrap();
    assert_eq!(revised.run_id, first.run_id);
    assert_eq!(
        revised.planning.as_ref().unwrap().roles["planner"].model,
        "prov/second"
    );
    let trace = fs::read_to_string(temp.path().join("model-trace.txt")).unwrap();
    let models: Vec<_> = trace.lines().collect();
    assert_eq!(models, vec!["prov/first", "prov/second"], "{trace}");
}

#[cfg(feature = "fixture")]
#[test]
fn manually_created_graph_uses_one_planner_session_even_before_first_revision_succeeds() {
    let temp = tempfile::TempDir::new().unwrap();
    let root = temp.path().join("runtime");
    let repo = crate::fixture::repository(temp.path()).unwrap();
    let mut runtime = Runtime::open(&root).unwrap();
    runtime
        .create_with_goal(
            "test".into(),
            Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "first".into(),
                    task: "first".into(),
                }],
                edges: vec![],
            },
            Config {
                feedback_enabled: false,
                environment: None,
                repository: repo.to_string_lossy().into(),
                engine: "pi".into(),
                pi_command: "/bin/sh".into(),
                pi_args: vec![],
                model: "mock/model".into(),
                thinking_level: "medium".into(),
                max_parallel: 2,
                max_feedback: 1,
                auto_approve: false,
                role_models: Default::default(),
                post_task_review: false,
                planner_write_tools: true,
                isolate_parallel_nodes: true,
                strict_workspace_isolation: false,
            },
        )
        .unwrap();
    runtime.set_route("graph").unwrap();
    let attempt = root.join("planning").join(Uuid::new_v4().to_string());
    let expected = root.join("planner-sessions").join(&runtime.state.run_id);
    assert_eq!(
        planner_session_directory(&root, &attempt, &repo, Some(&runtime.state)).unwrap(),
        (expected.clone(), runtime.state.run_id.clone())
    );
    fs::create_dir_all(&expected).unwrap();
    fs::write(
        expected.join(format!("pi_n_{}.jsonl",runtime.state.run_id)),
        format!(
            "{}\n",
            serde_json::json!({
                "type": "session", "version":3, "piNFormat":1, "piNRunId":runtime.state.run_id, "id": runtime.state.run_id, "cwd": repo,
            })
        ),
    )
    .unwrap();
    assert_eq!(
        planner_session_directory(&root, &attempt, &repo, Some(&runtime.state)).unwrap(),
        (expected, runtime.state.run_id.clone())
    );
}

#[test]
fn planner_node_status_distinguishes_user_paused_and_failed_nodes() {
    let mut snapshot = Snapshot {
        run_id: "test-run".into(),
        approved: true,
        plan_type: Some("graph".into()),
        original_goal: "test goal".into(),
        graph: Graph {
            nodes: vec![
                Node {
                    isolated_workspace: None,
                    id: "completed_task".into(),
                    task: "finished task".into(),
                },
                Node {
                    isolated_workspace: None,
                    id: "paused_task".into(),
                    task: "manually stopped task".into(),
                },
                Node {
                    isolated_workspace: None,
                    id: "app_interrupted_task".into(),
                    task: "interrupted task".into(),
                },
                Node {
                    isolated_workspace: None,
                    id: "failed_task".into(),
                    task: "broken task".into(),
                },
                Node {
                    isolated_workspace: None,
                    id: "waiting_task".into(),
                    task: "pending task".into(),
                },
            ],
            edges: vec![],
        },
        ..Snapshot::default()
    };

    let completed_node = NodeState {
        status: "completed".into(),
        ..NodeState::default()
    };

    let paused_node = NodeState {
        status: "failed".into(),
        error: Some("用户已停止本次执行；可以修改消息或重新运行。".into()),
        ..NodeState::default()
    };

    let interrupted_node = NodeState {
        status: "failed".into(),
        error: Some("Application stopped during this execution. Inspect and rerun.".into()),
        ..NodeState::default()
    };

    let failed_node = NodeState {
        status: "failed".into(),
        error: Some("TypeError: unsupported operand type(s)\nadditional traceback details".into()),
        ..NodeState::default()
    };

    let waiting_node = NodeState {
        status: "waiting".into(),
        ..NodeState::default()
    };

    snapshot
        .nodes
        .insert("completed_task".into(), completed_node);
    snapshot.nodes.insert("paused_task".into(), paused_node);
    snapshot
        .nodes
        .insert("app_interrupted_task".into(), interrupted_node);
    snapshot.nodes.insert("failed_task".into(), failed_node);
    snapshot.nodes.insert("waiting_task".into(), waiting_node);

    // Verify backend helper classifications
    assert!(snapshot.is_node_user_paused("paused_task"));
    assert!(!snapshot.is_node_failed("paused_task"));

    assert!(snapshot.is_node_user_paused("app_interrupted_task"));
    assert!(!snapshot.is_node_failed("app_interrupted_task"));

    assert!(!snapshot.is_node_user_paused("failed_task"));
    assert!(snapshot.is_node_failed("failed_task"));

    assert!(!snapshot.is_node_user_paused("completed_task"));
    assert!(!snapshot.is_node_failed("completed_task"));

    let user_paused = snapshot.user_paused_nodes();
    assert!(user_paused.contains(&"paused_task".to_string()));
    assert!(user_paused.contains(&"app_interrupted_task".to_string()));
    assert!(!user_paused.contains(&"failed_task".to_string()));

    let real_failures = snapshot.failed_nodes();
    assert!(real_failures.contains(&"failed_task".to_string()));
    assert!(!real_failures.contains(&"paused_task".to_string()));

    // Follow-ups carry only the one-shot rework note (no workspace announcement
    // or node status list; Planner uses read_graph).
    let followup = planner_followup_prompt("Please replan", Some("test-run"), &snapshot);
    assert_eq!(
        followup,
        format!("{PLANNER_REWORK_NOTE}\n\nPlease replan")
    );
}

#[test]
fn planner_followup_context_is_omitted_when_there_is_no_active_work() {
    let mut snapshot = Snapshot {
        run_id: "test-run".into(),
        approved: true,
        plan_type: Some("graph".into()),
        phase: "completed".into(),
        original_goal: "test goal".into(),
        graph: Graph {
            nodes: vec![
                Node {
                    isolated_workspace: None,
                    id: "first".into(),
                    task: "first".into(),
                },
                Node {
                    isolated_workspace: None,
                    id: "second".into(),
                    task: "second".into(),
                },
            ],
            edges: vec![],
        },
        ..Snapshot::default()
    };
    for name in ["first", "second"] {
        let node = NodeState {
            status: "completed".into(),
            ..NodeState::default()
        };
        snapshot.nodes.insert(name.into(), node);
    }
    // A completed graph injects the one-shot rework note on the first manual
    // follow-up, and sends the bare instruction afterwards.
    assert_eq!(
        planner_followup_prompt_text("Please review", &snapshot, true),
        format!("{PLANNER_REWORK_NOTE}\n\nPlease review")
    );
    assert_eq!(
        planner_followup_prompt_text("/goal Please review", &snapshot, true),
        format!("{PLANNER_REWORK_NOTE}\n\n/goal Please review")
    );
    assert_eq!(
        planner_followup_prompt_text("Please review", &snapshot, false),
        "Please review"
    );

    // A new draft awaiting approval receives only the user's instruction.
    snapshot.approved = false;
    snapshot.phase = "awaiting_approval".into();
    snapshot.nodes.get_mut("second").unwrap().status = "waiting".into();
    assert_eq!(
        planner_followup_prompt_text("Draft feedback", &snapshot, true),
        "Draft feedback"
    );

    // Legacy snapshots may still carry approval while showing a draft phase.
    snapshot.approved = true;
    assert_eq!(
        planner_followup_prompt_text("Still a draft", &snapshot, true),
        "Still a draft"
    );

    // An executing graph injects no workspace announcement or status list;
    // once the rework note is already consumed, the prompt is bare.
    snapshot.phase = "running".into();
    assert_eq!(
        planner_followup_prompt_text("Rework", &snapshot, false),
        "Rework"
    );
}

#[test]
fn planner_source_availability_tracks_the_current_result_not_previous_publications() {
    let temp = tempfile::tempdir().unwrap();
    let mut runtime = Runtime::open(temp.path()).unwrap();
    let mut candidate = Graph::default();
    crate::compiler::apply_graph_patch(
        &mut candidate,
        &crate::compiler::GraphPatch {
            nodes: vec![crate::compiler::NodeEdit {
                isolated_workspace: None,
                id: "source".into(),
                task: Some("An ordinary node id".into()),
                delete: false,
            }],
            edges: vec![],
        },
        false,
    )
    .unwrap();
    runtime.state.graph = candidate.clone();
    runtime.state.approved = true;
    runtime.state.published_heads.push("old".into());
    let node = runtime.state.nodes.entry("source".into()).or_default();
    node.status = "completed".into();
    node.head = Some("old".into());
    assert_eq!(runtime.planner_node_statuses(&candidate)["source"], "completed");
    runtime.state.nodes.get_mut("source").unwrap().head = Some("new".into());
    for phase in ["running", "publishing", "merging", "publication_failed"] {
        runtime.state.phase = phase.into();
        assert_eq!(runtime.planner_node_statuses(&candidate)["source"], "awaiting_integration");
        assert_eq!(runtime.state.nodes["source"].status, "completed");
    }
    runtime.state.published_heads.push("new".into());
    assert_eq!(runtime.planner_node_statuses(&candidate)["source"], "completed");
    candidate.nodes[0].task = "Rework".into();
    assert_eq!(runtime.planner_node_statuses(&candidate)["source"], "waiting");
}

#[test]
fn retired_planner_sessions_cannot_replace_or_rewrite_a_current_run_conversation() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("data");
    let repository = temp.path().join("source");
    let attempt = root.join("planning").join(Uuid::new_v4().to_string());
    let old_sessions = attempt.join("planner-session");
    fs::create_dir_all(&old_sessions).unwrap();
    fs::create_dir_all(&repository).unwrap();
    let old_id = Uuid::new_v4().to_string();
    let file = old_sessions.join(format!("old_{old_id}.jsonl"));
    let original = format!(
        "{}\n",
        serde_json::json!({"type":"session","version":3,"id":old_id,"cwd":repository})
    );
    fs::write(&file, &original).unwrap();
    let snapshot = Snapshot {
        run_id: Uuid::new_v4().to_string(),
        ..Default::default()
    };
    let (directory, id) = planner_session_directory_for_workspace(
        &root,
        &attempt,
        &repository,
        &repository,
        Some(&snapshot),
    )
    .unwrap();
    assert_eq!(
        directory,
        root.join("planner-sessions").join(&snapshot.run_id)
    );
    assert_eq!(id, snapshot.run_id);
    assert!(stored_planner_session_id(&old_sessions, &repository, &repository, &old_id).is_err());
    assert!(rebind_planner_session(&old_sessions, &old_id, &repository).is_err());
    assert_eq!(fs::read_to_string(&file).unwrap(), original);
}

#[cfg(feature = "fixture")]
#[test]
fn planner_continues_the_same_run_session_across_revisions_and_reload() {
    let temp = tempfile::TempDir::new().unwrap();
    let repo = crate::fixture::repository(temp.path()).unwrap();
    let script = temp.path().join("planner-session.sh");
    fs::write(&script, r#"cat >/dev/null
session=''
identity=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --session-dir) session="$2"; shift 2 ;;
    --session-id) identity="$2"; shift 2 ;;
    *) shift ;;
  esac
done
[ -n "$session" ] && [ -n "$identity" ] || exit 11
printf '%s|%s\n' "$session" "$identity" >> "$(dirname "$0")/session-trace.txt"
if [ -f "$session/pi-n_${identity}.jsonl" ]; then
  grep -q "\"id\":\"$identity\"" "$session/pi-n_${identity}.jsonl" || exit 12
  printf '%s' '{"nodes":[{"id":"first","task":"first"},{"id":"next","task":"next"}],"edges":[]}' > "$PI_N_GRAPH_PATH"
else
  printf '%s' '{"nodes":[{"id":"first","task":"first"}],"edges":[]}' > "$PI_N_GRAPH_PATH"
  cwd="$PWD"
  if command -v cygpath >/dev/null 2>&1; then cwd="$(cygpath -m "$PWD")"; fi
  printf '{"type":"session","version":3,"piNFormat":1,"piNRunId":"%s","id":"%s","cwd":"%s"}\n' "$PI_N_ACTIVE_RUN_ID" "$identity" "$cwd" > "$session/pi-n_${identity}.jsonl"
fi
printf '%s\n' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Planned"}]}}'
"#).unwrap();
    let root = temp.path().join("runtime");
    let config = Config {
        feedback_enabled: false,
        isolate_parallel_nodes: true,
        strict_workspace_isolation: false,
        post_task_review: false,
        planner_write_tools: true,
        environment: None,
        repository: repo.to_string_lossy().into(),
        engine: "pi".into(),
        pi_command: "/bin/sh".into(),
        pi_args: vec![script.to_string_lossy().into()],
        model: "mock/model".into(),
        thinking_level: "medium".into(),
        max_parallel: 2,
        max_feedback: 1,
        auto_approve: false,
        role_models: Default::default(),
    };
    let make_service = || {
        Arc::new(Service {
            runtime: Mutex::new(Runtime::open(&root).unwrap()),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
            planning: AtomicBool::new(false),
            extension: temp.path().join("unused.ts"),
        })
    };
    let first_service = make_service();
    let first = plan_goal_internal(
        "initial".into(),
        config.clone(),
        Some("graph"),
        None,
        None,
        &first_service,
        |_| {},
        |_| {},
    )
    .unwrap();
    let first_id = first.planning_id.clone().unwrap();
    drop(first_service);
    // Reload from the event store, not a process-local session pointer.
    let service = make_service();
    assert_eq!(service.runtime.lock().unwrap().state.run_id, first.run_id);
    let second = plan_goal_internal(
        "revision".into(),
        config,
        Some("graph"),
        None,
        Some(first.run_id.clone()),
        &service,
        |_| {},
        |_| {},
    )
    .unwrap();
    assert_ne!(first_id, second.planning_id.clone().unwrap());
    assert_eq!(second.graph.nodes.len(), 2);
    let trace = fs::read_to_string(temp.path().join("session-trace.txt")).unwrap();
    let lines: Vec<_> = trace.lines().collect();
    assert_eq!(lines.len(), 2);
    assert_eq!(
        lines[0],
        format!(
            "{}|{}",
            root.join("planner-sessions").join(&first.run_id).display(),
            first.run_id
        )
    );
    assert_eq!(lines[1], lines[0]);
    for id in [&first_id, second.planning_id.as_ref().unwrap()] {
        assert!(root
            .join("planning")
            .join(id)
            .join("planner.jsonl")
            .is_file());
    }
    assert!(!root
        .join("planning")
        .join(second.planning_id.unwrap())
        .join("planner-session")
        .exists());
}

#[cfg(feature = "fixture")]
#[test]
fn planner_revises_without_waiting_for_a_running_node() {
    let temp = tempfile::TempDir::new().unwrap();
    let repo = crate::fixture::repository(temp.path()).unwrap();
    let script = temp.path().join("live-revise.sh");
    fs::write(&script, r#"input="$(cat)"
printf '%s' "$input" | grep -q "You are now at " && exit 11
printf '%s' "$input" | grep -q 'Current graph node status:' && exit 12
printf '%s' "$input" | grep -q 'Update pending' || exit 13
printf '%s' '{"nodes":[{"id":"keep","task":"keep"},{"id":"pending","task":"updated"}],"edges":[{"from":"keep","to":"pending","feedback":false}]}' > "$PI_N_GRAPH_PATH"
printf '%s\n' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Updated"}]}}'
"#).unwrap();
    let config = Config {
        feedback_enabled: false,
        isolate_parallel_nodes: true,
        strict_workspace_isolation: false,
        environment: None,
        repository: repo.to_string_lossy().into(),
        engine: "pi".into(),
        pi_command: "/bin/sh".into(),
        pi_args: vec![script.to_string_lossy().into()],
        model: "mock/model".into(),
        thinking_level: "medium".into(),
        max_parallel: 2,
        max_feedback: 1,
        auto_approve: false,
        role_models: Default::default(),
        post_task_review: false,
        planner_write_tools: true,
    };
    let mut runtime = Runtime::open(&temp.path().join("runtime")).unwrap();
    create_private_run(
        &mut runtime,
        Graph {
            nodes: vec![
                Node {
                    isolated_workspace: None,
                    id: "keep".into(),
                    task: "keep".into(),
                },
                Node {
                    isolated_workspace: None,
                    id: "pending".into(),
                    task: "pending".into(),
                },
            ],
            edges: vec![Edge {
                from: "keep".into(),
                to: "pending".into(),
                feedback: false,
            }],
        },
        config.clone(),
    )
    .unwrap();
    runtime.set_route("graph").unwrap();
    runtime.approve().unwrap();
    let run_id = runtime.state.run_id.clone();
    let mut running_job = runtime.jobs().unwrap().remove(0);
    if running_job.materialize_source {
        let exclusions = runtime.exclusions().unwrap();
        runtime
            .attach_job_source(&mut running_job, &exclusions)
            .unwrap();
    }
    let running = running_job.execution;
    // An active writer already has a prepared directory; Planner must be able
    // to launch there without draining it.
    crate::workspace::prepare(
        &repo,
        std::path::Path::new(&running.worktree),
        &running.before,
        &[],
    )
    .unwrap();
    runtime
        .emit(EventKind::Prepared {
            execution_id: running.id.clone(),
            head: running.before.clone(),
        })
        .unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    let snapshot = plan_goal_internal(
        "Update pending".into(),
        config,
        Some("graph"),
        None,
        Some(run_id.clone()),
        &service,
        |_| {},
        |_| {},
    )
    .unwrap();
    assert_eq!(snapshot.run_id, run_id);
    assert!(snapshot.approved);
    assert!(!snapshot.paused);
    // Planner stays in source by default without waiting for running nodes;
    // the active writer remains running undisturbed.
    assert_eq!(snapshot.nodes["keep"].status, "running");
    assert_eq!(
        snapshot
            .executions
            .iter()
            .find(|exec| exec.id == running.id)
            .unwrap()
            .status,
        "running"
    );
    assert_eq!(snapshot.nodes["pending"].status, "waiting");
    let planning = snapshot.planning.as_ref().unwrap();
    assert_eq!(planning.workspace_execution_id, None);
    assert_eq!(
        PathBuf::from(planning.worktree.as_deref().unwrap())
            .canonicalize()
            .unwrap(),
        repo.canonicalize().unwrap()
    );
    assert_eq!(
        snapshot
            .graph
            .nodes
            .iter()
            .find(|node| node.id == "pending")
            .unwrap()
            .task,
        "updated"
    );
}
