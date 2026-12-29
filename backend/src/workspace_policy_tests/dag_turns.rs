use super::dag_review_regressions::{assert_inherited, assert_review_fork, block_before_prepared, run_turn};
use super::*;

#[path = "delivered_edits.rs"]
mod delivered_edits;

fn reviewed(private: &[&str]) -> Graph {
    let mut graph = planned(&["owner", "review"], private, &[("owner", "review")]);
    graph.edges.push(Edge {
        from: "review".into(),
        to: "owner".into(),
        feedback: true,
    });
    graph
}

#[test]
fn dag_turn_editing_reviewer_withdraws_pending_repair_before_writeback() {
    check_edited_reviewer(false);
    check_edited_reviewer(true);
}

fn check_edited_reviewer(private: bool) {
    let plan = reviewed(if private {
        &["owner", "review"]
    } else {
        &["review"]
    });
    let (_temp, source, mut rt) = adaptive(false, plan, true, 1);
    let mut owner = rt.jobs().unwrap().remove(0);
    if private {
        prepare_private(&mut rt, &mut owner);
        finish_private(&mut rt, &owner, "owner.txt", "");
    } else {
        finish_shared(&mut rt, &owner, "");
    }
    let mut review = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut review);
    feedback_workspace::history(&rt, &review, &review.task);
    finish_private(&mut rt, &review, "obsolete.txt", "obsolete\n<FEEDBACK>");
    rt.drain_feedback().unwrap();
    assert_eq!(rt.state.nodes["owner"].feedback_inputs.len(), 1);

    rt.edit_node_message(
        "review",
        &review.execution.id,
        &review.task,
        "review again",
        None,
    )
    .unwrap();
    let replay = rt.store.load(&rt.state.run_id).unwrap();
    for state in [&rt.state, &replay] {
        assert_eq!(state.nodes["owner"].status, "completed");
        assert!(state.nodes["owner"].feedback_inputs.is_empty());
        assert!(state.mode.compile_view().feedback.counts.is_empty());
    }
    let mut fresh = rt.jobs().unwrap().remove(0);
    assert_eq!(fresh.task, "review again");
    assert!(fresh.feedback_source);
    prepare_private(&mut rt, &mut fresh);
    finish_private(&mut rt, &fresh, "new.txt", "new request\n<FEEDBACK>");
    if !private {
        assert!(rt.jobs().unwrap().is_empty());
        deliver_batch(&mut rt);
    }
    let mut repair = rt.jobs().unwrap().remove(0);
    assert_eq!(repair.task, "Feedback:\nnew request");
    if private {
        prepare_private(&mut rt, &mut repair);
    }
    let path = Path::new(&repair.execution.worktree);
    assert!(path.join("new.txt").exists() && !path.join("obsolete.txt").exists());
    assert!(!source.join("obsolete.txt").exists());
    // The repair now owns the updated verdict. A second edit cannot
    // abandon its inputs while this worker is still running.
    let error = rt
        .edit_node_message(
            "review",
            &fresh.execution.id,
            &fresh.task,
            "another edit",
            None,
        )
        .unwrap_err();
    assert!(error.contains("repairs"));
    assert_eq!(rt.state.nodes["owner"].status, "running");
}

#[test]
fn dag_turn_revision_withdraws_obsolete_reviewer_before_delivery() {
    for (private, replace) in [(false, false), (false, true), (true, false)] {
        let graph = reviewed(if private {
            &["owner", "review"]
        } else {
            &["review"]
        });
        let (_temp, source, mut rt) = adaptive(false, graph.clone(), true, 2);
        let mut owner = rt.jobs().unwrap().remove(0);
        if private {
            prepare_private(&mut rt, &mut owner);
            finish_private(&mut rt, &owner, "owner.txt", "");
        } else {
            finish_shared(&mut rt, &owner, "");
        }
        let original = rt.state.nodes["owner"].head.clone();
        let mut review = rt.jobs().unwrap().remove(0);
        prepare_private(&mut rt, &mut review);
        let mut draft = graph;
        if replace {
            draft.nodes[1].task = "replacement".into();
        } else {
            draft.nodes.pop();
            draft.edges.clear();
        }
        rt.emit(EventKind::PlannerPreviewProgress {
            graph: draft.clone(),
        })
        .unwrap();
        finish_private(&mut rt, &review, "obsolete.txt", "obsolete\n<FEEDBACK>");
        let mut next = Vec::new();
        rt.collect_jobs(DispatchMode::PublicationOnly, &[], &mut next)
            .unwrap();
        assert!(next.is_empty() && rt.state.mode.compile_view().publication.is_none());
        assert_eq!(rt.state.nodes["owner"].feedback_inputs.len(), 1);
        rt.revise_graph(draft, PlanningSummary::default()).unwrap();
        let replay = rt.store.load(&rt.state.run_id).unwrap();
        for state in [&rt.state, &replay] {
            assert!(state
                .superseded_execution_ids
                .contains(&review.execution.id));
            assert!(state.mode.compile_view().feedback.counts.is_empty());
            let owner = &state.nodes["owner"];
            assert_eq!(owner.status, "completed");
            assert_eq!(owner.head, original);
            assert!(owner.feedback_inputs.is_empty() && owner.instruction.is_empty());
        }
        if replace {
            let mut fresh = rt.jobs().unwrap().remove(0);
            assert_eq!(fresh.task, "replacement");
            prepare_private(&mut rt, &mut fresh);
            finish_private(&mut rt, &fresh, "new.txt", "new request\n<FEEDBACK>");
            assert!(rt.jobs().unwrap().is_empty());
            deliver_batch(&mut rt);
            let repair = rt.jobs().unwrap().remove(0);
            assert_eq!(repair.task, "Feedback:\nnew request");
            finish_shared(&mut rt, &repair, "");
            let mut recheck = rt.jobs().unwrap().remove(0);
            prepare_private(&mut rt, &mut recheck);
            finish_private(&mut rt, &recheck, "done.txt", "<ACCEPT>");
        }
        assert!(rt.jobs().unwrap().is_empty());
        if private || replace {
            deliver_batch(&mut rt);
            assert!(rt.jobs().unwrap().is_empty());
        }
        assert_eq!(rt.state.phase, "completed");
        assert_eq!(source.join("owner.txt").exists(), private);
        assert!(!source.join("obsolete.txt").exists());
    }
}

#[test]
fn dag_turn_target_revision_refunds_only_the_unstarted_feedback_round() {
    let mut plan = reviewed(&[]);
    let (_temp, _source, mut rt) = adaptive(false, plan.clone(), true, 1);
    let mut config = rt.state.mode.compile_view().config.clone().unwrap();
    config.max_feedback = 2;
    rt.create(plan.clone(), config).unwrap();
    rt.set_route("graph").unwrap();
    rt.approve().unwrap();
    for output in ["", "first\n<FEEDBACK>", "", "obsolete\n<FEEDBACK>"] {
        let job = rt.jobs().unwrap().remove(0);
        finish_shared(&mut rt, &job, output);
    }
    rt.drain_feedback().unwrap();
    assert_eq!(rt.state.mode.compile_view().feedback.counts["review->owner"], 2);
    rt.revise_graph(plan.clone(), PlanningSummary::default())
        .unwrap();
    assert_eq!(rt.state.mode.compile_view().feedback.counts["review->owner"], 2);

    // Both endpoints change, but only the undispatched second round is returned.
    plan.nodes[0].task = "new implementation".into();
    plan.nodes[1].task = "new review".into();
    rt.revise_graph(plan, PlanningSummary::default()).unwrap();
    let replay = rt.store.load(&rt.state.run_id).unwrap();
    for state in [&rt.state, &replay] {
        assert_eq!(state.mode.compile_view().feedback.counts["review->owner"], 1);
        assert!(state.nodes["owner"].feedback_inputs.is_empty());
    }
    for output in ["", "new request\n<FEEDBACK>"] {
        let job = rt.jobs().unwrap().remove(0);
        finish_shared(&mut rt, &job, output);
    }
    let repair = rt.jobs().unwrap().remove(0);
    assert_eq!(repair.task, "Feedback:\nnew request");
    assert_eq!(rt.state.mode.compile_view().feedback.counts["review->owner"], 2);
}

fn reviewed_chain() -> Graph {
    let mut plan = planned(
        &["base", "owner", "review"],
        &[],
        &[("base", "owner"), ("owner", "review")],
    );
    plan.edges.push(Edge {
        from: "review".into(),
        to: "owner".into(),
        feedback: true,
    });
    plan
}

