//! Cross-boundary invariants: a worker receipt identifies an attempt;
//! the admitted Run and the committed log supply the evidence.
use super::*;
use rusqlite::Connection;

#[path = "consistency/mod.rs"]
mod machine;

fn review_graph() -> Graph {
    Graph {
        nodes: ["owner", "review"]
            .into_iter()
            .map(|id| Node {
                id: id.into(),
                task: id.into(),
                isolated_workspace: Some(false),
            })
            .collect(),
        edges: vec![
            Edge {
                from: "owner".into(),
                to: "review".into(),
                feedback: false,
            },
            Edge {
                from: "review".into(),
                to: "owner".into(),
                feedback: true,
            },
        ],
    }
}

fn reviewing() -> (TempDir, Runtime, Job) {
    let (temp, _, mut rt) = setup(false, review_graph());
    rt.approve().unwrap();
    let owner = rt.jobs().unwrap().remove(0);
    rt.finish_test_turn(&owner, "built");
    let review = rt.jobs().unwrap().remove(0);
    assert!(review.feedback_source && review.in_source());
    (temp, rt, review)
}

#[test]
fn callback_cannot_replace_the_committed_review_text() {
    let (_temp, mut rt, review) = reviewing();
    let original = "已检查 🚀\n<FEEDBACK>";
    rt.finish_test_turn(&review, original);
    let cursor = rt.state.event_cursor();
    assert!(rt
        .apply_feedback("review", "substitute\n<FEEDBACK>")
        .is_err());
    assert!(rt.apply_feedback("review", "<ACCEPT>").is_err());
    assert_eq!(rt.state.event_cursor(), cursor);
    assert!(rt.state.mode.compile_view().feedback.counts.is_empty());
    let root = rt.root.clone();
    let run = rt.state.run_id.clone();
    drop(rt);
    let mut rt = Runtime::open_lazy(&root).unwrap().open_run(&run).unwrap();
    rt.recover_on_startup().unwrap();
    rt.pause(false).unwrap();
    rt.drain_feedback().unwrap();
    assert_eq!(rt.state.nodes["owner"].instruction, "Feedback:\n已检查 🚀");
    rt.apply_feedback("review", original).unwrap();
    rt.store.check_replay_cuts(&rt.state, |cut, replay| {
        assert_eq!(replay.mode.compile_view().feedback.counts["review->owner"], 1, "cut {cut}");
        assert!(replay.mode.compile_view().feedback.pending.is_empty());
        assert_eq!(replay.nodes["owner"].instruction, "Feedback:\n已检查 🚀");
        assert!(replay.nodes["owner"]
            .feedback_inputs
            .contains_key(&review.execution.id));
    });
}

#[test]
fn a_late_feedback_callback_cannot_lift_run_stop_or_spend_the_budget() {
    let (_temp, mut rt, review) = reviewing();
    let output = "repair\n<FEEDBACK>";
    rt.finish_test_turn(&review, output);
    rt.emit_outputs(vec![
        EventKind::Paused { paused: true },
        EventKind::StopRequested,
    ])
    .unwrap();
    let run = rt.state.run_id.clone();
    let cursor = rt.state.event_cursor();
    rt.apply_feedback("review", output).unwrap();
    for state in [&rt.state, &rt.store.load(&run).unwrap()] {
        assert!(state.paused && state.stop_requested);
        assert_eq!(state.event_cursor(), cursor);
        assert_eq!(state.mode.compile_view().feedback.pending.len(), 1);
        assert!(state.mode.compile_view().feedback.counts.is_empty());
    }
    rt.pause(false).unwrap();
    rt.drain_feedback().unwrap();
    assert_eq!(rt.state.mode.compile_view().feedback.counts["review->owner"], 1);
}

