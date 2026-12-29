//! Node dispatch across interrupted input, live Planner edits and preflight.
use super::*;

fn review_branch(private: &[&str]) -> Graph {
    let mut plan = planned(
        &["a", "worker", "review"],
        private,
        &[("a", "worker"), ("a", "review")],
    );
    plan.edges.push(Edge {
        from: "review".into(),
        to: "a".into(),
        feedback: true,
    });
    plan
}

#[test]
fn changed_parent_reconciles_child_claim_before_redispatch() {
    for late in [true, false] {
        let graph = planned(&["a", "worker"], &[], &[("a", "worker")]);
        let (_tmp, _source, mut rt) = adaptive(false, graph, true, 1);
        let first = rt.jobs().unwrap().remove(0);
        rt.intervene("worker", "one request").unwrap();
        finish_retained_turn(&mut rt, &first);
        let worker = rt.jobs().unwrap().remove(0);
        assert!(worker.task.contains("one request"));
        rt.finish(&worker.execution, Err("worker interrupted".into())).unwrap();
        assert!(rt.input_deferred(&worker.execution));

        rt.intervene("a", "new input").unwrap();
        let changed = rt.jobs().unwrap().remove(0);
        assert_eq!(changed.execution.node, "a");
        if late {
            append_pi_turn(&rt, &worker, "already seen");
        }
        finish_retained_turn(&mut rt, &changed);
        rt.state = rt.store.load(&rt.state.run_id).unwrap();
        let next = rt.jobs().unwrap().remove(0);
        assert_eq!(next.execution.node, "worker");
        assert_eq!(next.task.matches("one request").count(), usize::from(!late));
    }
}

#[test]
fn ambiguous_child_receipt_never_requeues_or_strands_the_parent_writer() {
    let graph = planned(&["a", "worker"], &[], &[("a", "worker")]);
    let (_tmp, _source, mut rt) = adaptive(false, graph, true, 1);
    let first = rt.jobs().unwrap().remove(0);
    rt.intervene("worker", "one request").unwrap();
    finish_retained_turn(&mut rt, &first);
    let worker = rt.jobs().unwrap().remove(0);
    rt.finish(&worker.execution, Err("interrupted".into())).unwrap();
    rt.intervene("a", "new input").unwrap();
    let changed = rt.jobs().unwrap().remove(0);
    append_pi_turn(&rt, &worker, "late");
    let file = crate::session_branch::find_session_path(
        &rt.node_session_directory(&worker.execution).unwrap(), &worker.execution.session_id,
    ).unwrap().unwrap();
    let corrupt = fs::read_to_string(&file).unwrap().replace(worker.turn_id().unwrap(), "invalid");
    fs::write(&file, &corrupt).unwrap();
    record_pi_turn(&mut rt, &changed, "changed");
    rt.finish(&changed.execution, Ok((String::new(), "changed".into()))).unwrap();
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    assert_eq!(rt.state.nodes["a"].failure(), Some(FailureKind::Protocol));
    assert!(!rt.active());
    assert_eq!(rt.state.nodes["worker"].status, "failed");
    assert_eq!(rt.state.nodes["worker"].feedback_claims.len(), 1);
    assert!(rt.state.nodes["worker"].pending_messages.is_empty());
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(fs::read_to_string(&file).unwrap(), corrupt);
}

#[test]
fn editing_reviewer_reconciles_claim_before_withdrawing_repair() {
    for delivered in [true, false] {
        check_edited_reviewer_receipt(delivered);
    }
}

