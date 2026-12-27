use super::*;

#[test]
#[cfg(feature = "fixture")]
fn post_publication_node_followup_runs_in_source() {
    let (temp, source, mut runtime) = setup(false, single());
    workspace::remove_shadow_repo(&source).unwrap();
    runtime.approve().unwrap();
    let mut job = runtime.jobs().unwrap().remove(0);
    assert_admitted_source(&mut runtime, &mut job);
    let path = Path::new(&job.execution.worktree);
    workspace::prepare(&source, path, &job.execution.before, &[]).unwrap();
    fs::write(path.join("result.txt"), "v1").unwrap();
    let head = workspace::snapshot_node_for_run(path, &source, "task", Some(&runtime.state.run_id))
        .unwrap();
    runtime
        .finish(&job.execution, Ok((head, "completed".into())))
        .unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    let publication = runtime.state.publication.clone().unwrap();
    let published =
        crate::graph_merge::merge_graph(&source, &publication.heads, || Err("conflict".into()))
            .unwrap();
    runtime
        .emit(EventKind::PublicationCompleted { head: published })
        .unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    runtime.reclaim_shadow(&source).unwrap();
    assert!(workspace::shadow_repo_if_exists(&source).unwrap().is_none());

    runtime.intervene("task", "again").unwrap();
    assert_eq!(runtime.state.phase, "followup");
    let mut followup = runtime.jobs().unwrap().remove(0);
    assert!(followup.source_direct);
    assert!(followup.source_direct || !followup.expected_source_head.is_empty());
    assert_eq!(Path::new(&followup.execution.worktree), source);
    assert_eq!(followup.execution.before, "");
    let script = temp.path().join("agent.sh");
    fs::write(&script, "cat >/dev/null
printf '%s\n' '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Completed\"}]}}'
").unwrap();
    followup.config.pi_command = "/bin/sh".into();
    followup.config.pi_args = vec![script.to_string_lossy().into()];
    let result = perform(&followup, &runtime.root, &[], |_| {}, |_| Ok(()));
    runtime.finish(&followup.execution, result).unwrap();
    assert_eq!(
        runtime.state.executions.last().unwrap().after.as_deref(),
        Some("")
    );
    assert!(workspace::shadow_repo_if_exists(&source).unwrap().is_none());
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "completed");
    assert_eq!(runtime.state.nodes["task"].status, "completed");
    // A source-direct result is not a tracked Git change: the completed
    // publication survives the follow-up.
    assert!(runtime.state.publication.is_some());
}

#[test]
#[cfg(feature = "fixture")]
fn post_publication_direct_edit_keeps_downstream_and_publication() {
    let graph = Graph {
        nodes: vec![
            Node {
                isolated_workspace: None,
                id: "parent".into(),
                task: "parent task".into(),
            },
            Node {
                isolated_workspace: None,
                id: "child".into(),
                task: "child task".into(),
            },
        ],
        edges: vec![Edge {
            from: "parent".into(),
            to: "child".into(),
            feedback: false,
        }],
    };
    let (temp, source, mut runtime) = setup(false, graph);
    workspace::remove_shadow_repo(&source).unwrap();
    runtime.approve().unwrap();
    for name in ["parent", "child"] {
        let mut job = runtime.jobs().unwrap().remove(0);
        assert_eq!(job.execution.node, name);
        assert_admitted_source(&mut runtime, &mut job);
        let path = Path::new(&job.execution.worktree);
        let parents: Vec<String> = runtime
            .parents(name)
            .iter()
            .filter_map(|parent| runtime.state.nodes[parent].head.clone())
            .collect();
        workspace::prepare(&source, path, &job.execution.before, &parents).unwrap();
        fs::write(path.join(format!("{name}.txt")), name).unwrap();
        let head =
            workspace::snapshot_node_for_run(path, &source, name, Some(&runtime.state.run_id))
                .unwrap();
        runtime
            .finish(&job.execution, Ok((head, "completed".into())))
            .unwrap();
    }
    assert!(runtime.jobs().unwrap().is_empty());
    let publication = runtime.state.publication.clone().unwrap();
    let published = crate::graph_merge::merge_graph(&source, &publication.heads, || {
        Err("merge conflict".into())
    })
    .unwrap();
    runtime
        .emit(EventKind::PublicationCompleted { head: published })
        .unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "completed");
    runtime.reclaim_shadow(&source).unwrap();
    assert!(workspace::shadow_repo_if_exists(&source).unwrap().is_none());
    let child_head = runtime.state.nodes["child"].head.clone().unwrap();
    let published = runtime.state.publication.clone().unwrap();
    let publications = runtime
        .state
        .events
        .iter()
        .filter(|event| matches!(event.kind, EventKind::PublicationStarted { .. }))
        .count();

    runtime.intervene("parent", "direct edit").unwrap();
    assert_eq!(runtime.state.phase, "followup");
    assert_eq!(runtime.state.nodes["child"].status, "completed");
    let mut followup = runtime.jobs().unwrap().remove(0);
    assert!(followup.source_direct);
    let script = temp.path().join("agent.sh");
    fs::write(&script, "cat >/dev/null\nprintf '%s\n' '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Completed\"}]}}'\n").unwrap();
    followup.config.pi_command = "/bin/sh".into();
    followup.config.pi_args = vec![script.to_string_lossy().into()];
    let result = perform(&followup, &runtime.root, &[], |_| {}, |_| Ok(()));
    runtime.finish(&followup.execution, result).unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "completed");
    assert_eq!(runtime.state.nodes["parent"].status, "completed");
    assert_eq!(runtime.state.nodes["child"].status, "completed");
    assert_eq!(
        runtime.state.nodes["child"].head.as_deref(),
        Some(child_head.as_str())
    );
    assert!(runtime.state.publication.is_some());
    assert_eq!(
        runtime.state.publication.as_ref().unwrap().head,
        published.head
    );
    assert_eq!(
        runtime
            .store
            .load(&runtime.state.run_id)
            .unwrap()
            .publication
            .as_ref()
            .unwrap()
            .head,
        published.head
    );
    assert_eq!(
        runtime
            .state
            .events
            .iter()
            .filter(|event| matches!(event.kind, EventKind::PublicationStarted { .. }))
            .count(),
        publications
    );
}

