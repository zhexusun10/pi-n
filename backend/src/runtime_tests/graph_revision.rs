use super::*;

#[test]
fn draft_edit_accepts_equivalent_repository_alias() {
    let graph = Graph {
        nodes: vec![Node {
            isolated_workspace: None,
            id: "task".into(),
            task: "business".into(),
        }],
        edges: vec![],
    };
    let (temp, source, mut runtime, mut config) = runtime_fixture(true, &graph);
    runtime.create(graph.clone(), config.clone()).unwrap();
    let original = source.to_string_lossy().into_owned();
    let alias = temp.path().join("source alias");
    crate::path_safety::directory_link(&source, &alias);
    config.repository = alias.to_string_lossy().into_owned();
    runtime.edit_draft_graph(graph, config.clone()).unwrap();
    assert_eq!(runtime.state.config.as_ref().unwrap().repository, original);
    assert!(crate::path_identity::same_repository_binding(&original, &config.repository));
}

#[test]
fn source_execution_alias_is_recognized() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("source");
    fs::create_dir(&source).unwrap();
    let alias = temp.path().join("source alias");
    crate::path_safety::directory_link(&source, &alias);
    let mut state = Snapshot {
        run_id: "run".into(),
        ..Default::default()
    };
    state.plan_type = Some("graph".into());
    state.config = Some(
        serde_json::from_value(serde_json::json!({
            "repository": source.to_string_lossy(), "model": "test/model"
        }))
        .unwrap(),
    );
    let execution: crate::model::Execution = serde_json::from_value(serde_json::json!({
        "id": "execution", "node": "task", "revision": 1, "attempt": 0,
        "sessionId": "session", "worktree": alias.to_string_lossy(),
        "before": "", "after": null, "status": "running",
        "startedAt": 0, "completedAt": null
    }))
    .unwrap();
    assert!(state.execution_in_source(&execution));
}

