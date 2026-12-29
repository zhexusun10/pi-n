use super::*;

fn shared_graph(names: &[&str], edges: &[(&str, &str)]) -> Graph {
    planned(names, &[], edges)
}

#[test]
fn shared_workspaces_do_not_require_snapshots_or_environments_at_any_width() {
    for git in [false, true] {
        for count in [1, 2, 3, 4] {
            let (_temp, source, mut runtime) =
                adaptive(git, shared_graph(&["a", "b", "c", "d"][..count], &[]), true, 0);
            assert!(runtime.state.mode.compile_view().base.is_empty());
            assert!(runtime.state.mode.compile_view().environment_baseline.is_none());
            let jobs = runtime.jobs().unwrap();
            assert_eq!(jobs.len(), count);
            for job in &jobs {
                assert_eq!(Path::new(&job.execution.worktree), source);
                assert!(job.in_source());
                assert!(job.expected_source_head.is_empty());
                assert!(job.config.environment.is_none());
                assert!(job.plan.environment.selected.is_none());
            }
            if count >= 2 {
                assert_ne!(jobs[0].execution.session_id, jobs[1].execution.session_id);
                fs::write(source.join("intermediate.txt"), "live").unwrap();
                assert_eq!(
                    fs::read_to_string(
                        Path::new(&jobs[1].execution.worktree).join("intermediate.txt")
                    )
                    .unwrap(),
                    "live"
                );
            }
            for job in jobs {
                finish_shared(&mut runtime, &job, "done");
                let statuses = runtime.planner_node_statuses(&runtime.state.mode.compile_view().graph);
                assert_eq!(statuses[&job.execution.node], "completed");
            }
            runtime.jobs().unwrap();
            assert_eq!(runtime.state.phase, "completed");
            assert!(workspace::shadow_repo_if_exists(&source).unwrap().is_none());
            assert!(!runtime.run_workspace_root().exists());
            assert!(!runtime
                .state
                .events
                .iter()
                .any(|event| matches!(event.kind, EventKind::PublicationStarted { .. })));
            assert_eq!(
                runtime
                    .store
                    .load(&runtime.state.run_id)
                    .unwrap()
                    .mode.compile_view().isolated_workspaces,
                Some(false)
            );
            let id = runtime.state.run_id.clone();
            runtime.delete_run(&id).unwrap();
            assert!(source.join("tracked.txt").is_file());
        }
    }
}

#[test]
fn shared_source_dispatches_ready_children_while_unrelated_sibling_runs() {
    for git in [false, true] {
        for isolate in [false, true] {
            let (_temp, source, mut runtime) = adaptive(
                git,
                shared_graph(
                    &[
                        "foundation",
                        "agent-runtime",
                        "landing",
                        "streaming-chat",
                        "workspace-shell",
                        "integration",
                    ],
                    &[
                        ("foundation", "agent-runtime"),
                        ("foundation", "landing"),
                        ("agent-runtime", "streaming-chat"),
                        ("agent-runtime", "workspace-shell"),
                        ("landing", "integration"),
                        ("streaming-chat", "integration"),
                        ("workspace-shell", "integration"),
                    ],
                ),
                isolate,
                10,
            );
            let foundation = runtime.jobs().unwrap().remove(0);
            finish_shared(&mut runtime, &foundation, "done");
            let first = runtime.jobs().unwrap();
            assert_eq!(first.len(), 2);
            finish_shared(
                &mut runtime,
                first
                    .iter()
                    .find(|job| job.execution.node == "agent-runtime")
                    .unwrap(),
                "done",
            );
            // Replay while landing is still live, rather than inventing readiness
            // in memory or waiting for the whole displayed topology layer.
            runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
            let children = runtime.jobs().unwrap();
            assert_eq!(
                children
                    .iter()
                    .map(|job| job.execution.node.as_str())
                    .collect::<Vec<_>>(),
                ["streaming-chat", "workspace-shell"]
            );
            assert_eq!(runtime.state.nodes["landing"].status, "running");
            assert_eq!(runtime.state.nodes["integration"].status, "waiting");
            assert_eq!(runtime.state.mode.compile_view().isolated_workspaces, Some(false));
            assert!(children.iter().all(|job| job.in_source()
                && Path::new(&job.execution.worktree) == source
                && job.config.environment.is_none()
                && job.plan.environment.selected.is_none()));
            assert!(
                runtime.jobs().unwrap().is_empty(),
                "never dispatch a live node twice"
            );
            for job in &children {
                finish_shared(&mut runtime, job, "done");
            }
            assert!(
                runtime.jobs().unwrap().is_empty(),
                "integration still requires landing"
            );
            finish_shared(
                &mut runtime,
                first
                    .iter()
                    .find(|job| job.execution.node == "landing")
                    .unwrap(),
                "done",
            );
            let integration = runtime.jobs().unwrap().remove(0);
            assert_eq!(integration.execution.node, "integration");
            finish_shared(&mut runtime, &integration, "done");
            runtime.jobs().unwrap();
            assert_eq!(runtime.state.phase, "completed");
            assert!(runtime.state.mode.compile_view().environment_baseline.is_none());
            assert!(!runtime.run_workspace_root().exists());
            assert!(!runtime
                .state
                .events
                .iter()
                .any(|event| matches!(event.kind, EventKind::PublicationStarted { .. })));
        }
    }
}