#[test]
fn dag_turn_changed_upstream_withdraws_an_unstarted_repair_without_spending_its_round() {
    let (_temp, _source, mut rt) = adaptive(false, reviewed_chain(), true, 1);
    for output in ["", "", "obsolete\n<FEEDBACK>"] {
        let job = rt.jobs().unwrap().remove(0);
        finish_shared(&mut rt, &job, output);
    }
    rt.drain_feedback().unwrap();
    assert_eq!(rt.state.mode.compile_view().feedback.counts["review->owner"], 1);

    // The changed upstream result invalidates the pending repair just like
    // an upstream task revision, without changing any edges.
    rt.intervene("base", "change the input").unwrap();
    let base = rt.jobs().unwrap().remove(0);
    assert_eq!(base.execution.node, "base");
    finish_shared(&mut rt, &base, "changed");
    let replay = rt.store.load(&rt.state.run_id).unwrap();
    for state in [&rt.state, &replay] {
        assert!(state.nodes["owner"].feedback_inputs.is_empty());
        assert!(state.mode.compile_view().feedback.counts.is_empty());
    }
    for output in ["", "current\n<FEEDBACK>"] {
        let job = rt.jobs().unwrap().remove(0);
        finish_shared(&mut rt, &job, output);
    }
    let repair = rt.jobs().unwrap().remove(0);
    assert_eq!(repair.task, "Feedback:\ncurrent");
}

#[test]
fn dag_turn_upstream_revision_restores_repair_messages_in_order() {
    let mut plan = reviewed_chain();
    let (_temp, _source, mut rt) = adaptive(false, plan.clone(), true, 1);
    for output in ["", "", "obsolete review\n<FEEDBACK>"] {
        let job = rt.jobs().unwrap().remove(0);
        finish_shared(&mut rt, &job, output);
    }
    rt.drain_feedback().unwrap();
    let image = ImageAttachment {
        r#type: "image".into(),
        mime_type: "image/png".into(),
        data: "ABCD".repeat(2048),
        name: Some("example.png".into()),
        original_path: None,
    };
    rt.intervene_with_images("owner", "match the example", Some(vec![image.clone()]))
        .unwrap();
    let first = rt.state.nodes["owner"].pending_messages[0].sequence;
    let repair = rt.jobs().unwrap().remove(0);
    assert!(repair.task.contains("obsolete review"));
    rt.finish(&repair.execution, Err("preparation failed".into()))
        .unwrap();
    rt.intervene("owner", "also add tests").unwrap();
    let second = rt.state.nodes["owner"].pending_messages[0].sequence;

    plan.nodes[0].task = "new base".into();
    rt.revise_graph(plan, PlanningSummary::default()).unwrap();
    let replay = rt.store.load(&rt.state.run_id).unwrap();
    for state in [&rt.state, &replay] {
        // The repair was dispatched even though its user input was never delivered.
        assert_eq!(state.mode.compile_view().feedback.counts["review->owner"], 1);
        let owner = &state.nodes["owner"];
        assert!(owner.feedback_claims.is_empty() && owner.feedback_inputs.is_empty());
        let queue = &owner.pending_messages;
        assert_eq!(
            queue.iter().map(|m| m.sequence).collect::<Vec<_>>(),
            [first, second]
        );
        assert_eq!(
            queue[0].images.as_deref(),
            Some(std::slice::from_ref(&image))
        );
    }
    let base = rt.jobs().unwrap().remove(0);
    assert_eq!(base.task, "new base");
    finish_shared(&mut rt, &base, "");
    let next = rt.jobs().unwrap().remove(0);
    assert_eq!(next.execution.node, "owner");
    assert_eq!(next.images, Some(vec![image]));
    assert!(!next.task.contains("obsolete review"));
    assert_eq!(next.task.matches("match the example").count(), 1);
    assert!(
        next.task.find("match the example").unwrap() < next.task.find("also add tests").unwrap()
    );
}

#[test]
fn dag_turn_partial_revision_keeps_other_verdict_but_not_failed_repair_files() {
    let mut plan = reviewed(&["owner", "review"]);
    plan.nodes.push(Node {
        id: "keep".into(),
        task: "keep".into(),
        isolated_workspace: Some(true),
    });
    for (from, to, feedback) in [("owner", "keep", false), ("keep", "owner", true)] {
        plan.edges.push(Edge {
            from: from.into(),
            to: to.into(),
            feedback,
        });
    }
    let (_temp, _source, mut rt) = adaptive(false, plan.clone(), true, 2);
    let mut owner = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut owner);
    finish_private(&mut rt, &owner, "owner.txt", "");
    for mut job in rt.jobs().unwrap() {
        prepare_private(&mut rt, &mut job);
        if job.execution.node == "review" {
            finish_private(&mut rt, &job, "obsolete.txt", "remove me\n<FEEDBACK>");
        } else {
            finish_private(
                &mut rt,
                &job,
                "keep.txt",
                "保留\n\nFeedback:\nquoted\n<FEEDBACK>",
            );
        }
    }
    let mut repair = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut repair);
    let path = Path::new(&repair.execution.worktree);
    assert!(path.join("obsolete.txt").exists() && path.join("keep.txt").exists());
    fs::write(path.join("partial.txt"), "stale").unwrap();
    plan.nodes.remove(1);
    plan.edges
        .retain(|edge| edge.from != "review" && edge.to != "review");
    assert!(rt
        .revise_graph(plan.clone(), PlanningSummary::default())
        .is_err());
    rt.finish(&repair.execution, Err("interrupted".into()))
        .unwrap();
    rt.resume_node("owner").unwrap();
    rt.intervene("owner", "queued user input").unwrap();
    rt.revise_graph(plan, PlanningSummary::default()).unwrap();
    let root = rt.root.clone();
    drop(rt);
    let mut rt = Runtime::open(&root).unwrap();
    rt.recover_on_startup().unwrap();
    rt.resume_scheduling().unwrap();
    let mut next = rt.jobs().unwrap().remove(0);
    assert_eq!(next.execution.node, "owner");
    assert_eq!(
        next.task,
        "Feedback:\n保留\n\nFeedback:\nquoted\n\nqueued user input"
    );
    assert_eq!(next.parent_heads.len(), 1);
    assert!(next.retained_workspace().is_none());
    assert_ne!(next.execution.worktree, repair.execution.worktree);
    prepare_private(&mut rt, &mut next);
    let path = Path::new(&next.execution.worktree);
    assert!(path.join("keep.txt").exists() && path.join("owner.txt").exists());
    assert!(!path.join("obsolete.txt").exists() && !path.join("partial.txt").exists());
}

