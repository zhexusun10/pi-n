use super::*;

fn chain() -> Graph {
    Graph {
        nodes: ["up", "target", "child", "keep"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: Some(true),
                id: name.into(),
                task: format!("task {name}"),
            })
            .collect(),
        edges: [("up", "target"), ("target", "child")]
            .into_iter()
            .map(|(from, to)| Edge {
                from: from.into(),
                to: to.into(),
                feedback: false,
            })
            .collect(),
    }
}

fn request(from: Option<&str>, to: Option<&str>, feedback: bool) -> ManualNodeRequest {
    ManualNodeRequest {
        node: Node {
            isolated_workspace: None,
            id: "new".into(),
            task: "new task".into(),
        },
        from: from.map(str::to_string),
        to: to.map(str::to_string),
        feedback,
        confirmed_completed: Vec::new(),
    }
}

fn confirmed(runtime: &Runtime, names: &[&str]) -> Vec<ManualNodeConfirmation> {
    names
        .iter()
        .map(|name| {
            let node = &runtime.state.nodes[*name];
            ManualNodeConfirmation {
                id: (*name).into(),
                revision: node.revision,
                head: node.head.clone(),
                execution_id: runtime.latest_node_execution(name).unwrap().id.clone(),
            }
        })
        .collect()
}

fn completed_chain() -> (tempfile::TempDir, PathBuf, Runtime) {
    let mut graph = chain();
    for node in &mut graph.nodes {
        node.isolated_workspace = Some(false);
    }
    let (temp, source, mut runtime) = setup(true, graph.clone());
    runtime
        .emit(EventKind::GraphRevised {
            graph: Some(graph),
            planning_id: "existing-planner".into(),
            planning: PlanningSummary {
                planning_id: "existing-planner".into(),
                ..Default::default()
            },
            invalidated: vec![],
            source_head: None,
        })
        .unwrap();
    runtime.approve().unwrap();
    for _ in 0..3 {
        let jobs = runtime.jobs().unwrap();
        assert!(!jobs.is_empty());
        for job in jobs {
            assert!(job.in_source());
            let name = &job.execution.node;
            fs::write(source.join(format!("{name}.txt")), name).unwrap();
            runtime
                .finish(&job.execution, Ok((String::new(), "completed".into())))
                .unwrap();
        }
    }
    assert!(runtime
        .state
        .nodes
        .values()
        .all(|node| node.status == "completed"));
    (temp, source, runtime)
}

#[test]
fn unstarted_task_edit_preserves_run_and_replays_without_resetting_work() {
    let (_temp, _source, mut runtime) = setup(true, chain());
    runtime.approve().unwrap();
    let jobs = runtime.jobs().unwrap();
    assert!(jobs.iter().any(|job| job.execution.node == "up"));
    assert!(!jobs.iter().any(|job| job.execution.node == "child"));
    let run_id = runtime.state.run_id.clone();
    let executions = runtime.state.executions.len();
    let phase = runtime.state.phase.clone();
    let up_status = runtime.state.nodes["up"].status.clone();
    runtime
        .update_unstarted_node_task("child", "task child", "new child task")
        .unwrap();
    assert_eq!(runtime.state.run_id, run_id);
    assert_eq!(
        runtime
            .state
            .mode.compile_view().graph
            .nodes
            .iter()
            .find(|n| n.id == "child")
            .unwrap()
            .task,
        "new child task"
    );
    assert_eq!(runtime.state.executions.len(), executions);
    assert_eq!(runtime.state.nodes["up"].status, up_status);
    assert_eq!(runtime.state.phase, phase);
    assert!(runtime
        .update_unstarted_node_task("child", "task child", "stale")
        .is_err());
    assert!(runtime
        .update_unstarted_node_task("up", "task up", "too late")
        .is_err());
    assert!(runtime
        .update_unstarted_node_task("child", "new child task", "  ")
        .is_err());
    let replay = runtime.store.load(&run_id).unwrap();
    assert_eq!(replay.mode.compile_view().graph, runtime.state.mode.compile_view().graph);
    assert_eq!(replay.phase, phase);
    assert_eq!(replay.executions.len(), executions);
}