#[test]
fn shared_dispatch_reuses_admission_but_revalidates_before_worker_launch() {
    for git in [false, true] {
        let (_temp, source, mut runtime) = adaptive(
            git,
            shared_graph(
                &["root", "a", "b", "c", "join"],
                &[
                    ("root", "a"),
                    ("root", "b"),
                    ("root", "c"),
                    ("a", "join"),
                    ("b", "join"),
                    ("c", "join"),
                ],
            ),
            true,
            3,
        );
        let dispatch = |runtime: &mut Runtime| {
            REPOSITORY_RESOLUTIONS.with(|count| count.set(0));
            let jobs = runtime.jobs().unwrap();
            assert_eq!(
                REPOSITORY_RESOLUTIONS.with(|count| count.get()),
                1,
                "one source admission per dispatch, not per node or completed ancestor"
            );
            assert!(jobs.iter().all(|job| job.in_source()
                && Path::new(&job.execution.worktree) == source
                && job.expected_source_head.is_empty()));
            jobs
        };
        let root = dispatch(&mut runtime).remove(0);
        finish_shared(&mut runtime, &root, "done");
        runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
        let peers = dispatch(&mut runtime);
        assert_eq!(peers.len(), 3);
        for job in &peers[..2] {
            finish_shared(&mut runtime, job, "done");
        }
        REPOSITORY_RESOLUTIONS.with(|count| count.set(0));
        assert!(
            runtime.jobs().unwrap().is_empty(),
            "join still needs its last parent"
        );
        assert_eq!(
            REPOSITORY_RESOLUTIONS.with(|count| count.get()),
            0,
            "blocked dispatch must not revalidate completed source history"
        );
        finish_shared(&mut runtime, &peers[2], "done");
        runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
        let join = dispatch(&mut runtime).remove(0);
        assert_eq!(join.execution.node, "join");

        // Admission reuse is scoped to scheduling. A source removed after
        // Started must still fail before Prepared, attachments or model launch.
        let moved = source.with_file_name("moved-source");
        fs::rename(&source, &moved).unwrap();
        REPOSITORY_RESOLUTIONS.with(|count| count.set(0));
        let result = perform(
            &join,
            &runtime.root,
            |_| {},
            |_| panic!("invalid source reached Prepared"),
        );
        fs::rename(&moved, &source).unwrap();
        assert_eq!(REPOSITORY_RESOLUTIONS.with(|count| count.get()), 1);
        let error = result.unwrap_err();
        assert!(error.as_str().contains("绑定"), "{error}");
        runtime.finish(&join.execution, Err(error)).unwrap();
        assert_eq!(runtime.state.nodes["join"].status, "failed");
        assert!(runtime
            .state
            .events
            .iter()
            .all(|event| !matches!(event.kind, EventKind::PublicationStarted { .. })));
    }
}

