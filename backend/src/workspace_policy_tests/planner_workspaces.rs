use super::*;

#[path = "dag_transition_review.rs"]
mod dag_transition_review;

#[path = "dag_review_regressions.rs"]
mod dag_review_regressions;

#[path = "dag_admission.rs"]
mod dag_admission;

#[path = "dag_feedback.rs"]
mod dag_feedback;

#[path = "dag_turns.rs"]
mod dag_turns;

#[test]
fn dag_shared_results_are_protected_before_first_private_delivery() {
    let plan = planned(&["shared", "private"], &["private"], &[]);
    let (_temp, _source, mut rt) = adaptive(false, plan.clone(), true, 2);
    let jobs = rt.jobs().unwrap();
    // Preview must reject deletion before waiting for this writer to drain.
    // A private sibling is still removable and neither result is delivered.
    assert_eq!(rt.planner_unremovable_nodes(), ["shared"]);
    assert!(rt.published_node_ids().is_empty());
    finish_shared(&mut rt, &jobs[0], "");
    assert_eq!(rt.published_node_ids(), ["shared"]);
    assert_eq!(rt.planner_unremovable_nodes(), ["shared"]);
    let mut revised = plan;
    revised.nodes[0].task = "new task".into();
    rt.revise_graph(revised.clone(), PlanningSummary::default())
        .unwrap();
    assert_eq!(rt.state.nodes["shared"].status, "dirty");
    revised.nodes.remove(0);
    assert!(rt
        .revise_graph(revised, PlanningSummary::default())
        .unwrap_err()
        .contains("published"));
}

#[test]
fn dag_shared_message_ignores_an_unrelated_private_snapshot() {
    let plan = planned(&["shared", "private"], &["private"], &[]);
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let jobs = rt.jobs().unwrap();
    finish_shared(&mut rt, &jobs[0], "");
    rt.finish(&jobs[1].execution, Err("preparation failed".into()))
        .unwrap();
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "needs_attention");
    assert!(!rt.latest_source_head().is_empty());
    workspace::remove_shadow_repo(&source).unwrap();
    rt.intervene("shared", "continue the task").unwrap();
    let next = rt.jobs().unwrap().remove(0);
    assert_eq!(next.execution.node, "shared");
    assert!(next.in_source());
    assert!(!rt.state.is_standalone(&next.execution));
}

#[test]
fn dag_draft_edit_cannot_silently_reenable_legacy_batch_isolation() {
    let plan = planned(&["a", "b", "c", "d"], &["a"], &[]);
    let (_temp, _source, mut rt) = setup(false, plan);
    let mut config = rt.state.mode.compile_view().config.clone().unwrap();
    config.max_parallel = 4;
    let unannotated = graph(&["a", "b", "c", "d"], &[]);
    rt.edit_draft_graph(unannotated, config).unwrap();
    rt.approve().unwrap();
    assert!(rt.state.is_compile());
    let jobs = rt.jobs().unwrap();
    assert_eq!(jobs.len(), 4);
    assert!(jobs.iter().all(|job| job.in_source()));
}

#[test]
fn dag_disjoint_prepared_retry_is_not_blocked_by_a_pending_publication() {
    let plan = planned(
        &["slow_shared", "retry", "a", "consumer"],
        &["retry", "a"],
        &[("a", "consumer")],
    );
    let (_temp, _source, mut rt) = adaptive(false, plan, true, 3);
    let mut jobs = rt.jobs().unwrap();
    let mut a = jobs.remove(jobs.iter().position(|j| j.execution.node == "a").unwrap());
    let mut retry = jobs.remove(
        jobs.iter()
            .position(|j| j.execution.node == "retry")
            .unwrap(),
    );
    prepare_private(&mut rt, &mut a);
    prepare_private(&mut rt, &mut retry);
    rt.finish(&retry.execution, Err("transient".into()))
        .unwrap();
    finish_private(&mut rt, &a, "a.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.nodes["slow_shared"].status, "running");
    assert!(rt.state.mode.compile_view().publication.is_none());
    rt.resume_node("retry").unwrap();
    let mut next = rt.jobs().unwrap();
    assert_eq!(next.len(), 1);
    let mut resumed = next.pop().unwrap();
    assert_eq!(resumed.execution.worktree, retry.execution.worktree);
    prepare_private(&mut rt, &mut resumed);
    finish_shared(&mut rt, &jobs[0], "");
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "publishing");
    assert_eq!(rt.state.nodes["retry"].status, "running");
    deliver_batch(&mut rt);
    assert_eq!(rt.jobs().unwrap()[0].execution.node, "consumer");
}

