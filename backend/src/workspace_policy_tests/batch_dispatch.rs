use super::*;

#[cfg(feature = "fixture")]
#[test]
fn reclaimed_git_shadow_follows_explicit_placement_not_width() {
    let (_temp, source, mut runtime, delivered) = publish_single_node();
    runtime.cleanup_worktrees().unwrap();
    runtime.reclaim_shadow(&source).unwrap();
    let shadow = workspace::shadow_repo_dir(&source).unwrap();
    let config = runtime.state.mode.compile_mut().config.as_mut().unwrap();
    config.max_parallel = 4;
    config.isolated_workspaces_enabled = true;

    for (count, private) in [(4, false), (3, true)] {
        let mut graph = runtime.state.mode.compile_view().graph.clone();
        for index in 0..count {
            let id = format!("next-{count}-{index}");
            graph.nodes.push(Node {
                isolated_workspace: Some(private),
                id: id.clone(),
                task: id.clone(),
            });
            graph.edges.push(Edge {
                from: "task".into(),
                to: id,
                feedback: false,
            });
        }
        runtime.revise_graph(graph, Default::default()).unwrap();
        assert!(!shadow.exists());
        let mut jobs = runtime.jobs().unwrap();
        assert_eq!(jobs.len(), count);
        assert_eq!(shadow.exists(), private);
        if !private {
            for job in jobs {
                assert_eq!(Path::new(&job.execution.worktree), source);
                finish_shared(&mut runtime, &job, "done");
            }
            assert!(runtime.jobs().unwrap().is_empty());
            fs::write(source.join("tracked.txt"), "committed between graphs").unwrap();
            workspace::project_git(&source, &["config", "user.name", "Pi^n Test User"]).unwrap();
            workspace::project_git(
                &source,
                &["config", "user.email", "test-user@example.invalid"],
            )
            .unwrap();
            workspace::project_git(&source, &["add", "task.txt"]).unwrap();
            workspace::project_git(&source, &["commit", "-qam", "user change"]).unwrap();
            fs::write(source.join("task.txt"), "edited after delivery").unwrap();
            fs::write(source.join("user.txt"), "untracked").unwrap();
        } else {
            let user_head = workspace::project_git(&source, &["rev-parse", "HEAD"]).unwrap();
            let mut bases = BTreeSet::new();
            for job in &mut jobs {
                assert!(!job.expected_source_head.is_empty());
                assert!(!job.parent_heads.contains(&delivered));
                prepare_private(&mut runtime, job);
                bases.insert(job.expected_source_head.clone());
                let path = Path::new(&job.execution.worktree);
                assert_ne!(path, source);
                for (file, contents) in [
                    ("tracked.txt", "committed between graphs"),
                    ("task.txt", "edited after delivery"),
                    ("user.txt", "untracked"),
                ] {
                    assert_eq!(fs::read_to_string(path.join(file)).unwrap(), contents);
                }
                let file = format!("{}.txt", job.execution.node);
                finish_private(&mut runtime, job, &file, "done");
            }
            assert_eq!(bases.len(), 1);
            assert!(runtime.jobs().unwrap().is_empty());
            deliver_batch(&mut runtime);
            assert!(runtime.jobs().unwrap().is_empty());
            assert_eq!(runtime.state.phase, "completed");
            for job in jobs {
                assert!(source.join(format!("{}.txt", job.execution.node)).is_file());
            }
            assert_eq!(
                workspace::project_git(&source, &["rev-parse", "HEAD"]).unwrap(),
                user_head
            );
            assert_eq!(
                fs::read_to_string(source.join("task.txt")).unwrap(),
                "edited after delivery"
            );
            assert_eq!(
                fs::read_to_string(source.join("user.txt")).unwrap(),
                "untracked"
            );
        }
    }
}

#[test]
fn capped_dispatch_prefers_longer_remaining_chains_across_ready_layers() {
    let mut plan = graph(
        &["short", "wide", "chain", "leaf1", "leaf2", "middle", "end"],
        &[("wide", "leaf1"), ("wide", "leaf2"), ("chain", "middle"), ("middle", "end")],
    );
    plan.edges.push(Edge { from: "end".into(), to: "chain".into(), feedback: true });
    let (_temp, _source, mut runtime) = adaptive(false, plan, false, 2);
    let first = runtime.jobs().unwrap();
    assert_eq!(first.len(), 2);
    assert_eq!(first[0].execution.node, "chain");
    assert_eq!(first[1].execution.node, "wide");
    finish_shared(&mut runtime, &first[0], "done");
    runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
    let refill = runtime.jobs().unwrap();
    assert_eq!(refill.len(), 1);
    assert_eq!(refill[0].execution.node, "middle");
    finish_shared(&mut runtime, &refill[0], "done");
    // The two remaining ready nodes are leaves. Break the tie by topology.
    assert_eq!(runtime.jobs().unwrap()[0].execution.node, "short");
}