#[test]
fn shared_dispatch_keeps_historical_environment_evidence_inert_after_replay() {
    for isolate in [false, true] {
        let (_temp, source, mut runtime) = adaptive(
            false,
            shared_graph(&["root", "child"], &[("root", "child")]),
            isolate,
            3,
        );
        let root = runtime.jobs().unwrap().remove(0);
        finish_shared(&mut runtime, &root, "done");
        let historical: crate::environment::CompositeResult = serde_json::from_value(serde_json::json!({
            "domain": {"platform":"historical", "arch":"historical", "baseline":"old", "policy":"old", "contract":"old"},
            "codeRef":"historical", "environmentRef":"unavailable", "launchRef":"unavailable",
            "layout":source, "generation":"historical", "selectedFrom":[],
        })).unwrap();
        runtime
            .emit(EventKind::ExecutionResultRecorded {
                execution_id: root.execution.id.clone(),
                result: historical.clone(),
            })
            .unwrap();
        runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
        let child = runtime.jobs().unwrap().remove(0);
        assert!(child.in_source() && child.config.environment.is_none());
        assert!(child.plan.environment.previous.is_none());
        assert!(child.plan.environment.selected.is_none() && child.plan.environment.sources.is_empty());
        assert_eq!(
            runtime
                .state
                .executions
                .iter()
                .find(|e| e.id == root.execution.id)
                .unwrap()
                .result
                .as_ref(),
            Some(&historical)
        );
        finish_shared(&mut runtime, &child, "done");
        runtime.jobs().unwrap();
        assert_eq!(runtime.state.phase, "completed");
        assert!(!runtime.run_workspace_root().exists());
        assert!(workspace::shadow_repo_if_exists(&source).unwrap().is_none());
    }
}

#[test]
fn shared_replenishment_waits_for_idle_before_isolating_seven_children() {
    for limit in [0, 4] {
        for fast_first in [false, true] {
            let names = ["fast", "slow", "a", "b", "c", "d", "e", "f", "g"];
            let edges: Vec<_> = names[2..].iter().map(|&id| ("fast", id)).collect();
            let mut plan = shared_graph(&names, &edges);
            for child in &mut plan.nodes[2..] {
                child.isolated_workspace = Some(true);
            }
            let (_temp, source, mut runtime) = adaptive(false, plan, true, limit);
            let roots = runtime.jobs().unwrap();
            let first = usize::from(!fast_first);
            finish_shared(&mut runtime, &roots[first], "done");
            assert!(runtime.jobs().unwrap().is_empty());
            assert_eq!(runtime.state.mode.compile_view().isolated_workspaces, Some(false));
            assert!(runtime.state.mode.compile_view().environment_baseline.is_none());
            assert!(!runtime.run_workspace_root().exists());
            runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
            finish_shared(&mut runtime, &roots[1 - first], "done");
            let children = runtime.jobs().unwrap();
            assert_eq!(children.len(), if limit == 0 { 7 } else { limit });
            assert!(runtime.state.is_compile());
            assert!(children.iter().all(|job| !job.in_source()
                && Path::new(&job.execution.worktree) != source));
        }
    }
}

#[test]
fn shared_replenishment_only_limits_writers_by_worker_capacity() {
    let (_temp, _source, mut runtime) = adaptive(
        false,
        shared_graph(&["a", "b", "x", "y", "z"], &[("a", "x"), ("a", "y"), ("a", "z")]),
        true,
        8,
    );
    let roots = runtime.jobs().unwrap();
    finish_shared(&mut runtime, &roots[0], "done");
    let next = runtime.jobs().unwrap();
    assert_eq!(next.len(), 3);
    assert!(next.iter().all(|job| job.in_source()));
    assert!(runtime.jobs().unwrap().is_empty());
    finish_shared(&mut runtime, &roots[1], "done");
    assert!(runtime.jobs().unwrap().is_empty());
}