fn check_edited_reviewer_receipt(delivered: bool) {
    let (_tmp, _source, mut rt) = adaptive(false, review_branch(&[]), true, 2);
    let a = rt.jobs().unwrap().remove(0);
    finish_retained_turn(&mut rt, &a);
    let jobs = rt.jobs().unwrap();
    let reviewer = jobs.iter().find(|job| job.execution.node == "review").unwrap();
    let sibling = jobs.iter().find(|job| job.execution.node == "worker").unwrap();
    finish_retained_turn(&mut rt, sibling);
    record_pi_turn(&mut rt, reviewer, "repair\n<FEEDBACK>");
    finish_shared(&mut rt, reviewer, "repair\n<FEEDBACK>");
    rt.drain_feedback().unwrap();
    rt.intervene("a", "already seen").unwrap();
    let repair = rt.jobs().unwrap().remove(0);
    assert!(repair.task.contains("already seen"));
    rt.finish(&repair.execution, Err("interrupted".into())).unwrap();
    assert!(rt.input_deferred(&repair.execution));
    if delivered {
        append_pi_turn(&rt, &repair, "late");
    }

    rt.edit_node_message("review", &reviewer.execution.id, &reviewer.task, "new review", None)
        .unwrap();
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    assert!(rt.state.nodes["a"].feedback_inputs.is_empty());
    if delivered {
        assert!(rt.state.nodes["a"].pending_messages.is_empty());
        assert_eq!(rt.state.nodes["a"].status, "completed");
        assert_eq!(rt.state.indexes.node_turns.delivery(&repair.execution.id), Some(&InputDelivery::Delivered));
    } else {
        let next = rt.jobs().unwrap().remove(0);
        assert_eq!(next.execution.node, "a");
        assert_eq!(next.task, "already seen");
    }
}

#[test]
fn feedback_interruption_before_prepared_preserves_queued_text_and_image() {
    let plan = review_branch(&["worker"]);
    let (_tmp, _source, mut rt) = adaptive(false, plan, true, 2);
    let a = rt.jobs().unwrap().remove(0);
    let image = ImageAttachment {
        r#type: "image".into(),
        mime_type: "image/png".into(),
        data: "ABCD".repeat(2048),
        name: Some("example.png".into()),
        original_path: None,
    };
    rt.intervene_with_images(
        "worker",
        "user-supplied constraints",
        Some(vec![image.clone()]),
    )
    .unwrap();
    finish_shared(&mut rt, &a, "");
    let mut children = rt.jobs().unwrap();
    let worker = children.remove(
        children
            .iter()
            .position(|j| j.execution.node == "worker")
            .unwrap(),
    );
    assert!(worker.task.contains("user-supplied constraints"));
    assert_eq!(worker.images.as_deref(), Some(std::slice::from_ref(&image)));
    finish_shared(&mut rt, &children[0], "please fix\n<FEEDBACK>");
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.mode.compile_view().feedback.pending.len(), 1);
    // The sibling's checkout was stopped before Prepared or any model activity.
    rt.finish(&worker.execution, Err("stopped during preparation".into()))
        .unwrap();
    assert!(rt
        .state
        .execution_is_preparation_only(rt.state.latest_attempt("worker").unwrap()));
    let repair = rt.jobs().unwrap().remove(0);
    assert_eq!(repair.execution.node, "a");
    finish_shared(&mut rt, &repair, "");
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    let next = rt
        .jobs()
        .unwrap()
        .into_iter()
        .find(|j| j.execution.node == "worker")
        .unwrap();
    assert_eq!(
        (
            next.task.matches("user-supplied constraints").count(),
            next.images.as_ref().map_or(0, Vec::len)
        ),
        (1, 1),
        "retry prompt = {:?}",
        next.task
    );
    assert_eq!(next.images, Some(vec![image]));
}

#[test]
fn withdrawing_the_only_review_does_not_restart_an_unchanged_completed_sibling() {
    let mut plan = review_branch(&["review"]);
    let (_tmp, _source, mut rt) = adaptive(false, plan.clone(), true, 2);
    let a = rt.jobs().unwrap().remove(0);
    finish_shared(&mut rt, &a, "");
    let mut children = rt.jobs().unwrap();
    let worker = children.remove(
        children
            .iter()
            .position(|j| j.execution.node == "worker")
            .unwrap(),
    );
    finish_shared(&mut rt, &worker, "");
    let mut review = children.pop().unwrap();
    prepare_private(&mut rt, &mut review);
    plan.nodes.retain(|n| n.id != "review");
    plan.edges
        .retain(|e| e.from != "review" && e.to != "review");
    rt.emit(EventKind::PlannerPreviewProgress {
        graph: plan.clone(),
    })
    .unwrap();
    finish_private(&mut rt, &review, "review.txt", "please fix\n<FEEDBACK>");
    let mut during_edit = Vec::new();
    rt.collect_jobs(DispatchMode::PublicationOnly, &[], &mut during_edit)
        .unwrap();
    assert!(during_edit.is_empty() && rt.state.mode.compile_view().publication.is_none());
    assert_eq!(rt.state.nodes["a"].feedback_inputs.len(), 1);
    let preview = rt.planner_node_statuses(&plan);
    assert_eq!(preview["a"], "completed");
    assert_eq!(preview["worker"], "completed");
    assert_eq!(rt.state.nodes["worker"].status, "dirty", "preview must not commit");
    rt.revise_graph(plan, PlanningSummary::default()).unwrap();
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    assert!(rt.state.mode.compile_view().feedback.counts.is_empty());
    assert_eq!(rt.state.nodes["a"].status, "completed");
    assert!(rt.state.nodes["a"].feedback_inputs.is_empty());
    let next = rt.jobs().unwrap();
    assert!(
        next.is_empty(),
        "dispatched after withdrawal: {:?}",
        next.iter()
            .map(|j| (&j.execution.node, &j.task))
            .collect::<Vec<_>>()
    );
    assert_eq!(rt.state.nodes["worker"].status, "completed");
}