#[test]
fn unstarted_task_edit_is_used_by_the_first_execution() {
    let (_temp, _source, mut runtime) = setup(true, chain());
    let run_id = runtime.state.run_id.clone();
    runtime
        .update_unstarted_node_task("up", "task up", "updated upstream task")
        .unwrap();
    assert_eq!(runtime.state.phase, "awaiting_approval");
    assert_eq!(
        runtime.store.load(&run_id).unwrap().mode.compile_view().graph,
        runtime.state.mode.compile_view().graph
    );
    runtime.approve().unwrap();
    let jobs = runtime.jobs().unwrap();
    let up = jobs.iter().find(|job| job.execution.node == "up").unwrap();
    assert_eq!(up.task, "updated upstream task");
    assert!(runtime
        .update_unstarted_node_task("up", "updated upstream task", "racing edit")
        .is_err());
}

#[test]
fn manual_node_draft_validates_atomically_and_replays() {
    let (_temp, _source, mut runtime) = setup(true, chain());
    let mut config = runtime.state.mode.compile_view().config.clone().unwrap();
    config.feedback_enabled = true;
    runtime.save_default_config(&config).unwrap();
    let run_id = runtime.state.run_id.clone();
    let mut bad = request(None, None, false);
    bad.node.id = "UP".into();
    assert!(runtime.add_manual_node(bad).unwrap_err().contains("E202"));
    assert_eq!(runtime.state.mode.compile_view().graph, chain());
    assert!(runtime.add_manual_node(request(None, None, true)).is_err());
    assert!(
        runtime
            .add_manual_node(request(None, Some("target"), true))
            .is_err(),
        "feedback targets must be dependency ancestors"
    );
    assert_eq!(runtime.state.mode.compile_view().graph, chain());
    runtime
        .add_manual_node(request(Some("up"), Some("target"), false))
        .unwrap();
    assert!(!runtime.state.approved());
    assert_eq!(runtime.state.phase, "awaiting_approval");
    assert_eq!(runtime.state.nodes["new"].status, "waiting");
    assert!(!runtime
        .state
        .mode.compile_view().graph
        .edges
        .iter()
        .any(|edge| edge.from == "up" && edge.to == "target"));
    assert_eq!(
        runtime.store.load(&run_id).unwrap().mode.compile_view().graph,
        runtime.state.mode.compile_view().graph
    );
}

#[test]
fn manual_node_feedback_respects_frozen_run_setting_over_global_settings() {
    let (_temp, _source, mut runtime) = setup(true, chain());
    let events = runtime.state.events.len();
    assert!(runtime
        .add_manual_node(request(Some("target"), Some("up"), true))
        .unwrap_err()
        .contains("Enable Feedback in Settings"));
    assert_eq!(runtime.state.events.len(), events);
    assert_eq!(runtime.state.mode.compile_view().graph, chain());
    // Enabling the global toggle after the Run started does not unlock feedback for it.
    let mut saved = runtime.state.mode.compile_view().config.clone().unwrap();
    saved.feedback_enabled = true;
    runtime.save_default_config(&saved).unwrap();
    assert!(runtime
        .add_manual_node(request(Some("target"), Some("up"), true))
        .unwrap_err()
        .contains("Enable Feedback in Settings"));
    // Conversely, a Run created with feedback enabled keeps it even after global opt-out.
    saved.feedback_enabled = false;
    runtime.save_default_config(&saved).unwrap();
    runtime.state.mode.compile_mut().config.as_mut().unwrap().feedback_enabled = true;
    runtime
        .add_manual_node(request(Some("target"), Some("up"), true))
        .unwrap();
    assert!(runtime.state.mode.compile_view().graph.edges.iter().any(|edge| edge.feedback));
}