#[test]
fn shared_replenishment_respects_small_limits_and_disabled_isolation() {
    for (isolate, limit) in [(false, 0), (true, 2), (true, 3), (false, 4)] {
        // Keep at least one queued child beyond the available slots regardless
        // of the configured default; the assertion tests capacity, not 8 names.
        let children: Vec<_> = (0..DEFAULT_MAX_PARALLEL.max(limit))
            .map(|i| format!("child-{i}"))
            .collect();
        let names: Vec<_> = ["slow", "fast"]
            .into_iter()
            .chain(children.iter().map(String::as_str))
            .collect();
        let edges: Vec<_> = children
            .iter()
            .map(|name| ("fast", name.as_str()))
            .collect();
        let (_temp, source, mut runtime) = adaptive(false, shared_graph(&names, &edges), isolate, limit);
        let first = runtime.jobs().unwrap();
        assert_eq!(first.len(), 2);
        finish_shared(
            &mut runtime,
            first
                .iter()
                .find(|job| job.execution.node == "fast")
                .unwrap(),
            "done",
        );
        let capacity = if limit == 0 {
            DEFAULT_MAX_PARALLEL
        } else {
            limit
        };
        let next = runtime.jobs().unwrap();
        assert_eq!(next.len(), capacity - 1);
        assert!(next.iter().all(|job| job.in_source()
            && Path::new(&job.execution.worktree) == source
            && job.expected_source_head.is_empty()));
        assert_eq!(runtime.state.mode.compile_view().isolated_workspaces, Some(false));
        assert!(runtime.state.mode.compile_view().environment_baseline.is_none());
        assert!(runtime.jobs().unwrap().is_empty());
        finish_shared(
            &mut runtime,
            first
                .iter()
                .find(|job| job.execution.node == "slow")
                .unwrap(),
            "done",
        );
        runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
        let refill = runtime.jobs().unwrap();
        assert_eq!(refill.len(), 1);
        assert!(refill[0].in_source());
        assert_eq!(
            runtime
                .state
                .nodes
                .values()
                .filter(|node| node.status == crate::model::NodePhase::Running)
                .count(),
            capacity
        );
        assert!(runtime.jobs().unwrap().is_empty());
    }
}

#[test]
fn active_shared_batches_do_not_validate_source_without_dispatchable_work() {
    for full in [false, true] {
        let (_temp, source, mut runtime) = adaptive(
            false,
            shared_graph(&["a", "b", "child"], &[("a", "child"), ("b", "child")]),
            true,
            2,
        );
        let first = runtime.jobs().unwrap();
        if !full {
            finish_shared(&mut runtime, &first[0], "done");
        }
        let moved = source.with_file_name("moved-source");
        fs::rename(&source, &moved).unwrap();
        // No new dispatch or handoff is possible. Do not halt a driver and
        // abandon its in-flight completion channel just to recheck admission.
        assert!(runtime.jobs().unwrap().is_empty());
        fs::rename(&moved, &source).unwrap();
        assert!(runtime
            .state
            .nodes
            .values()
            .any(|node| node.status == crate::model::NodePhase::Running));
    }
}

#[test]
fn invalid_source_defers_shared_replenishment_error_until_existing_workers_drain() {
    let (_temp, source, mut runtime) = adaptive(
        false,
        shared_graph(&["a", "b", "child"], &[("a", "child")]),
        true,
        3,
    );
    let first = runtime.jobs().unwrap();
    finish_shared(&mut runtime, &first[0], "done");
    let moved = source.with_file_name("moved-source");
    fs::rename(&source, &moved).unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.nodes["child"].status, "waiting");
    assert_eq!(
        runtime.state.executions.len(),
        2,
        "invalid binding never admits a child"
    );
    finish_shared(&mut runtime, &first[1], "done");
    runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
    assert!(
        runtime.jobs().is_err(),
        "an idle Run must surface invalid admission explicitly"
    );
    assert_eq!(runtime.state.phase, "running");
    assert_eq!(runtime.state.executions.len(), 2);
    fs::rename(&moved, &source).unwrap();
    let child = runtime.jobs().unwrap().remove(0);
    assert_eq!(child.execution.node, "child");
    finish_shared(&mut runtime, &child, "done");
    runtime.jobs().unwrap();
    assert_eq!(runtime.state.phase, "completed");
}