#[cfg(feature = "fixture")]
#[test]
fn capped_dispatch_prioritizes_the_longest_ready_private_path() {
    let (_temp, _source, mut runtime) = adaptive(
        false,
        private_graph(
            &["a", "b", "c", "d", "chain", "middle", "end"],
            &[("chain", "middle"), ("middle", "end")],
        ),
        true,
        4,
    );
    let mut first = runtime.jobs().unwrap();
    assert_eq!(first.len(), 4);
    assert_eq!(first[0].execution.node, "chain");
    prepare_private(&mut runtime, &mut first[0]);
    finish_private(&mut runtime, &first[0], "chain.txt", "done");
    let next = runtime.jobs().unwrap();
    assert_eq!(next.len(), 1);
    assert_eq!(next[0].execution.node, "middle", "a topology layer does not reserve slots");
}

#[test]
fn capped_dispatch_prioritizes_waiting_peers_without_blocking_ready_descendants() {
    // Deliberately put the child first: planner insertion order is not priority.
    let (_temp, _source, mut runtime) = adaptive(
        false,
        graph(&["child", "a", "b", "overflow"], &[("a", "child")]),
        false,
        2,
    );
    let first = runtime.jobs().unwrap();
    assert_eq!(
        first
            .iter()
            .map(|j| j.execution.node.as_str())
            .collect::<Vec<_>>(),
        ["a", "b"]
    );
    finish_shared(&mut runtime, &first[0], "done");
    let refill = runtime.jobs().unwrap();
    assert_eq!(refill.len(), 1);
    assert_eq!(
        refill[0].execution.node, "overflow",
        "already-ready peer must not be displaced by the child"
    );
    finish_shared(&mut runtime, &first[1], "done");
    let child = runtime.jobs().unwrap();
    assert_eq!(child.len(), 1);
    assert_eq!(
        child[0].execution.node, "child",
        "layers must not block independent ready work"
    );
}

#[test]
fn disabled_isolation_and_worker_limit_apply_to_every_batch_including_revisions() {
    for (isolate, limit, expected) in [(false, 0, 4), (true, 3, 3), (true, 2, 2), (true, 1, 1)] {
        let mut plan = graph(&["root"], &[]);
        plan.nodes[0].isolated_workspace = Some(false);
        let (_temp, source, mut runtime) = adaptive(false, plan, isolate, limit);
        let root = runtime.jobs().unwrap().remove(0);
        finish_shared(&mut runtime, &root, "done");
        runtime.jobs().unwrap();
        runtime
            .revise_graph(
                graph(&["root", "a", "b", "c", "d"], &[]),
                PlanningSummary::default(),
            )
            .unwrap();
        let jobs = runtime.jobs().unwrap();
        assert_eq!(jobs.len(), expected);
        assert!(jobs
            .iter()
            .all(|job| job.in_source() && Path::new(&job.execution.worktree) == source));
        assert_eq!(
            runtime
                .store
                .load(&runtime.state.run_id)
                .unwrap()
                .mode.compile_view().isolated_workspaces,
            Some(false)
        );
    }
}

#[test]
fn private_workspaces_require_graph_mode_and_opt_in() {
    for (route, enabled, choice) in [
        ("serial", true, Some(true)),
        ("graph", false, Some(true)),
        ("graph", true, None),
    ] {
        let mut plan = single();
        plan.nodes[0].isolated_workspace = choice;
        let (_temp, source, mut runtime, mut config) = runtime_fixture(true, &plan);
        config.isolated_workspaces_enabled = enabled;
        if route == "serial" {
            runtime.open_direct_fixture(plan.nodes.remove(0).task, config, None).unwrap();
            assert_eq!(runtime.state.mode.compile_view().isolated_workspaces, Some(false));
            assert!(runtime.state.mode.compile_view().graph.nodes.is_empty() && runtime.state.mode.compile_view().plan.is_none());
            assert!(runtime.state.projected_graph().nodes[0].isolated_workspace.is_none());
        } else {
            runtime.create(plan, config).unwrap();
            runtime.set_route("graph").unwrap();
            runtime.approve().unwrap();
        }
        let job = runtime.jobs().unwrap().remove(0);
        assert_eq!(Path::new(&job.execution.worktree), source);
        assert!(runtime.state.mode.compile_view().batch_handoff.is_none());
    }
}

