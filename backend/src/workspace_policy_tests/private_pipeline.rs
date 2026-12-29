use super::*;

fn finish_file(runtime: &mut Runtime, job: &Job) {
    finish_private(runtime, job, &format!("{}.txt", job.execution.node), "done");
}

fn prepare_only(runtime: &mut Runtime, name: &str) -> Job {
    let mut jobs = runtime.jobs().unwrap();
    assert_eq!(jobs.len(), 1, "expected only {name}");
    let mut job = jobs.remove(0);
    assert_eq!(job.execution.node, name);
    prepare_private(runtime, &mut job);
    job
}

fn private_run(mut plan: Graph) -> (TempDir, PathBuf, Runtime) {
    for node in &mut plan.nodes {
        node.isolated_workspace = Some(true);
    }
    adaptive(true, plan, true, 2)
}

#[test]
fn private_followup_after_cleanup_uses_current_source_and_leaves_child_completed() {
    let (_temp, source, mut runtime) = private_run(graph(&["root", "child"], &[("root", "child")]));
    for id in ["root", "child"] {
        let job = prepare_only(&mut runtime, id);
        finish_file(&mut runtime, &job);
    }
    assert!(runtime.jobs().unwrap().is_empty());
    deliver_batch(&mut runtime);
    assert!(runtime.jobs().unwrap().is_empty());
    assert!(runtime.take_shared_workspace_review().unwrap().is_some());
    runtime.cleanup_worktrees().unwrap();
    runtime.reclaim_shadow(&source).unwrap();
    fs::write(source.join("child.txt"), "external").unwrap();
    runtime.intervene("root", "follow up").unwrap();
    let next = prepare_only(&mut runtime, "root");
    assert_eq!(
        fs::read_to_string(Path::new(&next.execution.worktree).join("child.txt")).unwrap(),
        "external"
    );
    finish_private(&mut runtime, &next, "followup.txt", "done");
    assert!(runtime.jobs().unwrap().is_empty());
    deliver_batch(&mut runtime);
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "completed");
    assert!(runtime.take_shared_workspace_review().unwrap().is_none());
    assert_eq!(
        fs::read_to_string(source.join("child.txt")).unwrap(),
        "external"
    );
    assert!(source.join("followup.txt").exists());
}

#[test]
fn inherited_child_failure_retains_its_slot_during_unrelated_work_and_retry() {
    let (_temp, source, mut runtime) = private_run(graph(
        &["a", "b", "child", "sibling"],
        &[("a", "child"), ("b", "sibling")],
    ));
    let mut roots = runtime.jobs().unwrap();
    for root in &mut roots {
        prepare_private(&mut runtime, root);
    }
    finish_file(&mut runtime, &roots[0]);
    let child = prepare_only(&mut runtime, "child");
    let path = Path::new(&child.execution.worktree);
    assert_eq!(child.execution.worktree, roots[0].execution.worktree);
    fs::write(path.join("partial.txt"), "partial").unwrap();
    runtime
        .finish(&child.execution, Err("failed".into()))
        .unwrap();
    finish_file(&mut runtime, &roots[1]);
    let sibling = prepare_only(&mut runtime, "sibling");
    assert!(!Path::new(&sibling.execution.worktree)
        .join("partial.txt")
        .exists());
    finish_file(&mut runtime, &sibling);
    assert!(runtime.jobs().unwrap().is_empty());
    deliver_batch(&mut runtime);
    assert!(runtime.jobs().unwrap().is_empty());
    assert!(source.join("sibling.txt").exists() && !source.join("partial.txt").exists());
    runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
    runtime.resume_node("child").unwrap();
    let retry = prepare_only(&mut runtime, "child");
    assert_eq!(retry.execution.worktree, child.execution.worktree);
    assert!(path.join("partial.txt").is_file());
    finish_file(&mut runtime, &retry);
    assert!(runtime.jobs().unwrap().is_empty());
    deliver_batch(&mut runtime);
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "completed");
    assert!(source.join("child.txt").is_file() && source.join("sibling.txt").is_file());
}