#[test]
fn restart_during_invalid_source_wait_keeps_completed_and_unstarted_work_distinct() {
    let (_temp, source, mut runtime) = adaptive(
        false,
        shared_graph(&["a", "b", "child"], &[("a", "child")]),
        true,
        2,
    );
    let first = runtime.jobs().unwrap();
    finish_shared(&mut runtime, &first[0], "done");
    let moved = source.with_file_name("moved-source");
    fs::rename(&source, &moved).unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    let root = runtime.root.clone();
    drop(runtime);
    let mut runtime = Runtime::open(&root).unwrap();
    runtime.recover_on_startup().unwrap();
    assert!(runtime.state.paused);
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.nodes["a"].status, "completed");
    assert_eq!(runtime.state.nodes["child"].status, "waiting");
    assert_eq!(runtime.state.executions.len(), 2);
    fs::rename(&moved, &source).unwrap();
    runtime.pause(false).unwrap();
    let recovered = runtime.jobs().unwrap();
    assert_eq!(
        recovered
            .iter()
            .map(|job| job.execution.node.as_str())
            .collect::<Vec<_>>(),
        ["b", "child"]
    );
    let resumed = &recovered[0].execution;
    assert_eq!(resumed.session_id, first[1].execution.session_id);
    // Crash recovery advances the attempt; only an explicit user-stop request
    // retains the logical attempt number across separate execution records.
    assert_eq!(resumed.attempt, first[1].execution.attempt + 1);
    for job in &recovered {
        assert!(job.in_source());
        finish_shared(&mut runtime, job, "done");
    }
    runtime.jobs().unwrap();
    assert_eq!(runtime.state.phase, "completed");
    assert_eq!(
        runtime
            .state
            .executions
            .iter()
            .filter(|e| e.node == "a")
            .count(),
        1
    );
}

