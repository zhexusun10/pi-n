use super::*;

#[test]
fn stop_during_batch_publication_holds_downstream_until_resume() {
    let mut graph = single();
    for name in ["left", "right"] {
        graph.nodes.push(Node { isolated_workspace: None, id: name.into(), task: name.into() });
        graph.edges.push(Edge { from: "task".into(), to: name.into(), feedback: false });
    }
    let (_temp, _source, mut runtime) = setup(false, graph);
    runtime.approve().unwrap();
    runtime.emit(EventKind::PrivateBatchSelected { nodes: vec!["task".into()] }).unwrap();
    let producer = runtime.jobs().unwrap().remove(0);
    let head = "1".repeat(40);
    runtime.finish(&producer.execution, Ok((head.clone(), "done".into()))).unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "publishing");
    // A durable publication may finish after Stop; it cannot authorize more work.
    runtime.emit(EventKind::StopRequested).unwrap();
    runtime.emit(EventKind::PublicationCompleted { head: head.clone() }).unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    let replay = runtime.store.load(&runtime.state.run_id).unwrap();
    assert!(replay.paused && replay.stop_requested);
    assert_eq!(replay.phase, "paused");
    assert_eq!(replay.published_heads, vec![head]);
    assert_eq!(replay.executions.len(), 1);
    runtime.pause(false).unwrap();
    let next = runtime.jobs().unwrap();
    assert_eq!(next.len(), 2);
    assert!(next.iter().all(|job| job.execution.node != "task"));
}

#[test]
fn resume_after_stopped_post_task_review_settles_instead_of_republishing() {
    for git in [false, true] {
        check_stopped_review_after_delivery(git);
    }
}

fn check_stopped_review_after_delivery(git: bool) {
    let (_temp, source, mut runtime, task_head) = publish_single_node_in(git);
    // A launchable managed result pins its snapshot. The plain checkout and
    // fixture Git cases still exercise recovery after snapshot reclamation.
    runtime.cleanup_worktrees().unwrap();
    runtime.reclaim_shadow(&source).unwrap();
    let retained = workspace::shadow_repo_if_exists(&source).unwrap().is_some();
    assert_eq!(retained, runtime.state.published_result.is_some());
    if !git || cfg!(feature = "fixture") {
        assert!(!retained);
    }
    if git {
        assert!(workspace::git(
            &source,
            &["cat-file", "-e", &format!("{task_head}^{{commit}}")]
        ).is_err());
    }

    // A post-task review stopped by the user walks completed -> planning ->
    // paused; resuming returns the Run to running with unchanged results.
    let (target, _) = runtime.pending_review().unwrap();
    let mut planning = PlanningSummary {
        run_id: Some(runtime.state.run_id.clone()),
        acceptance: Some(runtime.review_requirements().unwrap()),
        planning_id: Uuid::new_v4().to_string(),
        status: Some("running".into()),
        ..Default::default()
    };
    assert!(runtime.start_review(planning.clone(), Some(&target)).unwrap());
    runtime.emit(EventKind::StopRequested).unwrap();
    planning.fail("Stopped during Planner review");
    runtime
        .emit(EventKind::PlannerReviewFinished {
            planning,
            approval_required: false,
        })
        .unwrap();
    runtime.pause(false).unwrap();
    assert_eq!(runtime.state.phase, "running");

    // The next scheduling turn must settle, not start a doomed second
    // publication over commits whose Git objects no longer exist.
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "completed");
    assert!(runtime.pending_review().is_none());
    assert_eq!(runtime.state.published_heads, vec![task_head]);
    assert_eq!(
        runtime
            .state
            .events
            .iter()
            .filter(|event| matches!(event.kind, EventKind::PublicationStarted { .. }))
            .count(),
        1
    );
    let publication = runtime.state.publication.clone().unwrap();
    assert_eq!(publication.status, "completed");
    assert!(publication.completed_at.is_some());
}