#[test]
fn dag_turn_resolving_private_conflict_preserves_failed_handoff_across_restart() {
    let plan = planned(&["a", "b", "reader"], &["a", "b"], &[("a", "reader")]);
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let mut jobs = rt.jobs().unwrap();
    for job in &mut jobs {
        prepare_private(&mut rt, job);
    }
    let path = Path::new(&jobs[1].execution.worktree);
    fs::write(path.join("resolution.txt"), "manual").unwrap();
    workspace::snapshot_node_for_run(path, &source, "b", Some(&rt.state.run_id)).unwrap();
    rt.finish(
        &jobs[1].execution,
        Err(ExecutionFailure::new(FailureKind::WorkspaceConflict, "Workspace composition blocked")),
    )
    .unwrap();
    finish_private(&mut rt, &jobs[0], "a.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    let pinned = rt.state.mode.compile_view().publication.as_ref().unwrap().heads.clone();
    rt.emit(EventKind::PublicationFailed {
        error: "source changed".into(),
    })
    .unwrap();
    let failure = rt.state.event_cursor();
    rt.resolved("b").unwrap();
    assert!(rt.state.paused && rt.state.mode.compile_view().batch_handoff.is_some());
    let assert_failed_delivery = |state: &Snapshot| {
        assert!(state.run_projection().capabilities.retry_publication.allowed);
        let outcome = state.turn_outcome(state.activity_facts());
        assert_eq!(outcome.status, crate::model::TurnStatus::Failed);
        assert_eq!(outcome.sequence, Some(failure));
        assert_eq!(outcome.worker_failure, None);
    };
    assert_failed_delivery(&rt.state);
    rt.store.check_replay_cuts(&rt.state, |_, replay| assert_failed_delivery(replay));
    let root = rt.root.clone();
    drop(rt);
    let mut rt = Runtime::open(&root).unwrap();
    rt.recover_on_startup().unwrap();
    assert_eq!(rt.state.phase, "publication_failed");
    assert_failed_delivery(&rt.state);
    assert_eq!(
        rt.state.mode.compile_view().publication.as_ref().unwrap().error.as_deref(),
        Some("source changed")
    );
    rt.retry_publication().unwrap();
    let in_flight = rt.state.turn_outcome(rt.state.activity_facts());
    assert_eq!(in_flight.status, crate::model::TurnStatus::Pending);
    assert_eq!(in_flight.sequence, None);
    assert_eq!(rt.state.mode.compile_view().publication.as_ref().unwrap().heads, pinned);
    deliver_batch(&mut rt);
    // The publication driver retires idle slots before the next dispatch.
    rt.retire_idle_workspace_slots().unwrap();
    assert!(path.join("resolution.txt").exists());
    assert!(source.join("a.txt").exists() && !source.join("resolution.txt").exists());
    let mut next = rt.jobs().unwrap();
    let mut retry = next.remove(next.iter().position(|j| j.execution.node == "b").unwrap());
    prepare_private(&mut rt, &mut retry);
    assert_eq!(Path::new(&retry.execution.worktree), path);
    finish_private(&mut rt, &retry, "b.txt", "");
    finish_shared(&mut rt, &next[0], "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(source.join("resolution.txt").exists());
    assert!(rt.jobs().unwrap().is_empty());
    let delivered = rt.state.turn_outcome(rt.state.activity_facts());
    assert_eq!(delivered.status, crate::model::TurnStatus::Completed);
    assert!(delivered.sequence.is_some_and(|sequence| sequence > failure));
    rt.retire_idle_workspace_slots().unwrap();
    assert!(
        !path.exists(),
        "the consumed resolution must release its slot"
    );
}

#[test]
fn dag_turn_revised_downstream_task_is_editable_until_dispatch() {
    let mut plan = planned(&["a", "b"], &[], &[("a", "b")]);
    let (_temp, _source, mut rt) = adaptive(false, plan.clone(), true, 1);
    let a = rt.jobs().unwrap().remove(0);
    finish_shared(&mut rt, &a, "");
    let b = rt.jobs().unwrap().remove(0);
    finish_shared(&mut rt, &b, "");
    assert!(rt.jobs().unwrap().is_empty());

    plan.nodes[0].task = "revised a".into();
    rt.revise_graph(plan, PlanningSummary::default()).unwrap();
    let revised_a = rt.jobs().unwrap().remove(0);
    assert_eq!(revised_a.execution.node, "a");
    assert!(rt.state.approved());
    assert!(rt.state.superseded_execution_ids.contains(&b.execution.id));
    rt.intervene("b", "queued detail").unwrap();
    rt.update_unstarted_node_task("b", "b", "revised b").unwrap();

    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    finish_shared(&mut rt, &revised_a, "");
    let revised_b = rt.jobs().unwrap().remove(0);
    assert_eq!(revised_b.task, "revised b\n\nqueued detail");
    assert_ne!(revised_b.execution.session_id, b.execution.session_id);
    assert!(rt
        .update_unstarted_node_task("b", "revised b", "too late")
        .is_err());
    finish_shared(&mut rt, &revised_b, "");
    assert!(rt
        .update_unstarted_node_task("b", "revised b", "too late")
        .is_err());
}

#[test]
fn dag_turn_revised_opening_pause_requires_evidence_from_the_new_session() {
    for active in [false, true] {
        let mut plan = planned(&["worker"], &[], &[]);
        let (_temp, _source, mut rt) = adaptive(false, plan.clone(), true, 1);
        let original = rt.jobs().unwrap().remove(0);
        finish_shared(&mut rt, &original, "");
        assert!(rt.jobs().unwrap().is_empty());

        plan.nodes[0].task = "revised task".into();
        rt.revise_graph(plan, PlanningSummary::default()).unwrap();
        rt.intervene("worker", "queued detail").unwrap();
        let revised = rt.jobs().unwrap().remove(0);
        assert_ne!(revised.execution.session_id, original.execution.session_id);
        rt.emit(EventKind::Prepared {
            execution_id: revised.execution.id.clone(),
            head: String::new(),
        })
        .unwrap();
        if active {
            record_session(&rt, &revised.execution);
            rt.emit(EventKind::Output {
                execution_id: revised.execution.id.clone(),
                text: "{\"type\":\"tool_execution_start\",\"toolName\":\"bash\"}\n".into(),
            })
            .unwrap();
        }
        rt.request_execution_stop(Some("worker")).unwrap();
        rt.finish(&revised.execution, Err(ExecutionFailure::new(FailureKind::UserPaused, "paused"))).unwrap();
        assert!(rt.jobs().unwrap().is_empty());
        rt.state = rt.store.load(&rt.state.run_id).unwrap();
        rt.resume_node("worker").unwrap();
        let retry = rt.jobs().unwrap().remove(0);
        assert_eq!(retry.execution.session_id, revised.execution.session_id);
        assert_eq!(retry.recovers_initial(), !active);
        assert_eq!(retry.is_continuation(), active);
        if active {
            assert!(retry.task.is_empty());
        } else {
            assert_eq!(retry.task, revised.task);
            assert_eq!(retry.task, "revised task\n\nqueued detail");
        }
    }
}

fn opening_image() -> ImageAttachment {
    ImageAttachment {
        r#type: "image".into(),
        mime_type: "image/png".into(),
        data: "AAAA".into(),
        name: None,
        original_path: None,
    }
}

fn persist_shared_opening(rt: &mut Runtime, job: &Job) -> PathBuf {
    let e = &job.execution;
    let origin = job.session_origin().unwrap_or(&e.id);
    let dir = rt.root.join("sessions").join(origin);
    fs::create_dir_all(&dir).unwrap();
    let file = dir.join(format!("test_{}.jsonl", e.session_id));
    let mut content = vec![serde_json::json!({"type":"text","text":job.task})];
    for image in job.images.iter().flatten() {
        content.push(serde_json::json!(image));
    }
    let header = serde_json::json!({"type":"session", "version":3, "piNFormat":1,
        "piNRunId":rt.state.run_id, "id":e.session_id, "cwd":e.worktree});
    let turn = serde_json::json!({"type":"message", "id":"opening", "parentId":null,
        "message":{"role":"user", "content":content, "timestamp":e.started_at,"piNTurnId":job.turn_id()}});
    fs::write(&file, format!("{header}\n{turn}\n")).unwrap();
    rt.emit(EventKind::Output {
        execution_id: e.id.clone(),
        text: format!("{turn}\n"),
    })
    .unwrap();
    finish_shared(rt, job, "");
    assert!(rt.jobs().unwrap().is_empty());
    file
}

fn pause_prepared_opening(rt: &mut Runtime, job: &Job) {
    rt.emit(EventKind::Prepared {
        execution_id: job.execution.id.clone(),
        head: String::new(),
    })
    .unwrap();
    rt.request_execution_stop(Some("worker")).unwrap();
    rt.finish(&job.execution, Err(ExecutionFailure::new(FailureKind::UserPaused, "paused"))).unwrap();
    assert!(rt.jobs().unwrap().is_empty());
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    rt.resume_node("worker").unwrap();
}

#[test]
fn compile_audit_interrupted_opening_before_pi_creates_the_session() {
    let plan = planned(&["worker"], &[], &[]);
    let (_temp, _source, mut rt) = adaptive(false, plan, true, 1);
    rt.intervene_with_images("worker", "keep this", Some(vec![opening_image()])).unwrap();
    let first = rt.jobs().unwrap().remove(0);
    rt.emit(EventKind::Prepared {
        execution_id: first.execution.id.clone(),
        head: String::new(),
    }).unwrap();
    // Actual Pi RPC startup before the input hook returns.
    rt.emit(EventKind::Output {
        execution_id: first.execution.id.clone(),
        text: concat!(
            "{\"type\":\"pi_n_process_started\",\"pid\":1234}\n",
            "{\"type\":\"entry_appended\",\"entry\":{\"type\":\"custom\",\"customType\":\"pi-timeout:background\",\"data\":false}}\n",
            "{\"type\":\"pi_n_context_usage\"}\n"
        ).into(),
    }).unwrap();
    rt.finish(&first.execution, Err(ExecutionFailure::new(
        FailureKind::ProcessInterrupted, "lost process before input",
    ))).unwrap();
    assert!(rt.jobs().unwrap().is_empty());
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    rt.resume_node("worker").unwrap();
    let retry = rt.jobs().unwrap().remove(0);
    assert!(retry.recovers_initial() && !retry.is_continuation());
    assert_eq!(retry.task, first.task);
    assert_eq!(retry.images, first.images);
}

#[test]
fn compile_audit_prepared_followup() {
    for (prepared, delivered, unreadable_at_bind) in [
        (false, false, false), (true, false, false), (true, true, false),
        (true, false, true), (true, true, true),
    ] {
        let plan = planned(&["worker"], &[], &[]);
        let (_temp, _source, mut rt) = adaptive(false, plan, true, 1);
        let first = rt.jobs().unwrap().remove(0);
        let file = persist_shared_opening(&mut rt, &first);
        let mut history = fs::read_to_string(&file).unwrap();
        // Identical text on the old branch is not evidence of a new delivery.
        rt.intervene_with_images("worker", &first.task, Some(vec![opening_image()]))
            .unwrap();
        if unreadable_at_bind {
            let count = rt.state.executions.len();
            let broken = format!("{history}{{");
            fs::write(&file, &broken).unwrap();
            assert!(rt.jobs().is_err(), "do not claim an input without a readable cursor");
            assert_eq!(rt.state.executions.len(), count);
            assert_eq!(fs::read_to_string(&file).unwrap(), broken);
            fs::write(&file, &history).unwrap();
        }
        let second = rt.jobs().unwrap().remove(0);
        assert_eq!(first.execution.session_id, second.execution.session_id);
        assert_eq!(second.task, first.task);
        if prepared {
            rt.emit(EventKind::Prepared {
                execution_id: second.execution.id.clone(),
                head: String::new(),
            })
            .unwrap();
            let info = serde_json::json!({"type":"custom","id":"info","parentId":"opening",
                "customType":"plugin-startup","data":"m".repeat(66_000)});
            history.push_str(&format!("{info}\n"));
            let output = serde_json::json!({"type":"entry_appended","entry":info});
            rt.emit(EventKind::Output {
                execution_id: second.execution.id.clone(),
                text: format!("{output}\n"),
            }).unwrap();
            if delivered {
                // A user entry can be durable even when Output has not flushed.
                let user = serde_json::json!({"type":"message","id":"next","parentId":"info",
                    "message":{"role":"user","content":second.task,"piNTurnId":second.turn_id()}});
                history.push_str(&format!("{user}\n"));
            }
            fs::write(&file, &history).unwrap();
        }
        let root = rt.root.clone();
        drop(rt);
        let mut rt = Runtime::open(&root).unwrap();
        rt.recover_on_startup().unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), history);
        assert_eq!(rt.state.phase, "paused");
        rt.pause(false).unwrap();
        let retry = rt.jobs().unwrap().remove(0);
        assert_eq!(retry.execution.session_id, first.execution.session_id);
        assert_eq!(retry.is_continuation(), delivered);
        if delivered {
            assert!(retry.task.is_empty() && retry.images.is_none());
        } else {
            assert_eq!(retry.task, second.task);
            assert_eq!(retry.images, second.images);
        }
    }
}