#[test]
#[cfg(feature = "fixture")]
fn standard_git_post_publication_followup_runs_in_source() {
    let (temp, source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let mut job = runtime.jobs().unwrap().remove(0);
    assert_admitted_source(&mut runtime, &mut job);
    let path = Path::new(&job.execution.worktree);
    workspace::prepare(&source, path, &job.execution.before, &[]).unwrap();
    fs::write(path.join("result.txt"), "v1").unwrap();
    let head = workspace::snapshot_node_for_run(path, &source, "task", Some(&runtime.state.run_id))
        .unwrap();
    runtime
        .finish(&job.execution, Ok((head, "completed".into())))
        .unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    let publication = runtime.state.publication.clone().unwrap();
    let published =
        crate::graph_merge::merge_graph(&source, &publication.heads, || Err("conflict".into()))
            .unwrap();
    runtime
        .emit(EventKind::PublicationCompleted { head: published })
        .unwrap();
    let before = workspace::git(&source, &["rev-parse", "HEAD"]).unwrap();

    runtime.intervene("task", "again").unwrap();
    let mut followup = runtime.jobs().unwrap().remove(0);
    assert!(followup.source_direct);
    assert_eq!(Path::new(&followup.execution.worktree), source);
    let script = temp.path().join("agent.sh");
    fs::write(&script, "cat >/dev/null
printf '%s\n' '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Completed\"}]}}'
").unwrap();
    followup.config.pi_command = "/bin/sh".into();
    followup.config.pi_args = vec![script.to_string_lossy().into()];
    let result = perform(&followup, &runtime.root, &[], |_| {}, |_| Ok(()));
    runtime.finish(&followup.execution, result).unwrap();
    assert_eq!(
        workspace::git(&source, &["rev-parse", "HEAD"]).unwrap(),
        before
    );
    assert_eq!(
        runtime.state.executions.last().unwrap().after.as_deref(),
        Some("")
    );
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "completed");
}

#[test]
fn post_publication_planner_revision_materializes_only_on_dispatch() {
    let (_temp, source, mut runtime) = setup(false, single());
    workspace::remove_shadow_repo(&source).unwrap();
    runtime.approve().unwrap();
    let mut job = runtime.jobs().unwrap().remove(0);
    assert_admitted_source(&mut runtime, &mut job);
    let path = Path::new(&job.execution.worktree);
    workspace::prepare(&source, path, &job.execution.before, &[]).unwrap();
    fs::write(path.join("result.txt"), "v1").unwrap();
    let head = workspace::snapshot_node_for_run(path, &source, "task", Some(&runtime.state.run_id))
        .unwrap();
    runtime
        .finish(&job.execution, Ok((head, "completed".into())))
        .unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    let publication = runtime.state.publication.clone().unwrap();
    let published =
        crate::graph_merge::merge_graph(&source, &publication.heads, || Err("conflict".into()))
            .unwrap();
    runtime
        .emit(EventKind::PublicationCompleted { head: published })
        .unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    runtime.reclaim_shadow(&source).unwrap();
    assert!(workspace::shadow_repo_if_exists(&source).unwrap().is_none());

    let mut revised = single();
    revised.nodes[0].isolated_workspace = Some(true);
    revised.nodes[0].task = "revised task".into();
    runtime
        .revise_graph(
            revised,
            PlanningSummary {
                planning_id: "revision".into(),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(workspace::shadow_repo_if_exists(&source).unwrap().is_none());
    let mut job = runtime.jobs().unwrap().remove(0);
    assert!(job.source_direct || !job.expected_source_head.is_empty());
    assert_admitted_source(&mut runtime, &mut job);
    assert!(workspace::shadow_repo_if_exists(&source).unwrap().is_some());
    assert!(!job.execution.before.is_empty());
}

#[test]
#[cfg(feature = "fixture")]
fn post_publication_revision_with_completed_parent_ignores_stale_commit() {
    let graph = Graph {
        nodes: vec![
            Node {
                isolated_workspace: None,
                id: "parent".into(),
                task: "parent task".into(),
            },
            Node {
                isolated_workspace: None,
                id: "child".into(),
                task: "child task".into(),
            },
        ],
        edges: vec![Edge {
            from: "parent".into(),
            to: "child".into(),
            feedback: false,
        }],
    };
    let (temp, source, mut runtime) = setup(false, graph.clone());
    workspace::remove_shadow_repo(&source).unwrap();
    runtime.approve().unwrap();
    for name in ["parent", "child"] {
        let mut job = runtime.jobs().unwrap().remove(0);
        assert_admitted_source(&mut runtime, &mut job);
        let path = Path::new(&job.execution.worktree);
        let parents: Vec<String> = runtime
            .parents(name)
            .iter()
            .filter_map(|parent| runtime.state.nodes[parent].head.clone())
            .collect();
        workspace::prepare(&source, path, &job.execution.before, &parents).unwrap();
        fs::write(path.join(format!("{name}.txt")), name).unwrap();
        let head =
            workspace::snapshot_node_for_run(path, &source, name, Some(&runtime.state.run_id))
                .unwrap();
        runtime
            .finish(&job.execution, Ok((head, "completed".into())))
            .unwrap();
    }
    assert!(runtime.jobs().unwrap().is_empty());
    let publication = runtime.state.publication.clone().unwrap();
    let published =
        crate::graph_merge::merge_graph(&source, &publication.heads, || Err("conflict".into()))
            .unwrap();
    runtime
        .emit(EventKind::PublicationCompleted { head: published })
        .unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    runtime.reclaim_shadow(&source).unwrap();
    let child_head = runtime.state.nodes["child"].head.clone().unwrap();

    // The revision adds a node after a node whose commit only existed in the
    // reclaimed snapshot. Its published content is in the fresh source
    // snapshot, so the stale parent commit must not be resolved or merged.
    let mut revised = graph;
    revised.nodes.push(Node {
        isolated_workspace: Some(true),
        id: "late".into(),
        task: "late task".into(),
    });
    revised.edges.push(Edge {
        from: "child".into(),
        to: "late".into(),
        feedback: false,
    });
    runtime
        .revise_graph(
            revised,
            PlanningSummary {
                planning_id: "revision-after-publication".into(),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(workspace::shadow_repo_if_exists(&source).unwrap().is_none());
    let mut job = runtime.jobs().unwrap().remove(0);
    assert_eq!(job.execution.node, "late");
    assert!(job.source_direct || !job.expected_source_head.is_empty());
    assert!(job.parent_heads.is_empty());
    assert!(runtime.state.published_heads.contains(&child_head));
    assert_admitted_source(&mut runtime, &mut job);
    let fresh = job.expected_source_head.clone();
    assert!(!fresh.is_empty());
    assert_ne!(fresh, child_head);

    let script = temp.path().join("agent.sh");
    fs::write(
        &script,
        "cat >/dev/null\nprintf late > late.txt\nprintf '%s\\n' '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Completed\"}]}}'\n",
    )
    .unwrap();
    job.config.pi_command = "/bin/sh".into();
    job.config.pi_args = vec![script.to_string_lossy().into()];
    let result = perform(
        &job,
        &runtime.root,
        &runtime.parents("late"),
        |_| {},
        |_| Ok(()),
    );
    let (head, _) = result.expect("a stale parent commit must not block the rebaseline");
    let worktree = Path::new(&job.execution.worktree).to_path_buf();
    runtime
        .finish(&job.execution, Ok((head, "completed".into())))
        .unwrap();
    assert_eq!(runtime.state.nodes["late"].status, "completed");
    assert_eq!(
        fs::read_to_string(worktree.join("late.txt")).unwrap(),
        "late"
    );
    assert_eq!(
        fs::read_to_string(worktree.join("child.txt")).unwrap(),
        "child"
    );
}