#[test]
fn plain_directory_post_review_publication_delivers_only_undelivered_heads() {
    let (_temp, source, mut runtime, delivered) = publish_single_node_in(false);
    // A plain folder drops its internal snapshot database once the Run
    // completes, so the delivered head's Git objects are gone afterwards.
    runtime.cleanup_worktrees().unwrap();
    runtime.reclaim_shadow(&source).unwrap();
    assert!(workspace::shadow_repo_if_exists(&source).unwrap().is_none());

    // A Planner revision adds one node while the delivered terminal result
    // stays completed on the same head.
    let graph = Graph {
        nodes: ["task", "more"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: "self-contained task".into(),
            })
            .collect(),
        edges: vec![],
    };
    runtime
        .emit(EventKind::GraphRevised {
            graph: Some(graph),
            planning_id: Uuid::new_v4().to_string(),
            planning: Default::default(),
            invalidated: Vec::new(),
            source_head: None,
        })
        .unwrap();
    assert_eq!(runtime.state.phase, "running");
    record_private_batch(&mut runtime);
    let mut job = runtime.jobs().unwrap().remove(0);
    prepare_edit_job(&mut runtime, &mut job);
    let head = finish_prepared_turn(&mut runtime, &job, "v2");
    assert_ne!(head, delivered);

    // The new publication must not ask for the already delivered head: its
    // objects were reclaimed and its files are already in the source snapshot.
    assert!(runtime.jobs().unwrap().is_empty());
    let publication = runtime.state.publication.clone().unwrap();
    assert_eq!(runtime.state.phase, "publishing");
    assert_eq!(publication.heads, vec![head.clone()]);

    let published = crate::graph_merge::merge_graph(&source, &publication.heads, || {
        Err("merge conflict".into())
    })
    .unwrap();
    runtime
        .emit(EventKind::PublicationCompleted { head: published })
        .unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "completed");
    assert_eq!(fs::read_to_string(source.join("more.txt")).unwrap(), "v2");
    assert_eq!(fs::read_to_string(source.join("task.txt")).unwrap(), "v1");
    // Delivered heads accumulate so a later revision keeps skipping them.
    assert_eq!(runtime.state.published_heads, vec![delivered, head]);
}

#[test]
fn retry_publication_settles_a_redundant_attempt_over_published_heads() {
    let (_temp, source, mut runtime, task_head) = publish_single_node();
    // Legacy poisoned state: a redundant second attempt over the same heads
    // replaced the completed publication record and then failed.
    runtime
        .emit(EventKind::PublicationStarted {
            repository: source.to_string_lossy().into(),
            heads: vec![task_head.clone()],
        })
        .unwrap();
    runtime
        .emit(EventKind::PublicationFailed {
            error: "merge: gone - not something we can merge".into(),
        })
        .unwrap();
    assert_eq!(runtime.state.phase, "publication_failed");
    assert!(runtime.state.paused);

    runtime.retry_publication().unwrap();
    assert_eq!(runtime.state.phase, "completed");
    assert!(!runtime.state.paused);
    // The redundant attempt resolves at the already-published head, so the
    // publication record no longer advertises a recoverable failure.
    let publication = runtime.state.publication.clone().unwrap();
    assert_eq!(publication.status, "completed");
    assert_eq!(
        publication.head.as_deref(),
        runtime.state.published_head.as_deref()
    );
    assert!(publication.error.is_none());
}

