use super::*;

// Simulate the worker recording the batch source before reporting completion.
// Refills can then use that snapshot while sibling workers are still active.
fn dispatch_with_source(runtime: &mut Runtime) -> Vec<Job> {
    let mut jobs = runtime.jobs().unwrap();
    if let Some(job) = jobs.first_mut() {
        assert_admitted_source(runtime, job);
    }
    jobs
}

#[test]
fn node_workers_respect_per_run_limit_and_keep_scheduling_as_slots_open() {
    let graph = Graph {
        nodes: (0..45)
            .map(|i| Node {
                isolated_workspace: None,
                id: format!("worker{i}"),
                task: "work".into(),
            })
            .collect(),
        edges: vec![],
    };
    for (max_parallel, limit) in [
        (0, 20),
        (1, 1),
        (2, 2),
        (8, 8),
        (20, 20),
        (24, 24),
        (40, 40),
        (100, 40),
    ] {
        let (_temp, _source, mut runtime) = setup(true, graph.clone());
        let mut config = runtime.state.mode.compile_view().config.clone().unwrap();
        config.max_parallel = max_parallel;
        runtime.edit_draft_graph(graph.clone(), config).unwrap();
        runtime.approve().unwrap();
        let mut jobs = dispatch_with_source(&mut runtime);
        assert_eq!(jobs.len(), limit, "max_parallel={max_parallel}");
        assert!(runtime.jobs().unwrap().is_empty());
        let first = jobs.remove(0);
        runtime
            .finish(
                &first.execution,
                Ok((runtime.state.mode.compile_view().base.clone(), "completed".into())),
            )
            .unwrap();
        assert_eq!(
            runtime.jobs().unwrap().len(),
            1,
            "max_parallel={max_parallel}"
        );
    }
}