#[cfg(feature = "fixture")]
#[test]
fn batches_switch_shared_private_shared_private_and_deliver_before_dependents_run() {
    for git in [false, true] {
        let mut plan = graph(
                &["root", "a", "b", "c", "d", "join", "x", "y", "z", "w"],
                &[
                    ("root", "a"),
                    ("root", "b"),
                    ("root", "c"),
                    ("root", "d"),
                    ("a", "join"),
                    ("b", "join"),
                    ("c", "join"),
                    ("d", "join"),
                    ("join", "x"),
                    ("join", "y"),
                    ("join", "z"),
                    ("join", "w"),
                ],
        );
        for node in &mut plan.nodes {
            node.isolated_workspace = Some(!matches!(node.id.as_str(), "root" | "join"));
        }
        let (_temp, source, mut runtime) = adaptive(git, plan, true, 0);
        let root = runtime.jobs().unwrap().remove(0);
        fs::write(source.join("root.txt"), "shared root").unwrap();
        finish_shared(&mut runtime, &root, "done");
        let mut branches = runtime.jobs().unwrap();
        assert_eq!(branches.len(), 4);
        assert_eq!(runtime.state.mode.compile_view().isolated_workspaces, Some(true));
        assert_eq!(
            branches
                .iter()
                .map(|job| &job.execution.worktree)
                .collect::<BTreeSet<_>>()
                .len(),
            4
        );
        for (index, job) in branches.iter_mut().enumerate() {
            prepare_private(&mut runtime, job);
            assert_eq!(
                fs::read_to_string(Path::new(&job.execution.worktree).join("root.txt")).unwrap(),
                "shared root"
            );
            finish_private(
                &mut runtime,
                job,
                &format!("{}.txt", job.execution.node),
                "done",
            );
            if index < 3 {
                assert!(runtime.jobs().unwrap().is_empty());
            }
        }
        assert!(!source.join("a.txt").exists());
        assert!(runtime.jobs().unwrap().is_empty());
        assert_eq!(runtime.state.phase, "publishing");
        assert!(runtime.take_shared_workspace_review().unwrap().is_none());
        runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
        deliver_batch(&mut runtime);
        assert!(
            runtime.state.mode.compile_view().publication.is_none(),
            "intermediate delivery must not render graph completion"
        );
        let join = runtime.jobs().unwrap().remove(0);
        assert!(join.in_source());
        for name in ["a", "b", "c", "d"] {
            assert!(source.join(format!("{name}.txt")).is_file());
        }
        fs::write(source.join("join.txt"), "fresh shared result").unwrap();
        finish_shared(&mut runtime, &join, "done");
        let mut final_batch = runtime.jobs().unwrap();
        assert_eq!(final_batch.len(), 4);
        for job in &mut final_batch {
            prepare_private(&mut runtime, job);
            assert_eq!(
                fs::read_to_string(Path::new(&job.execution.worktree).join("join.txt")).unwrap(),
                "fresh shared result"
            );
            finish_private(
                &mut runtime,
                job,
                &format!("{}.txt", job.execution.node),
                "done",
            );
        }
        runtime.jobs().unwrap();
        deliver_batch(&mut runtime);
        runtime.jobs().unwrap();
        assert_eq!(runtime.state.phase, "completed");
        assert!(runtime.take_shared_workspace_review().unwrap().is_some());
        assert!(runtime.take_shared_workspace_review().unwrap().is_none());
        let batches: Vec<_> = runtime
            .state
            .events
            .iter()
            .filter_map(|event| match &event.kind {
                EventKind::ExecutionBatchStarted {
                    nodes, isolated, ..
                } => Some((nodes.len(), *isolated)),
                _ => None,
            })
            .collect();
        assert_eq!(batches, [(1, false), (4, true), (1, false), (4, true)]);
        assert_eq!(
            runtime
                .state
                .events
                .iter()
                .filter(|event| matches!(event.kind, EventKind::PublicationCompleted { .. }))
                .count(),
            2
        );
        let id = runtime.state.run_id.clone();
        runtime.delete_run(&id).unwrap();
        assert!(source.join("x.txt").is_file());
    }
}

#[test]
fn shared_paused_followups_do_not_reopen_reviewer_dependencies() {
    let mut plan = graph(&["owner", "review"], &[("owner", "review")]);
    plan.edges.push(Edge {
        from: "review".into(),
        to: "owner".into(),
        feedback: true,
    });
    let (_temp, _source, mut rt) = adaptive(false, plan, false, 2);
    for output in ["", "<ACCEPT>"] {
        let job = rt.jobs().unwrap().remove(0);
        finish_shared(&mut rt, &job, output);
    }
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "completed");

    rt.intervene("owner", "explain the implementation").unwrap();
    let question = rt.jobs().unwrap().remove(0);
    rt.pause(true).unwrap();
    rt.intervene("review", "explain the verdict").unwrap();
    rt.resume_scheduling().unwrap();
    rt.finish(&question.execution, Err("transient".into()))
        .unwrap();
    let mut next = rt.jobs().unwrap();
    assert_eq!(next.len(), 1);
    let reply = next.remove(0);
    assert_eq!(reply.execution.node, "review");
    assert!(!reply.feedback_source && rt.state.is_standalone(&reply.execution));
    finish_shared(&mut rt, &reply, "ordinary answer");
    assert_eq!(rt.state.nodes["review"].status, "completed");
}