#[test]
fn post_publication_revision_rebuilds_from_published_head_and_merges_new_terminal() {
    let graph = Graph {
        nodes: ["root", "child"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: vec![Edge {
            from: "root".into(),
            to: "child".into(),
            feedback: false,
        }],
    };
    let (_temp, source, mut runtime) = setup(true, graph.clone());
    let host_head = workspace::git(&source, &["rev-parse", "HEAD"]).unwrap();
    runtime.approve().unwrap();
    let mut root_job = runtime.jobs().unwrap().remove(0);
    prepare_edit_job(&mut runtime, &mut root_job);
    let path = Path::new(&root_job.execution.worktree);
    fs::write(path.join("root.txt"), "root v1").unwrap();
    let root_head =
        workspace::snapshot_node_for_run(path, &source, "root", Some(&runtime.state.run_id))
            .unwrap();
    runtime
        .finish(&root_job.execution, Ok((root_head, "completed".into())))
        .unwrap();
    let mut child_job = runtime.jobs().unwrap().remove(0);
    prepare_edit_job(&mut runtime, &mut child_job);
    let path = Path::new(&child_job.execution.worktree);
    fs::write(path.join("child.txt"), "child v1").unwrap();
    let child_head =
        workspace::snapshot_node_for_run(path, &source, "child", Some(&runtime.state.run_id))
            .unwrap();
    runtime
        .finish(
            &child_job.execution,
            Ok((child_head.clone(), "completed".into())),
        )
        .unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    let publication = runtime.state.publication.clone().unwrap();
    let published =
        crate::graph_merge::merge_graph(&source, &publication.heads, || Err("conflict".into()))
            .unwrap();
    runtime
        .emit(EventKind::PublicationCompleted {
            head: published.clone(),
        })
        .unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "completed");
    runtime.cleanup_worktrees().unwrap();

    let mut revised = graph.clone();
    revised
        .nodes
        .iter_mut()
        .find(|node| node.id == "root")
        .unwrap()
        .task = "root v2".into();
    revised.nodes.push(Node {
        isolated_workspace: None,
        id: "extra".into(),
        task: "extra".into(),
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
    assert_eq!(runtime.state.nodes["root"].status, "dirty");
    assert!(matches!(
        runtime.state.nodes["child"].status.as_str(),
        "waiting" | "dirty"
    ));
    assert_eq!(runtime.state.nodes["extra"].status, "waiting");

    record_private_batch(&mut runtime);
    let mut jobs = runtime.jobs().unwrap();
    for job in &mut jobs {
        attach(&mut runtime, job);
    }
    let mut names: Vec<String> = jobs.iter().map(|job| job.execution.node.clone()).collect();
    names.sort();
    assert_eq!(names, vec!["extra".to_string(), "root".to_string()]);
    let revision_base = runtime.latest_source_head().to_string();
    assert_eq!(
        workspace::git(&source, &["rev-parse", "HEAD"]).unwrap(),
        host_head
    );
    assert_eq!(
        workspace::repository_git(
            &source,
            &["rev-parse", &format!("{revision_base}^{{tree}}")]
        )
        .unwrap(),
        workspace::repository_git(&source, &["rev-parse", &format!("{published}^{{tree}}")])
            .unwrap()
    );
    assert!(workspace::git(
        &source,
        &["cat-file", "-e", &format!("{published}^{{commit}}")]
    )
    .is_err());
    for job in &jobs {
        // The private bridge has the delivered tree plus internal ancestry,
        // without adding any snapshot commit to the user's branch.
        assert_eq!(job.execution.before, revision_base);
    }
    let root_position = jobs
        .iter()
        .position(|job| job.execution.node == "root")
        .unwrap();
    let root_job = jobs.remove(root_position);
    let path = Path::new(&root_job.execution.worktree);
    workspace::prepare(&source, path, &root_job.execution.before, &[]).unwrap();
    fs::write(path.join("root.txt"), "root v2").unwrap();
    let root_head =
        workspace::snapshot_node_for_run(path, &source, "root", Some(&runtime.state.run_id))
            .unwrap();
    runtime
        .finish(&root_job.execution, Ok((root_head, "completed".into())))
        .unwrap();
    let extra_job = jobs.remove(0);
    assert_eq!(extra_job.execution.node, "extra");
    let path = Path::new(&extra_job.execution.worktree);
    workspace::prepare(&source, path, &extra_job.execution.before, &[]).unwrap();
    fs::write(path.join("extra.txt"), "extra v1").unwrap();
    let extra_head =
        workspace::snapshot_node_for_run(path, &source, "extra", Some(&runtime.state.run_id))
            .unwrap();
    runtime
        .finish(
            &extra_job.execution,
            Ok((extra_head.clone(), "completed".into())),
        )
        .unwrap();
    let child_job = runtime.jobs().unwrap().remove(0);
    assert_eq!(child_job.execution.node, "child");
    assert_eq!(child_job.execution.before, revision_base);
    let path = Path::new(&child_job.execution.worktree);
    workspace::prepare(
        &source,
        path,
        &child_job.execution.before,
        &child_job.parent_heads,
    )
    .unwrap();
    fs::write(path.join("child.txt"), "child v2").unwrap();
    let child_head =
        workspace::snapshot_node_for_run(path, &source, "child", Some(&runtime.state.run_id))
            .unwrap();
    runtime
        .finish(
            &child_job.execution,
            Ok((child_head.clone(), "completed".into())),
        )
        .unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    let publication = runtime.state.publication.clone().unwrap();
    assert!(publication.heads.contains(&child_head));
    assert!(publication.heads.contains(&extra_head));
    crate::graph_merge::merge_graph(&source, &publication.heads, || Err("conflict".into()))
        .unwrap();
    assert_eq!(
        fs::read_to_string(source.join("root.txt")).unwrap(),
        "root v2"
    );
    assert_eq!(
        fs::read_to_string(source.join("child.txt")).unwrap(),
        "child v2"
    );
    assert_eq!(
        fs::read_to_string(source.join("extra.txt")).unwrap(),
        "extra v1"
    );
}

#[test]
fn published_node_ids_excludes_unpublished_completed_private_nodes() {
    let graph = Graph {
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
    };
    let (_temp, source, mut runtime) = setup(true, graph.clone());
    runtime.approve().unwrap();
    let jobs = runtime.jobs().unwrap();
    let first = jobs.iter().find(|job| job.execution.node == "first").unwrap();
    let second = jobs.iter().find(|job| job.execution.node == "second").unwrap();
    let first_head = "1111111111111111111111111111111111111111".to_string();
    let second_head = "2222222222222222222222222222222222222222".to_string();
    runtime
        .finish(&first.execution, Ok((first_head.clone(), "done".into())))
        .unwrap();
    runtime
        .finish(&second.execution, Ok((second_head, "done".into())))
        .unwrap();
    // Only `first` has been published so far; `second` holds an unpublished private head.
    runtime
        .emit(EventKind::PublicationStarted {
            repository: source.to_string_lossy().into(),
            heads: vec![first_head.clone()],
        })
        .unwrap();
    runtime
        .emit(EventKind::PublicationCompleted { head: first_head })
        .unwrap();
    let published = runtime.published_node_ids();
    assert!(published.contains(&"first".to_string()));
    assert!(
        !published.contains(&"second".to_string()),
        "completed node with an unpublished private head must remain removable"
    );
    let drop_second = Graph {
        nodes: vec![Node {
            isolated_workspace: None,
            id: "first".into(),
            task: "first".into(),
        }],
        edges: vec![],
    };
    runtime
        .revise_graph(drop_second.clone(), PlanningSummary::default())
        .unwrap();
    // A new input did not contribute to the old published execution of first.
    let mut revised = drop_second.clone();
    revised.nodes.push(Node { isolated_workspace: None, id: "later".into(), task: "later".into() });
    revised.edges.push(Edge { from: "later".into(), to: "first".into(), feedback: false });
    runtime.revise_graph(revised, PlanningSummary::default()).unwrap();
    let mut reopened = runtime.open_run(&runtime.state.run_id).unwrap();
    assert_eq!(reopened.published_node_ids(), vec!["first"]);
    reopened.revise_graph(drop_second, PlanningSummary::default()).unwrap();
}