#[test]
fn overlapping_feedback_restores_a_join_only_when_neither_repair_started() {
    for (start_repair, question) in [(false, false), (true, false), (false, true)] {
        let mut plan = planned(
            &["a", "b", "ra", "rb", "join"],
            &[],
            &[("a", "ra"), ("b", "rb"), ("a", "join"), ("b", "join")],
        );
        for (from, to) in [("ra", "a"), ("rb", "b")] {
            plan.edges.push(Edge {
                from: from.into(),
                to: to.into(),
                feedback: true,
            });
        }
        let (_temp, _source, mut rt) = adaptive(false, plan.clone(), true, 3);
        for root in rt.jobs().unwrap() {
            finish_shared(&mut rt, &root, "");
        }
        let jobs = rt.jobs().unwrap();
        let job = |name: &str| jobs.iter().find(|job| job.execution.node == name).unwrap();
        finish_shared(&mut rt, job("join"), "");
        finish_shared(&mut rt, job("ra"), "repair\n<FEEDBACK>");
        if start_repair {
            // The first repair may finish while the unrelated reviewer is live.
            let repair = rt.jobs().unwrap().remove(0);
            assert_eq!(repair.execution.node, "a");
            finish_shared(&mut rt, &repair, "updated");
        }
        finish_shared(&mut rt, job("rb"), "repair\n<FEEDBACK>");
        rt.drain_feedback().unwrap();
        assert_eq!(rt.state.nodes["join"].status, "dirty");
        if question {
            rt.intervene("b", "explain the result").unwrap();
        }
        // The last verdict was b's. Withdrawing it first must not lose
        // evidence that the join was already complete before either verdict.
        for reviewer in ["rb", "ra"] {
            plan.edges.retain(|e| !e.feedback || e.from != reviewer);
            rt.revise_graph(plan.clone(), PlanningSummary::default())
                .unwrap();
            rt.state = rt.store.load(&rt.state.run_id).unwrap();
            if reviewer == "rb" {
                assert_eq!(rt.state.nodes["join"].status, "dirty");
            }
        }
        assert_eq!(
            rt.state.nodes["join"].status,
            if start_repair { "dirty" } else { "completed" }
        );
        let next = rt.jobs().unwrap();
        if question {
            // The join has its old result but cannot consume b until the
            // queued turn finishes. A shared writer then invalidates it.
            assert!(!next.iter().any(|j| j.execution.node == "join"));
            let b = next.iter().find(|j| j.execution.node == "b").unwrap();
            assert_eq!(b.task, "explain the result");
            finish_shared(&mut rt, b, "updated");
            let rerun = rt.jobs().unwrap();
            let join = rerun.iter().find(|j| j.execution.node == "join").unwrap();
            assert_eq!(join.task, "join");
        } else {
            assert_eq!(
                next.iter().any(|j| j.execution.node == "join"),
                start_repair
            );
        }
    }
}