#[test]
fn private_placement_keeps_independent_work_moving_during_node_stop() {
    let (_temp, source, mut runtime) = private_run(graph(
        &["slow", "fast", "blocked", "child"],
        &[("slow", "blocked"), ("fast", "child")],
    ));
    let mut roots = runtime.jobs().unwrap();
    for job in &mut roots {
        prepare_private(&mut runtime, job);
    }
    finish_file(&mut runtime, &roots[1]);
    runtime.pause(true).unwrap();
    assert!(
        runtime.jobs().unwrap().is_empty(),
        "global pause must hold every branch"
    );
    runtime.resume_scheduling().unwrap();
    runtime.request_execution_stop(Some("slow")).unwrap();
    let child = prepare_only(&mut runtime, "child");
    assert!(child.inherits_workspace());
    assert_eq!(runtime.state.nodes["slow"].status, "running");
    finish_file(&mut runtime, &child);
    runtime
        .finish(&roots[0].execution, Err("stopped".into()))
        .unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.nodes["blocked"].status, "blocked");
    deliver_batch(&mut runtime);
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "needs_attention");
    assert!(source.join("child.txt").exists() && !source.join("slow.txt").exists());
}

#[test]
fn adaptive_seven_independent_chains_skip_intermediate_delivery() {
    for last_parent_alone in [false, true] {
        let plan = private_graph(
            &[
                "a", "b", "c", "d", "e", "f", "g", "aa", "bb", "cc", "dd", "ee", "ff", "gg",
            ],
            &[
                ("a", "aa"),
                ("b", "bb"),
                ("c", "cc"),
                ("d", "dd"),
                ("e", "ee"),
                ("f", "ff"),
                ("g", "gg"),
            ],
        );
        let (_temp, source, mut runtime) = adaptive(false, plan, true, 0);
        let parents = runtime.jobs().unwrap();
        assert_eq!(parents.len(), 7);
        let mut pending = Vec::new();
        for mut parent in parents {
            prepare_private(&mut runtime, &mut parent);
            finish_file(&mut runtime, &parent);
            let mut jobs = runtime.jobs().unwrap();
            assert!(
                runtime.state.mode.compile_view().publication.is_none(),
                "published after {} with {} children running",
                parent.execution.node,
                pending.len()
            );
            assert_eq!(jobs.len(), 1);
            let mut child = jobs.remove(0);
            assert_eq!(child.execution.node, parent.execution.node.repeat(2));
            assert!(child.inherits_workspace() && child.require_parent_heads);
            assert_eq!(child.execution.worktree, parent.execution.worktree);
            prepare_private(&mut runtime, &mut child);
            let path = Path::new(&child.execution.worktree);
            assert!(path
                .join(format!("{}.txt", parent.execution.node))
                .is_file());
            if parent.execution.node != "a" {
                assert!(!path.join("a.txt").exists());
            }
            if last_parent_alone {
                finish_file(&mut runtime, &child);
                assert!(runtime.jobs().unwrap().is_empty());
            } else {
                pending.push(child);
            }
        }
        for child in pending {
            finish_file(&mut runtime, &child);
        }
        assert!(runtime.jobs().unwrap().is_empty());
        assert!(!source.join("a.txt").exists());
        deliver_batch(&mut runtime);
        assert!(runtime.jobs().unwrap().is_empty());
        assert_eq!(runtime.state.phase, "completed");
        for node in &runtime.state.mode.compile_view().graph.nodes {
            assert!(source.join(format!("{}.txt", node.id)).is_file());
        }
    }
}

#[test]
fn private_placement_inherits_then_forks_and_joins_before_one_delivery() {
    let (_temp, source, mut runtime) = private_run(graph(
        &["root", "next", "a", "b", "join"],
        &[
            ("root", "next"),
            ("next", "a"),
            ("next", "b"),
            ("a", "join"),
            ("b", "join"),
        ],
    ));
    let root = prepare_only(&mut runtime, "root");
    finish_file(&mut runtime, &root);
    runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
    let next = prepare_only(&mut runtime, "next");
    assert!(next.inherits_workspace() && next.require_parent_heads);
    assert_eq!(next.execution.worktree, root.execution.worktree);
    assert!(Path::new(&next.execution.worktree)
        .join("root.txt")
        .is_file());
    finish_file(&mut runtime, &next);

    let mut branches = runtime.jobs().unwrap();
    assert_eq!(branches.len(), 2);
    assert_ne!(
        branches[0].execution.worktree,
        branches[1].execution.worktree
    );
    for job in &mut branches {
        assert_ne!(job.execution.worktree, next.execution.worktree);
        prepare_private(&mut runtime, job);
        let path = Path::new(&job.execution.worktree);
        assert!(path.join("next.txt").is_file());
        assert!(!path.join("a.txt").exists() && !path.join("b.txt").exists());
        finish_file(&mut runtime, job);
    }
    let join = prepare_only(&mut runtime, "join");
    for file in ["root.txt", "next.txt", "a.txt", "b.txt"] {
        assert!(Path::new(&join.execution.worktree).join(file).is_file());
        assert!(!source.join(file).exists());
    }
    finish_file(&mut runtime, &join);
    assert!(runtime.jobs().unwrap().is_empty());
    deliver_batch(&mut runtime);
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "completed");
    for file in ["root.txt", "next.txt", "a.txt", "b.txt", "join.txt"] {
        assert!(source.join(file).is_file());
    }
}

