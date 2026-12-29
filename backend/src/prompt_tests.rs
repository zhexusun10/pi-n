use super::*;

#[path = "prompt_tests/activity.rs"]
mod activity;

#[cfg(feature = "fixture")]
#[path = "prompt_tests/concurrency.rs"]
mod concurrency;

#[path = "prompt_tests/controls.rs"]
mod controls;

#[path = "prompt_tests/metrics.rs"]
mod metrics;

#[cfg(feature = "fixture")]
#[path = "prompt_tests/planner_lifecycle.rs"]
mod planner_lifecycle;

#[path = "prompt_tests/planner_revision.rs"]
mod planner_revision;

#[path = "prompt_tests/planner_workspaces.rs"]
mod planner_workspaces;

#[path = "prompt_tests/publication.rs"]
mod publication;

#[path = "prompt_tests/settings.rs"]
mod settings;

#[path = "prompt_tests/transcript.rs"]
mod transcript;

#[path = "prompt_tests/transport.rs"]
mod transport;

#[path = "prompt_tests/workspace_inputs.rs"]
mod workspace_inputs;

#[cfg(feature = "fixture")]
fn create_private_run(runtime: &mut Runtime, mut graph: Graph, mut config: Config) -> Result<(), String> {
    config.isolated_workspaces_enabled = true;
    for node in &mut graph.nodes {
        node.isolated_workspace = Some(true);
    }
    runtime.create(graph, config)?;
    runtime.set_route("graph")?;
    runtime.store.select_run(Some(&runtime.state.run_id))
}

#[test]
fn planner_system_prompt_only_changes_workspace_guidance_between_modes() {
    let full = bundled_planner_prompt(true);
    assert_eq!(full, PLANNER_PROMPT.trim());
    let defaults = Config::default();
    let shared = bundled_planner_prompt(defaults.isolated_workspaces_enabled);
    let (intro, rest) = full.split_once(" Dependency edges only pass workspaces,").unwrap();
    let (_, rest) = rest.split_once(" You work in the source workspace:").unwrap();
    let (rules, end) = rest.split_once("- Choose shared or isolated workspaces").unwrap();
    let (_, end) = end.split_once('\n').unwrap();
    let isolated_rule = "- Use project-root-relative paths when referencing files.";
    let shared_rule = "- Show file paths clearly when working with files.";
    assert!(end.starts_with(isolated_rule));
    let end = end.replacen(isolated_rule, shared_rule, 1);
    let shared_workspace = "Dependency edges determine execution order, not file visibility, and do not pass node IDs, tasks, or conversations. You and all nodes share the source workspace:";
    assert_eq!(shared, format!("{intro} {shared_workspace}{rules}{end}"));
    assert!(!shared.contains("isolated"));
    assert_eq!(SHARED_REWORK_NOTE, PLANNER_REWORK_NOTE
        .replace(" or awaiting_integration", "")
        .replace(" with the updated dependencies' workspace states", ""));
    assert!(planner_system_prompt(&shared, defaults.post_task_review).unwrap().contains(PLANNER_REVIEW_RULE));
}

#[test]
fn planner_system_prompt_gates_review_rule() {
    let base = PLANNER_PROMPT.trim();
    assert_eq!(planner_system_prompt(base, false).unwrap(), base);
    let enabled = planner_system_prompt(base, true).unwrap();
    let rules = enabled
        .split_once("<rules>")
        .unwrap()
        .1
        .split_once("</rules>")
        .unwrap()
        .0;
    assert!(rules
        .trim_end()
        .ends_with(&format!("- {PLANNER_REVIEW_RULE}")));
    assert_eq!(
        enabled.replace(&format!("- {PLANNER_REVIEW_RULE}\n"), ""),
        base,
        "enabling review must preserve the rest of the Planner prompt"
    );
}

#[test]
fn planner_system_prompt_preserves_inline_and_file_overrides() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("custom-planner.md");
    let path_text = path.to_str().unwrap();
    for custom in [
        "Custom Planner identity.",
        "Custom Planner identity.\n<rules>\n- Keep existing guidance.\n</rules>\nSuffix.",
    ] {
        fs::write(&path, custom).unwrap();
        assert_eq!(planner_system_prompt(custom, false).unwrap(), custom);
        assert_eq!(planner_system_prompt(path_text, false).unwrap(), path_text);
        let inline = planner_system_prompt(custom, true).unwrap();
        assert!(inline.contains(&format!("\n- {PLANNER_REVIEW_RULE}\n</rules>")));
        assert_eq!(inline.matches("<rules>").count(), 1);
        assert_eq!(planner_system_prompt(path_text, true).unwrap(), inline);
        assert_eq!(fs::read_to_string(&path).unwrap(), custom);
        if custom.contains("</rules>") {
            assert_eq!(
                inline.replace(&format!("- {PLANNER_REVIEW_RULE}\n"), ""),
                custom
            );
        } else {
            assert!(inline.starts_with(custom));
        }
    }
    fs::write(&path, [0xff]).unwrap();
    assert!(planner_system_prompt(path_text, true)
        .unwrap_err()
        .contains("Cannot read Planner system prompt"));
}