#[test]
fn compile_audit_retry_waits_for_readable_delivery_evidence() {
    let plan = planned(&["worker"], &[], &[]);
    let (_temp, _source, mut rt) = adaptive(false, plan, true, 1);
    let first = rt.jobs().unwrap().remove(0);
    let file = persist_shared_opening(&mut rt, &first);
    let old = fs::read_to_string(&file).unwrap();
    rt.intervene_with_images("worker", "keep this", Some(vec![opening_image()])).unwrap();
    let second = rt.jobs().unwrap().remove(0);
    fs::write(&file, format!("{old}{{")).unwrap();
    pause_prepared_opening(&mut rt, &second);
    let error = rt.jobs().err().expect("neither resend nor silently continue");
    assert!(error.contains("Cannot verify Pi input delivery"), "{error}");
    assert_eq!(rt.state.executions.len(), 2);
    fs::write(&file, old).unwrap();
    let retry = rt.jobs().unwrap().remove(0);
    assert_eq!(retry.task, second.task);
    assert_eq!(retry.images, second.images);
}

#[test]
fn compile_audit_prepared_pause_followup() {
    let plan = planned(&["worker"], &[], &[]);
    let (_temp, _source, mut rt) = adaptive(false, plan, true, 1);
    let first = rt.jobs().unwrap().remove(0);
    let file = persist_shared_opening(&mut rt, &first);
    let old = fs::read(&file).unwrap();
    rt.intervene("worker", "follow up before pause").unwrap();
    let second = rt.jobs().unwrap().remove(0);
    pause_prepared_opening(&mut rt, &second);
    assert_eq!(fs::read(&file).unwrap(), old);
    let retry = rt.jobs().unwrap().remove(0);
    assert_eq!(retry.task, second.task);

    // A late Pi append after settlement still wins over the retry decision.
    pause_prepared_opening(&mut rt, &retry);
    let user = serde_json::json!({"type":"message","id":"late","parentId":"opening",
        "message":{"role":"user","content":retry.task,"piNTurnId":retry.turn_id()}});
    fs::write(file, format!("{}{user}\n", String::from_utf8(old).unwrap())).unwrap();
    let again = rt.jobs().unwrap().remove(0);
    assert!(again.is_continuation() && again.task.is_empty());
}

#[test]
fn compile_audit_prepared_queued_before_feedback() {
    for (has_file, delivered, late) in [
        (false, false, false), (true, false, false),
        (true, true, false), (true, true, true),
    ] {
        check_feedback_interruption(has_file, delivered, late);
    }
}

fn check_feedback_interruption(has_file: bool, delivered: bool, late: bool) {
    let mut plan = planned(
        &["writer", "review", "child"],
        &[],
        &[("writer", "review"), ("writer", "child")],
    );
    plan.edges.push(Edge {
        from: "review".into(),
        to: "writer".into(),
        feedback: true,
    });
    let (_temp, _source, mut rt) = adaptive(false, plan, true, 2);
    let worker = rt.jobs().unwrap().remove(0);
    rt.intervene_with_images("child", "use blue", Some(vec![opening_image()]))
        .unwrap();
    finish_shared(&mut rt, &worker, "ok");
    let jobs = rt.jobs().unwrap();
    let child = jobs.iter().find(|j| j.execution.node == "child").unwrap();
    let review = jobs.iter().find(|j| j.execution.node == "review").unwrap();
    assert!(child.task.contains("use blue"));
    rt.emit(EventKind::Prepared {
        execution_id: child.execution.id.clone(),
        head: String::new(),
    })
    .unwrap();
    let write_session = |rt: &Runtime| {
        let execution = &child.execution;
        let directory = rt.node_session_directory(execution).unwrap();
        fs::create_dir_all(&directory).unwrap();
        let file = directory.join(format!("test_{}.jsonl", execution.session_id));
        let header = serde_json::json!({"type":"session","version":3,"piNFormat":1,
            "id":execution.session_id,"piNRunId":rt.state.run_id,"cwd":execution.worktree});
        let mut history = format!("{header}\n");
        if delivered {
            let user = serde_json::json!({"type":"message","id":"child","parentId":null,
                "message":{"role":"user","content":child.task,"piNTurnId":child.turn_id()}});
            history.push_str(&format!("{user}\n"));
        }
        fs::write(file, history).unwrap();
    };
    if has_file && !late {
        write_session(&rt);
    }
    finish_shared(&mut rt, review, "redo\n<FEEDBACK>");
    rt.drain_feedback().unwrap();
    // Cancellation can reach a worker before there is a process to stop.
    let failure = if has_file {
        ExecutionFailure::from("cancelled at startup")
    } else {
        ExecutionFailure::new(FailureKind::ProcessInterrupted, "interrupted by feedback")
    };
    rt.finish(&child.execution, Err(failure)).unwrap();
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    assert_eq!(rt.state.nodes["child"].feedback_claims.is_empty(), delivered && !late);
    if late {
        write_session(&rt);
    }
    let repair = rt.jobs().unwrap().remove(0);
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    assert_eq!(repair.execution.node, "writer");
    finish_shared(&mut rt, &repair, "done");
    let after = rt.jobs().unwrap();
    let retried = after.iter().find(|j| j.execution.node == "child").unwrap();
    if delivered {
        assert!(!retried.task.contains("use blue"));
        assert!(retried.images.is_none());
        assert!(retried.fork_source().is_some());
    } else {
        assert_eq!(retried.task, child.task);
        assert_eq!(retried.images, child.images);
    }
}

#[test]
fn dag_turn_revised_opening_edit_pause_checks_delivery_on_the_edited_branch() {
    for delivered in [false, true] {
        let plan = planned(&["worker"], &[], &[]);
        let (_temp, _source, mut rt) = adaptive(false, plan, true, 1);
        rt.intervene_with_images("worker", "constraint", Some(vec![opening_image()]))
            .unwrap();
        let first = rt.jobs().unwrap().remove(0);
        let file = persist_shared_opening(&mut rt, &first);
        rt.edit_node_message("worker", &first.execution.id, "worker", "edited", None)
            .unwrap();
        let edited = rt.jobs().unwrap().remove(0);
        assert_eq!(edited.task, "edited\n\nconstraint");
        let append = |mut entry: serde_json::Value| {
            let history = fs::read_to_string(&file).unwrap();
            let tip: serde_json::Value =
                serde_json::from_str(history.lines().last().unwrap()).unwrap();
            entry["parentId"] = tip["id"].clone();
            fs::write(&file, format!("{history}{entry}\n")).unwrap();
        };
        if delivered {
            // Pi persisted the user message, but no output made it into the Run log.
            append(serde_json::json!({"type":"message","id":"replacement",
                "message":{"role":"user","content":edited.task,"timestamp":edited.execution.started_at,"piNTurnId":edited.turn_id()}}));
        }
        pause_prepared_opening(&mut rt, &edited);
        let retry = rt.jobs().unwrap().remove(0);
        assert_eq!(retry.execution.session_id, edited.execution.session_id);
        assert_eq!(retry.is_continuation(), delivered);
        if delivered {
            assert!(retry.task.is_empty() && retry.images.is_none());
        } else {
            assert_eq!(retry.task, edited.task);
            assert_eq!(retry.images, Some(vec![opening_image()]));
        }

        // Session metadata can be appended on startup in either case. A
        // second pause must neither consume the input nor resurrect it.
        append(serde_json::json!({"type":"session_info","name":"Worker","id":"info"}));
        pause_prepared_opening(&mut rt, &retry);
        let again = rt.jobs().unwrap().remove(0);
        assert_eq!(again.is_continuation(), delivered);
        assert_eq!(again.task, retry.task);
        assert_eq!(again.images, retry.images);
    }
}