#[test]
fn private_placement_delivers_before_a_feedback_sender_runs() {
    let mut plan = graph(&["a", "review"], &[("a", "review")]);
    plan.edges.push(Edge {
        from: "review".into(),
        to: "a".into(),
        feedback: true,
    });
    plan.nodes[0].isolated_workspace = Some(true);
    plan.nodes[1].isolated_workspace = Some(false);
    let (_temp, source, mut runtime) = adaptive(true, plan, true, 2);
    let a = prepare_only(&mut runtime, "a");
    finish_file(&mut runtime, &a);
    assert!(runtime.jobs().unwrap().is_empty());
    deliver_batch(&mut runtime);
    assert!(source.join("a.txt").is_file());
    let review = runtime.jobs().unwrap().remove(0);
    assert_eq!(review.execution.node, "review");
    fs::write(source.join("review.txt"), "feedback").unwrap();
    finish_shared(&mut runtime, &review, "fix it\n<FEEDBACK>");
    let repair = prepare_only(&mut runtime, "a");
    assert!(repair.task.contains("fix it"));
    assert!(Path::new(&repair.execution.worktree)
        .join("review.txt")
        .is_file());
    finish_private(&mut runtime, &repair, "repair.txt", "fixed");
    assert!(runtime.jobs().unwrap().is_empty());
    deliver_batch(&mut runtime);
    let recheck = runtime.jobs().unwrap().remove(0);
    assert_eq!(recheck.execution.node, "review");
    assert!(source.join("repair.txt").is_file());
    fs::write(source.join("accepted.txt"), "ok").unwrap();
    finish_shared(&mut runtime, &recheck, "<ACCEPT>");
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "completed");
    assert!(source.join("accepted.txt").is_file());
}

#[test]
fn ancestor_followup_does_not_publish_stale_grandchild() {
    let (_temp, source, mut runtime) = adaptive(
        false,
        private_graph(
            &["a", "b", "c", "d", "mid", "end", "parallel"],
            &[
                ("a", "mid"),
                ("mid", "end"),
                ("d", "end"),
                ("b", "parallel"),
            ],
        ),
        true,
        8,
    );
    let mut roots = runtime.jobs().unwrap();
    for job in &mut roots {
        prepare_private(&mut runtime, job);
    }
    finish_file(&mut runtime, &roots[0]);
    let mid = prepare_only(&mut runtime, "mid");
    finish_file(&mut runtime, &mid);
    runtime
        .intervene("a", "change the upstream output")
        .unwrap();
    let followup = prepare_only(&mut runtime, "a");
    finish_file(&mut runtime, &roots[3]);
    finish_file(&mut runtime, &roots[1]);
    // Both immediate parents of end are completed, but a may invalidate mid.
    assert_eq!(runtime.state.nodes["mid"].status, "completed");
    let parallel = prepare_only(&mut runtime, "parallel");
    finish_file(&mut runtime, &parallel);
    assert!(runtime.jobs().unwrap().is_empty());
    finish_file(&mut runtime, &followup);
    let updated = prepare_only(&mut runtime, "mid");
    finish_private(&mut runtime, &updated, "new-mid-output.txt", "done");
    let end = prepare_only(&mut runtime, "end");
    let path = Path::new(&end.execution.worktree);
    assert!(path.join("new-mid-output.txt").is_file());
    fs::copy(path.join("a.txt"), path.join("observed.txt")).unwrap();
    finish_file(&mut runtime, &end);
    finish_file(&mut runtime, &roots[2]);
    assert!(runtime.jobs().unwrap().is_empty());
    deliver_batch(&mut runtime);
    for file in ["observed.txt", "a.txt"] {
        assert_eq!(
            fs::read_to_string(source.join(file)).unwrap(),
            "a attempt 2"
        );
    }
    assert!(runtime.state.mode.compile_view().batch_handoff.is_none());
}