#[test]
fn queued_and_recovered_source_followups_obey_explicit_placement() {
    for failed in [false, true] {
        let mut initial = graph(&["owner"], &[]);
        initial.nodes[0].isolated_workspace = Some(false);
        let (_temp, source, mut runtime) = adaptive(false, initial, true, 0);
        let first = runtime.jobs().unwrap().remove(0);
        finish_shared(&mut runtime, &first, "done");
        runtime.jobs().unwrap();
        runtime.intervene("owner", "follow-up").unwrap();
        if failed {
            let followup = runtime.jobs().unwrap().remove(0);
            runtime
                .finish(&followup.execution, Err("provider failed".into()))
                .unwrap();
            runtime.jobs().unwrap();
            runtime.resume_node("owner").unwrap();
            assert!(runtime.state.nodes["owner"].turn.standalone());
        }
        runtime
            .revise_graph(
                private_graph(&["owner", "a", "b", "c"], &[]),
                PlanningSummary::default(),
            )
            .unwrap();
        let jobs = runtime.jobs().unwrap();
        assert_eq!(jobs.len(), 4);
        assert_eq!(runtime.state.phase, "running");
        assert!(jobs
            .iter()
            .all(|job| !job.in_source() && Path::new(&job.execution.worktree) != source));
        // Projection-only completion tests that followup cannot bypass handoff.
        for job in jobs {
            runtime
                .finish(
                    &job.execution,
                    Ok((format!("head-{}", job.execution.node), "done".into())),
                )
                .unwrap();
        }
        runtime.jobs().unwrap();
        assert_eq!(runtime.state.phase, "publishing");
    }
}

#[cfg(not(feature = "fixture"))]
#[test]
fn approval_is_filesystem_only_and_native_admission_waits_for_a_private_batch() {
    let mut plan = private_graph(
        &["root", "a", "b", "c", "d"],
        &[("root", "a"), ("root", "b"), ("root", "c"), ("root", "d")],
    );
    plan.nodes[0].isolated_workspace = Some(false);
    let (_temp, _source, mut runtime) = adaptive(true, plan, true, 0);
    assert!(runtime.state.mode.compile_view().environment_baseline.is_none());
    assert!(runtime.state.mode.compile_view().config.as_ref().unwrap().environment.is_none());
    let root = runtime.jobs().unwrap().remove(0);
    assert!(root.config.environment.is_none());
    finish_shared(&mut runtime, &root, "done");
    let jobs = runtime.jobs().unwrap();
    assert_eq!(jobs.len(), 4);
    assert!(runtime.state.mode.compile_view().environment_baseline.is_some());
    assert!(jobs
        .iter()
        .all(|job| job.config.environment.is_some() && job.plan.environment.selected.is_some()));
    assert!(jobs.iter().all(|job| job.plan.environment.sources.is_empty()));
}

#[test]
fn restored_private_selection_initializes_native_inputs_before_dispatch() {
    let (_temp, _source, mut runtime) = setup(true, graph(&["a"], &[]));
    #[cfg(feature = "fixture")]
    runtime.emit(EventKind::EnvironmentPolicyRequested).unwrap();
    runtime.approve().unwrap();
    assert!(runtime.state.mode.compile_view().environment_baseline.is_none());
    let root = runtime.root.clone();
    drop(runtime);
    let mut restored = Runtime::open(&root).unwrap();
    restored.recover_on_startup().unwrap();
    restored.resume_scheduling().unwrap();
    let job = restored.jobs().unwrap().remove(0);
    assert!(!job.in_source());
    assert!(job.config.environment.is_some());
    assert!(job.plan.environment.selected.is_some());
    assert!(restored.state.mode.compile_view().environment_baseline.is_some());
    let initialized = restored
        .state
        .events
        .iter()
        .find(|event| matches!(event.kind, EventKind::EnvironmentInitialized { .. }))
        .unwrap();
    let started = restored
        .state
        .events
        .iter()
        .find(|event| matches!(event.kind, EventKind::Started { .. }))
        .unwrap();
    assert!(initialized.sequence < started.sequence);
}