#[test]
fn dag_turn_revised_opening_task_edit_locates_the_retry_that_delivered_it() {
    for edit_retry in [false, true] {
        let plan = planned(&["worker"], &[], &[]);
        let (_temp, _source, mut rt) = adaptive(false, plan, true, 1);
        rt.intervene_with_images("worker", "constraint", Some(vec![opening_image()]))
            .unwrap();
        let first = rt.jobs().unwrap().remove(0);
        pause_prepared_opening(&mut rt, &first);
        // Force distinct execution windows; the first one has no persisted user row.
        std::thread::sleep(std::time::Duration::from_millis(2));
        let retry = rt.jobs().unwrap().remove(0);
        assert_eq!(first.task, retry.task);
        persist_shared_opening(&mut rt, &retry);
        let selected = if edit_retry { &retry } else { &first };
        rt.edit_node_message("worker", &selected.execution.id, "worker", "edited", None)
            .unwrap();
        rt.state = rt.store.load(&rt.state.run_id).unwrap();
        assert!(rt
            .state
            .superseded_execution_ids
            .contains(&first.execution.id));
        assert!(rt
            .state
            .superseded_execution_ids
            .contains(&retry.execution.id));
        let edited = rt.jobs().unwrap().remove(0);
        assert_eq!(edited.task, "edited\n\nconstraint");
        assert_eq!(edited.images, Some(vec![opening_image()]));
    }
}

#[test]
fn dag_turn_revised_opening_task_edit_keeps_messages_added_before_retry() {
    let plan = planned(&["worker"], &[], &[]);
    let (_temp, _source, mut rt) = adaptive(false, plan, true, 1);
    let mut other = opening_image();
    other.data = "BBBB".into();
    rt.intervene_with_images("worker", "first", Some(vec![opening_image()]))
        .unwrap();
    let first = rt.jobs().unwrap().remove(0);
    pause_prepared_opening(&mut rt, &first);
    rt.intervene_with_images("worker", "second", Some(vec![other.clone()]))
        .unwrap();
    let retry = rt.jobs().unwrap().remove(0);
    assert!(retry.task.starts_with("worker\n\nfirst\n\n"));
    assert!(retry.task.ends_with("second"));
    persist_shared_opening(&mut rt, &retry);

    rt.edit_node_message("worker", &first.execution.id, "worker", "edited", None)
        .unwrap();
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    let edited = rt.jobs().unwrap().remove(0);
    assert!(edited.task.starts_with("edited\n\n"));
    assert!(edited.task.contains("attached images 1-1]\nfirst"));
    assert!(edited.task.ends_with("attached images 2-2]\nsecond"));
    assert_eq!(edited.images, Some(vec![opening_image(), other]));
}

#[test]
fn dag_turn_revised_opening_task_card_keeps_claimed_messages() {
    let plan = planned(&["worker"], &[], &[]);
    let (_temp, _source, mut rt) = adaptive(false, plan, true, 1);
    let image = opening_image();
    rt.intervene("worker", "first constraint").unwrap();
    rt.intervene_with_images("worker", "second constraint", Some(vec![image.clone()]))
        .unwrap();
    let claims = |rt: &Runtime| {
        rt.state.nodes["worker"]
            .pending_messages
            .iter()
            .map(|message| message.sequence)
            .collect::<Vec<_>>()
    };
    let original_claims = claims(&rt);
    let job = rt.jobs().unwrap().remove(0);
    let e = &job.execution;
    persist_shared_opening(&mut rt, &job);

    // The task card knows the graph task, not the combined Pi prompt.
    rt.edit_node_message("worker", &e.id, "worker", "updated task", None)
        .unwrap();
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    assert_eq!(rt.state.mode.compile_view().graph.nodes[0].task, "updated task");
    assert!(matches!(
        &rt.state.events.last().unwrap().kind,
        EventKind::ConversationEdited {
            first_turn: true,
            from_output_offset: Some(0),
            ..
        }
    ));
    assert_eq!(claims(&rt), original_claims);
    // Branching the conversation also retires the old attempt, but the
    // replacement is already bound to the edited turn.
    assert!(rt
        .update_unstarted_node_task("worker", "updated task", "other task")
        .is_err());
    let next = rt.jobs().unwrap().remove(0);
    assert_eq!(next.task, job.task.replacen("worker", "updated task", 1));
    assert_eq!(next.images, Some(vec![image]));
    assert!(claims(&rt).is_empty());
    assert!(rt.state.is_standalone(&next.execution));
}

#[test]
fn dag_turn_recovery_after_prepared_replays_only_an_unstarted_task() {
    for (private, active) in [(false, false), (true, false), (true, true)] {
        let plan = planned(&["worker"], if private { &["worker"] } else { &[] }, &[]);
        let (_temp, _source, mut rt) = adaptive(false, plan, true, 1);
        rt.intervene("worker", "queued detail").unwrap();
        let mut job = rt.jobs().unwrap().remove(0);
        if private {
            prepare_private(&mut rt, &mut job);
        } else {
            rt.emit(EventKind::Prepared {
                execution_id: job.execution.id.clone(),
                head: String::new(),
            })
            .unwrap();
        }
        if active {
            record_session(&rt, &job.execution);
            rt.emit_outputs(vec![EventKind::Output {
                execution_id: job.execution.id.clone(),
                text: "{\"type\":\"tool_execution_start\",\"toolName\":\"bash\"}\n".into(),
            }])
            .unwrap();
        }
        let root = rt.root.clone();
        drop(rt);
        let mut rt = Runtime::open(&root).unwrap();
        rt.recover_on_startup().unwrap();
        rt.pause(false).unwrap();
        let retry = rt.jobs().unwrap().remove(0);
        assert_eq!(retry.execution.worktree, job.execution.worktree);
        assert_eq!(retry.execution.session_id, job.execution.session_id);
        assert_eq!(retry.recovers_initial(), !active);
        assert_eq!(retry.is_continuation(), active);
        if active {
            assert!(retry.task.is_empty(), "do not repeat a consumed task");
        } else {
            assert_eq!(retry.task, job.task);
            assert_eq!(retry.task.matches("queued detail").count(), 1);
        }
    }
}

#[test]
fn dag_turn_recovery_restart_between_retry_request_and_dispatch() {
    for followup in [false, true] {
        let plan = planned(&["worker"], &["worker"], &[]);
        let (_temp, source, mut rt) = adaptive(false, plan, true, 1);
        if followup {
            let mut first = rt.jobs().unwrap().remove(0);
            prepare_private(&mut rt, &mut first);
            record_session(&rt, &first.execution);
            finish_private(&mut rt, &first, "first.txt", "");
            assert!(rt.jobs().unwrap().is_empty());
            deliver_batch(&mut rt);
            assert!(rt.jobs().unwrap().is_empty());
            rt.intervene("worker", "follow up").unwrap();
        }
        let mut failed = rt.jobs().unwrap().remove(0);
        prepare_private(&mut rt, &mut failed);
        let partial = Path::new(&failed.execution.worktree).join("partial.txt");
        fs::write(&partial, "partial").unwrap();
        rt.finish(&failed.execution, Err("provider failure".into()))
            .unwrap();
        assert!(rt.jobs().unwrap().is_empty());
        assert_eq!(rt.state.phase, "needs_attention");
        rt.resume_node("worker").unwrap();
        let queued = rt.store.load(&rt.state.run_id).unwrap();
        assert_eq!(queued.phase, if followup { "followup" } else { "running" });
        let root = rt.root.clone();
        drop(rt);

        let mut rt = Runtime::open(&root).unwrap();
        rt.recover_on_startup().unwrap();
        assert_eq!(rt.state.phase, "paused");
        assert!(rt.jobs().unwrap().is_empty());
        rt.pause(false).unwrap();
        let mut retry = rt.jobs().unwrap().remove(0);
        assert_eq!(rt.state.is_standalone(&retry.execution), followup);
        assert_eq!(retry.execution.worktree, failed.execution.worktree);
        prepare_private(&mut rt, &mut retry);
        assert_eq!(fs::read_to_string(&partial).unwrap(), "partial");
        finish_private(&mut rt, &retry, "done.txt", "");
        assert!(rt.jobs().unwrap().is_empty());
        deliver_batch(&mut rt);
        assert!(rt.jobs().unwrap().is_empty());
        assert_eq!(rt.state.phase, "completed");
        assert!(source.join("done.txt").exists());
    }
}

#[test]
fn dag_turn_retry_waits_for_provisional_inputs_through_completed_nodes() {
    let plan = planned(
        &["owner", "middle", "child"],
        &["owner", "middle", "child"],
        &[("owner", "middle"), ("middle", "child")],
    );
    let (_temp, _source, mut rt) = adaptive(false, plan, true, 1);
    for name in ["owner", "middle"] {
        let mut job = rt.jobs().unwrap().remove(0);
        assert_eq!(job.execution.node, name);
        prepare_private(&mut rt, &mut job);
        finish_private(&mut rt, &job, &format!("{name}.txt"), "");
    }
    let head = rt.state.nodes["owner"].head.clone().unwrap();
    let mut child = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut child);
    rt.finish(&child.execution, Err("child failure".into()))
        .unwrap();
    assert!(rt.jobs().unwrap().is_empty());
    assert!(rt.state.can_resume_node("child"));

    // A partial projection is not evidence that an input finished. Never
    // advertise a retry when the immediate or transitive producer is missing.
    for name in ["middle", "owner"] {
        let mut partial = rt.state.clone();
        partial.nodes.remove(name);
        assert!(!partial.can_resume_node("child"), "missing input: {name}");
    }
    rt.intervene("owner", "recheck the input").unwrap();
    let mut question = rt.jobs().unwrap().remove(0);
    assert_eq!(rt.state.nodes["middle"].status, "completed");
    for state in [&rt.state, &rt.store.load(&rt.state.run_id).unwrap()] {
        assert!(
            !state.can_resume_node("child"),
            "the middle result is provisional"
        );
    }
    assert!(rt.resume_node("child").is_err());
    prepare_private(&mut rt, &mut question);
    rt.finish(&question.execution, Ok((head, "unchanged".into())))
        .unwrap();
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.nodes["child"].status, "failed");
    rt.resume_node("child").unwrap();
    let next = rt.jobs().unwrap().remove(0);
    assert_eq!(next.execution.worktree, child.execution.worktree);
}