#[test]
fn planning_prompts_separate_user_query_from_system() {
    for isolated in [false, true] {
        let prompt = bundled_planner_prompt(isolated);
        assert!(!prompt.contains("{{query}}"));
        assert!(!prompt.contains("User query:"));
    }
}

#[test]
fn get_merger_prompt_reads_written_disk_prompt_and_falls_back() {
    let temp = tempfile::TempDir::new().unwrap();
    let runtime = Runtime::open(temp.path()).unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    });
    let run_id = service.runtime.lock().unwrap().state.run_id.clone();
    let merger_id = "merger-123";

    // 1. When merger is not registered, returns error
    assert!(get_merger_prompt(
        &serde_json::json!({"runId": run_id, "executionId": merger_id}),
        &service,
    )
    .is_err());

    // 2. Register merger in state
    service
        .runtime
        .lock()
        .unwrap()
        .state
        .mode.compile_mut().mergers
        .push(Execution {
            merger_target: Some(crate::model::MergerTarget::Node("feat_qa".into())),
            id: merger_id.into(),
            // A misleading display label must not switch this repair to publication.
            node: "merger".into(),
            revision: 1,
            attempt: 1,
            session_id: merger_id.into(),
            worktree: temp.path().to_string_lossy().into(),
            before: "head".into(),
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
        });
    service
        .runtime
        .lock()
        .unwrap()
        .state
        .mode.compile_mut().graph
        .nodes
        .push(Node {
            isolated_workspace: None,
            id: "feat_qa".into(),
            task: "Feature QA verification task".into(),
        });

    service
        .runtime
        .lock()
        .unwrap()
        .emit(EventKind::Steered {
            identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
            execution_id: "feat-qa-execution".into(),
            node: "feat_qa".into(),
            instruction: "Keep the public API compatible".into(),
            request_id: "api".into(),
            images: None,
        })
        .unwrap();

    // Node fallback still computes from the target task, not publication steers.
    let fallback = get_merger_prompt(
        &serde_json::json!({"runId": run_id, "executionId": merger_id}),
        &service,
    )
    .unwrap();
    assert!(fallback["prompt"]
        .as_str()
        .unwrap()
        .contains("Feature QA verification task"));
    assert!(!fallback["prompt"]
        .as_str()
        .unwrap()
        .contains("<user further request>"));

    // Final publication receives the goal and accepted user requests.
    {
        let mut runtime = service.runtime.lock().unwrap();
        // Same display label and execution ID, different typed objective.
        runtime.state.mode.compile_mut().mergers[0].merger_target = Some(crate::model::MergerTarget::Publication);
        runtime.state.original_goal = "Original goal".into();
    }
    let publication = get_merger_prompt(
        &serde_json::json!({"runId": run_id, "executionId": merger_id}),
        &service,
    )
    .unwrap();
    let prompt = publication["prompt"].as_str().unwrap();
    assert!(prompt.contains("Original goal\n\n<user further request>"));
    assert!(prompt.contains(
        "<user further request>\nKeep the public API compatible\n</user further request>"
    ));

    // Intermediate source write-back uses the incident node's objective.
    {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.state.mode.compile_mut().graph.nodes.push(Node {
            isolated_workspace: None,
            id: "upstream".into(),
            task: "Completed upstream implementation".into(),
        });
        runtime.state.mode.compile_mut().graph.edges.push(Edge {
            from: "upstream".into(),
            to: "feat_qa".into(),
            feedback: false,
        });
        runtime.state.nodes.insert(
            "upstream".into(),
            NodeState {
                status: "completed".into(),
                head: Some("upstream-head".into()),
                ..Default::default()
            },
        );
        runtime
            .state
            .nodes
            .insert("feat_qa".into(), NodeState::default());
        runtime.state.mode.compile_mut().batch_handoff = Some(BatchHandoff {
            recovery_execution_ids: vec![],
            consumers: vec!["feat_qa".into()],
        });
        runtime.state.mode.compile_mut().publication = Some(Publication {
            repository: temp.path().to_string_lossy().into(),
            heads: vec!["upstream-head".into()],
            status: "merging".into(),
            head: None,
            error: None,
            started_at: 0,
            completed_at: None,
        });
    }
    let handoff = get_merger_prompt(
        &serde_json::json!({"runId": run_id, "executionId": merger_id}),
        &service,
    )
    .unwrap();
    let prompt = handoff["prompt"].as_str().unwrap();
    assert!(prompt.contains("Feature QA verification task"));
    assert!(!prompt.contains("Original goal"));
    assert!(!prompt.contains("<user further request>"));

    // 3. When system-prompt.md is written to disk, it reads the disk file directly
    let session_dir = temp.path().join("mergers").join(merger_id);
    fs::create_dir_all(&session_dir).unwrap();
    let disk_prompt = "Custom disk system prompt for merger";
    fs::write(session_dir.join("system-prompt.md"), disk_prompt).unwrap();

    let disk_res = get_merger_prompt(
        &serde_json::json!({"runId": run_id, "executionId": merger_id}),
        &service,
    )
    .unwrap();
    assert_eq!(disk_res["prompt"], disk_prompt);
}