#[test]
fn feedback_waits_for_the_writer_even_when_node_status_has_changed() {
    let (_temp, mut rt, review) = reviewing();
    rt.emit(EventKind::Blocked {
        node: "review".into(),
        error: "workspace blocked".into(),
    })
    .unwrap();
    let state = rt.store.load(&rt.state.run_id).unwrap();
    rt.replace_state(state).unwrap();
    assert!(rt.state.occupied_nodes().contains("review"));
    assert!(rt.feedback_source_busy("review"));
    rt.finish(&review.execution, Err("writer drained".into()))
        .unwrap();
    assert!(!rt.feedback_source_busy("review"));
}

#[test]
fn same_head_does_not_transfer_a_previous_reviewers_verdict() {
    let (_temp, mut rt, review) = reviewing();
    rt.finish_test_turn(&review, "obsolete\n<FEEDBACK>");
    // Replay two attempts on the same branch. Source-native results both
    // have an empty head, even when their committed verdicts disagree.
    let later = Execution {
        id: Uuid::new_v4().to_string(),
        attempt: review.execution.attempt + 1,
        ..review.execution.clone()
    };
    rt.emit(EventKind::Started {
        execution: later.clone(),
        message_sequences: None,
        fresh_restart: false,
    })
    .unwrap();
    rt.finish(&later, Ok((String::new(), "<ACCEPT>".into())))
        .unwrap();
    rt.replace_state(rt.store.load(&rt.state.run_id).unwrap())
        .unwrap();
    assert_eq!(rt.state.mode.compile_view().feedback.pending.len(), 2);
    rt.drain_feedback().unwrap();
    assert!(rt.state.mode.compile_view().feedback.counts.is_empty());
    assert_eq!(rt.state.nodes["owner"].status, "completed");
    let resolutions: Vec<_> = rt
        .state
        .events
        .iter()
        .filter_map(|event| match &event.kind {
            EventKind::FeedbackResolved {
                execution_id,
                disposition,
            } => Some((execution_id, disposition.as_str())),
            _ => None,
        })
        .collect();
    assert_eq!(
        resolutions,
        [
            (&review.execution.id, "superseded"),
            (&later.id, "accepted")
        ]
    );
}

#[test]
fn empty_feedback_receipt_cannot_queue_a_repair_or_spend_budget() {
    let (_temp, mut rt, review) = reviewing();
    let result = rt.finish(&review.execution, Ok((String::new(), " \r\n  <FEEDBACK>  \n".into()))).unwrap();
    assert!(result.is_none());
    rt.drain_feedback().unwrap();
    rt.store.check_replay_cuts(&rt.state, |_, state| {
        assert_eq!(state.nodes["review"].failure(), Some(FailureKind::Protocol));
        assert_eq!(state.nodes["owner"].status, "completed");
        assert!(state.mode.compile_view().feedback.pending.is_empty());
        assert!(state.mode.compile_view().feedback.counts.is_empty());
    });
}

#[test]
fn completion_cannot_override_the_admitted_reviewer_revision() {
    let (_temp, mut rt, review) = reviewing();
    let mut returned = review.execution.clone();
    returned.revision += 1;
    rt.finish(&returned, Ok((String::new(), "fix\n<FEEDBACK>".into())))
        .unwrap();
    assert_eq!(rt.state.nodes["review"].status, "completed");
    assert_eq!(rt.state.mode.compile_view().feedback.pending.len(), 1);
    assert_eq!(
        rt.state.mode.compile_view().feedback.pending[0].execution_id,
        review.execution.id
    );
    rt.drain_feedback().unwrap();
    assert_eq!(rt.state.mode.compile_view().feedback.counts["review->owner"], 1);
}

#[cfg(not(feature = "fixture"))]
#[test]
fn worker_receipt_cannot_disable_private_environment_evidence() {
    let (_temp, source, mut rt) = setup(true, single());
    rt.approve().unwrap();
    let job = rt.jobs().unwrap().remove(0);
    assert!(!job.in_source() && job.plan.environment.selected.is_some());
    let mut returned = job.execution.clone();
    returned.worktree = source.to_string_lossy().into_owned();
    rt.finish(
        &returned,
        Ok((job.execution.before.clone(), "unsealed".into())),
    )
    .unwrap();
    assert_eq!(rt.state.nodes["task"].status, "failed");
    assert!(rt.state.nodes["task"]
        .error
        .as_deref()
        .unwrap()
        .contains("Missing composite execution evidence"));
    assert!(rt.state.executions[0].after.is_none());
}