#[test]
fn dag_turn_manual_resolution_waits_for_the_actual_parent_result() {
    for changed in [false, true] {
        let plan = private_graph(&["owner", "middle", "child"], &[("owner", "middle"), ("middle", "child")]);
        let (_temp, _source, mut rt) = adaptive(false, plan, true, 1);
        for name in ["owner", "middle"] {
            let mut job = rt.jobs().unwrap().remove(0);
            prepare_private(&mut rt, &mut job);
            finish_private(&mut rt, &job, &format!("{name}.txt"), "");
        }
        let head = rt.state.nodes["owner"].head.clone().unwrap();
        let mut child = rt.jobs().unwrap().remove(0);
        prepare_private(&mut rt, &mut child);
        fs::write(Path::new(&child.execution.worktree).join("partial.txt"), "keep me").unwrap();
        rt.finish(&child.execution, Err("child failure".into())).unwrap();
        assert!(rt.jobs().unwrap().is_empty());

        rt.intervene("owner", "check the input").unwrap();
        let mut question = rt.jobs().unwrap().remove(0);
        prepare_private(&mut rt, &mut question);
        rt.finish(&question.execution, Err(ExecutionFailure::new(
            FailureKind::WorkspaceConflict, "preparation conflict",
        ))).unwrap();
        assert!(rt.jobs().unwrap().is_empty());
        rt.resolved("owner").unwrap();
        rt.state = rt.store.load(&rt.state.run_id).unwrap();
        assert_eq!(rt.state.nodes["middle"].status, "completed");
        assert_eq!(rt.state.nodes["child"].status, "failed");
        assert!(!rt.state.can_resume_node("child"));

        let mut retry = rt.jobs().unwrap().remove(0);
        assert_eq!(retry.execution.node, "owner");
        prepare_private(&mut rt, &mut retry);
        if changed {
            finish_private(&mut rt, &retry, "new-input.txt", "changed");
            assert_eq!(rt.state.nodes["child"].status, "dirty");
            assert_eq!(rt.jobs().unwrap()[0].execution.node, "middle");
        } else {
            rt.finish(&retry.execution, Ok((head, "unchanged".into()))).unwrap();
            assert!(rt.jobs().unwrap().is_empty());
            assert_eq!(rt.state.nodes["child"].status, "failed");
            rt.resume_node("child").unwrap();
            let next = rt.jobs().unwrap().remove(0);
            assert_eq!(next.execution.worktree, child.execution.worktree);
            assert!(Path::new(&next.execution.worktree).join("partial.txt").exists());
        }
    }
}

#[test]
fn dag_turn_recovery_of_paused_parent_preserves_child_failure() {
    let plan = planned(
        &["owner", "child"],
        &["owner", "child"],
        &[("owner", "child")],
    );
    let (_temp, _source, mut rt) = adaptive(false, plan, true, 1);
    let mut owner = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut owner);
    finish_private(&mut rt, &owner, "owner.txt", "");
    let head = rt.state.nodes["owner"].head.clone().unwrap();
    let mut child = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut child);
    rt.finish(&child.execution, Err("child failure".into()))
        .unwrap();
    assert!(rt.jobs().unwrap().is_empty());

    rt.intervene("owner", "check the input").unwrap();
    let mut question = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut question);
    rt.pause(true).unwrap();
    rt.request_execution_stop(None).unwrap();
    rt.finish(&question.execution, Err(ExecutionFailure::new(FailureKind::UserPaused, "paused")))
        .unwrap();
    rt.pause(false).unwrap();
    let mut retry = rt.jobs().unwrap().remove(0);
    assert_eq!(retry.execution.node, "owner");
    prepare_private(&mut rt, &mut retry);
    // No change to the input: only an explicit retry may consume the child's partial work.
    rt.finish(&retry.execution, Ok((head, "unchanged".into())))
        .unwrap();
    assert_eq!(rt.state.nodes["child"].status, "failed");
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "needs_attention");
    rt.pause(false).unwrap();
    let next = rt.jobs().unwrap().remove(0);
    assert_eq!(next.execution.node, "child");
    assert_eq!(next.execution.worktree, child.execution.worktree);
}

#[test]
fn dag_turn_standalone_reviewer_and_its_retry_never_reopen_feedback() {
    for private in [false, true] {
        let plan = reviewed(if private { &["review"] } else { &[] });
        let (_temp, _source, mut rt) = adaptive(false, plan, true, 2);
        let owner = rt.jobs().unwrap().remove(0);
        finish_shared(&mut rt, &owner, "");
        let mut review = rt.jobs().unwrap().remove(0);
        assert!(review.feedback_source);
        if private {
            prepare_private(&mut rt, &mut review);
            finish_private(&mut rt, &review, "review.txt", "<ACCEPT>");
            assert!(rt.jobs().unwrap().is_empty());
            deliver_batch(&mut rt);
        } else {
            finish_shared(&mut rt, &review, "<ACCEPT>");
        }
        assert!(rt.jobs().unwrap().is_empty());
        assert_eq!(rt.state.phase, "completed");
        rt.intervene("review", "Explain what you checked").unwrap();
        let mut turn = rt.jobs().unwrap().remove(0);
        assert!(!turn.feedback_source);
        if private {
            prepare_private(&mut rt, &mut turn);
            rt.finish(&turn.execution, Err("provider failed".into()))
                .unwrap();
            rt.jobs().unwrap();
            rt.resume_node("review").unwrap();
            let mut retry = rt.jobs().unwrap().remove(0);
            assert!(!retry.feedback_source && !retry.in_source());
            prepare_private(&mut rt, &mut retry);
            finish_private(&mut rt, &retry, "details.txt", "ordinary answer");
            assert!(rt.jobs().unwrap().is_empty());
            deliver_batch(&mut rt);
        } else {
            finish_shared(&mut rt, &turn, "example\n<FEEDBACK>");
            rt.apply_feedback("review", "example\n<FEEDBACK>").unwrap();
        }
        assert!(rt.state.mode.compile_view().feedback.pending.is_empty());
        assert!(rt.jobs().unwrap().is_empty());
        assert!(rt.state.mode.compile_view().feedback.counts.is_empty());
        assert_eq!(rt.state.phase, "completed");
    }
}

#[test]
fn dag_turn_private_history_edit_after_delivery_uses_current_source() {
    let plan = planned(&["a"], &["a"], &[]);
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let mut a = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut a);
    feedback_workspace::history(&rt, &a, &a.task);
    assert!(!Path::new(&a.execution.worktree).join("change.txt").exists());
    finish_private(&mut rt, &a, "change.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "completed");
    assert!(source.join("change.txt").exists());
    fs::write(source.join("later.txt"), "outside edit").unwrap();
    rt.edit_node_message("a", &a.execution.id, &a.task, "do something else", None)
        .unwrap();
    let mut edit = rt.jobs().unwrap().remove(0);
    assert!(edit.history_edit && !edit.in_source());
    prepare_private(&mut rt, &mut edit);
    assert!(rt.state.is_standalone(&edit.execution));
    let path = Path::new(&edit.execution.worktree);
    assert!(path.join("change.txt").exists() && path.join("later.txt").exists());
}

const QUESTION: &str = "Explain this decision";

fn delivered_review(repeat: bool) -> (TempDir, PathBuf, Runtime, Job, PathBuf) {
    let (temp, source, mut rt) = adaptive(false, reviewed(&["review"]), true, 1);
    let mut owner = rt.jobs().unwrap().remove(0);
    assert!(owner.in_source());
    run_turn(&mut rt, &mut owner, "owner.txt", "done");
    let mut review = rt.jobs().unwrap().remove(0);
    assert!(review.feedback_source && !review.in_source());
    let file = run_turn(&mut rt, &mut review, "review.txt", "<ACCEPT>");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "completed");
    if repeat {
        // Deliver the exact same question once. Its execution is neither
        // the next edit target nor the owner of the session directory.
        rt.intervene("review", QUESTION).unwrap();
        let mut previous = rt.jobs().unwrap().remove(0);
        assert_eq!(previous.task, QUESTION);
        assert_eq!(previous.session_origin(), Some(review.execution.id.as_str()));
        assert!(!previous.feedback_source && previous.fork_source().is_none());
        assert_eq!(run_turn(&mut rt, &mut previous, "previous.txt", "earlier answer"), file);
        assert!(rt.jobs().unwrap().is_empty());
        deliver_batch(&mut rt);
        assert!(rt.jobs().unwrap().is_empty());
        assert_eq!(rt.state.phase, "completed");
    }
    (temp, source, rt, review, file)
}