#[test]
fn dag_only_current_feedback_request_can_demand_private_results() {
    let mut plan = planned(
        &["owner", "r1", "r2"],
        &["r1", "r2"],
        &[("owner", "r1"), ("owner", "r2")],
    );
    for from in ["r1", "r2"] {
        plan.edges.push(Edge {
            from: from.into(),
            to: "owner".into(),
            feedback: true,
        });
    }
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let owner = rt.jobs().unwrap().remove(0);
    finish_shared(&mut rt, &owner, "done");
    let mut reviews = rt.jobs().unwrap();
    assert_eq!(reviews.len(), 2);
    for job in &mut reviews {
        prepare_private(&mut rt, job);
    }
    finish_private(&mut rt, &reviews[0], "accepted-stale.txt", "<ACCEPT>");
    assert!(rt.jobs().unwrap().is_empty());
    assert!(rt.state.mode.compile_view().feedback.pending.is_empty());
    finish_private(&mut rt, &reviews[1], "repair.txt", "fix this\n<FEEDBACK>");
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.nodes["r1"].status, "dirty");
    let pins = &rt.state.nodes["owner"].feedback_inputs;
    assert_eq!(pins.len(), 1);
    assert!(pins.contains_key(&reviews[1].execution.id));
    assert_eq!(rt.state.mode.compile_view().publication.as_ref().unwrap().heads.len(), 1);
    deliver_batch(&mut rt);
    assert!(source.join("repair.txt").exists());
    assert!(!source.join("accepted-stale.txt").exists());
}

#[test]
fn dag_private_repair_composes_only_applied_senders_while_source_is_busy() {
    let mut plan = planned(
        &["owner", "shared", "one", "two", "exhausted"],
        &["owner", "one", "two", "exhausted"],
        &[("owner", "one"), ("owner", "two"), ("owner", "exhausted")],
    );
    for from in ["one", "two", "exhausted"] {
        plan.edges.push(Edge {
            from: from.into(),
            to: "owner".into(),
            feedback: true,
        });
    }
    let (_temp, source, mut rt) = adaptive(false, plan, true, 4);
    let mut jobs = rt.jobs().unwrap();
    let mut owner = jobs.remove(jobs.iter().position(|j| !j.in_source()).unwrap());
    prepare_private(&mut rt, &mut owner);
    finish_private(&mut rt, &owner, "owner.txt", "");
    fs::write(source.join("in-progress.txt"), "unrelated").unwrap();
    rt.emit(EventKind::Feedback {
        from: "exhausted".into(),
        to: "owner".into(),
        accepted: false,
    })
    .unwrap();
    let mut reviews = rt.jobs().unwrap();
    assert_eq!(reviews.len(), 3);
    for review in &mut reviews {
        prepare_private(&mut rt, review);
        let name = &review.execution.node;
        finish_private(
            &mut rt,
            review,
            &format!("{name}.txt"),
            &format!("{name}\n<FEEDBACK>"),
        );
    }
    let mut repair = rt.jobs().unwrap().remove(0);
    assert_eq!(repair.execution.node, "owner");
    assert_eq!(repair.parent_heads.len(), 2);
    assert_eq!(repair.task.matches("Feedback:").count(), 2);
    assert!(!repair.task.contains("exhausted"));
    assert_eq!(repair.expected_source_head, owner.expected_source_head);
    prepare_private(&mut rt, &mut repair);
    let path = Path::new(&repair.execution.worktree);
    assert!(path.join("one.txt").exists() && path.join("two.txt").exists());
    assert!(!path.join("exhausted.txt").exists() && !path.join("in-progress.txt").exists());
    assert!(!source.join("owner.txt").exists());
    finish_private(&mut rt, &repair, "fixed.txt", "");
    assert_eq!(
        rt.jobs().unwrap().len(),
        3,
        "private rechecks need no source barrier"
    );
    assert_eq!(rt.state.nodes["shared"].status, "running");
}

#[test]
fn dag_shared_feedback_refreshes_private_repair_input() {
    let mut plan = planned(&["owner", "review"], &["owner"], &[("owner", "review")]);
    plan.edges.push(Edge {
        from: "review".into(),
        to: "owner".into(),
        feedback: true,
    });
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let mut owner = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut owner);
    finish_private(&mut rt, &owner, "owner.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    let review = rt.jobs().unwrap().remove(0);
    fs::write(source.join("report.txt"), "review notes").unwrap();
    finish_shared(&mut rt, &review, "fix it\n<FEEDBACK>");
    let mut repair = rt.jobs().unwrap().remove(0);
    assert!(repair.parent_heads.is_empty());
    prepare_private(&mut rt, &mut repair);
    assert!(Path::new(&repair.execution.worktree)
        .join("report.txt")
        .exists());
}