#[test]
fn feedback_scope_does_not_block_a_shared_ancestors_other_branch() {
    let graph = Graph {
        nodes: ["root", "owner", "review", "related", "fast", "after_fast"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: [
            ("root", "owner", false),
            ("root", "fast", false),
            ("owner", "review", false),
            ("owner", "related", false),
            ("review", "owner", true),
            ("fast", "after_fast", false),
        ]
        .into_iter()
        .map(|(from, to, feedback)| Edge {
            from: from.into(),
            to: to.into(),
            feedback,
        })
        .collect(),
    };
    let (_temp, _source, mut runtime) = setup(true, graph);
    runtime.approve().unwrap();
    let root = dispatch_with_source(&mut runtime).remove(0);
    runtime.finish_test_turn(&root, "completed");
    let first = runtime.jobs().unwrap();
    assert_eq!(first.len(), 2);
    assert!(runtime.feedback_source_busy("review"));
    let fast = first
        .iter()
        .find(|job| job.execution.node == "fast")
        .unwrap();
    runtime.finish_test_turn(fast, "completed");
    assert_eq!(
        runtime
            .jobs()
            .unwrap()
            .iter()
            .map(|job| job.execution.node.as_str())
            .collect::<Vec<_>>(),
        vec!["after_fast"]
    );
    assert_eq!(runtime.state.nodes["owner"].status, "running");
    assert_eq!(runtime.state.nodes["related"].status, "waiting");
}

#[test]
fn pending_feedback_blocks_review_consumers_but_not_independent_work() {
    let graph = Graph {
        nodes: [
            "owner",
            "related",
            "review",
            "consumer",
            "other",
            "after_other",
        ]
        .into_iter()
        .map(|name| Node {
            isolated_workspace: None,
            id: name.into(),
            task: name.into(),
        })
        .collect(),
        edges: [
            ("owner", "related", false),
            ("owner", "review", false),
            ("review", "owner", true),
            ("review", "consumer", false),
            ("other", "after_other", false),
        ]
        .into_iter()
        .map(|(from, to, feedback)| Edge {
            from: from.into(),
            to: to.into(),
            feedback,
        })
        .collect(),
    };
    let (_temp, _source, mut runtime) = setup(true, graph.clone());
    let mut config = runtime.state.mode.compile_view().config.clone().unwrap();
    config.max_parallel = 4;
    runtime.edit_draft_graph(graph, config).unwrap();
    runtime.approve().unwrap();
    let first = dispatch_with_source(&mut runtime);
    let owner = first
        .iter()
        .find(|job| job.execution.node == "owner")
        .unwrap();
    runtime
        .finish(
            &owner.execution,
            Ok((runtime.state.mode.compile_view().base.clone(), "completed".into())),
        )
        .unwrap();
    let next = runtime.jobs().unwrap();
    let review = next
        .iter()
        .find(|job| job.execution.node == "review")
        .unwrap();
    runtime
        .finish(
            &review.execution,
            Ok((runtime.state.mode.compile_view().base.clone(), "Fix the result\n<FEEDBACK>".into())),
        )
        .unwrap();
    assert!(runtime.feedback_source_busy("review"));
    let other = first
        .iter()
        .find(|job| job.execution.node == "other")
        .unwrap();
    runtime
        .finish(
            &other.execution,
            Ok((runtime.state.mode.compile_view().base.clone(), "completed".into())),
        )
        .unwrap();
    let jobs = runtime
        .jobs_with_pending_feedback(true, &["review"])
        .unwrap();
    assert_eq!(
        jobs.iter()
            .map(|job| job.execution.node.as_str())
            .collect::<Vec<_>>(),
        vec!["after_other"]
    );
    assert_eq!(runtime.state.nodes["consumer"].status, "waiting");
    assert_eq!(runtime.state.phase, "running");
}

#[test]
fn resolved_feedback_allows_ready_descendants_while_sibling_runs() {
    // Reproduce the two accepted reviews in the BranchB graph: node 13 must
    // not stop nodes 11/14/15 from consuming node 10's completed result.
    let graph = Graph {
        nodes: ["04", "06", "08", "09", "10", "13", "11", "14", "15", "16"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: [
            ("04", "06", false),
            ("06", "04", true),
            ("06", "08", false),
            ("08", "09", false),
            ("09", "08", true),
            ("09", "10", false),
            ("09", "13", false),
            ("10", "11", false),
            ("10", "14", false),
            ("10", "15", false),
            ("11", "16", false),
            ("13", "16", false),
            ("14", "16", false),
            ("15", "16", false),
        ]
        .into_iter()
        .map(|(from, to, feedback)| Edge {
            from: from.into(),
            to: to.into(),
            feedback,
        })
        .collect(),
    };
    let (_temp, _source, mut runtime) = setup(true, graph.clone());
    let mut config = runtime.state.mode.compile_view().config.clone().unwrap();
    config.max_parallel = 0;
    config.max_feedback = 3;
    runtime.edit_draft_graph(graph, config).unwrap();
    runtime.approve().unwrap();
    for name in ["04", "06", "08", "09"] {
        let jobs = dispatch_with_source(&mut runtime);
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].execution.node, name);
        let output = if jobs[0].feedback_source {
            "<ACCEPT>"
        } else {
            "completed"
        };
        runtime
            .finish(
                &jobs[0].execution,
                Ok((runtime.state.mode.compile_view().base.clone(), output.into())),
            )
            .unwrap();
    }
    let jobs = runtime.jobs().unwrap();
    assert_eq!(
        jobs.iter()
            .map(|job| job.execution.node.as_str())
            .collect::<Vec<_>>(),
        vec!["10", "13"]
    );
    assert!(runtime.state.mode.compile_view().feedback.pending.is_empty());
    for from in ["06", "09"] {
        assert!(runtime.state.events.iter().any(|event| matches!(
            &event.kind, EventKind::Feedback { from: source, accepted: true, .. } if source == from
        )));
    }
    let evaluation = jobs.iter().find(|job| job.execution.node == "10").unwrap();
    runtime
        .finish(
            &evaluation.execution,
            Ok((runtime.state.mode.compile_view().base.clone(), "evaluated".into())),
        )
        .unwrap();
    // Replay the durable projection, without restarting/recovering live workers.
    runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
    assert_eq!(runtime.state.nodes["13"].status, "running");
    assert!(runtime.state.mode.compile_view().feedback.pending.is_empty());
    assert!(
        runtime.state.mode.compile_view().feedback.counts.is_empty(),
        "acceptance does not exhaust the feedback budget"
    );
    let consumers = runtime.jobs().unwrap();
    assert_eq!(
        consumers
            .iter()
            .map(|job| job.execution.node.as_str())
            .collect::<Vec<_>>(),
        vec!["11", "14", "15"]
    );
    assert_eq!(runtime.state.nodes["13"].status, "running");
    assert_eq!(runtime.state.nodes["16"].status, "waiting");
    assert!(runtime.jobs().unwrap().is_empty());
}