#[test]
fn withdrawing_reviews_in_stages_keeps_rechecks_after_a_failed_repair() {
    let mut plan = review_branch(&[]);
    plan.nodes.push(Node {
        id: "second".into(),
        task: "second".into(),
        isolated_workspace: Some(false),
    });
    for (from, to, feedback) in [("a", "second", false), ("second", "a", true)] {
        plan.edges.push(Edge {
            from: from.into(),
            to: to.into(),
            feedback,
        });
    }
    let (_tmp, source, mut rt) = adaptive(false, plan.clone(), true, 3);
    let a = rt.jobs().unwrap().remove(0);
    finish_shared(&mut rt, &a, "");
    for job in rt.jobs().unwrap() {
        let verdict = if job.execution.node == "worker" {
            ""
        } else {
            "fix this\n<FEEDBACK>"
        };
        finish_shared(&mut rt, &job, verdict);
    }
    let repair = rt.jobs().unwrap().remove(0);
    assert_eq!(repair.execution.node, "a");
    assert_eq!(rt.state.nodes["a"].feedback_inputs.len(), 2);
    fs::write(source.join("partial.txt"), "partial repair").unwrap();
    rt.finish(&repair.execution, Err("interrupted".into()))
        .unwrap();

    // The first edit retires the failed attempt. The second edit must still
    // account for its writes, even after reconstructing the Run from disk.
    for reviewer in ["review", "second"] {
        plan.nodes
            .iter_mut()
            .find(|n| n.id == reviewer)
            .unwrap()
            .task
            .push_str(" revised");
        rt.revise_graph(plan.clone(), PlanningSummary::default())
            .unwrap();
        rt.state = rt.store.load(&rt.state.run_id).unwrap();
        assert_eq!(rt.state.nodes["worker"].status, "dirty");
    }
    assert!(rt
        .jobs()
        .unwrap()
        .iter()
        .any(|j| j.execution.node == "worker"));
}

#[test]
fn preview_can_observe_a_finished_private_followup_without_starting_new_work() {
    let plan = planned(&["a"], &["a"], &[]);
    let (_tmp, source, mut rt) = adaptive(false, plan.clone(), true, 1);
    let mut first = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut first);
    finish_private(&mut rt, &first, "first.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(rt.jobs().unwrap().is_empty());

    rt.intervene("a", "add details").unwrap();
    let mut question = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut question);
    let mut draft = plan.clone();
    draft.nodes[0].task = "different task".into();
    rt.emit(EventKind::PlannerPreviewProgress { graph: draft })
        .unwrap();
    finish_private(&mut rt, &question, "details.txt", "");
    assert_eq!(rt.state.phase, "followup");
    let mut jobs = vec![];
    rt.collect_jobs(DispatchMode::PublicationOnly, &[], &mut jobs)
        .unwrap();
    assert_eq!(rt.state.phase, "followup", "hold an invalidated result");
    assert_eq!(rt.planner_node_statuses(&plan)["a"], "awaiting_integration");

    rt.emit(EventKind::PlannerPreviewProgress {
        graph: plan.clone(),
    })
    .unwrap();
    rt.collect_jobs(DispatchMode::PublicationOnly, &[], &mut jobs)
        .unwrap();
    assert!(jobs.is_empty());
    deliver_batch(&mut rt);
    assert_eq!(rt.planner_node_statuses(&plan)["a"], "completed");
    assert!(source.join("details.txt").exists());
    assert_eq!(rt.state.executions.len(), 2);
}

#[test]
fn changing_the_only_reader_to_private_in_preview_defers_source_writeback() {
    let mut plan = planned(&["a", "slow", "reader"], &["a", "slow"], &[("a", "reader")]);
    let (_tmp, source, mut rt) = adaptive(false, plan.clone(), true, 2);
    let mut jobs = rt.jobs().unwrap();
    let mut a = jobs.remove(jobs.iter().position(|j| j.execution.node == "a").unwrap());
    prepare_private(&mut rt, &mut a);
    plan.nodes
        .iter_mut()
        .find(|n| n.id == "reader")
        .unwrap()
        .isolated_workspace = Some(true);
    rt.emit(EventKind::PlannerPreviewProgress {
        graph: plan.clone(),
    })
    .unwrap();
    finish_private(&mut rt, &a, "private-only.txt", "");
    let mut next = Vec::new();
    rt.collect_jobs(DispatchMode::PublicationOnly, &[], &mut next)
        .unwrap();
    assert!(next.is_empty());
    assert!(rt.state.mode.compile_view().publication.is_none());
    rt.revise_graph(plan, PlanningSummary::default()).unwrap();
    assert_eq!(rt.state.nodes["slow"].status, "running");
    assert!(
        !source.join("private-only.txt").exists(),
        "published before the private consumer started"
    );
    let mut reader = rt.jobs().unwrap().remove(0);
    assert_eq!(reader.execution.node, "reader");
    prepare_private(&mut rt, &mut reader);
    assert!(Path::new(&reader.execution.worktree)
        .join("private-only.txt")
        .exists());
}