#[test]
fn dag_private_feedback_must_not_publish_a_rejected_branch() {
    let mut plan = planned(&["a", "r"], &["a", "r"], &[("a", "r")]);
    plan.edges.push(Edge {
        from: "r".into(),
        to: "a".into(),
        feedback: true,
    });
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let mut a = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut a);
    finish_private(&mut rt, &a, "unverified.txt", "");
    let mut r = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut r);
    finish_private(&mut rt, &r, "findings.txt", "fix this\n<FEEDBACK>");
    rt.drain_feedback().unwrap();
    let root = rt.root.clone();
    drop(rt);
    let mut rt = Runtime::open(&root).unwrap();
    rt.recover_on_startup().unwrap();
    rt.pause(false).unwrap();
    let mut repair = rt.jobs().unwrap().remove(0);
    assert!(repair.require_parent_heads);
    assert_ne!(repair.execution.worktree, r.execution.worktree);
    assert!(repair.task.contains("fix this"));
    prepare_private(&mut rt, &mut repair);
    let path = Path::new(&repair.execution.worktree);
    assert!(path.join("findings.txt").exists());
    fs::write(path.join("partial.txt"), "keep").unwrap();
    rt.finish(&repair.execution, Err("provider failed".into()))
        .unwrap();
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "needs_attention");
    assert!(!source.join("unverified.txt").exists() && !source.join("findings.txt").exists());

    rt.resume_node("a").unwrap();
    let mut retry = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut retry);
    assert_eq!(retry.execution.worktree, repair.execution.worktree);
    assert!(path.join("partial.txt").exists());
    finish_private(&mut rt, &retry, "unverified.txt", "fixed");
    assert!(rt.state.nodes["a"].feedback_inputs.is_empty());
    let mut recheck = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut recheck);
    assert!(Path::new(&recheck.execution.worktree)
        .join("partial.txt")
        .exists());
    assert!(!source.join("unverified.txt").exists());
    finish_private(&mut rt, &recheck, "approved.txt", "<ACCEPT>");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(source.join("approved.txt").exists());
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "completed");
}

#[test]
fn dag_shared_followup_recomputes_private_descendants_before_delivery() {
    let plan = planned(&["a", "b", "slow"], &["b", "slow"], &[("a", "b")]);
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let mut jobs = rt.jobs().unwrap();
    let a = jobs.remove(jobs.iter().position(|j| j.execution.node == "a").unwrap());
    let mut slow = jobs.pop().unwrap();
    prepare_private(&mut rt, &mut slow);
    fs::write(source.join("input.txt"), "old").unwrap();
    finish_shared(&mut rt, &a, "");
    let mut b = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut b);
    assert_eq!(
        fs::read_to_string(Path::new(&b.execution.worktree).join("input.txt")).unwrap(),
        "old"
    );
    fs::copy(
        Path::new(&b.execution.worktree).join("input.txt"),
        Path::new(&b.execution.worktree).join("observed.txt"),
    )
    .unwrap();
    finish_private(&mut rt, &b, "based_on_old.txt", "");
    rt.intervene("a", "change the input").unwrap();
    let again = rt.jobs().unwrap().remove(0);
    fs::write(source.join("input.txt"), "new").unwrap();
    finish_shared(&mut rt, &again, "");
    assert_eq!(rt.state.nodes["b"].status, "dirty");
    let mut rerun = rt.jobs().unwrap().remove(0);
    assert_eq!(rerun.execution.node, "b");
    prepare_private(&mut rt, &mut rerun);
    let path = Path::new(&rerun.execution.worktree);
    assert_eq!(fs::read_to_string(path.join("input.txt")).unwrap(), "new");
    assert!(!path.join("based_on_old.txt").exists());
    fs::copy(path.join("input.txt"), path.join("observed.txt")).unwrap();
    finish_private(&mut rt, &rerun, "based_on_new.txt", "");
    finish_private(&mut rt, &slow, "slow.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(
        fs::read_to_string(source.join("observed.txt")).unwrap(),
        "new"
    );
    assert!(!source.join("based_on_old.txt").exists());

    // A standalone turn after full delivery does not reopen the graph.
    rt.intervene("a", "follow up").unwrap();
    let followup = rt.jobs().unwrap().remove(0);
    finish_shared(&mut rt, &followup, "");
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "completed");
}