#[test]
fn active_node_merger_excludes_its_target_until_it_finishes() {
    let (_temp, _source, mut runtime) = adaptive(
        false,
        shared_graph(&["a", "b", "child"], &[("a", "child")]),
        true,
        3,
    );
    let first = runtime.jobs().unwrap();
    finish_shared(&mut runtime, &first[0], "done");
    let mut merger = first[0].execution.clone();
    merger.id = Uuid::new_v4().to_string();
    merger.session_id = merger.id.clone();
    merger.node = "merge:child".into();
    merger.merger_target = Some(crate::model::MergerTarget::Node("child".into()));
    runtime
        .emit(EventKind::MergerStarted {
            execution: merger.clone(),
        })
        .unwrap();
    assert_eq!(
        runtime.state.phase, "running",
        "standalone Mergers do not enter publication"
    );
    assert!(runtime.jobs().unwrap().is_empty());
    runtime
        .emit(EventKind::MergerFinished {
            execution_id: merger.id,
            head: String::new(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
    let child = runtime.jobs().unwrap().remove(0);
    assert_eq!(child.execution.node, "child");
    assert_eq!(runtime.state.nodes["b"].status, "running");
}

#[test]
fn shared_failure_retry_and_feedback_repair_can_refill_beside_unrelated_work() {
    for feedback in [false, true] {
        let mut plan = shared_graph(
            &["owner", "other", "review", "related"],
            &[("owner", "review"), ("owner", "related")],
        );
        if feedback {
            plan.edges.push(Edge {
                from: "review".into(),
                to: "owner".into(),
                feedback: true,
            });
        }
        let (_temp, source, mut runtime) = adaptive(false, plan, true, 4);
        let first = runtime.jobs().unwrap();
        let owner = first
            .iter()
            .find(|job| job.execution.node == "owner")
            .unwrap();
        if feedback {
            finish_shared(&mut runtime, owner, "done");
            let reviews = runtime.jobs().unwrap();
            assert_eq!(reviews.len(), 2);
            let review = reviews
                .iter()
                .find(|job| job.execution.node == "review")
                .unwrap();
            finish_shared(&mut runtime, review, "correct the owner\n<FEEDBACK>");
            assert!(
                runtime.jobs().unwrap().is_empty(),
                "repair must drain its affected running scope"
            );
            assert_eq!(runtime.state.mode.compile_view().feedback.pending.len(), 1);
            let related = reviews
                .iter()
                .find(|job| job.execution.node == "related")
                .unwrap();
            runtime
                .finish(&related.execution, Err("stopped for feedback".into()))
                .unwrap();
        } else {
            fs::write(source.join("partial.txt"), "retain this work").unwrap();
            runtime
                .finish(&owner.execution, Err("provider failed".into()))
                .unwrap();
            runtime.jobs().unwrap();
            assert_eq!(runtime.state.nodes["review"].status, "blocked");
            runtime.resume_node("owner").unwrap();
        }
        runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
        let retry = runtime.jobs().unwrap().remove(0);
        assert_eq!(retry.execution.node, "owner");
        assert_eq!(retry.execution.attempt, 2);
        assert!(retry.in_source() && Path::new(&retry.execution.worktree) == source);
        assert_eq!(runtime.state.nodes["other"].status, "running");
        assert_eq!(
            runtime.state.nodes["review"].status,
            if feedback { "dirty" } else { "waiting" }
        );
        if feedback {
            assert_eq!(retry.task, "Feedback:\ncorrect the owner");
            assert_eq!(runtime.state.mode.compile_view().feedback.counts["review->owner"], 1);
            assert!(runtime.state.mode.compile_view().feedback.pending.is_empty());
        } else {
            assert_eq!(retry.execution.session_id, owner.execution.session_id);
            assert_eq!(
                fs::read_to_string(source.join("partial.txt")).unwrap(),
                "retain this work"
            );
        }
        assert!(runtime.jobs().unwrap().is_empty());
    }
}

#[test]
fn shared_replenishment_respects_pending_feedback_scope() {
    let mut plan = shared_graph(
        &["owner", "review", "consumer", "other", "after-other"],
        &[
            ("owner", "review"),
            ("review", "consumer"),
            ("other", "after-other"),
        ],
    );
    plan.edges.push(Edge {
        from: "review".into(),
        to: "owner".into(),
        feedback: true,
    });
    let (_temp, _source, mut runtime) = adaptive(false, plan, true, 4);
    let first = runtime.jobs().unwrap();
    assert_eq!(first.len(), 2);
    finish_shared(
        &mut runtime,
        first
            .iter()
            .find(|job| job.execution.node == "owner")
            .unwrap(),
        "done",
    );
    let review = runtime.jobs().unwrap().remove(0);
    assert_eq!(review.execution.node, "review");
    finish_shared(&mut runtime, &review, "<ACCEPT>");
    assert!(runtime
        .jobs_with_pending_feedback(true, &["review"])
        .unwrap()
        .is_empty());
    finish_shared(
        &mut runtime,
        first
            .iter()
            .find(|job| job.execution.node == "other")
            .unwrap(),
        "done",
    );
    let unrelated = runtime
        .jobs_with_pending_feedback(true, &["review"])
        .unwrap();
    assert_eq!(unrelated.len(), 1);
    assert_eq!(unrelated[0].execution.node, "after-other");
    assert_eq!(runtime.state.nodes["consumer"].status, "waiting");
    let consumer = runtime.jobs().unwrap();
    assert_eq!(consumer.len(), 1);
    assert_eq!(consumer[0].execution.node, "consumer");
    assert_eq!(runtime.state.nodes["after-other"].status, "running");
}

#[test]
fn shared_replenishment_resumes_interrupted_work_before_longer_new_chains() {
    let (_temp, _source, mut runtime) = adaptive(
        false,
        shared_graph(
            &["a", "b", "left", "right", "left-end", "right-end"],
            &[
                ("b", "left"),
                ("b", "right"),
                ("left", "left-end"),
                ("right", "right-end"),
            ],
        ),
        true,
        2,
    );
    let first = runtime.jobs().unwrap();
    runtime.request_execution_stop(Some("a")).unwrap();
    runtime
        .finish(&first[0].execution, Err("stopped".into()))
        .unwrap();
    finish_shared(&mut runtime, &first[1], "done");
    runtime.resume_node("a").unwrap();
    runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
    let jobs = runtime.jobs().unwrap();
    assert_eq!(jobs.len(), 2);
    assert_eq!(jobs[0].execution.node, "a");
    assert_eq!(jobs[0].execution.session_id, first[0].execution.session_id);
    assert!(jobs[0].in_source());
    assert_eq!(jobs[1].execution.node, "left");
}

#[test]
fn shared_replenishment_respects_pause_and_restart_recovery() {
    let (_temp, source, mut runtime) = adaptive(
        false,
        shared_graph(&["a", "b", "c", "d"], &[("b", "c"), ("b", "d")]),
        true,
        2,
    );
    let first = runtime.jobs().unwrap();
    finish_shared(
        &mut runtime,
        first.iter().find(|job| job.execution.node == "b").unwrap(),
        "done",
    );
    runtime.pause(true).unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    runtime.resume_scheduling().unwrap();
    let child = runtime.jobs().unwrap().remove(0);
    assert_eq!(child.execution.node, "c");
    let root = runtime.root.clone();
    drop(runtime);
    let mut runtime = Runtime::open(&root).unwrap();
    runtime.recover_on_startup().unwrap();
    assert!(runtime.state.paused);
    assert!(
        runtime.jobs().unwrap().is_empty(),
        "restart never auto-dispatches"
    );
    assert_eq!(runtime.state.nodes["b"].status, "completed");
    runtime.pause(false).unwrap();
    let recovered = runtime.jobs().unwrap();
    assert_eq!(
        recovered
            .iter()
            .map(|job| job.execution.node.as_str())
            .collect::<Vec<_>>(),
        ["a", "c"]
    );
    assert!(recovered
        .iter()
        .all(|job| job.in_source() && Path::new(&job.execution.worktree) == source));
    assert_eq!(runtime.state.nodes["d"].status, "waiting");
    for job in &recovered {
        finish_shared(&mut runtime, job, "done");
    }
    let last = runtime.jobs().unwrap().remove(0);
    assert_eq!(last.execution.node, "d");
    finish_shared(&mut runtime, &last, "done");
    runtime.jobs().unwrap();
    assert_eq!(runtime.state.phase, "completed");
}

#[test]
fn failed_shared_retry_stays_in_place_and_review_is_claimed_once() {
    let (_temp, source, mut runtime) = adaptive(false, shared_graph(&["a"], &[]), true, 0);
    let job = runtime.jobs().unwrap().remove(0);
    fs::write(source.join("partial.txt"), "keep me").unwrap();
    runtime
        .finish(&job.execution, Err("provider unavailable".into()))
        .unwrap();
    runtime.resume_node("a").unwrap();
    let retry = runtime.jobs().unwrap().remove(0);
    assert_eq!(Path::new(&retry.execution.worktree), source);
    assert_eq!(retry.execution.session_id, job.execution.session_id);
    assert!(retry.in_source() && retry.retained_workspace().is_none());
    assert_eq!(
        fs::read_to_string(source.join("partial.txt")).unwrap(),
        "keep me"
    );
    finish_shared(&mut runtime, &retry, "done");
    runtime.jobs().unwrap();
    assert!(runtime.take_shared_workspace_review().unwrap().is_some());
    runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
    assert!(runtime.take_shared_workspace_review().unwrap().is_none());
}