#[test]
fn manual_node_confirmed_insertion_invalidates_only_dependents_and_replays() {
    let (_temp, _source, mut runtime) = completed_chain();
    let run_id = runtime.state.run_id.clone();
    let keep = runtime.state.nodes["keep"].head.clone();
    let up = runtime.state.nodes["up"].head.clone();
    let mut add = request(Some("up"), Some("target"), false);
    let event_count = runtime.state.events.len();
    assert!(runtime
        .add_manual_node(add.clone())
        .unwrap_err()
        .contains("confirmation"));
    add.confirmed_completed = confirmed(&runtime, &["target"]);
    assert!(
        runtime.add_manual_node(add.clone()).is_err(),
        "downstream completion also needs confirmation"
    );
    add.confirmed_completed = confirmed(&runtime, &["target", "child"]);
    add.confirmed_completed[0].revision += 1;
    assert!(
        runtime.add_manual_node(add.clone()).is_err(),
        "stale confirmations cannot authorize another result"
    );
    assert_eq!(runtime.state.events.len(), event_count);
    add.confirmed_completed = confirmed(&runtime, &["target", "child"]);
    runtime.add_manual_node(add).unwrap();
    assert_eq!(runtime.state.nodes["new"].status, "waiting");
    assert_eq!(runtime.state.nodes["target"].status, "dirty");
    assert_eq!(runtime.state.nodes["child"].status, "dirty");
    assert_eq!(runtime.state.nodes["keep"].head, keep);
    assert_eq!(runtime.state.nodes["up"].head, up);
    assert_eq!(
        runtime.state.mode.compile_view().planning_id.as_deref(),
        Some("existing-planner")
    );
    assert_eq!(runtime.state.phase, "running");
    let replay = runtime.store.load(&run_id).unwrap();
    assert_eq!(replay.mode.compile_view().graph, runtime.state.mode.compile_view().graph);
    assert_eq!(replay.nodes["target"].status, "dirty");
    assert_eq!(replay.nodes["keep"].head, keep);
    assert_eq!(replay.mode.compile_view().planning_id.as_deref(), Some("existing-planner"));
    assert_eq!(
        runtime
            .jobs()
            .unwrap()
            .iter()
            .map(|job| job.execution.node.as_str())
            .collect::<Vec<_>>(),
        vec!["new"]
    );
}

#[test]
fn manual_node_preview_matches_commit_for_dependency_and_feedback_without_writing() {
    let (_temp, _source, mut runtime) = completed_chain();
    runtime.state.mode.compile_mut().config.as_mut().unwrap().feedback_enabled = true;
    let cursor = runtime.state.event_cursor();
    let graph = runtime.state.mode.compile_view().graph.clone();
    let insertion = request(Some("up"), Some("target"), false);
    let preview = runtime.preview_manual_node(insertion.clone()).unwrap();
    assert_eq!(preview.run_id, runtime.state.run_id);
    assert_eq!(preview.event_cursor, cursor);
    assert!(!preview.invalid_feedback);
    assert_eq!(preview.completed, confirmed(&runtime, &["target", "child"]));
    let review = request(Some("child"), Some("target"), true);
    let warning = runtime.preview_manual_node(review).unwrap();
    assert!(!warning.invalid_feedback);
    assert_eq!(warning.completed, preview.completed);
    let invalid = request(Some("up"), Some("child"), true);
    let rejected = runtime.preview_manual_node(invalid.clone()).unwrap();
    assert!(rejected.invalid_feedback && rejected.completed.is_empty());
    assert!(runtime.add_manual_node(invalid).unwrap_err().contains("E207"));
    let mut stale = request(None, None, false);
    stale.confirmed_completed = preview.completed.clone();
    assert!(runtime.add_manual_node(stale).unwrap_err().contains("confirmation"));
    let mut extra = insertion.clone();
    extra.confirmed_completed = preview.completed.clone();
    extra.confirmed_completed.push(extra.confirmed_completed[0].clone());
    assert!(runtime.add_manual_node(extra).unwrap_err().contains("confirmation"));
    assert_eq!(cursor, runtime.state.event_cursor());
    assert_eq!(runtime.state.mode.compile_view().graph, graph);
    let replay = runtime.store.load(&runtime.state.run_id).unwrap();
    assert_eq!(replay.event_cursor(), cursor);
    assert_eq!(replay.mode.compile_view().graph, graph);
    runtime.add_manual_node(ManualNodeRequest {
        confirmed_completed: preview.completed,
        ..insertion
    }).unwrap();
    assert_eq!(runtime.state.nodes["target"].status, "dirty");
    assert_eq!(runtime.state.nodes["child"].status, "dirty");
}