fn blocked_question(rt: &mut Runtime, review: &Job) -> Job {
    rt.intervene("review", QUESTION).unwrap();
    let mut question = rt.jobs().unwrap().remove(0);
    assert_eq!(question.session_origin(), Some(review.execution.id.as_str()));
    assert_eq!(question.execution.worktree, review.execution.worktree);
    assert_eq!(question.execution.session_id, review.execution.session_id);
    assert!(question.fork_source().is_none() && !question.feedback_source);
    assert!(rt.state.is_standalone(&question.execution));
    let result = block_before_prepared(rt, &mut question);
    rt.finish(&question.execution, result).unwrap();
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.nodes["review"].status, "blocked");
    assert_eq!(rt.store.log_bytes(&rt.state.run_id, &question.execution.id).unwrap(), 0);
    assert!(!rt.state.events.iter().any(|e| matches!(&e.kind,
        EventKind::Prepared { execution_id, .. } if execution_id == &question.execution.id)));
    question
}

#[test]
fn dag_turn_edit_of_blocked_standalone_reviewer_stays_standalone() {
    for repeat in [false, true] {
        let (_temp, source, mut rt, review, file) = delivered_review(repeat);
        let prior = fs::read_to_string(&file).unwrap();
        let question = blocked_question(&mut rt, &review);
        assert_eq!(question.task, QUESTION);
        assert_eq!(fs::read_to_string(&file).unwrap(), prior);
        rt.state = rt.store.load(&rt.state.run_id).unwrap();
        let claim = rt.state.events.iter().rev().find(|e| matches!(&e.kind,
            EventKind::Invalidated { target, .. } if target == "review")).unwrap().sequence;
        rt.edit_node_message(
            "review",
            &question.execution.id,
            &question.task,
            "Explain briefly",
            None,
        )
        .unwrap();
        rt.state = rt.store.load(&rt.state.run_id).unwrap();
        assert_eq!(rt.state.superseded_execution_ids, [question.execution.id.clone()]);
        assert_eq!(rt.state.mode.compile_view().graph, reviewed(&["review"]));
        let writer = rt.state.node_edit_writer("review").unwrap();
        assert_eq!(writer.id, question.execution.id);
        assert_eq!(rt.state.node_session_origin(writer).id, review.execution.id);
        assert!(matches!(rt.state.pending_node_edit("review"),
            Some(EventKind::ConversationEdited {
                from_execution_id, from_event_sequence, from_output_offset: None, first_turn: false,
                writer_execution_id: None, source_direct: true, session_cut: Some(cut), ..
            }) if from_execution_id == &question.execution.id && *from_event_sequence == claim
                && cut.entry_index == prior.lines().count() - 1));
        let history = fs::read_to_string(&file).unwrap();
        let leaf: serde_json::Value = serde_json::from_str(prior.lines().last().unwrap()).unwrap();
        let marker: serde_json::Value = serde_json::from_str(history.strip_prefix(&prior).unwrap()).unwrap();
        assert_eq!(marker["customType"], "pi-n-edit");
        assert_eq!(marker["parentId"], leaf["id"]);

        fs::write(source.join("later.txt"), "current").unwrap();
        let mut edited = rt.jobs().unwrap().remove(0);
        assert_eq!(edited.task, "Explain briefly");
        assert!(rt.state.is_standalone(&edited.execution));
        assert!(!edited.feedback_source && !edited.in_source());
        assert!(edited.history_edit && !edited.recovers_initial() && !edited.is_continuation());
        assert!(edited.writer_seal.is_some());
        assert_review_fork(&edited, &review);
        if repeat {
            // Preparation can succeed and launch can still fail before the
            // fork. Resume must retry the sealed edit, not the failed text.
            prepare_private(&mut rt, &mut edited);
            assert!(rt.node_session_missing(&edited.execution));
            rt.finish(&edited.execution, Err("interrupted before fork".into())).unwrap();
            assert!(rt.jobs().unwrap().is_empty());
            rt.resume_node("review").unwrap();
            let mut jobs = rt.jobs().unwrap();
            assert_eq!(jobs.len(), 1);
            let retry = jobs.remove(0);
            assert_review_fork(&retry, &review);
            assert_eq!(retry.execution.worktree, edited.execution.worktree);
            assert_eq!(retry.task, edited.task);
            assert!(rt.state.is_standalone(&retry.execution));
            assert!(!retry.feedback_source && !retry.recovers_initial() && !retry.is_continuation());
            assert_eq!(retry.writer_seal, edited.writer_seal);
            edited = retry;
        }
        let writer = run_turn(&mut rt, &mut edited, "answer.txt", "ordinary answer");
        assert_inherited(&writer, &file, &history);
        assert!(Path::new(&edited.execution.worktree).join("later.txt").is_file());
        assert_eq!(rt.state.nodes["review"].status, "completed");
        assert!(rt.state.mode.compile_view().feedback.pending.is_empty());
        assert!(rt.jobs().unwrap().is_empty());
        deliver_batch(&mut rt);
        assert!(rt.jobs().unwrap().is_empty());
        assert_eq!(rt.state.phase, "completed");
        assert_eq!(fs::read_to_string(source.join("answer.txt")).unwrap(), edited.task);
        let count = rt.state.events.len();
        assert!(rt.edit_node_message("review", &question.execution.id, QUESTION, "stale", None).is_err());
        assert_eq!(rt.state.events.len(), count);
    }
}

#[test]
fn dag_turn_blocked_edit_requires_the_same_writer_and_one_bound_claim() {
    let (_temp, _source, mut rt, review, file) = delivered_review(true);
    let question = blocked_question(&mut rt, &review);
    let id = &question.execution.id;
    let prior = fs::read_to_string(&file).unwrap();
    let reject = |rt: &mut Runtime, old: &str| {
        let history = fs::read(&file).ok();
        let count = rt.state.events.len();
        assert!(rt.edit_node_message("review", id, old, "unsafe", None).is_err());
        assert_eq!(rt.state.events.len(), count);
        assert_eq!(fs::read(&file).ok(), history);
        assert!(rt.state.execution_stop_requests.is_empty());
    };
    reject(&mut rt, &review.task);
    // A matching directive cannot stand in for a lost or ambiguous binding.
    let bound = rt.state.events.iter().position(|e| matches!(&e.kind,
        EventKind::NodeInputBound { execution_id, .. } if execution_id == id)).unwrap();
    rt.state.events.remove(bound);
    reject(&mut rt, QUESTION);
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    let duplicate = rt.state.events[bound].clone();
    rt.state.events.insert(bound, duplicate);
    reject(&mut rt, QUESTION);
    rt.state = rt.store.load(&rt.state.run_id).unwrap();

    // Equal text is not authority to cut the already-delivered claim.
    let earlier = rt.state.events.iter().find(|e| matches!(&e.kind,
        EventKind::Invalidated { target, instruction, .. } if target == "review" && instruction == QUESTION
    )).unwrap().sequence;
    let claims = rt.state.events.iter_mut().find_map(|e| match &mut e.kind {
        EventKind::Started { execution, message_sequences, .. } if execution.id == *id =>
            message_sequences.as_mut(),
        _ => None,
    }).unwrap();
    assert_ne!(claims[0], earlier);
    claims[0] = earlier;
    reject(&mut rt, QUESTION);
    rt.state = rt.store.load(&rt.state.run_id).unwrap();

    // Neither an older unsealed failure nor a contrary durable cause
    // authorizes a tip edit, even with identical display text.
    let seal = rt.state.events.iter_mut().find_map(|e| match &mut e.kind {
        EventKind::NodeInputDeferred { execution_id, writer_seal } if execution_id == id => Some(writer_seal),
        _ => None,
    }).unwrap();
    assert!(seal.take().is_some());
    reject(&mut rt, QUESTION);
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    for (field, replacement) in [
        ("failure_kind", None),
        ("failure_kind", Some("session_start")),
    ] {
        let failure = rt.state.events.iter_mut().find_map(|e| match &mut e.kind {
            EventKind::Failed { execution_id: Some(failed), error, .. } if failed == id => Some(error),
            _ => None,
        }).unwrap();
        let mut value = serde_json::to_value(&*failure).unwrap();
        if let Some(replacement) = replacement {
            value[field] = replacement.into();
        } else {
            value.as_object_mut().unwrap().remove(field).unwrap();
        }
        if field == "failure_kind" && replacement.is_none() {
            // Untyped failures are rejected at the storage boundary.
            assert!(serde_json::from_value::<ExecutionFailure>(value).is_err());
            continue;
        }
        *failure = serde_json::from_value(value).unwrap();
        reject(&mut rt, QUESTION);
        rt.state = rt.store.load(&rt.state.run_id).unwrap();
    }

    let parked = file.with_extension("parked");
    fs::rename(&file, &parked).unwrap();
    reject(&mut rt, QUESTION);
    fs::write(&file, &prior).unwrap();
    reject(&mut rt, QUESTION); // same bytes at the same path, not the same writer
    fs::remove_file(&file).unwrap();
    fs::rename(&parked, &file).unwrap();
    for altered in [
        prior.replace("earlier answer", "tampered"),
        prior.replace(QUESTION, "tampered"),
        prior.replace(&review.execution.session_id, &Uuid::new_v4().to_string()),
    ] {
        assert_ne!(altered, prior);
        fs::write(&file, altered).unwrap();
        reject(&mut rt, QUESTION);
    }
    fs::write(&file, &prior).unwrap();
    rt.edit_node_message("review", id, QUESTION, "safe", None).unwrap();
    // The marker also pins the writer across replay and private admission.
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    let marked = fs::read_to_string(&file).unwrap();
    fs::write(&file, marked.replace("earlier answer", "tampered")).unwrap();
    assert!(rt.jobs().is_err());
    assert_eq!(rt.state.executions.last().unwrap().id, *id);
}