#[test]
fn queued_feedback_keeps_scope_blocked_until_related_workers_drain() {
    for verdict in ["<ACCEPT>", "Fix the result\n<FEEDBACK>"] {
        let graph = Graph {
            nodes: [
                "owner",
                "review",
                "slow",
                "fast",
                "after_fast",
                "consumer",
                "other",
                "after_other",
            ]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: name.into(),
            })
            .collect(),
            edges: [
                ("owner", "review", false),
                ("owner", "slow", false),
                ("owner", "fast", false),
                ("fast", "after_fast", false),
                ("review", "consumer", false),
                ("review", "owner", true),
                ("other", "after_other", false),
            ]
            .into_iter()
            .map(|(from, to, feedback)| Edge {
                from: from.into(),
                to: to.into(),
                feedback,
            })
            .collect(),
        };
        let (_temp, _source, mut runtime) = setup(true, graph.clone());
        let mut config = runtime.state.mode.compile_view().config.clone().unwrap();
        config.max_parallel = 4;
        runtime.edit_draft_graph(graph, config).unwrap();
        runtime.approve().unwrap();
        let roots = dispatch_with_source(&mut runtime);
        let owner = roots
            .iter()
            .find(|job| job.execution.node == "owner")
            .unwrap();
        runtime
            .finish(
                &owner.execution,
                Ok((runtime.state.mode.compile_view().base.clone(), "completed".into())),
            )
            .unwrap();
        let jobs = runtime.jobs().unwrap();
        assert_eq!(
            jobs.iter()
                .map(|job| job.execution.node.as_str())
                .collect::<Vec<_>>(),
            vec!["review", "slow", "fast"]
        );
        let fast = jobs
            .iter()
            .find(|job| job.execution.node == "fast")
            .unwrap();
        runtime
            .finish(
                &fast.execution,
                Ok((runtime.state.mode.compile_view().base.clone(), "completed".into())),
            )
            .unwrap();
        let review = jobs
            .iter()
            .find(|job| job.execution.node == "review")
            .unwrap();
        runtime
            .finish(
                &review.execution,
                Ok((runtime.state.mode.compile_view().base.clone(), verdict.into())),
            )
            .unwrap();
        let other = roots
            .iter()
            .find(|job| job.execution.node == "other")
            .unwrap();
        runtime
            .finish(
                &other.execution,
                Ok((runtime.state.mode.compile_view().base.clone(), "completed".into())),
            )
            .unwrap();
        runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
        assert_eq!(runtime.state.nodes["review"].status, "completed");
        assert_eq!(runtime.state.nodes["slow"].status, "running");
        assert_eq!(runtime.state.mode.compile_view().feedback.pending.len(), 1);
        let independent = runtime.jobs().unwrap();
        let dispatched = independent
            .iter()
            .map(|job| job.execution.node.as_str())
            .collect::<Vec<_>>();
        if verdict == "<ACCEPT>" {
            // Pure acceptances invalidate nothing and resolve immediately rather
            // than stalling ready descendants behind unrelated running siblings.
            assert_eq!(dispatched, vec!["after_other", "after_fast", "consumer"]);
            assert!(
                runtime.state.mode.compile_view().feedback.pending.is_empty(),
                "<ACCEPT> must resolve immediately without waiting for unrelated siblings"
            );
            assert_eq!(runtime.state.nodes["slow"].status, "running");
        } else {
            assert_eq!(dispatched, vec!["after_other"]);
            assert_eq!(runtime.state.nodes["after_fast"].status, "waiting");
            assert_eq!(runtime.state.nodes["consumer"].status, "waiting");
            assert_eq!(
                runtime.state.mode.compile_view().feedback.pending.len(),
                1,
                "{verdict} must still wait for the related worker"
            );
        }
    }
}