#[test]
fn planner_revision_keeps_held_inputs_and_running_workspaces_stable() {
    for standard_git in [true, false] {
        let graph = Graph {
            nodes: ["parent", "running", "child"]
                .into_iter()
                .map(|name| Node {
                    isolated_workspace: Some(true),
                    id: name.into(),
                    task: name.into(),
                })
                .collect(),
            edges: vec![Edge {
                from: "parent".into(),
                to: "child".into(),
                feedback: false,
            }],
        };
        let (_temp, source, mut runtime) = setup(standard_git, graph.clone());
        let mut config = runtime.state.config.clone().unwrap();
        config.max_parallel = 3;
        runtime.edit_draft_graph(graph.clone(), config).unwrap();
        runtime.approve().unwrap();
        let approval = runtime.state.base.clone();
        let mut roots = runtime.jobs().unwrap();
        for job in roots.iter_mut() {
            assert_admitted_source(&mut runtime, job);
        }
        let parent = roots
            .iter()
            .find(|job| job.execution.node == "parent")
            .unwrap();
        let running = roots
            .iter()
            .find(|job| job.execution.node == "running")
            .unwrap();
        let parent_path = Path::new(&parent.execution.worktree);
        workspace::prepare(&source, parent_path, &parent.execution.before, &[]).unwrap();
        fs::write(parent_path.join("parent.txt"), "parent result").unwrap();
        let head = workspace::snapshot_node_for_run(
            parent_path,
            &source,
            "parent",
            Some(&runtime.state.run_id),
        )
        .unwrap();
        runtime
            .finish(&parent.execution, Ok((head, "completed".into())))
            .unwrap();
        let running_path = Path::new(&running.execution.worktree);
        workspace::prepare(&source, running_path, &running.execution.before, &[]).unwrap();
        fs::write(running_path.join("in-flight.txt"), "do not overwrite").unwrap();

        // Planner's next turn writes directly into the source after approval.
        fs::write(source.join("tracked.txt"), "latest planner content").unwrap();
        fs::write(source.join("planner.txt"), "new source file").unwrap();
        fs::remove_file(source.join("deleted.txt")).unwrap();
        let mut revised = graph;
        revised.nodes.push(Node {
            isolated_workspace: Some(true),
            id: "added".into(),
            task: "new task".into(),
        });
        runtime
            .revise_graph(
                revised,
                PlanningSummary {
                    planning_id: "revision".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        let source_head = runtime.latest_source_head().to_owned();
        assert_ne!(source_head, approval);
        assert_eq!(
            runtime.state.base, approval,
            "approval history stays immutable"
        );
        assert_eq!(runtime.state.nodes["running"].status, "running");
        assert_eq!(
            fs::read_to_string(running_path.join("tracked.txt")).unwrap(),
            "original"
        );
        assert_eq!(
            fs::read_to_string(running_path.join("in-flight.txt")).unwrap(),
            "do not overwrite"
        );

        let run_id = runtime.state.run_id.clone();
        runtime.state = runtime.store.load(&run_id).unwrap(); // Replay without interrupting the running node.
        assert_eq!(runtime.latest_source_head(), source_head);
        let jobs = runtime.jobs().unwrap();
        assert_eq!(jobs.len(), 2);
        // Dispatch captures the revised source once for the newly admitted
        // workers. Neither one may change the already-running checkout.
        let captured = jobs[0].expected_source_head.clone();
        assert!(!captured.is_empty());
        for mut job in jobs {
            assert_eq!(job.expected_source_head, captured);
            assert_eq!(job.execution.before, captured);
            prepare_edit_job(&mut runtime, &mut job);
            let path = Path::new(&job.execution.worktree);
            assert_eq!(fs::read_to_string(path.join("tracked.txt")).unwrap(), "latest planner content");
            assert!(path.join("planner.txt").exists());
            assert!(!path.join("deleted.txt").exists());
            if job.execution.node == "child" {
                assert_eq!(
                    fs::read_to_string(path.join("parent.txt")).unwrap(),
                    "parent result"
                );
            } else {
                assert_eq!(job.execution.node, "added");
                assert!(
                    !path.join("parent.txt").exists(),
                    "unrelated node results must not leak"
                );
            }
        }
        if !standard_git {
            fs::remove_dir_all(workspace::shadow_repo_dir(&source).unwrap()).unwrap();
        }
    }
}

#[cfg(feature = "fixture")]
#[test]
fn retained_private_followup_combines_its_input_with_new_planner_source_writes() {
    for standard_git in [true, false] {
        let (temp, source, mut runtime) = setup(standard_git, single());
        runtime.approve().unwrap();
        let first = runtime.jobs().unwrap().remove(0);
        let mut first = first;
        assert_admitted_source(&mut runtime, &mut first);
        let path = Path::new(&first.execution.worktree);
        workspace::prepare(&source, path, &first.execution.before, &[]).unwrap();
        fs::write(path.join("node.txt"), "retained node result").unwrap();
        let node_head =
            workspace::snapshot_node_for_run(path, &source, "task", Some(&runtime.state.run_id))
                .unwrap();
        record_session(&runtime, &first.execution);
        runtime
            .finish(
                &first.execution,
                Ok((node_head.clone(), "completed".into())),
            )
            .unwrap();
        fs::write(source.join("planner.txt"), "latest source").unwrap();
        runtime
            .revise_graph(
                runtime.state.graph.clone(),
                PlanningSummary {
                    planning_id: "revision".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        runtime.intervene("task", "continue").unwrap();
        let mut job = runtime.jobs().unwrap().remove(0);
        assert_admitted_source(&mut runtime, &mut job);
        assert_eq!(job.execution.before, node_head);
        assert_ne!(job.expected_source_head, node_head);
        let script = temp.path().join("node.sh");
        fs::write(&script, "cat >/dev/null\nprintf '%s\\n' '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Completed\"}]}}'\n").unwrap();
        job.config.pi_command = "/bin/sh".into();
        job.config.pi_args = vec![script.to_string_lossy().into()];
        perform(&job, &runtime.root, &[], |_| {}, |_| Ok(())).unwrap();
        assert_eq!(
            fs::read_to_string(path.join("node.txt")).unwrap(),
            "retained node result"
        );
        assert_eq!(fs::read_to_string(path.join("planner.txt")).unwrap(), "latest source");
        assert_eq!(
            fs::read_to_string(source.join("planner.txt")).unwrap(),
            "latest source"
        );
        if !standard_git {
            fs::remove_dir_all(workspace::shadow_repo_dir(&source).unwrap()).unwrap();
        }
    }
}

#[test]
fn planner_revision_keeps_approval_and_unaffected_node_results() {
    let graph = Graph {
        nodes: ["keep", "change", "child"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: Some(true),
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: vec![Edge {
            from: "change".into(),
            to: "child".into(),
            feedback: false,
        }],
    };
    let (_temp, source, mut runtime) = setup(true, graph.clone());
    runtime.approve().unwrap();
    let run_id = runtime.state.run_id.clone();
    let base = runtime.state.base.clone();
    let roots = runtime.jobs().unwrap();
    assert_eq!(roots.len(), 2);
    for mut job in roots {
        prepare_edit_job(&mut runtime, &mut job);
        let name = &job.execution.node;
        let path = Path::new(&job.execution.worktree);
        workspace::prepare(&source, path, &job.execution.before, &runtime.parents(name)).unwrap();
        fs::write(path.join(format!("{name}.txt")), name).unwrap();
        let head =
            workspace::snapshot_node_for_run(path, &source, name, Some(&runtime.state.run_id))
                .unwrap();
        runtime
            .finish(&job.execution, Ok((head, "completed".into())))
            .unwrap();
    }
    // Both roots finished while child has not started.
    let keep_head = runtime.state.nodes["keep"].head.clone();
    let mut revised = graph;
    revised
        .nodes
        .iter_mut()
        .find(|node| node.id == "change")
        .unwrap()
        .task = "new task".into();
    revised.nodes.push(Node {
        isolated_workspace: None,
        id: "added".into(),
        task: "new node".into(),
    });
    let planning = PlanningSummary {
        planning_id: "revision-1".into(),
        ..Default::default()
    };
    runtime.revise_graph(revised, planning).unwrap();
    assert_eq!(runtime.state.run_id, run_id);
    assert_eq!(runtime.state.base, base);
    assert!(runtime.state.approved);
    assert_eq!(runtime.state.nodes["keep"].status, "completed");
    assert_eq!(runtime.state.nodes["keep"].head, keep_head);
    assert_eq!(runtime.state.nodes["change"].status, "dirty");
    assert_eq!(runtime.state.nodes["child"].status, "waiting");
    assert_eq!(runtime.state.nodes["added"].status, "waiting");
    let replay = runtime.store.load(&run_id).unwrap();
    assert_eq!(replay.nodes["keep"].head, keep_head);
    assert_eq!(replay.nodes["child"].status, "waiting");
    assert_eq!(replay.planning_id.as_deref(), Some("revision-1"));
    let jobs = runtime.jobs().unwrap();
    assert!(jobs
        .iter()
        .all(|job| job.execution.node != "keep" && job.execution.node != "child"));
}

#[test]
fn reworked_node_discards_its_previous_session_while_unaffected_nodes_keep_theirs() {
    let graph = Graph {
        nodes: ["keep", "change", "child"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: Some(true),
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: vec![Edge {
            from: "change".into(),
            to: "child".into(),
            feedback: false,
        }],
    };
    let (_temp, source, mut runtime) = setup(true, graph.clone());
    runtime.approve().unwrap();
    let roots = runtime.jobs().unwrap();
    for mut job in roots {
        prepare_edit_job(&mut runtime, &mut job);
        let name = job.execution.node.clone();
        let path = Path::new(&job.execution.worktree);
        workspace::prepare(
            &source,
            path,
            &job.execution.before,
            &runtime.parents(&name),
        )
        .unwrap();
        fs::write(path.join(format!("{name}.txt")), name.clone()).unwrap();
        let head =
            workspace::snapshot_node_for_run(path, &source, &name, Some(&runtime.state.run_id))
                .unwrap();
        runtime
            .finish(&job.execution, Ok((head, "completed".into())))
            .unwrap();
    }
    let changed = runtime
        .state
        .executions
        .iter()
        .find(|execution| execution.node == "change")
        .unwrap()
        .clone();
    let kept = runtime
        .state
        .executions
        .iter()
        .find(|execution| execution.node == "keep")
        .unwrap()
        .clone();
    assert!(runtime.state.superseded_execution_ids.is_empty());
    let mut revised = graph;
    revised
        .nodes
        .iter_mut()
        .find(|node| node.id == "change")
        .unwrap()
        .task = "new task".into();
    runtime
        .revise_graph(
            revised,
            PlanningSummary {
                planning_id: "revision".into(),
                ..Default::default()
            },
        )
        .unwrap();
    // The reworked node's whole previous session is discarded, exactly like a
    // superseded edit; unaffected nodes keep their conversation.
    assert_eq!(runtime.state.nodes["change"].status, "dirty");
    assert_eq!(runtime.state.nodes["child"].status, "waiting");
    assert_eq!(runtime.state.nodes["keep"].status, "completed");
    assert!(runtime.state.superseded_execution_ids.contains(&changed.id));
    assert!(!runtime.state.superseded_execution_ids.contains(&kept.id));
    let run_id = runtime.state.run_id.clone();
    let replay = runtime.store.load(&run_id).unwrap();
    assert!(replay.superseded_execution_ids.contains(&changed.id));
    assert!(!replay.superseded_execution_ids.contains(&kept.id));
    // The rework runs as a fresh session and attempt, not a continuation.
    let jobs = runtime.jobs().unwrap();
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].execution.node, "change");
    assert_ne!(jobs[0].execution.session_id, changed.session_id);
    assert_eq!(jobs[0].execution.attempt, 2);
    assert!(!jobs[0].is_continuation());
}

#[test]
fn planning_revision_defers_publication_but_not_ready_jobs() {
    let graph = Graph {
        nodes: vec![Node {
            isolated_workspace: None,
            id: "first".into(),
            task: "first".into(),
        }],
        edges: vec![],
    };
    let (_temp, _source, mut runtime) = setup(true, graph);
    runtime.approve().unwrap();
    let mut jobs = runtime.jobs_with_publication(false).unwrap();
    assert_eq!(jobs.len(), 1);
    prepare_edit_job(&mut runtime, &mut jobs[0]);
    runtime
        .finish(
            &jobs[0].execution,
            Ok((jobs[0].execution.before.clone(), "completed".into())),
        )
        .unwrap();
    assert!(runtime.jobs_with_publication(false).unwrap().is_empty());
    assert_ne!(runtime.state.phase, "publishing");
    assert!(runtime.jobs_with_publication(true).unwrap().is_empty());
    assert_eq!(runtime.state.phase, "publishing");
}

#[test]
fn live_revision_keeps_unaffected_running_and_resets_only_changed_failed_or_waiting() {
    let graph = Graph {
        nodes: ["running", "failed", "waiting"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: Some(true),
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: vec![Edge {
            from: "running".into(),
            to: "waiting".into(),
            feedback: false,
        }],
    };
    let (_temp, _source, mut runtime) = setup(true, graph.clone());
    runtime.approve().unwrap();
    let jobs = runtime.jobs().unwrap();
    let active = jobs
        .iter()
        .find(|job| job.execution.node == "running")
        .unwrap();
    let failed = jobs
        .iter()
        .find(|job| job.execution.node == "failed")
        .unwrap();
    runtime
        .emit(EventKind::Failed {
            node: "failed".into(),
            execution_id: Some(failed.execution.id.clone()),
            error: "failed".into(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
    assert_eq!(runtime.state.nodes["waiting"].status, "waiting");
    let mut revised = graph.clone();
    revised
        .nodes
        .iter_mut()
        .find(|node| node.id == "failed")
        .unwrap()
        .task = "fix".into();
    revised
        .nodes
        .iter_mut()
        .find(|node| node.id == "waiting")
        .unwrap()
        .task = "new task".into();
    runtime
        .revise_graph(
            revised.clone(),
            PlanningSummary {
                planning_id: "live".into(),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(!runtime.state.paused);
    assert_eq!(runtime.state.nodes["running"].status, "running");
    assert_eq!(
        runtime
            .state
            .executions
            .iter()
            .find(|e| e.id == active.execution.id)
            .unwrap()
            .status,
        "running"
    );
    assert_eq!(runtime.state.nodes["failed"].status, "waiting");
    assert_eq!(runtime.state.nodes["waiting"].status, "waiting");
    assert_eq!(runtime.state.nodes["failed"].error, None);
    revised
        .nodes
        .iter_mut()
        .find(|node| node.id == "running")
        .unwrap()
        .task = "changed".into();
    assert!(runtime
        .revise_graph(revised, PlanningSummary::default())
        .unwrap_err()
        .contains("affected running"));
    assert_eq!(runtime.state.nodes["running"].status, "running");
}

#[test]
fn planner_revision_warning_matches_runtime_invalidation() {
    let graph = Graph {
        nodes: ["build", "review", "consumer", "unrelated"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: Some(true),
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: vec![
            Edge {
                from: "build".into(),
                to: "review".into(),
                feedback: false,
            },
            Edge {
                from: "review".into(),
                to: "consumer".into(),
                feedback: false,
            },
            Edge {
                from: "review".into(),
                to: "build".into(),
                feedback: true,
            },
        ],
    };
    let (_temp, _source, mut runtime) = setup(true, graph.clone());
    runtime.approve().unwrap();
    while runtime
        .state
        .nodes
        .values()
        .any(|node| node.status != "completed")
    {
        let jobs = runtime.jobs().unwrap();
        assert!(
            !jobs.is_empty(),
            "phase={}, nodes={:?}",
            runtime.state.phase,
            runtime.state.nodes
        );
        for mut job in jobs {
            prepare_edit_job(&mut runtime, &mut job);
            let head = if job.source_direct {
                String::new()
            } else {
                workspace::snapshot_node_for_run(
                    Path::new(&job.execution.worktree),
                    Path::new(&job.config.repository),
                    &job.execution.node,
                    Some(&runtime.state.run_id),
                )
                .unwrap()
            };
            let output = if job.feedback_source {
                "<ACCEPT>"
            } else {
                "completed"
            };
            runtime
                .finish(&job.execution, Ok((head, output.into())))
                .unwrap();
        }
    }
    let context = runtime.planner_revision_context();
    let mut candidate = graph.clone();
    candidate.edges.retain(|edge| !edge.feedback);
    assert_eq!(
        context.invalidated_completed(&candidate),
        vec!["consumer", "review"]
    );
    assert!(context.invalidated_completed(&graph).is_empty());
    let (updated, original) = context.invalidated_completed_by_task(&candidate);
    assert!(updated.is_empty());
    assert_eq!(original, vec!["consumer", "review"]);
    let (updated, original) = context.invalidated_completed_by_task(&graph);
    assert!(updated.is_empty() && original.is_empty());

    let mut task_change = graph.clone();
    task_change.nodes[0].task = "PRIVATE_UPDATED_TASK".into();
    let (updated, original) = context.invalidated_completed_by_task(&task_change);
    assert_eq!(updated, vec!["build"]);
    assert_eq!(original, vec!["consumer", "review"]);
    assert_eq!(
        updated.len() + original.len(),
        context.invalidated_completed(&task_change).len()
    );
    // A changed downstream task belongs to the updated-task group too.
    task_change.nodes[1].task = "PRIVATE_REVIEW_TASK".into();
    let (updated, original) = context.invalidated_completed_by_task(&task_change);
    assert_eq!(updated, vec!["build", "review"]);
    assert_eq!(original, vec!["consumer"]);
    // Dependency-only changes retain the task, even when the node becomes a root.
    let mut new_inputs = graph.clone();
    new_inputs.edges.retain(|edge| edge.to != "consumer");
    let (updated, original) = context.invalidated_completed_by_task(&new_inputs);
    assert!(updated.is_empty());
    assert_eq!(original, vec!["consumer"]);

    // A fresh Runtime snapshot reflects a node that finished after planning
    // began. Revoking approval does not discard retained completed work.
    let mut earlier = context.clone();
    earlier.completed_nodes.remove("consumer");
    assert_eq!(earlier.invalidated_completed(&candidate), vec!["review"]);
    earlier.approved = false;
    assert_eq!(earlier.invalidated_completed(&candidate), vec!["review"]);
    earlier.completed_nodes.clear();
    let (updated, original) = earlier.invalidated_completed_by_task(&candidate);
    assert!(updated.is_empty() && original.is_empty());

    runtime
        .revise_graph(candidate, PlanningSummary::default())
        .unwrap();
    let invalidated = runtime
        .state
        .events
        .iter()
        .rev()
        .find_map(|event| match &event.kind {
            EventKind::GraphRevised { invalidated, .. } => Some(invalidated),
            _ => None,
        })
        .unwrap();
    assert_eq!(
        *invalidated,
        context.invalidated_completed(&runtime.state.graph)
    );
    assert_eq!(runtime.state.nodes["review"].status, "dirty");
    assert_eq!(runtime.state.nodes["consumer"].status, "dirty");
    assert_eq!(runtime.state.nodes["build"].status, "completed");
    assert_eq!(runtime.state.nodes["unrelated"].status, "completed");
}

#[test]
fn removed_node_executions_stay_superseded_and_published_nodes_stay_unremovable_after_rework() {
    let graph = Graph {
        nodes: vec![
            Node { isolated_workspace: Some(true), id: "alpha".into(), task: "initial".into() },
            Node { isolated_workspace: Some(true), id: "beta".into(), task: "keep".into() },
        ],
        edges: vec![],
    };
    let (_temp, source, mut runtime) = setup(true, graph.clone());
    runtime.approve().unwrap();
    let jobs = runtime.jobs().unwrap();
    let mut alpha_exec = None;
    for mut job in jobs {
        assert_admitted_source(&mut runtime, &mut job);
        let path = Path::new(&job.execution.worktree);
        workspace::prepare(&source, path, &job.execution.before, &[]).unwrap();
        fs::write(path.join(format!("{}.txt", job.execution.node)), &job.execution.node).unwrap();
        let head = workspace::snapshot_node(path, &source, &job.execution.node).unwrap();
        if job.execution.node == "alpha" {
            alpha_exec = Some(job.execution.clone());
        }
        runtime.finish(&job.execution, Ok((head, "ok".into()))).unwrap();
    }
    let alpha_exec = alpha_exec.unwrap();

    // Removing a node supersedes its history so a later node with the same ID
    // never inherits the deleted node's conversation.
    let without_alpha = Graph {
        nodes: vec![Node { isolated_workspace: Some(true), id: "beta".into(), task: "keep".into() }],
        edges: vec![],
    };
    runtime.revise_graph(without_alpha, PlanningSummary::default()).unwrap();
    assert!(runtime.state.superseded_execution_ids.contains(&alpha_exec.id));
    let readded = Graph {
        nodes: vec![
            Node { isolated_workspace: Some(true), id: "alpha".into(), task: "brand new".into() },
            Node { isolated_workspace: Some(true), id: "beta".into(), task: "keep".into() },
        ],
        edges: vec![],
    };
    runtime.revise_graph(readded.clone(), PlanningSummary::default()).unwrap();
    assert!(runtime.latest_node_execution("alpha").is_none());

    // Once beta is published, reworking beta to dirty must not make it removable.
    let beta_head = runtime.state.nodes["beta"].head.clone().unwrap();
    runtime.emit(EventKind::PublicationStarted {
        repository: source.to_string_lossy().into(),
        heads: vec![beta_head.clone()],
    }).unwrap();
    runtime.emit(EventKind::PublicationCompleted { head: beta_head }).unwrap();
    let mut rework_beta = readded;
    rework_beta.nodes[1].task = "reworked beta".into();
    runtime.revise_graph(rework_beta, PlanningSummary::default()).unwrap();
    assert_eq!(runtime.state.nodes["beta"].status, "dirty");
    assert!(runtime.published_node_ids().contains(&"beta".to_string()));
    let drop_beta = Graph {
        nodes: vec![Node { isolated_workspace: Some(true), id: "alpha".into(), task: "brand new".into() }],
        edges: vec![],
    };
    assert!(runtime.revise_graph(drop_beta, PlanningSummary::default()).unwrap_err().contains("published"));
}

#[test]
fn graph_revision_invalidates_only_nodes_with_new_inputs() {
    let graph = Graph {
        nodes: ["source", "other", "consumer"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: Some(true),
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: vec![Edge {
            from: "other".into(),
            to: "consumer".into(),
            feedback: false,
        }],
    };
    let (_temp, _source, mut runtime) = setup(true, graph.clone());
    runtime.approve().unwrap();
    let jobs = runtime.jobs().unwrap();
    for job in jobs {
        runtime
            .finish(
                &job.execution,
                Ok((runtime.state.base.clone(), "completed".into())),
            )
            .unwrap();
    }
    // The consumer has actually executed, so changing its input invalidates its result.
    for job in runtime.jobs().unwrap() {
        runtime
            .finish(
                &job.execution,
                Ok((runtime.state.base.clone(), "completed".into())),
            )
            .unwrap();
    }
    let mut revised = graph;
    revised.edges.push(Edge {
        from: "source".into(),
        to: "consumer".into(),
        feedback: false,
    });
    runtime
        .revise_graph(
            revised,
            PlanningSummary {
                planning_id: "new-edge".into(),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(runtime.state.nodes["source"].status, "completed");
    assert_eq!(runtime.state.nodes["other"].status, "completed");
    assert_eq!(runtime.state.nodes["consumer"].status, "dirty");
    assert_eq!(runtime.state.nodes["consumer"].head, None);
    assert_eq!(
        runtime
            .jobs()
            .unwrap()
            .iter()
            .map(|job| job.execution.node.as_str())
            .collect::<Vec<_>>(),
        vec!["consumer"]
    );
}

#[test]
fn set_route_skips_duplicate_routed_and_unchanged_revise_graph_omits_graph_payload() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    fs::create_dir(&repo).unwrap();
    workspace::git(&repo, &["init", "-q"]).unwrap();
    workspace::git(&repo, &["config", "user.email", "test@example.com"]).unwrap();
    workspace::git(&repo, &["config", "user.name", "Tester"]).unwrap();
    fs::write(repo.join("a.txt"), "hello\n").unwrap();
    workspace::git(&repo, &["add", "."]).unwrap();
    workspace::git(&repo, &["commit", "-qm", "init"]).unwrap();
    let mut runtime = Runtime::open(temp.path()).unwrap();
    runtime.state.run_id = Uuid::new_v4().to_string();
    runtime
        .emit(EventKind::Routed {
            plan_type: "graph".into(),
            images: None,
        })
        .unwrap();
    let cfg: Config = serde_json::from_value(serde_json::json!({
        "repository": repo,
        "model": "test",
        "maxParallel": 1,
    }))
    .unwrap();
    runtime
        .create_with_planning(String::new(), single(), cfg, None, None)
        .unwrap();
    // Already routed to "graph" with no images: second set_route is a no-op.
    runtime.set_route("graph").unwrap();
    let routed_count = runtime
        .state
        .events
        .iter()
        .filter(|e| matches!(e.kind, EventKind::Routed { .. }))
        .count();
    assert_eq!(routed_count, 1, "must not persist duplicate routed events");

    runtime.approve().unwrap();
    runtime
        .revise_graph(
            runtime.state.graph.clone(),
            PlanningSummary {
                planning_id: "review-turn".into(),
                ..Default::default()
            },
        )
        .unwrap();
    let revised = runtime
        .state
        .events
        .iter()
        .rev()
        .find_map(|e| match &e.kind {
            EventKind::GraphRevised { graph, .. } => Some(graph),
            _ => None,
        })
        .expect("graph_revised emitted");
    assert!(
        revised.is_none(),
        "unchanged revise_graph must omit full graph JSON"
    );
}

#[test]
fn revise_graph_blocks_active_node_merger_and_advances_blocked_revision() {
    let graph = Graph {
        nodes: vec![
            Node {
                isolated_workspace: None,
                id: "left".into(),
                task: "left".into(),
            },
            Node {
                isolated_workspace: None,
                id: "right".into(),
                task: "right".into(),
            },
            Node {
                isolated_workspace: None,
                id: "join".into(),
                task: "join".into(),
            },
        ],
        edges: vec![
            Edge {
                from: "left".into(),
                to: "join".into(),
                feedback: false,
            },
            Edge {
                from: "right".into(),
                to: "join".into(),
                feedback: false,
            },
        ],
    };
    let (_temp, source, mut runtime) = setup(true, graph.clone());
    runtime.approve().unwrap();
    runtime
        .emit(EventKind::Blocked {
            node: "join".into(),
            error: "merge conflict".into(),
        })
        .unwrap();
    let prior_revision = runtime.state.nodes["join"].revision;
    let merger = Execution {
        id: Uuid::new_v4().to_string(),
        node: "merge:join".into(),
        attempt: 1,
        revision: prior_revision,
        worktree: source.to_string_lossy().into(),
        session_id: "merge-session".into(),
        workspace_lineage: vec![],
        before: String::new(),
        after: None,
        input: None,
        result: None,
        status: "running".into(),
        output: String::new(),
        output_bytes: 0,
        pid: None,
        started_at: 1,
        completed_at: None,
        metrics: None,
    };
    runtime
        .emit(EventKind::MergerStarted {
            execution: merger.clone(),
        })
        .unwrap();
    let mut updated = graph;
    updated.nodes[2].task = "join v2".into();
    assert!(runtime
        .revise_graph(updated.clone(), PlanningSummary::default())
        .unwrap_err()
        .contains("mergers"));

    runtime
        .emit(EventKind::MergerFailed {
            execution_id: merger.id.clone(),
            output_bytes: 0,
            metrics: None,
            error: "stopped".into(),
        })
        .unwrap();
    // A change on another branch must not retire this conflict, even
    // when the new task has the same wire name as the helper.
    let mut independent = runtime.state.graph.clone();
    independent.nodes.push(Node {
        isolated_workspace: None,
        id: "merge:join".into(),
        task: "unrelated".into(),
    });
    runtime
        .revise_graph(independent, PlanningSummary::default())
        .unwrap();
    assert!(runtime.state.execution_branch().position(&merger.id).is_some());
    runtime
        .revise_graph(updated, PlanningSummary::default())
        .unwrap();
    assert!(runtime.state.execution_branch().position(&merger.id).is_none());
    assert_eq!(runtime.state.nodes["join"].status, "waiting");
    assert_eq!(
        runtime.state.nodes["join"].revision,
        prior_revision + 1,
        "revising a blocked node must bump its revision so stale merger completions cannot revive it"
    );
}