#[test]
fn preview_delivers_independent_terminal_without_exposing_a_revised_branch() {
    let mut draft = planned(
        &["parent", "peer", "child"],
        &["parent", "peer", "child"],
        &[("parent", "child")],
    );
    let (_tmp, source, mut rt) = adaptive(false, draft.clone(), true, 2);
    let mut roots = rt.jobs().unwrap();
    for job in &mut roots {
        prepare_private(&mut rt, job);
        finish_private(&mut rt, job, &format!("{}.txt", job.execution.node), "");
    }
    let mut child = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut child);
    draft.nodes[2].task = "new child task".into();
    rt.emit(EventKind::PlannerPreviewProgress {
        graph: draft.clone(),
    })
    .unwrap();
    finish_private(&mut rt, &child, "obsolete.txt", "");
    let mut jobs = vec![];
    rt.collect_jobs(DispatchMode::PublicationOnly, &[], &mut jobs)
        .unwrap();
    assert!(jobs.is_empty());
    deliver_batch(&mut rt);
    assert!(source.join("peer.txt").exists());
    assert!(!source.join("parent.txt").exists() && !source.join("obsolete.txt").exists());
    let statuses = rt.planner_node_statuses(&draft);
    assert_eq!(statuses["peer"], "completed");
    assert_eq!(statuses["parent"], "awaiting_integration");

    rt.revise_graph(draft, PlanningSummary::default()).unwrap();
    let mut rerun = rt.jobs().unwrap().remove(0);
    assert_eq!(rerun.execution.node, "child");
    prepare_private(&mut rt, &mut rerun);
    finish_private(&mut rt, &rerun, "updated.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "completed");
    assert!(source.join("parent.txt").exists() && source.join("updated.txt").exists());
    assert!(!source.join("obsolete.txt").exists());
}

#[test]
fn preview_keeps_unaffected_readers_of_the_same_input() {
    let mut plan = planned(
        &["a", "removed", "kept"],
        &["a"],
        &[("a", "removed"), ("a", "kept")],
    );
    let (_tmp, _source, mut rt) = adaptive(false, plan.clone(), true, 2);
    let mut a = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut a);
    plan.nodes.retain(|n| n.id != "removed");
    plan.edges.retain(|e| e.to != "removed");
    rt.emit(EventKind::PlannerPreviewProgress { graph: plan })
        .unwrap();
    finish_private(&mut rt, &a, "a.txt", "");
    let mut jobs = Vec::new();
    rt.collect_jobs(DispatchMode::PublicationOnly, &[], &mut jobs)
        .unwrap();
    assert!(jobs.is_empty());
    assert_eq!(
        rt.state
            .mode.compile_view().batch_handoff
            .as_ref()
            .unwrap()
            .consumers.as_slice(),
        &["kept"]
    );
}

fn dispatch(rt: &mut Runtime, probes: &mut BatchPreflight) -> Vec<Job> {
    let mut jobs = Vec::new();
    rt.collect_dispatch(DispatchMode::Normal, &[], &mut jobs, None, Some(probes))
        .unwrap();
    jobs
}

#[test]
fn stale_background_capture_cannot_start_a_revised_task() {
    let plan = planned(&["worker"], &["worker"], &[]);
    let (_tmp, source, mut rt) = adaptive(false, plan, true, 1);
    let mut probes = BatchPreflight::default();
    assert!(dispatch(&mut rt, &mut probes).is_empty());
    let old = probes.take_background().unwrap().run_background();
    rt.pause(true).unwrap();
    rt.update_unstarted_node_task("worker", "worker", "revised")
        .unwrap();
    fs::write(source.join("new.txt"), "changed").unwrap();
    rt.resume_scheduling().unwrap();
    probes.receive(old).unwrap();
    assert!(dispatch(&mut rt, &mut probes).is_empty());
    assert!(rt.state.executions.is_empty() && rt.latest_source_head().is_empty());
    let current = probes.take_background().unwrap().run_background();
    probes.receive(current).unwrap();
    let mut job = dispatch(&mut rt, &mut probes).remove(0);
    assert_eq!(job.task, "revised");
    prepare_private(&mut rt, &mut job);
    assert!(Path::new(&job.execution.worktree).join("new.txt").is_file());
}