#[test]
fn manual_node_confirmation_cannot_authorize_a_later_shared_repair() {
    let graph: Graph = serde_json::from_value(serde_json::json!({
        "nodes": [
            {"id": "owner", "task": "implement", "isolatedWorkspace": false},
            {"id": "review", "task": "check", "isolatedWorkspace": false}
        ],
        "edges": [
            {"from": "owner", "to": "review", "feedback": false},
            {"from": "review", "to": "owner", "feedback": true}
        ]
    }))
    .unwrap();
    let (_temp, _source, mut rt, config) = runtime_fixture(false, &graph);
    rt.create(graph, config).unwrap();
    rt.set_route("graph").unwrap();
    rt.approve().unwrap();
    let owner = rt.jobs().unwrap().remove(0);
    rt.finish_test_turn(&owner, "first");
    let review = rt.jobs().unwrap().remove(0);
    let mut add = request(None, Some("owner"), false);
    add.confirmed_completed = confirmed(&rt, &["owner"]);
    rt.finish_test_turn(&review, "fix this\n<FEEDBACK>");
    let repair = rt.jobs().unwrap().remove(0);
    rt.finish_test_turn(&repair, "repaired");
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    let before = rt.state.events.len();
    assert_eq!(
        add.confirmed_completed[0].revision,
        rt.state.nodes["owner"].revision
    );
    assert_eq!(
        add.confirmed_completed[0].head,
        rt.state.nodes["owner"].head
    );
    assert!(serde_json::from_value::<ManualNodeConfirmation>(serde_json::json!({
        "id": "owner", "revision": 1, "head": ""
    })).is_err());
    for id in [owner.execution.id, String::new()] {
        add.confirmed_completed[0].execution_id = id;
        assert!(rt
            .add_manual_node(add.clone())
            .unwrap_err()
            .contains("confirmation"));
        assert_eq!(rt.state.events.len(), before);
    }
    add.confirmed_completed = confirmed(&rt, &["owner"]);
    rt.add_manual_node(add).unwrap();
    assert_eq!(rt.state.nodes["owner"].status, "dirty");
}

#[test]
fn manual_node_after_review_awaits_approval_without_resetting_completed_work() {
    let (_temp, _source, mut runtime) = completed_chain();
    let delivery = &runtime.latest_node_execution("child").unwrap().id;
    let review = Some(crate::model::ReviewDelivery { execution_id: delivery.clone() });
    runtime
        .emit(EventKind::PlannerReviewFinished {
            planning: PlanningSummary {
                planning_id: "review".into(),
                review,
                ..Default::default()
            },
            approval_required: true,
        })
        .unwrap();
    let keep_head = runtime.state.nodes["keep"].head.clone();
    let up_head = runtime.state.nodes["up"].head.clone();
    let mut add = request(Some("up"), Some("target"), false);
    add.confirmed_completed = confirmed(&runtime, &["target", "child"]);
    runtime.add_manual_node(add).unwrap();
    assert!(!runtime.state.approved());
    assert_eq!(runtime.state.phase, "awaiting_approval");
    assert_eq!(runtime.state.nodes["keep"].status, "completed");
    assert_eq!(runtime.state.nodes["keep"].head, keep_head);
    assert_eq!(runtime.state.nodes["up"].head, up_head);
    assert_eq!(runtime.state.nodes["target"].status, "dirty");
    assert_eq!(runtime.state.nodes["child"].status, "dirty");
    assert_eq!(runtime.state.nodes["new"].status, "waiting");
    let replay = runtime.store.load(&runtime.state.run_id).unwrap();
    assert!(!replay.approved());
    assert_eq!(replay.nodes["keep"].head, keep_head);
    assert_eq!(replay.nodes["target"].status, "dirty");
}