#[test]
fn retried_ancestor_followup_rechecks_private_descendants_after_restart() {
    let (_temp, source, mut runtime) = adaptive(
        false,
        private_graph(&["a", "b", "c", "d", "child"], &[("a", "child")]),
        true,
        8,
    );
    let mut roots = runtime.jobs().unwrap();
    for job in &mut roots {
        prepare_private(&mut runtime, job);
    }
    finish_file(&mut runtime, &roots[0]);
    let child = prepare_only(&mut runtime, "child");
    finish_file(&mut runtime, &child);

    runtime.intervene("a", "change the input").unwrap();
    let followup = prepare_only(&mut runtime, "a");
    runtime
        .finish(&followup.execution, Err("provider failed".into()))
        .unwrap();
    for job in &roots[1..] {
        finish_file(&mut runtime, job);
    }
    assert!(runtime.jobs().unwrap().is_empty());
    assert_delivery(&runtime, &["b", "c", "d"], &[]);
    deliver_batch(&mut runtime);
    assert!(!source.join("a.txt").exists() && !source.join("child.txt").exists());
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "needs_attention");
    let root = runtime.root.clone();
    drop(runtime);
    let mut runtime = Runtime::open(&root).unwrap();
    runtime.recover_on_startup().unwrap();
    runtime.resume_node("a").unwrap();
    let retry = prepare_only(&mut runtime, "a");
    assert_eq!(runtime.state.nodes["child"].status, "completed");
    finish_file(&mut runtime, &retry);

    assert_eq!(runtime.state.nodes["child"].status, "dirty");
    let updated = prepare_only(&mut runtime, "child");
    let path = Path::new(&updated.execution.worktree);
    fs::copy(path.join("a.txt"), path.join("observed.txt")).unwrap();
    finish_file(&mut runtime, &updated);
    assert!(runtime.jobs().unwrap().is_empty());
    assert_delivery(&runtime, &["a", "child"], &[]);
    deliver_batch(&mut runtime);
    assert_eq!(
        fs::read_to_string(source.join("observed.txt")).unwrap(),
        fs::read_to_string(source.join("a.txt")).unwrap()
    );
}

#[test]
fn obsolete_worker_cannot_restore_a_result_or_send_feedback() {
    for success in [true, false] {
        let mut plan = graph(&["a", "review"], &[("a", "review")]);
        plan.edges.push(Edge {
            from: "review".into(),
            to: "a".into(),
            feedback: true,
        });
        let (_temp, source, mut runtime) = private_run(plan);
        let parent = prepare_only(&mut runtime, "a");
        finish_file(&mut runtime, &parent);
        let review = prepare_only(&mut runtime, "review");
        // A graph revision must wait for its writers. A conversation edit
        // can actually supersede a live attempt before its result arrives.
        let prepared = runtime.state.latest_attempt("review").unwrap().before.clone();
        assert!(!prepared.is_empty());
        feedback_workspace::history(&runtime, &review, &review.task);
        runtime.edit_node_message("review", &review.execution.id, &review.task, "redo", None).unwrap();
        assert!(runtime.jobs().unwrap().is_empty(), "the old writer still owns the slot");
        let outcome = if success {
            Ok(("obsolete".into(), "fix it\n<FEEDBACK>".into()))
        } else {
            Err("provider failed".into())
        };
        assert!(runtime
            .finish(&review.execution, outcome)
            .unwrap()
            .is_none());
        assert!(!source.join("a.txt").exists());
        let replay = runtime.store.load(&runtime.state.run_id).unwrap();
        for state in [&runtime.state, &replay] {
            assert!(state.mode.compile_view().feedback.pending.is_empty());
            assert!(state
                .superseded_execution_ids
                .contains(&review.execution.id));
            assert_eq!(state.nodes["review"].status, "dirty");
            // The edit keeps its prepared input, never the late output.
            assert_eq!(state.nodes["review"].head.as_ref(), Some(&prepared));
            assert!(state.nodes["review"].result.is_none());
            assert!(!state
                .undelivered_private_heads(None, None)
                .contains("obsolete"));
        }
        // Once the obsolete worker has drained a real revision can discard
        // the edit anchor too. A duplicate terminal must not restore either.
        let mut revised = runtime.state.mode.compile_view().graph.clone();
        revised.nodes[1].task = "new review".into();
        runtime.revise_graph(revised, PlanningSummary::default()).unwrap();
        assert!(runtime.state.nodes["review"].head.is_none());
        let count = runtime.state.events.len();
        runtime.finish(&review.execution, Ok(("obsolete".into(), "fix it\n<FEEDBACK>".into()))).unwrap();
        assert_eq!(runtime.state.events.len(), count);
        let replay = runtime.store.load(&runtime.state.run_id).unwrap();
        assert!(replay.mode.compile_view().feedback.pending.is_empty());
        assert!(replay.nodes["review"].head.is_none());
    }
}