#[test]
fn aborted_revision_fences_a_source_probe_even_when_the_graph_is_unchanged() {
    let plan = planned(&["worker"], &["worker"], &[]);
    let (_tmp, source, mut rt) = adaptive(false, plan, true, 1);
    let mut probes = BatchPreflight::default();
    // The same attempt owns both sides of the capture; changing the planning
    // ID alone must not be the reason this stale probe is discarded.
    let planning = PlanningSummary {
        planning_id: "revision".into(),
        status: Some("running".into()),
        ..Default::default()
    };
    rt.emit(EventKind::PlannerWorkspaceSelected {
        planning: planning.clone(),
    })
    .unwrap();
    assert!(dispatch(&mut rt, &mut probes).is_empty());
    let stale = probes.take_background().unwrap().run_background();
    fs::write(source.join("planner.txt"), "new").unwrap();
    rt.emit(EventKind::PlannerTurnAborted {
        planning: PlanningSummary {
            status: Some("failed".into()),
            ..planning
        },
    })
    .unwrap();
    probes.receive(stale).unwrap();
    assert!(dispatch(&mut rt, &mut probes).is_empty());
    assert!(rt.state.executions.is_empty());
    let current = probes.take_background().unwrap().run_background();
    probes.receive(current).unwrap();
    let mut job = dispatch(&mut rt, &mut probes).remove(0);
    prepare_private(&mut rt, &mut job);
    assert!(Path::new(&job.execution.worktree)
        .join("planner.txt")
        .is_file());
}

#[test]
fn sealed_branch_can_finish_preflight_while_another_probe_is_outstanding() {
    // In one case the first probe owns source capture. In the other both
    // workers can reuse sealed inputs. The second child can start either way.
    for (capture, simultaneous) in [(false, false), (true, false), (true, true)] {
        let names = ["a", "b", "first", "second"];
        let private = if capture { &names[1..] } else { &names[..] };
        let plan = planned(&names, private, &[("a", "first"), ("b", "second")]);
        let (_tmp, source, mut rt) = adaptive(false, plan, true, 2);
        let mut roots = rt.jobs().unwrap();
        for job in &mut roots {
            if !job.in_source() {
                prepare_private(&mut rt, job);
            }
        }
        if capture {
            fs::write(source.join("a.txt"), "new").unwrap();
            finish_shared(&mut rt, &roots[0], "");
        } else {
            finish_private(&mut rt, &roots[0], "a.txt", "");
        }
        let mut probes = BatchPreflight::default();
        if simultaneous {
            finish_private(&mut rt, &roots[1], "b.txt", "");
        }
        let mut jobs = Vec::new();
        let refill = rt
            .collect_dispatch(
                DispatchMode::Normal,
                &[],
                &mut jobs,
                None,
                Some(&mut probes),
            )
            .unwrap();
        assert!(jobs.is_empty());
        assert_eq!(refill, simultaneous);
        let first = probes.take_background().unwrap();
        assert_eq!(probes.capturing(), capture);
        if !simultaneous {
            assert!(dispatch(&mut rt, &mut probes).is_empty());
            assert!(probes.take_background().is_none(), "duplicate preflight");
            finish_private(&mut rt, &roots[1], "b.txt", "");
        }
        assert!(dispatch(&mut rt, &mut probes).is_empty());
        let second = probes.take_background().expect("independent private input");
        probes.receive(second.run_background()).unwrap();
        let mut jobs = dispatch(&mut rt, &mut probes);
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].execution.node, "second");
        assert_eq!(rt.state.nodes["first"].status, "waiting");
        prepare_private(&mut rt, &mut jobs[0]);
        assert!(Path::new(&jobs[0].execution.worktree)
            .join("b.txt")
            .is_file());
        probes.receive(first.run_background()).unwrap();
        let mut jobs = dispatch(&mut rt, &mut probes);
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].execution.node, "first");
        prepare_private(&mut rt, &mut jobs[0]);
        assert!(Path::new(&jobs[0].execution.worktree)
            .join("a.txt")
            .is_file());
        assert!(!probes.busy());
    }
}