#[test]
fn rerun_verdict_waits_for_affected_worker_without_blocking_the_reviewer() {
    let graph = Graph {
        nodes: ["owner", "review", "related", "after_related"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: [
            ("owner", "review", false),
            ("owner", "related", false),
            ("related", "after_related", false),
            ("review", "owner", true),
        ]
        .into_iter()
        .map(|(from, to, feedback)| Edge {
            from: from.into(),
            to: to.into(),
            feedback,
        })
        .collect(),
    };
    let (_temp, _source, mut runtime) = setup(true, graph);
    runtime.approve().unwrap();
    let owner = dispatch_with_source(&mut runtime).remove(0);
    runtime.finish_test_turn(&owner, "completed");
    for job in runtime.jobs().unwrap() {
        let output = if job.feedback_source {
            "<ACCEPT>"
        } else {
            "completed"
        };
        runtime.finish_test_turn(&job, output);
    }
    let related = runtime.jobs().unwrap().remove(0);
    assert_eq!(related.execution.node, "after_related");
    assert!(runtime.state.mode.compile_view().feedback.pending.is_empty());
    runtime
        .intervene("review", "review the owner again")
        .unwrap();
    assert_eq!(runtime.state.nodes["review"].status, "dirty");
    let review = runtime.jobs().unwrap().remove(0);
    assert_eq!(review.execution.node, "review");
    assert!(review.feedback_source);
    runtime.finish_test_turn(&review, "fix\n<FEEDBACK>");
    assert_eq!(runtime.state.mode.compile_view().feedback.pending.len(), 1);
    assert!(runtime.jobs().unwrap().is_empty());
    runtime
        .finish(
            &related.execution,
            Err("stopped for feedback".into()),
        )
        .unwrap();
    runtime.drain_feedback().unwrap();
    assert!(runtime.state.mode.compile_view().feedback.pending.is_empty());
    assert_eq!(runtime.state.mode.compile_view().feedback.counts["review->owner"], 1);
}

#[test]
fn feedback_budgets_isolate_literal_arrow_node_ids() {
    let mut graph = Graph {
        nodes: ["a", "b->c", "a->b", "c"]
            .into_iter()
            .map(|id| Node { isolated_workspace: None, id: id.into(), task: id.into() })
            .collect(),
        edges: Vec::new(),
    };
    for (from, to) in [("a", "b->c"), ("a->b", "c")] {
        graph.edges.push(Edge { from: to.into(), to: from.into(), feedback: false });
        graph.edges.push(Edge { from: from.into(), to: to.into(), feedback: true });
    }
    let (_temp, _source, mut runtime) = setup(true, graph);
    for (from, to) in [("a", "b->c"), ("a->b", "c")] {
        runtime.emit(EventKind::Feedback { from: from.into(), to: to.into(), accepted: false }).unwrap();
    }
    let replay = runtime.store.load(&runtime.state.run_id).unwrap();
    assert_eq!(replay.mode.compile_view().feedback.counts.values().copied().collect::<Vec<_>>(), vec![1, 1]);
}

#[test]
fn accepted_verdict_resolves_and_dispatches_descendants_while_unrelated_sibling_runs() {
    let graph = Graph {
        nodes: ["owner", "review", "sibling", "after_review"]
            .into_iter()
            .map(|id| Node {
                isolated_workspace: None,
                id: id.into(),
                task: id.into(),
            })
            .collect(),
        edges: [
            ("owner", "review", false),
            ("owner", "sibling", false),
            ("review", "owner", true),
            ("review", "after_review", false),
        ]
        .into_iter()
        .map(|(from, to, feedback)| Edge {
            from: from.into(),
            to: to.into(),
            feedback,
        })
        .collect(),
    };
    let (_temp, _source, mut runtime) = setup(true, graph.clone());
    let mut config = runtime.state.mode.compile_view().config.clone().unwrap();
    config.max_parallel = 4;
    runtime.edit_draft_graph(graph, config).unwrap();
    runtime.approve().unwrap();
    let owner = dispatch_with_source(&mut runtime).remove(0);
    runtime
        .finish(
            &owner.execution,
            Ok((runtime.state.mode.compile_view().base.clone(), "owner done".into())),
        )
        .unwrap();
    let branch = runtime.jobs().unwrap();
    assert_eq!(branch.len(), 2);
    let review = branch
        .iter()
        .find(|job| job.execution.node == "review")
        .unwrap();
    runtime
        .finish(
            &review.execution,
            Ok((runtime.state.mode.compile_view().base.clone(), "<ACCEPT>".into())),
        )
        .unwrap();
    // Sibling is still running, but the acceptance invalidates nothing and must
    // resolve immediately so `after_review` can dispatch without waiting.
    let next = runtime.jobs().unwrap();
    assert!(runtime.state.mode.compile_view().feedback.pending.is_empty());
    assert_eq!(runtime.state.nodes["sibling"].status, "running");
    assert_eq!(
        next.iter()
            .map(|job| job.execution.node.as_str())
            .collect::<Vec<_>>(),
        vec!["after_review"]
    );
}