#[test]
fn dag_turn_blocked_edit_cannot_abandon_progress_during_drain() {
    let (_temp, _source, mut rt, review, file) = delivered_review(false);
    let question = blocked_question(&mut rt, &review);
    let writer = rt.state.node_edit_writer("review").unwrap();
    let seal = rt.state.events.iter().find_map(|event| match &event.kind {
        EventKind::NodeInputDeferred { execution_id, writer_seal }
            if execution_id == &question.execution.id => *writer_seal,
        _ => None,
    }).unwrap();
    let log = rt.store.execution_log_page(&rt.state.run_id, &review.execution.id, 0, usize::MAX).unwrap();
    let branch = crate::session_branch::prepare_followup_branch(
        file.parent().unwrap(), &rt.state.run_id, writer,
        &crate::session_branch::execution_users(&log.content).unwrap(), &seal,
    ).unwrap();
    // The former tip is still active, but committing to it would discard
    // a new append. An undelivered prompt has no user ID to reselect.
    let prior = fs::read_to_string(&file).unwrap();
    let leaf: serde_json::Value = serde_json::from_str(prior.lines().last().unwrap()).unwrap();
    let tail = serde_json::json!({"type":"session_info","id":"late","parentId":leaf["id"]});
    let changed = format!("{prior}{tail}\n");
    fs::write(&file, &changed).unwrap();
    assert!(branch.commit().is_err());
    assert_eq!(fs::read_to_string(file).unwrap(), changed);
}

#[test]
fn dag_turn_blocked_edit_refuses_prepared_or_unlogged_pi_input() {
    for prepared in [false, true] {
        let (_temp, _source, mut rt, review, file) = delivered_review(true);
        rt.intervene("review", QUESTION).unwrap();
        let mut question = rt.jobs().unwrap().remove(0);
        assert_eq!(question.session_origin(), Some(review.execution.id.as_str()));
        let result = if prepared {
            prepare_private(&mut rt, &mut question);
            Err(ExecutionFailure::new(FailureKind::WorkspaceConflict, "Workspace composition blocked"))
        } else {
            // Contradictory evidence: an extra Pi user persisted even though
            // the Run has no matching Prepared or transcript row.
            let result = block_before_prepared(&mut rt, &mut question);
            let history = fs::read_to_string(&file).unwrap();
            let leaf: serde_json::Value = serde_json::from_str(history.lines().last().unwrap()).unwrap();
            let extra = serde_json::json!({"type":"message","id":"extra","parentId":leaf["id"],
                "message":{"role":"user","content":QUESTION,"timestamp":question.execution.started_at}});
            fs::write(&file, format!("{history}{extra}\n")).unwrap();
            result
        };
        rt.finish(&question.execution, result).unwrap();
        assert!(rt.jobs().unwrap().is_empty());
        let history = fs::read(&file).unwrap();
        let count = rt.state.events.len();
        assert!(rt.edit_node_message("review", &question.execution.id, QUESTION, "unsafe", None).is_err());
        assert_eq!(rt.state.events.len(), count);
        assert_eq!(fs::read(&file).unwrap(), history);
    }
}

#[test]
fn dag_turn_blocked_before_start_does_not_reopen_downstream_review() {
    let (_temp, _source, mut rt) = adaptive(false, reviewed(&["owner"]), true, 2);
    let mut owner = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut owner);
    finish_private(&mut rt, &owner, "owner.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    let review = rt.jobs().unwrap().remove(0);
    finish_shared(&mut rt, &review, "<ACCEPT>");
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "completed");

    // Admission can emit Blocked without a Started event. The last execution
    // is the original graph task, not the queued question.
    rt.intervene("owner", "explain the change").unwrap();
    rt.emit(EventKind::Blocked {
        node: "owner".into(),
        error: "Historical environment input is unavailable".into(),
    })
    .unwrap();
    assert!(rt.jobs().unwrap().is_empty());
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    rt.intervene("review", "explain the verdict").unwrap();
    let mut next = rt.jobs().unwrap();
    assert_eq!(next.len(), 1);
    let reply = next.remove(0);
    assert_eq!(reply.execution.node, "review");
    assert!(!reply.feedback_source && rt.state.is_standalone(&reply.execution));
    assert_eq!(rt.state.nodes["owner"].status, "blocked");
}

#[test]
fn dag_turn_paused_questions_keep_their_own_recovery_after_merger_failure() {
    let (_temp, _source, mut rt) = adaptive(false, reviewed(&["review"]), true, 2);
    let owner = rt.jobs().unwrap().remove(0);
    finish_shared(&mut rt, &owner, "");
    let mut review = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut review);
    finish_private(&mut rt, &review, "review.txt", "<ACCEPT>");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(rt.jobs().unwrap().is_empty());

    rt.intervene("owner", "Explain the implementation").unwrap();
    let parent = rt.jobs().unwrap().remove(0);
    rt.pause(true).unwrap();
    rt.intervene("review", "Explain the review").unwrap();
    rt.resume_scheduling().unwrap();
    // The new private checkout still needs a quiet source to capture.
    assert!(rt.jobs().unwrap().is_empty());
    rt.finish(&parent.execution, Err("provider failure".into()))
        .unwrap();
    let question = rt.jobs().unwrap().remove(0);
    assert!(rt.state.is_standalone(&question.execution));
    assert!(!question.feedback_source && question.parent_heads.is_empty());
    rt.finish(
        &question.execution,
        Err(ExecutionFailure::new(FailureKind::WorkspaceConflict, "Workspace composition blocked")),
    )
    .unwrap();
    let merger = Execution {
        merger_target: Some(crate::model::MergerTarget::Node("review".into())),
        id: Uuid::new_v4().to_string(),
        node: "merge:review".into(),
        ..question.execution.clone()
    };
    rt.emit(EventKind::MergerStarted {
        execution: merger.clone(),
    })
    .unwrap();
    rt.emit(EventKind::MergerFailed {
        execution_id: merger.id,
        error: "conflict".into(),
        output_bytes: 0,
        metrics: None,
    })
    .unwrap();
    assert!(rt.jobs().unwrap().is_empty());
    let replay = rt.store.load(&rt.state.run_id).unwrap();
    for state in [&rt.state, &replay] {
        assert!(state.node_has_own_blocked_failure("review"));
        assert!(state.can_resume_node("review"));
    }
    rt.resume_node("review").unwrap();
    let retry = rt.jobs().unwrap().remove(0);
    assert!(!retry.feedback_source && retry.parent_heads.is_empty());
    assert!(rt.state.is_standalone(&retry.execution));
    assert_eq!(rt.state.nodes["owner"].status, "failed");
}

#[test]
fn dag_turn_overlapping_private_and_shared_followups_stay_standalone() {
    let plan = planned(
        &["owner", "child", "other"],
        &["other"],
        &[("owner", "child")],
    );
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let mut roots = rt.jobs().unwrap();
    let mut other = roots.remove(roots.iter().position(|j| !j.in_source()).unwrap());
    prepare_private(&mut rt, &mut other);
    finish_shared(&mut rt, &roots[0], "");
    let child = rt.jobs().unwrap().remove(0);
    finish_shared(&mut rt, &child, "");
    finish_private(&mut rt, &other, "other.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(rt.jobs().unwrap().is_empty());
    assert!(rt.take_shared_workspace_review().unwrap().is_some());

    rt.intervene("other", "private question").unwrap();
    let mut first = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut first);
    assert_eq!(rt.state.phase, "followup");
    rt.pause(true).unwrap();
    rt.resume_scheduling().unwrap();
    rt.intervene("owner", "shared question").unwrap();
    let second = rt.jobs().unwrap().remove(0);
    assert!(rt.state.is_standalone(&second.execution));
    finish_shared(&mut rt, &second, "");
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.nodes["child"].status, "completed");
    finish_private(&mut rt, &first, "answer.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(source.join("answer.txt").exists());
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "completed");
    assert!(rt.take_shared_workspace_review().unwrap().is_none());
}