#[test]
fn unrelated_edit_does_not_bypass_feedback_barrier() {
    let mut plan = private_graph(
        &["a", "b", "c", "d", "child", "review", "later"],
        &[("a", "child"), ("a", "review"), ("d", "later")],
    );
    plan.edges.push(Edge {
        from: "review".into(),
        to: "a".into(),
        feedback: true,
    });
    let (_temp, source, mut runtime) = adaptive(false, plan, true, 8);
    let mut roots = runtime.jobs().unwrap();
    prepare_private(&mut runtime, &mut roots[0]);
    finish_file(&mut runtime, &roots[0]);
    // The review edge alone is not a barrier. A rejection while another
    // consumer is writing is: no repair until that writer has drained.
    let mut jobs = runtime.jobs().unwrap();
    assert_eq!(jobs.len(), 2);
    let mut child = jobs.remove(0);
    assert_eq!(child.execution.node, "child");
    prepare_private(&mut runtime, &mut child);
    let review = &mut jobs[0];
    assert_eq!(review.execution.node, "review");
    prepare_private(&mut runtime, review);
    finish_private(&mut runtime, review, "verdict.txt", "fix a\n<FEEDBACK>");
    assert!(runtime.jobs().unwrap().is_empty());
    let mut edited = runtime.state.mode.compile_view().graph.clone();
    edited.nodes.last_mut().unwrap().task = "unrelated change".into();
    runtime.revise_graph(edited, PlanningSummary::default()).unwrap();
    let checkpoint = crate::snapshot_view::checkpoint_projection(&runtime.state);
    let restored: Snapshot = serde_json::from_value(checkpoint).unwrap();
    runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
    for state in [&restored, &runtime.state] {
        assert_eq!(state.mode.compile_view().graph, runtime.state.mode.compile_view().graph);
        assert_eq!(state.mode.compile_view().feedback.pending.len(), 1);
        assert_eq!(state.mode.compile_view().feedback.pending[0].execution_id, review.execution.id);
        assert_eq!(state.nodes["child"].status, "running");
        assert_eq!(state.nodes["a"].status, "completed");
    }
    assert!(runtime.jobs().unwrap().is_empty());
    finish_private(&mut runtime, &child, "stale-child.txt", "late");
    let repair = prepare_only(&mut runtime, "a");
    assert!(repair.task.contains("fix a"));
    let path = Path::new(&repair.execution.worktree);
    assert!(path.join("verdict.txt").is_file() && !path.join("stale-child.txt").exists());
    assert_eq!(runtime.state.nodes["child"].status, "dirty");
    assert!(!source.join("stale-child.txt").exists() && runtime.state.mode.compile_view().publication.is_none());
}

#[test]
fn reworked_pipeline_join_does_not_leak_into_sibling_branch() {
    let (_temp, _source, mut runtime) = adaptive(
        false,
        private_graph(
            &["a", "b", "c", "d", "join", "sibling"],
            &[
                ("a", "join"),
                ("b", "join"),
                ("a", "sibling"),
                ("c", "sibling"),
            ],
        ),
        true,
        8,
    );
    let mut roots = runtime.jobs().unwrap();
    for job in &mut roots {
        prepare_private(&mut runtime, job);
    }
    finish_file(&mut runtime, &roots[0]);
    finish_file(&mut runtime, &roots[1]);
    let a_head = runtime.state.nodes["a"].head.clone();
    let join = prepare_only(&mut runtime, "join");
    finish_file(&mut runtime, &join);
    let mut edited = runtime.state.mode.compile_view().graph.clone();
    edited
        .nodes
        .iter_mut()
        .find(|n| n.id == "join")
        .unwrap()
        .task = "rework".into();
    runtime
        .revise_graph(edited, PlanningSummary::default())
        .unwrap();
    runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
    let rework = prepare_only(&mut runtime, "join");
    assert_eq!(rework.execution.workspace_lineage, ["join"]);
    finish_file(&mut runtime, &rework);
    assert_eq!(a_head, runtime.state.nodes["a"].head);
    finish_file(&mut runtime, &roots[2]);
    let sibling = prepare_only(&mut runtime, "sibling");
    let path = Path::new(&sibling.execution.worktree);
    assert!(path.join("a.txt").is_file() && path.join("c.txt").is_file());
    assert!(!path.join("join.txt").exists() && !path.join("b.txt").exists());
}