#[test]
fn background_capture_keeps_its_rank_when_sealed_peers_refill() {
    let plan = planned(
        &["source", "base", "critical", "peer", "extra", "end"],
        &["base", "critical", "peer", "extra"],
        &[
            ("source", "critical"),
            ("critical", "end"),
            ("base", "peer"),
            ("base", "extra"),
        ],
    );
    let (_tmp, source, mut rt) = adaptive(false, plan, true, 2);
    let mut roots = rt.jobs().unwrap();
    prepare_private(&mut rt, &mut roots[1]);
    finish_private(&mut rt, &roots[1], "base.txt", "");
    fs::write(source.join("source.txt"), "new").unwrap();
    finish_shared(&mut rt, &roots[0], "");

    let mut probes = BatchPreflight::default();
    let mut jobs = Vec::new();
    assert!(rt
        .collect_dispatch(
            DispatchMode::Normal,
            &[],
            &mut jobs,
            None,
            Some(&mut probes)
        )
        .unwrap());
    let capture = probes.take_background().unwrap();
    assert!(probes.capturing() && jobs.is_empty());
    // The driver refills immediately, and the sealed inputs finish first.
    assert!(dispatch(&mut rt, &mut probes).is_empty());
    let peers = probes.take_background().unwrap();
    probes.receive(peers.run_background()).unwrap();
    let peers = dispatch(&mut rt, &mut probes);
    assert_eq!(
        peers
            .iter()
            .map(|j| j.execution.node.as_str())
            .collect::<Vec<_>>(),
        ["peer"]
    );
    probes.receive(capture.run_background()).unwrap();
    let mut critical = dispatch(&mut rt, &mut probes).remove(0);
    assert_eq!(critical.execution.node, "critical");
    assert_eq!(rt.state.nodes["extra"].status, "waiting");
    prepare_private(&mut rt, &mut critical);
    assert!(Path::new(&critical.execution.worktree)
        .join("source.txt")
        .is_file());
}

#[test]
fn finishing_shared_work_does_not_restart_a_pending_private_baseline() {
    let plan = planned(&["first", "shared", "second"], &["first", "second"], &[]);
    let (_tmp, _source, mut rt) = setup(true, plan);
    rt.emit(EventKind::EnvironmentPolicyRequested).unwrap();
    rt.approve().unwrap();

    let mut probes = BatchPreflight::default();
    assert!(dispatch(&mut rt, &mut probes).is_empty());
    let capture = probes.take_background().unwrap();
    probes.receive(capture.run_background()).unwrap();
    let shared = dispatch(&mut rt, &mut probes);
    let baseline = probes.take_background().unwrap();
    assert_eq!(shared.len(), 1);
    finish_shared(&mut rt, &shared[0], "");

    // The newly free slot promotes "second" from the disk backfill list.
    // Its checkout was priced, but only "first" reserved enough space.
    probes.receive(baseline.run_background()).unwrap();
    let jobs = dispatch(&mut rt, &mut probes);
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].execution.node, "first");
    assert!(rt.state.mode.compile_view().environment_baseline.is_some());
    assert!(probes.take_background().is_none());
    assert!(dispatch(&mut rt, &mut probes).is_empty());
    let second = probes.take_background().unwrap();
    probes.receive(second.run_background()).unwrap();
    assert_eq!(dispatch(&mut rt, &mut probes)[0].execution.node, "second");
}

#[test]
fn shared_fanout_does_not_discard_an_in_progress_private_baseline() {
    let plan = planned(
        &["private", "source", "left", "right", "end"],
        &["private"],
        &[
            ("source", "left"),
            ("source", "right"),
            ("left", "end"),
            ("right", "end"),
        ],
    );
    let (_tmp, _source, mut rt) = setup(true, plan);
    rt.emit(EventKind::EnvironmentPolicyRequested).unwrap();
    rt.approve().unwrap();
    let mut probes = BatchPreflight::default();
    assert!(dispatch(&mut rt, &mut probes).is_empty());
    let capture = probes.take_background().unwrap();
    probes.receive(capture.run_background()).unwrap();
    let source = dispatch(&mut rt, &mut probes).remove(0);
    let baseline = probes.take_background().unwrap();
    finish_shared(&mut rt, &source, "");

    // Both newly ready branches have more work left than the private node.
    let shared = dispatch(&mut rt, &mut probes);
    assert_eq!(shared.len(), 1, "one slot already belongs to private");
    assert_eq!(shared[0].execution.node, "left");
    probes.receive(baseline.run_background()).unwrap();
    let private = dispatch(&mut rt, &mut probes);
    assert_eq!(private.len(), 1);
    assert_eq!(private[0].execution.node, "private");
    assert!(rt.state.mode.compile_view().environment_baseline.is_some());
    assert!(probes.take_background().is_none());
}