#[test]
fn manual_node_feedback_warns_but_does_not_invalidate_until_verdict_and_keeps_pause() {
    let (_temp, _source, mut runtime) = completed_chain();
    runtime.state.mode.compile_mut().config.as_mut().unwrap().feedback_enabled = true;
    runtime.pause(true).unwrap();
    let mut add = request(Some("child"), Some("target"), true);
    assert!(runtime
        .add_manual_node(add.clone())
        .unwrap_err()
        .contains("confirmation"));
    add.confirmed_completed = confirmed(&runtime, &["target", "child"]);
    runtime.add_manual_node(add).unwrap();
    assert!(runtime.state.paused);
    assert_eq!(runtime.state.phase, "paused");
    assert_eq!(runtime.state.nodes["target"].status, "completed");
    assert_eq!(runtime.state.nodes["child"].status, "completed");
    assert!(runtime
        .state
        .mode.compile_view().graph
        .edges
        .iter()
        .any(|edge| edge.from == "new" && edge.to == "target" && edge.feedback));
    assert!(runtime.jobs().unwrap().is_empty());
    let replay = runtime.store.load(&runtime.state.run_id).unwrap();
    assert!(replay.paused);
    assert_eq!(replay.nodes["target"].status, "completed");
}

#[test]
fn manual_node_rejects_affected_running_writers_but_allows_unrelated_work() {
    let (_temp, _source, mut runtime) = setup(true, chain());
    runtime.approve().unwrap();
    let jobs = runtime.jobs().unwrap();
    assert!(jobs.iter().any(|job| job.execution.node == "up"));
    assert!(
        runtime
            .add_manual_node(request(None, Some("target"), false))
            .is_ok(),
        "a waiting target can acquire a new dependency while unrelated roots run"
    );
    let mut other = request(None, Some("up"), false);
    other.node.id = "other".into();
    let before = runtime.state.mode.compile_view().graph.clone();
    assert!(runtime
        .add_manual_node(other)
        .unwrap_err()
        .contains("running"));
    assert_eq!(runtime.state.mode.compile_view().graph, before);
}

#[test]
#[cfg(feature = "fixture")]
fn manual_node_after_plain_folder_publication_uses_fresh_source_when_shadow_was_reclaimed() {
    let (temp, source, mut runtime) = setup(false, single());
    workspace::remove_shadow_repo(&source).unwrap();
    runtime.approve().unwrap();
    let mut initial = runtime.jobs().unwrap().remove(0);
    assert_admitted_source(&mut runtime, &mut initial);
    let path = Path::new(&initial.execution.worktree);
    workspace::prepare(&source, path, &initial.execution.before, &[]).unwrap();
    fs::write(path.join("published.txt"), "published").unwrap();
    let head = workspace::snapshot_node(path, &source, "task").unwrap();
    runtime
        .finish(&initial.execution, Ok((head, "completed".into())))
        .unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    let publication = runtime.state.mode.compile_view().publication.clone().unwrap();
    let head =
        crate::graph_merge::merge_graph(&source, &publication.heads, || Err("conflict".into()))
            .unwrap();
    runtime
        .emit(EventKind::PublicationCompleted { head })
        .unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "completed");
    runtime.reclaim_shadow(&source).unwrap();
    fs::write(source.join("user-edit.txt"), "current").unwrap();

    runtime
        .add_manual_node(request(Some("task"), None, false))
        .unwrap();
    assert!(workspace::shadow_repo_if_exists(&source).unwrap().is_none());
    let mut job = runtime.jobs().unwrap().remove(0);
    assert_eq!(job.execution.node, "new");
    assert!(job.in_source());
    assert_eq!(Path::new(&job.execution.worktree), source);
    assert!(workspace::shadow_repo_if_exists(&source).unwrap().is_none());
    assert_admitted_source(&mut runtime, &mut job);
    let script = temp.path().join("manual-node.sh");
    fs::write(&script, "cat >/dev/null\ntest -f published.txt && test \"$(cat user-edit.txt)\" = current || exit 1\nprintf '%s\\n' '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Completed\"}]}}'\n").unwrap();
    job.config.pi_command = "/bin/sh".into();
    job.config.pi_args = vec![script.to_string_lossy().into()];
    let result = perform(
        &job,
        &runtime.root,
        |_| {},
        |_| Ok(()),
    );
    let (head, output) =
        result.expect("reclaimed parent snapshots must not hide published or current source files");
    runtime.finish(&job.execution, Ok((head, output))).unwrap();
    assert_eq!(runtime.state.nodes["new"].status, "completed");
}