#[test]
fn workspace_conflict_and_its_recovery_authority_are_one_transaction() {
    let (_temp, _, mut rt) = setup(false, single());
    rt.approve().unwrap();
    let job = rt.jobs().unwrap().remove(0);
    let run = rt.state.run_id.clone();
    let cursor = rt.state.event_cursor();
    let db = Connection::open(rt.root.join("events.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_block AFTER INSERT ON events
        WHEN NEW.kind='blocked' BEGIN SELECT RAISE(ABORT, 'reject block'); END;",
    )
    .unwrap();
    let failed = |rt: &mut Runtime| {
        rt.finish(
            &job.execution,
            Err(ExecutionFailure::new(
                FailureKind::WorkspaceConflict,
                "resolve merge",
            )),
        )
    };
    assert!(failed(&mut rt).unwrap_err().contains("reject block"));
    for state in [&rt.state, &rt.store.load(&run).unwrap()] {
        assert_eq!(state.event_cursor(), cursor);
        assert_eq!(state.executions[0].status, "running");
        assert!(state.resolution_target("task").is_err());
    }
    db.execute_batch("DROP TRIGGER reject_block").unwrap();
    failed(&mut rt).unwrap();
    assert_eq!(
        rt.state.resolution_target("task").unwrap().id,
        job.execution.id
    );
    rt.store.check_replay_cuts(&rt.state, |cut, state| {
        assert_eq!(state.nodes["task"].status, "blocked", "cut {cut}");
        assert_eq!(
            state.resolution_target("task").unwrap().id,
            job.execution.id
        );
    });
}

#[test]
fn rolled_back_merger_failure_does_not_append_phantom_diagnostics() {
    let (_temp, _, mut rt) = setup(false, single());
    rt.approve().unwrap();
    let id = Uuid::new_v4().to_string();
    rt.emit(EventKind::MergerStarted {
        execution: serde_json::from_value(serde_json::json!({
            "id": id, "node":"merge:task", "mergerTarget": crate::model::MergerTarget::Node("task".into()), "revision":1, "attempt":1, "sessionId":id,
            "worktree":"work", "before":"base", "status":"running", "startedAt":1
        }))
        .unwrap(),
    })
    .unwrap();
    let output = "real model output\n";
    rt.emit(EventKind::Output {
        execution_id: id.clone(),
        text: output.into(),
    })
    .unwrap();
    let run = rt.state.run_id.clone();
    let db = Connection::open(rt.root.join("events.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_merger AFTER INSERT ON events
        WHEN NEW.kind='merger_failed' BEGIN SELECT RAISE(ABORT, 'reject merger'); END;",
    )
    .unwrap();
    assert!(rt.finish_merger(&id, Err("failed".into())).is_err());
    assert_eq!(
        rt.store
            .execution_log_page(&run, &id, 0, 4096)
            .unwrap()
            .content,
        output
    );
    assert_eq!(rt.state.mode.compile_view().mergers[0].output_bytes, output.len());
    db.execute_batch("DROP TRIGGER reject_merger").unwrap();
    rt.finish_merger(&id, Err("failed".into())).unwrap();
    let log = rt.store.execution_log_page(&run, &id, 0, 4096).unwrap();
    assert_eq!(log.content, format!("{output}\nMerger failed: failed\n"));
    rt.store.check_replay_cuts(&rt.state, |cut, state| {
        assert_eq!(state.mode.compile_view().mergers[0].status, "failed", "cut {cut}");
        assert_eq!(state.mode.compile_view().mergers[0].output_bytes, log.total_bytes);
        assert_eq!(state.mode.compile_view().mergers[0].metrics, rt.state.mode.compile_view().mergers[0].metrics);
    });
}