#[test]
fn dag_failed_followup_does_not_deliver_a_provisional_descendant() {
    let plan = planned(
        &["owner", "other", "child"],
        &["owner", "other", "child"],
        &[("owner", "child")],
    );
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let mut jobs = rt.jobs().unwrap();
    for job in &mut jobs {
        prepare_private(&mut rt, job);
    }
    let owner = jobs.remove(
        jobs.iter()
            .position(|j| j.execution.node == "owner")
            .unwrap(),
    );
    finish_private(&mut rt, &owner, "owner.txt", "");
    let mut child = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut child);
    finish_private(&mut rt, &child, "child.txt", "");
    rt.intervene("owner", "update the input").unwrap();
    let mut update = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut update);
    rt.finish(&update.execution, Err("failed".into())).unwrap();
    assert_eq!(rt.state.nodes["child"].status, "completed");
    finish_private(&mut rt, &jobs[0], "other.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(source.join("other.txt").exists());
    assert!(!source.join("child.txt").exists() && !source.join("owner.txt").exists());
}

#[test]
fn dag_one_slot_prioritizes_a_ready_critical_path_over_unstarted_root_peers() {
    let plan = planned(
        &["a", "peer", "consumer", "next"],
        &["a", "peer"],
        &[("a", "consumer"), ("consumer", "next")],
    );
    let (_temp, _source, mut rt) = adaptive(false, plan, true, 1);
    let mut a = rt.jobs().unwrap().remove(0);
    assert_eq!(a.execution.node, "a");
    prepare_private(&mut rt, &mut a);
    finish_private(&mut rt, &a, "a.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    let consumer = rt.jobs().unwrap().remove(0);
    assert_eq!(consumer.execution.node, "consumer");
    assert_eq!(rt.state.nodes["peer"].status, "waiting");
}

#[test]
fn dag_interrupted_publication_retries_only_the_original_inputs() {
    let plan = planned(&["a", "b", "consumer"], &["a", "b"], &[("a", "consumer")]);
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let mut jobs = rt.jobs().unwrap();
    for job in &mut jobs {
        prepare_private(&mut rt, job);
    }
    finish_private(&mut rt, &jobs[0], "a.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    let pinned = rt.state.mode.compile_view().publication.as_ref().unwrap().heads.clone();
    finish_private(&mut rt, &jobs[1], "b.txt", "");
    let root = rt.root.clone();
    drop(rt);
    let mut rt = Runtime::open(&root).unwrap();
    rt.recover_on_startup().unwrap();
    assert_eq!(rt.state.phase, "publication_failed");
    rt.retry_publication().unwrap();
    assert_eq!(rt.state.mode.compile_view().publication.as_ref().unwrap().heads, pinned);
    let consumers = &rt.state.mode.compile_view().batch_handoff.as_ref().unwrap().consumers;
    assert_eq!(consumers, &["consumer"]);
    deliver_batch(&mut rt);
    assert!(source.join("a.txt").exists() && !source.join("b.txt").exists());
    let consumer = rt.jobs().unwrap().remove(0);
    assert_eq!(consumer.execution.node, "consumer");
    finish_shared(&mut rt, &consumer, "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(source.join("b.txt").exists());
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "completed");
}

#[test]
fn dag_refills_private_slots_during_publication_without_changing_the_receipt() {
    let plan = planned(
        &["a", "b", "shared", "child"],
        &["a", "b", "child"],
        &[("a", "shared"), ("b", "child")],
    );
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let mut jobs = rt.jobs().unwrap();
    for job in &mut jobs {
        prepare_private(&mut rt, job);
    }
    finish_private(&mut rt, &jobs[0], "a.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    let pinned = rt.state.mode.compile_view().publication.as_ref().unwrap().heads.clone();
    finish_private(&mut rt, &jobs[1], "b.txt", "");
    let mut child = rt.jobs().unwrap().remove(0);
    assert_eq!(child.execution.node, "child");
    prepare_private(&mut rt, &mut child);
    assert!(Path::new(&child.execution.worktree).join("b.txt").exists());
    finish_private(&mut rt, &child, "child.txt", "");
    assert_eq!(rt.state.phase, "publishing");
    assert_eq!(rt.state.mode.compile_view().publication.as_ref().unwrap().heads, pinned);
    deliver_batch(&mut rt);
    assert!(source.join("a.txt").exists() && !source.join("b.txt").exists());
    assert!(!source.join("child.txt").exists());
    let reader = rt.jobs().unwrap().remove(0);
    assert_eq!(reader.execution.node, "shared");
    finish_shared(&mut rt, &reader, "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(source.join("child.txt").exists());
}

#[test]
fn dag_mixed_join_combines_live_source_with_private_inputs_without_publishing_them() {
    let plan = planned(
        &["a", "b", "join"],
        &["a", "join"],
        &[("a", "join"), ("b", "join")],
    );
    let (_temp, source, mut rt) = adaptive(false, plan, true, 3);
    let mut jobs = rt.jobs().unwrap();
    let mut a = jobs.remove(jobs.iter().position(|j| !j.in_source()).unwrap());
    prepare_private(&mut rt, &mut a);
    finish_private(&mut rt, &a, "a.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    fs::write(source.join("b.txt"), "shared").unwrap();
    finish_shared(&mut rt, &jobs[0], "");
    let mut join = rt.jobs().unwrap().remove(0);
    assert!(join.require_parent_heads && !join.in_source());
    prepare_private(&mut rt, &mut join);
    for file in ["a.txt", "b.txt"] {
        assert!(Path::new(&join.execution.worktree).join(file).exists());
    }
    assert!(!source.join("a.txt").exists());
    finish_private(&mut rt, &join, "joined.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(source.join("joined.txt").exists());
}

#[test]
fn dag_feedback_repair_receives_sender_changes_without_waiting_for_an_independent_node() {
    let mut plan = planned(
        &["owner", "review", "slow"],
        &["review", "slow"],
        &[("owner", "review")],
    );
    plan.edges.push(Edge {
        from: "review".into(),
        to: "owner".into(),
        feedback: true,
    });
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let mut jobs = rt.jobs().unwrap();
    let mut slow = jobs.remove(jobs.iter().position(|j| !j.in_source()).unwrap());
    prepare_private(&mut rt, &mut slow);
    finish_shared(&mut rt, &jobs[0], "done");
    let mut review = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut review);
    finish_private(&mut rt, &review, "review.txt", "fix this\n<FEEDBACK>");
    assert!(rt.jobs().unwrap().is_empty());
    let consumers = &rt.state.mode.compile_view().batch_handoff.as_ref().unwrap().consumers;
    assert_eq!(consumers, &["owner"]);
    deliver_batch(&mut rt);
    assert!(source.join("review.txt").exists());
    let owner = rt.jobs().unwrap().remove(0);
    assert!(owner.in_source() && owner.task.contains("fix this"));
    assert_eq!(rt.state.nodes["slow"].status, "running");
    fs::write(source.join("repair.txt"), "fixed").unwrap();
    finish_shared(&mut rt, &owner, "done");
    let mut recheck = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut recheck);
    assert!(Path::new(&recheck.execution.worktree)
        .join("repair.txt")
        .exists());
    finish_private(&mut rt, &recheck, "accepted.txt", "<ACCEPT>");
    finish_private(&mut rt, &slow, "slow.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "completed");
}

#[test]
fn dag_private_followup_uses_current_source_after_snapshot_reclamation() {
    let (_temp, source, mut rt) = adaptive(false, planned(&["task"], &["task"], &[]), true, 2);
    let mut task = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut task);
    finish_private(&mut rt, &task, "task.txt", "first");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(rt.jobs().unwrap().is_empty());
    rt.cleanup_worktrees().unwrap();
    rt.reclaim_shadow(&source).unwrap();
    fs::write(source.join("outside.txt"), "external").unwrap();
    rt.intervene("task", "more work").unwrap();
    let mut next = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut next);
    assert!(Path::new(&next.execution.worktree)
        .join("outside.txt")
        .exists());
}

#[test]
fn dag_delivers_only_the_requested_private_path_before_unrelated_writers_drain() {
    let plan = planned(
        &["a", "b", "slow", "other", "c"],
        &["a", "b", "slow", "other"],
        &[("a", "b"), ("b", "c")],
    );
    let (_temp, source, mut rt) = adaptive(false, plan, true, 3);
    let mut jobs = rt.jobs().unwrap();
    for job in &mut jobs {
        prepare_private(&mut rt, job);
    }
    let a = jobs.remove(jobs.iter().position(|j| j.execution.node == "a").unwrap());
    let slow = jobs.remove(
        jobs.iter()
            .position(|j| j.execution.node == "slow")
            .unwrap(),
    );
    finish_private(&mut rt, &jobs[0], "other.txt", "");
    finish_private(&mut rt, &a, "a.txt", "");
    let mut b = rt.jobs().unwrap().remove(0);
    assert_eq!(b.execution.node, "b");
    assert!(b.inherits_workspace());
    prepare_private(&mut rt, &mut b);
    finish_private(&mut rt, &b, "b.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "publishing");
    assert_eq!(rt.state.mode.compile_view().publication.as_ref().unwrap().heads.len(), 2);
    assert_eq!(rt.state.nodes["slow"].status, "running");
    deliver_batch(&mut rt);
    assert!(source.join("a.txt").exists() && source.join("b.txt").exists());
    assert!(!source.join("other.txt").exists());
    let c = rt.jobs().unwrap().remove(0);
    assert!(c.in_source() && c.execution.node == "c");
    finish_shared(&mut rt, &c, "");
    finish_private(&mut rt, &slow, "slow.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(source.join("slow.txt").exists() && source.join("other.txt").exists());
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "completed");
}

#[test]
fn dag_failed_sibling_does_not_hold_a_private_terminal_or_its_shared_consumer() {
    let plan = planned(
        &["a", "b", "c", "d", "e"],
        &["a", "b", "e"],
        &[("a", "c"), ("b", "d"), ("c", "e")],
    );
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let mut jobs = rt.jobs().unwrap();
    for job in &mut jobs {
        prepare_private(&mut rt, job);
    }
    let b = jobs.remove(jobs.iter().position(|j| j.execution.node == "b").unwrap());
    fs::write(Path::new(&b.execution.worktree).join("partial"), "only b").unwrap();
    rt.finish(&b.execution, Err("failed".into())).unwrap();
    finish_private(&mut rt, &jobs[0], "a.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    let c = rt.jobs().unwrap().remove(0);
    assert_eq!(c.execution.node, "c");
    fs::write(source.join("c.txt"), "from shared").unwrap();
    finish_shared(&mut rt, &c, "");
    let mut e = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut e);
    assert!(Path::new(&e.execution.worktree).join("c.txt").exists());
    finish_private(&mut rt, &e, "e.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(source.join("e.txt").exists() && !source.join("partial").exists());
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "needs_attention");
    assert_eq!(rt.state.nodes["d"].status, "blocked");
    let root = rt.root.clone();
    drop(rt);
    let mut rt = Runtime::open(&root).unwrap();
    rt.recover_on_startup().unwrap();
    rt.resume_node("b").unwrap();
    let mut retry = rt.jobs().unwrap().remove(0);
    assert_eq!(retry.execution.worktree, b.execution.worktree);
    prepare_private(&mut rt, &mut retry);
    assert!(Path::new(&retry.execution.worktree)
        .join("partial")
        .exists());
    finish_private(&mut rt, &retry, "b.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    let d = rt.jobs().unwrap().remove(0);
    assert!(d.in_source() && d.execution.node == "d");
    finish_shared(&mut rt, &d, "");
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "completed");
}

#[test]
fn dag_shared_parent_refreshes_while_unrelated_private_worker_is_live() {
    let plan = planned(
        &["shared", "slow", "child"],
        &["slow", "child"],
        &[("shared", "child")],
    );
    let (_temp, source, mut rt) = adaptive(true, plan, true, 2);
    let mut jobs = rt.jobs().unwrap();
    let mut slow = jobs.remove(jobs.iter().position(|j| !j.in_source()).unwrap());
    prepare_private(&mut rt, &mut slow);
    fs::write(source.join("shared.txt"), "new").unwrap();
    finish_shared(&mut rt, &jobs[0], "");
    let mut child = rt.jobs().unwrap().remove(0);
    assert_eq!(child.execution.node, "child");
    assert_ne!(child.expected_source_head, slow.expected_source_head);
    prepare_private(&mut rt, &mut child);
    assert!(Path::new(&child.execution.worktree)
        .join("shared.txt")
        .exists());
    assert!(!Path::new(&slow.execution.worktree)
        .join("shared.txt")
        .exists());
    finish_private(&mut rt, &child, "child.txt", "");
    finish_private(&mut rt, &slow, "slow.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(source.join("shared.txt").exists() && source.join("child.txt").exists());
}

#[test]
fn planner_workspaces_override_width() {
    for (names, private, enabled, isolated) in [
        (&["one"][..], &["one"][..], true, true),
        (&["a", "b", "c", "d"][..], &[][..], true, false),
        (&["one"][..], &["one"][..], false, false),
        (&["one"][..], &[][..], true, false),
    ] {
        let (_temp, source, mut rt) = adaptive(false, planned(names, private, &[]), enabled, 4);
        let jobs = rt.jobs().unwrap();
        assert_eq!(jobs.len(), names.len());
        for job in jobs {
            assert_eq!(job.in_source(), !isolated);
            assert_eq!(Path::new(&job.execution.worktree) == source, !isolated);
        }
        assert!(rt.state.is_compile());
    }
}

#[test]
fn planner_workspaces_mixed_snapshot_and_delivery_respect_both_dependency_directions() {
    for git in [false, true] {
        let plan = planned(
            &["api", "ui", "experiment", "check", "consumer"],
            &["experiment", "check"],
            &[("api", "check"), ("experiment", "consumer")],
        );
        let (_temp, source, mut rt) = adaptive(git, plan, true, 4);
        // Use the same two-pass preflight as the background driver.
        let mut slot = BatchPreflight::default();
        let mut jobs = Vec::new();
        rt.collect_dispatch(DispatchMode::Normal, &[], &mut jobs, None, Some(&mut slot))
            .unwrap();
        assert!(jobs.is_empty() && slot.run_pending());
        rt.collect_dispatch(DispatchMode::Normal, &[], &mut jobs, None, Some(&mut slot))
            .unwrap();
        assert!(!slot.run_pending());
        assert_eq!(jobs.len(), 3);
        assert!(rt.state.is_compile());
        let mut experiment = jobs.remove(jobs.iter().position(|j| !j.in_source()).unwrap());
        assert_eq!(experiment.execution.node, "experiment");
        assert!(!experiment.expected_source_head.is_empty());
        for job in &jobs {
            assert!(job.in_source() && job.config.environment.is_none());
            assert_eq!(Path::new(&job.execution.worktree), source);
        }
        // Even if both source workers write before the first private checkout,
        // that checkout must see the sealed input, not an intermediate edit.
        fs::write(source.join("api.txt"), "new api").unwrap();
        fs::write(source.join("ui.txt"), "new ui").unwrap();
        prepare_private(&mut rt, &mut experiment);
        assert!(!Path::new(&experiment.execution.worktree)
            .join("api.txt")
            .exists());
        let api = jobs.remove(jobs.iter().position(|j| j.execution.node == "api").unwrap());
        finish_shared(&mut rt, &api, "");
        assert!(
            rt.jobs().unwrap().is_empty(),
            "check needs a fresh snapshot"
        );
        finish_private(&mut rt, &experiment, "experiment.txt", "");
        assert!(rt.jobs().unwrap().is_empty());
        assert_eq!(
            rt.state.phase, "running",
            "publication must wait for live source writers"
        );
        finish_shared(&mut rt, &jobs[0], "");
        assert!(rt.jobs().unwrap().is_empty());
        assert_eq!(rt.state.mode.compile_view().publication.as_ref().unwrap().heads.len(), 1);
        deliver_batch(&mut rt);
        for file in ["api.txt", "ui.txt", "experiment.txt"] {
            assert!(source.join(file).exists(), "{file}");
        }
        let mut next = rt.jobs().unwrap();
        assert_eq!(next.len(), 2);
        let mut check = next.remove(
            next.iter()
                .position(|j| j.execution.node == "check")
                .unwrap(),
        );
        assert!(next[0].in_source() && next[0].execution.node == "consumer");
        prepare_private(&mut rt, &mut check);
        assert_eq!(
            fs::read_to_string(Path::new(&check.execution.worktree).join("api.txt")).unwrap(),
            "new api"
        );
        finish_shared(&mut rt, &next[0], "");
        finish_private(&mut rt, &check, "checked.txt", "");
        assert!(rt.jobs().unwrap().is_empty());
        deliver_batch(&mut rt);
        assert!(rt.jobs().unwrap().is_empty());
        assert_eq!(rt.state.phase, "completed");
    }
}

#[test]
fn planner_workspaces_revision_releases_old_placement_but_not_live_work() {
    let plan = planned(
        &["experiment", "edit", "verify"],
        &["experiment", "edit"],
        &[("edit", "verify")],
    );
    let (_temp, source, mut rt) = adaptive(false, plan.clone(), true, 1);
    let mut first = rt.jobs().unwrap().remove(0);
    assert_eq!(first.execution.node, "edit");
    prepare_private(&mut rt, &mut first);
    let mut revised = plan.clone();
    revised.nodes[1].isolated_workspace = Some(false);
    assert!(rt
        .revise_graph(revised.clone(), PlanningSummary::default())
        .is_err());
    finish_private(&mut rt, &first, "discarded.txt", "");
    rt.revise_graph(revised, PlanningSummary::default())
        .unwrap();
    assert!(rt.state.is_compile());
    let edit = rt.jobs().unwrap().remove(0);
    assert!(edit.in_source() && edit.execution.node == "edit");
    finish_shared(&mut rt, &edit, "");
    let mut experiment = rt.jobs().unwrap().remove(0);
    assert_eq!(experiment.execution.node, "experiment");
    prepare_private(&mut rt, &mut experiment);
    finish_private(&mut rt, &experiment, "result.txt", "");
    let verify = rt.jobs().unwrap().remove(0);
    assert_eq!(verify.execution.node, "verify");
    finish_shared(&mut rt, &verify, "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(!source.join("discarded.txt").exists());
}

#[test]
fn planner_workspaces_recovery_keeps_private_edits_and_detects_source_conflicts() {
    let plan = planned(&["shared", "private"], &["private"], &[]);
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let mut jobs = rt.jobs().unwrap();
    let mut private = jobs.remove(jobs.iter().position(|j| !j.in_source()).unwrap());
    prepare_private(&mut rt, &mut private);
    let path = Path::new(&private.execution.worktree);
    fs::write(path.join("partial.txt"), "retain").unwrap();
    rt.finish(&private.execution, Err("failed".into())).unwrap();
    fs::write(source.join("tracked.txt"), "shared change").unwrap();
    finish_shared(&mut rt, &jobs[0], "");
    assert!(rt.jobs().unwrap().is_empty());
    assert!(rt.state.mode.compile_view().publication.is_none());
    let root = rt.root.clone();
    drop(rt);
    let mut rt = Runtime::open(&root).unwrap();
    rt.recover_on_startup().unwrap();
    rt.resume_node("private").unwrap();
    let mut retry = rt.jobs().unwrap().remove(0);
    assert!(!retry.in_source());
    assert_eq!(retry.execution.worktree, private.execution.worktree);
    prepare_private(&mut rt, &mut retry);
    assert_eq!(
        fs::read_to_string(path.join("partial.txt")).unwrap(),
        "retain"
    );
    finish_private(&mut rt, &retry, "tracked.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    let publication = rt.state.mode.compile_view().publication.as_ref().unwrap();
    let err = crate::graph_merge::merge_graph_scoped(&source, &publication.heads, &[], |_| {
        Err("conflict requires repair".into())
    })
    .unwrap_err();
    assert!(err.contains("conflict requires repair"), "{err}");
    assert_eq!(
        fs::read_to_string(source.join("tracked.txt")).unwrap(),
        "shared change"
    );
    assert!(!source.join("partial.txt").exists());
}

#[test]
fn planner_workspaces_shared_refill_does_not_borrow_a_private_parent() {
    let plan = planned(
        &["shared", "private", "next", "verify"],
        &["private"],
        &[("shared", "next"), ("private", "verify")],
    );
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let mut jobs = rt.jobs().unwrap();
    let mut private = jobs.remove(jobs.iter().position(|j| !j.in_source()).unwrap());
    prepare_private(&mut rt, &mut private);
    finish_shared(&mut rt, &jobs[0], "");
    let next = rt.jobs().unwrap().remove(0);
    assert!(next.in_source() && next.execution.node == "next");
    assert!(rt.state.is_compile());
    finish_private(&mut rt, &private, "private.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    finish_shared(&mut rt, &next, "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    let verify = rt.jobs().unwrap().remove(0);
    assert!(verify.in_source() && verify.execution.node == "verify");
    assert_eq!(Path::new(&verify.execution.worktree), source);
    assert!(source.join("private.txt").exists());
}

#[test]
fn planner_workspaces_private_peers_refill_while_shared_writer_runs() {
    let plan = planned(&["shared", "a", "b"], &["a", "b"], &[]);
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let mut jobs = rt.jobs().unwrap();
    assert_eq!(jobs.len(), 2);
    assert!(rt.state.is_compile());
    let mut a = jobs.pop().unwrap();
    prepare_private(&mut rt, &mut a);
    finish_private(&mut rt, &a, "a.txt", "");
    fs::write(source.join("shared.txt"), "in progress").unwrap();
    let mut b = rt.jobs().unwrap().pop().unwrap();
    assert_eq!(b.execution.node, "b");
    assert_eq!(a.expected_source_head, b.expected_source_head);
    prepare_private(&mut rt, &mut b);
    assert!(!Path::new(&b.execution.worktree).join("shared.txt").exists());
    finish_private(&mut rt, &b, "b.txt", "");
    finish_shared(&mut rt, &jobs[0], "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(source.join("shared.txt").exists());
}