#[test]
fn pending_baseline_only_reserves_slots_for_nodes_it_is_preparing() {
    let plan = planned(
        &["private", "source", "waiting", "shared"],
        &["private", "waiting"],
        &[("source", "waiting"), ("source", "shared")],
    );
    let (_tmp, source, mut rt) = adaptive(true, plan.clone(), true, 2);
    let mut config = rt.state.mode.compile_view().config.clone().unwrap();
    config.environment = crate::environment_automatic::resolve(&source, false)
        .unwrap()
        .0;
    rt.create(plan, config).unwrap();
    rt.set_route("graph").unwrap();
    rt.approve().unwrap();

    let mut probes = BatchPreflight::default();
    assert!(dispatch(&mut rt, &mut probes).is_empty());
    let capture = probes.take_background().unwrap();
    probes.receive(capture.run_background()).unwrap();
    let jobs = dispatch(&mut rt, &mut probes);
    let _baseline = probes.take_background().unwrap();
    assert!(!probes.capturing());
    assert_eq!(jobs.len(), 1);
    finish_shared(&mut rt, &jobs[0], "");

    // Both children are now ready. Only the first child needs the pending
    // environment and it has not started a preflight of its own.
    let jobs = dispatch(&mut rt, &mut probes);
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].execution.node, "shared");
    assert_eq!(rt.state.nodes["waiting"].status, "waiting");
    assert!(probes.take_background().is_none());
}

#[test]
fn disk_backfill_does_not_take_a_pending_private_probes_slot() {
    let plan = planned(
        &["a", "b", "first", "second", "shared", "later", "x", "y"],
        &["a", "b", "first", "second"],
        &[
            ("a", "first"),
            ("first", "x"),
            ("b", "second"),
            ("second", "y"),
        ],
    );
    let (_tmp, _source, mut rt) = adaptive(false, plan, true, 2);
    let mut roots = rt.jobs().unwrap();
    for root in &mut roots {
        prepare_private(&mut rt, root);
    }
    finish_private(&mut rt, &roots[0], "a.txt", "");
    let mut probes = BatchPreflight::default();
    assert!(dispatch(&mut rt, &mut probes).is_empty());
    let first = probes.take_background().unwrap();
    assert!(!probes.capturing());

    finish_private(&mut rt, &roots[1], "b.txt", "");
    assert!(dispatch(&mut rt, &mut probes).is_empty());
    let second = probes.take_background().unwrap();
    workspace::TEST_DISK_SPACE.set(Some((Uuid::new_v4().as_u128() as u64, 0)));
    let denied = second.run_background();
    workspace::TEST_DISK_SPACE.set(None);
    probes.receive(denied).unwrap();
    let jobs = dispatch(&mut rt, &mut probes);
    assert_eq!(jobs.len(), 1, "only the denied checkout can be backfilled");
    assert_eq!(jobs[0].execution.node, "shared");

    probes.receive(first.run_background()).unwrap();
    let jobs = dispatch(&mut rt, &mut probes);
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].execution.node, "first");
    assert_eq!(rt.state.nodes["later"].status, "waiting");
    assert_eq!(rt.state.nodes["second"].status, "waiting");
}

#[test]
fn clearing_and_refilling_a_dag_draft_keeps_the_shared_default() {
    let plan = planned(&["a"], &["a"], &[]);
    let (_tmp, _source, mut rt) = setup(false, plan.clone());
    let mut config = rt.state.mode.compile_view().config.clone().unwrap();
    config.max_parallel = 4;
    config.isolated_workspaces_enabled = true;
    rt.create(plan, config.clone()).unwrap();
    rt.set_route("graph").unwrap();
    assert!(rt.state.is_compile());
    rt.edit_draft_graph(graph(&[], &[]), config.clone())
        .unwrap();
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    rt.edit_draft_graph(graph(&["a", "b", "c", "d"], &[]), config)
        .unwrap();
    rt.approve().unwrap();
    let jobs = rt.jobs().unwrap();
    assert_eq!(jobs.len(), 4);
    assert!(
        jobs.iter().all(|j| j.in_source()),
        "dag = {}, isolated = {:?}",
        rt.state.is_compile(),
        rt.state.mode.compile_view().isolated_workspaces
    );
}