#[test]
fn manual_node_never_races_a_running_published_result() {
    let (_temp, _source, mut runtime) = setup(true, chain());
    runtime.approve().unwrap();
    let input = crate::environment::CompositeResult {
        domain: crate::environment::Domain {
            platform: "test".into(),
            arch: "test".into(),
            baseline: "base".into(),
            policy: "test".into(),
            contract: "test".into(),
        },
        code_ref: "code".into(),
        environment_ref: "env".into(),
        launch_ref: "launch".into(),
        layout: None,
        generation: "generation".into(),
        selected_from: vec![],
        inheritance: None,
    };
    runtime
        .emit(EventKind::ResultExecutionStarted {
            input,
            args: vec![],
        })
        .unwrap();
    let graph = runtime.state.mode.compile_view().graph.clone();
    let events = runtime.state.events.len();
    assert!(runtime
        .add_manual_node(request(None, None, false))
        .unwrap_err()
        .contains("published result"));
    assert_eq!(runtime.state.phase, "launching_result");
    assert_eq!(runtime.state.mode.compile_view().graph, graph);
    assert_eq!(runtime.state.events.len(), events);
    assert!(runtime.revise_graph(graph.clone(), PlanningSummary::default()).unwrap_err().contains("published result"));
    // A writer's durable status is authoritative even if another operation
    // or an old checkpoint left the phase stale.
    runtime.state.phase = "running".into();
    assert!(runtime.revise_graph(graph.clone(), PlanningSummary::default()).unwrap_err().contains("published result"));
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.events.len(), events);
    assert!(runtime
        .add_manual_node(request(None, None, false))
        .unwrap_err()
        .contains("published result"));
    assert_eq!(runtime.state.mode.compile_view().graph, graph);
}

#[test]
fn manual_node_never_interrupts_a_paused_source_direct_recovery() {
    let (_temp, _source, mut runtime) = setup(true, chain());
    runtime.approve().unwrap();
    runtime.pause(true).unwrap();
    runtime
        .state
        .nodes
        .get_mut("up")
        .unwrap()
        .turn.set_intent(crate::model::TurnIntent::Standalone);
    let before = runtime.state.mode.compile_view().graph.clone();
    assert!(runtime
        .add_manual_node(request(None, None, false))
        .unwrap_err()
        .contains("follow-up"));
    assert_eq!(runtime.state.mode.compile_view().graph, before);
    assert!(runtime.state.paused);
}

#[test]
fn manual_node_prunes_indirect_redundant_dependencies() {
    let graph = Graph {
        nodes: vec![
            Node { isolated_workspace: None, id: "a".into(), task: "A".into() },
            Node { isolated_workspace: None, id: "b".into(), task: "B".into() },
            Node { isolated_workspace: None, id: "c".into(), task: "C".into() },
        ],
        edges: vec![
            Edge { from: "a".into(), to: "b".into(), feedback: false },
            Edge { from: "a".into(), to: "c".into(), feedback: false },
        ],
    };
    let (_temp, _source, mut runtime) = setup(false, graph);
    runtime
        .add_manual_node(ManualNodeRequest {
            node: Node { isolated_workspace: None, id: "x".into(), task: "X".into() },
            from: Some("b".into()),
            to: Some("c".into()),
            feedback: false,
            confirmed_completed: vec![],
        })
        .unwrap();
    // Adding b -> x -> c makes a -> c redundant via a -> b -> x -> c.
    assert!(
        !runtime
            .state
            .mode.compile_view().graph
            .edges
            .iter()
            .any(|edge| !edge.feedback && edge.from == "a" && edge.to == "c"),
        "expected indirect redundant edge a -> c to be pruned"
    );
    assert!(runtime
        .state
        .mode.compile_view().graph
        .edges
        .iter()
        .any(|edge| edge.from == "b" && edge.to == "x"));
    assert!(runtime
        .state
        .mode.compile_view().graph
        .edges
        .iter()
        .any(|edge| edge.from == "x" && edge.to == "c"));
}
