use super::*;

#[test]
fn reviewed_execution_skips_failed_and_superseded_target_attempts() {
    let (_temp, _source, mut runtime) = configured(&["owner", "review"], 1);
    let make_exec = |id: &str, node: &str, status: &str| Execution {
        merger_target: None,
        id: id.into(),
        node: node.into(),
        revision: 1,
        attempt: 1,
        session_id: id.into(),
        worktree: "/private".into(),
        before: "base".into(),
        workspace_lineage: vec![],
        after: (status == "completed").then(|| format!("head-{id}")),
        input: None,
        result: None,
        status: status.into(),
        output: String::new(),
        output_bytes: 0,
        pid: None,
        started_at: 1,
        completed_at: Some(2),
        metrics: None,
    };
    runtime.state.executions.push(make_exec("owner-superseded", "owner", "completed"));
    runtime.state.superseded_execution_ids.push("owner-superseded".into());
    runtime.state.executions.push(make_exec("owner-ok", "owner", "completed"));
    runtime.state.executions.push(make_exec("owner-failed", "owner", "failed"));
    runtime.state.executions.push(make_exec("review-1", "review", "running"));
    assert_eq!(
        runtime
            .reviewed_execution("review-1", "owner")
            .map(|e| e.id.as_str()),
        Some("owner-ok")
    );
}

#[test]
fn feedback_waits_for_and_stops_running_doomed_node_merger() {
    let (_temp, _source, mut runtime) = configured(&["owner", "review", "sibling"], 1);
    let owner = runtime.jobs().unwrap().remove(0);
    execute(&mut runtime, &owner);
    let jobs = runtime.jobs().unwrap();
    let review = jobs.iter().find(|j| j.execution.node == "review").unwrap();
    execute(&mut runtime, review);
    let sibling = jobs.iter().find(|j| j.execution.node == "sibling").unwrap();
    runtime
        .finish(&sibling.execution, Err(ExecutionFailure::new(FailureKind::WorkspaceConflict, "Workspace composition blocked: conflict")))
        .unwrap();
    assert_eq!(runtime.state.nodes["sibling"].status, "blocked");
    let merger_id = Uuid::new_v4().to_string();
    let merger_owner = format!("{}:merger:{merger_id}", runtime.state.run_id);
    let _reservation =
        crate::process_control::OperationControl::reserve_merger(&merger_owner, &merger_id)
            .unwrap();
    let sibling_revision = runtime.state.nodes["sibling"].revision;
    runtime
        .emit(EventKind::MergerStarted {
            execution: Execution {
                merger_target: Some(crate::model::MergerTarget::Node("sibling".into())),
                id: merger_id.clone(),
                node: "merge:sibling".into(),
                revision: sibling_revision,
                attempt: 1,
                session_id: merger_id.clone(),
                worktree: sibling.execution.worktree.clone(),
                before: String::new(),
                workspace_lineage: vec![],
                after: None,
                input: None,
                result: None,
                status: "running".into(),
                output: String::new(),
                output_bytes: 0,
                pid: None,
                started_at: now(),
                completed_at: None,
                metrics: None,
            },
        })
        .unwrap();
    assert!(runtime.feedback_source_busy("review"));
    // drain_feedback must stop the doomed merge:sibling and defer invalidation until it settles.
    runtime.drain_feedback().unwrap();
    assert_eq!(runtime.state.mode.compile_view().feedback.pending.len(), 1);
    assert_eq!(runtime.state.nodes["owner"].status, "completed");
    assert!(
        crate::process_control::with_owner(&merger_owner, || {
            crate::process_control::check_current_owner_stop()
        })
        .is_err(),
        "doomed node merger must be signalled to stop"
    );
    // Once merge:sibling settles, drain_feedback applies invalidation cleanly.
    runtime
        .emit(EventKind::MergerFailed {
            execution_id: merger_id,
            error: "stopped".into(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
    assert!(!runtime.feedback_source_busy("review"));
    runtime.drain_feedback().unwrap();
    assert!(runtime.state.mode.compile_view().feedback.pending.is_empty());
    assert_eq!(runtime.state.nodes["owner"].status, "dirty");
    assert_eq!(runtime.state.nodes["sibling"].status, "dirty");
}

#[test]
fn feedback_batch_survives_restart_before_and_after_atomic_application() {
    let (_temp, _source, mut runtime) = configured(&["owner", "review_one", "review_two"], 1);
    let owner = runtime.jobs().unwrap().remove(0);
    execute(&mut runtime, &owner);
    history(&runtime, &owner, "OWNER HISTORY");
    let reviews = runtime.jobs().unwrap();
    for review in &reviews {
        execute(&mut runtime, review);
    }
    let root = runtime.root.clone();
    assert_eq!(runtime.state.mode.compile_view().feedback.pending.len(), 2);
    drop(runtime);
    let mut runtime = Runtime::open(&root).unwrap();
    runtime.recover_on_startup().unwrap();
    runtime.pause(false).unwrap();
    runtime.drain_feedback().unwrap();
    assert!(runtime.state.mode.compile_view().feedback.pending.is_empty());
    assert_eq!(runtime.state.nodes["owner"].status, "dirty");
    assert!(runtime.state.nodes["owner"]
        .instruction
        .contains("Read reports/audit.json."));
    assert_eq!(
        runtime
            .state
            .events
            .iter()
            .filter(|event| matches!(event.kind, EventKind::Invalidated { .. }))
            .count(),
        1
    );
    let counts = runtime.state.mode.compile_view().feedback.counts.clone();
    drop(runtime);
    let mut runtime = Runtime::open(&root).unwrap();
    runtime.recover_on_startup().unwrap();
    runtime.pause(false).unwrap();
    runtime.drain_feedback().unwrap();
    for review in &reviews {
        runtime
            .apply_feedback(
                &review.execution.node,
                "Read reports/audit.json.\n<FEEDBACK>",
            )
            .unwrap();
    }
    assert_eq!(runtime.state.mode.compile_view().feedback.counts, counts);
    assert!(
        runtime.0.jobs().unwrap().is_empty(),
        "private review results must be delivered before repair"
    );
    super::super::workspace_policy::deliver_batch(&mut runtime);
    let repair = runtime.jobs().unwrap().remove(0);
    execute(&mut runtime, &repair);
    assert!(Path::new(&repair.execution.worktree)
        .join("reports/review_one.txt")
        .exists());
    assert!(Path::new(&repair.execution.worktree)
        .join("reports/review_two.txt")
        .exists());
}

#[test]
fn feedback_batch_commit_failure_keeps_all_requests_and_budgets_unchanged() {
    let (_temp, _source, mut runtime) = configured(&["owner", "review_one", "review_two"], 1);
    let owner = runtime.jobs().unwrap().remove(0);
    execute(&mut runtime, &owner);
    for review in runtime.jobs().unwrap() {
        execute(&mut runtime, &review);
    }
    let db = rusqlite::Connection::open(runtime.root.join("events.sqlite")).unwrap();
    db.execute_batch("CREATE TRIGGER reject_batch BEFORE INSERT ON events WHEN NEW.kind='invalidated' BEGIN SELECT RAISE(ABORT, 'test batch failure'); END;").unwrap();
    assert!(runtime.drain_feedback().is_err());
    assert_eq!(runtime.state.mode.compile_view().feedback.pending.len(), 2);
    assert!(runtime.state.mode.compile_view().feedback.counts.is_empty());
    assert!(runtime.state.nodes["owner"].feedback_workspace.is_none());
    let replay = runtime.store.load(&runtime.state.run_id).unwrap();
    assert_eq!(replay.mode.compile_view().feedback.pending.len(), 2);
    assert!(replay.mode.compile_view().feedback.counts.is_empty());
    assert_eq!(replay.nodes["owner"].status, "completed");
    db.execute_batch("DROP TRIGGER reject_batch;").unwrap();
    runtime.drain_feedback().unwrap();
    assert_eq!(runtime.state.mode.compile_view().feedback.counts.len(), 2);
    assert_eq!(runtime.state.nodes["owner"].status, "dirty");
    assert_eq!(
        runtime
            .state
            .events
            .iter()
            .filter(|event| matches!(event.kind, EventKind::Invalidated { .. }))
            .count(),
        1
    );
}

#[test]
fn exhausted_sender_does_not_forward_instructions_or_consume_another_budget() {
    let (_temp, _source, mut runtime) = configured(&["owner", "review_one", "review_two"], 1);
    let owner = runtime.jobs().unwrap().remove(0);
    execute(&mut runtime, &owner);
    let reviews = runtime.jobs().unwrap();
    for review in &reviews {
        execute(&mut runtime, review);
    }
    runtime
        .emit(EventKind::Feedback {
            from: "review_two".into(),
            to: "owner".into(),
            accepted: false,
        })
        .unwrap();
    let repair = runtime.jobs().unwrap().remove(0);
    assert!(repair.feedback_workspace.is_none());
    assert!(repair.in_source());
    assert_eq!(repair.task.matches("Feedback:").count(), 1);
    assert!(repair.task.contains("Feedback:\nRead reports/audit.json."));
    assert_eq!(runtime.state.mode.compile_view().feedback.counts["review_two->owner"], 1);
    execute(&mut runtime, &repair);
    let path = Path::new(&repair.execution.worktree);
    assert!(path.join("reports/review_one.txt").exists());
    assert!(!path.join("reports/review_two.txt").exists(),
        "an exhausted sender is not an input to this repair");
    assert!(runtime
        .state
        .events
        .iter()
        .any(|event| matches!(&event.kind,
        EventKind::FeedbackExhausted { from, .. } if from == "review_two")));
}

#[test]
fn changed_target_generation_supersedes_old_parallel_feedback() {
    let (_temp, _source, mut runtime) = configured(&["owner", "review_one", "review_two"], 1);
    let owner = runtime.jobs().unwrap().remove(0);
    execute(&mut runtime, &owner);
    for review in runtime.jobs().unwrap() {
        execute(&mut runtime, &review);
    }
    runtime
        .intervene(
            "owner",
            "New owner request supersedes the reviewed generation",
        )
        .unwrap();
    runtime.drain_feedback().unwrap();
    assert!(runtime.state.mode.compile_view().feedback.pending.is_empty());
    assert!(runtime.state.mode.compile_view().feedback.counts.is_empty());
    assert!(runtime.state.nodes["owner"].feedback_workspace.is_none());
    assert_eq!(
        runtime
            .state
            .events
            .iter()
            .filter(|event| matches!(&event.kind,
        EventKind::FeedbackResolved { disposition, .. } if disposition == "superseded"))
            .count(),
        2
    );
}

#[test]
fn feedback_inputs_stay_reserved_without_managed_environments() {
    let (_temp, _source, mut runtime) = configured(&["owner", "review_one", "review_two"], 1);
    let owner = runtime.jobs().unwrap().remove(0);
    execute(&mut runtime, &owner);
    let reviews = runtime.jobs().unwrap();
    execute(&mut runtime, &reviews[0]);
    assert!(runtime.workspace_reserved(Path::new(&reviews[0].execution.worktree), None));
    execute(&mut runtime, &reviews[1]);
    runtime.drain_feedback().unwrap();
    for review in &reviews {
        assert!(runtime.allocation_workspace_reserved(
            Path::new(&review.execution.worktree),
            Some("unrelated")
        ));
        assert!(Path::new(&review.execution.worktree).is_dir());
    }
}

#[test]
fn parallel_acceptances_do_not_start_repair_or_consume_feedback_budget() {
    let (temp, _source, mut runtime) = configured(&["owner", "review_one", "review_two"], 1);
    let script = temp.path().join("agent.sh");
    let body = fs::read_to_string(&script)
        .unwrap()
        .replace("else verdict=FEEDBACK", "else verdict=ACCEPT");
    fs::write(&script, body).unwrap();
    let owner = runtime.jobs().unwrap().remove(0);
    execute(&mut runtime, &owner);
    for review in runtime.jobs().unwrap() {
        execute(&mut runtime, &review);
    }
    assert!(runtime.jobs().unwrap().is_empty());
    assert!(runtime.state.mode.compile_view().feedback.pending.is_empty());
    assert!(runtime.state.mode.compile_view().feedback.counts.is_empty());
    assert!(runtime.state.nodes["owner"].feedback_workspace.is_none());
    assert_eq!(runtime.state.mode.compile_view().publication.as_ref().unwrap().heads.len(), 2);
}

#[test]
fn batch_conflict_blocks_repair_preserves_sources_and_can_retry_with_merger() {
    let (temp, _source, mut runtime) = configured(&["owner", "review_one", "review_two"], 1);
    let script = temp.path().join("agent.sh");
    let original = fs::read_to_string(&script).unwrap();
    fs::write(
        &script,
        original.replace(
            "echo evidence > reports/audit.json",
            "echo evidence > reports/audit.json\n    echo \"$name\" > reports/conflict.txt",
        ),
    )
    .unwrap();
    let owner = runtime.jobs().unwrap().remove(0);
    execute(&mut runtime, &owner);
    history(&runtime, &owner, "OWNER HISTORY");
    let reviews = runtime.jobs().unwrap();
    for review in &reviews {
        execute(&mut runtime, review);
    }
    assert!(runtime.0.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "publishing");
    let publication = runtime.state.mode.compile_view().publication.clone().unwrap();
    let source = PathBuf::from(&publication.repository);
    let error = crate::graph_merge::merge_graph_scoped(&source, &publication.heads, &[], |_| {
        Err("resolver unavailable".into())
    })
    .unwrap_err();
    assert!(error.contains("resolver unavailable"));
    assert!(!source.join("reports").exists());
    runtime
        .emit(EventKind::PublicationFailed { error })
        .unwrap();
    assert!(runtime.0.jobs().unwrap().is_empty());
    assert_eq!(
        runtime
            .state
            .executions
            .iter()
            .filter(|e| e.node == "owner")
            .count(),
        1,
        "repair must not start on a failed publication"
    );
    for review in &reviews {
        let recorded = runtime
            .state
            .executions
            .iter()
            .find(|e| e.id == review.execution.id)
            .unwrap();
        assert_eq!(
            workspace::git(
                Path::new(&review.execution.worktree),
                &["rev-parse", "HEAD"]
            )
            .unwrap(),
            recorded.after.as_ref().unwrap().as_str()
        );
        assert!(
            workspace::repository_status(Path::new(&review.execution.worktree), &[])
                .unwrap()
                .is_empty()
        );
    }
    runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
    runtime.retry_publication().unwrap();
    let mut calls = 0;
    let head = crate::graph_merge::merge_graph_scoped(&source, &publication.heads, &[], |path| {
        calls += 1;
        fs::write(
            path.join("reports/conflict.txt"),
            "both review reports retained\n",
        )
        .map_err(|e| e.to_string())?;
        workspace::git(path, &["add", "-f", "reports/conflict.txt"]).map(|_| ())
    })
    .unwrap();
    assert_eq!(calls, 1);
    runtime
        .emit(EventKind::PublicationCompleted { head })
        .unwrap();
    let repair = runtime.jobs().unwrap().remove(0);
    assert!(repair.in_source());
    execute(&mut runtime, &repair);
    for file in ["review_one.txt", "review_two.txt", "conflict.txt"] {
        assert!(source.join("reports").join(file).is_file());
    }
    assert_eq!(
        fs::read_to_string(source.join("owner.txt")).unwrap().trim(),
        "fixed"
    );
}

#[test]
fn feedback_without_reviewed_execution_is_superseded_without_invalidating_the_target() {
    let (_temp, _source, mut runtime) = configured(&["owner", "review"], 1);
    let owner = runtime.jobs().unwrap().remove(0);
    execute(&mut runtime, &owner);
    let review = runtime.jobs().unwrap().remove(0);
    execute(&mut runtime, &review);
    let mut json = serde_json::to_value(&runtime.state.mode.compile_view().feedback.pending[0]).unwrap();
    json.as_object_mut().unwrap().remove("targetExecutionId");
    assert!(serde_json::from_value::<PendingFeedback>(json).is_err());
    let mut missing = runtime.state.mode.compile_view().feedback.pending[0].clone();
    missing.target_execution_id = None;
    assert!(!runtime.feedback_request_is_current(&missing));
    runtime.state.mode.compile_mut().feedback.pending[0] = missing;
    let before = serde_json::to_value(&runtime.state.nodes["owner"]).unwrap();
    runtime.drain_feedback().unwrap();
    assert_eq!(
        serde_json::to_value(&runtime.state.nodes["owner"]).unwrap(),
        before
    );
    assert!(runtime.state.mode.compile_view().feedback.pending.is_empty());
}

#[test]
fn publication_keeps_additional_senders_unrecorded_edits_out_of_source() {
    let (_temp, source, mut runtime) = configured(&["owner", "review_one", "review_two"], 1);
    let owner = runtime.jobs().unwrap().remove(0);
    execute(&mut runtime, &owner);
    let reviews = runtime.jobs().unwrap();
    for review in &reviews {
        execute(&mut runtime, review);
    }
    let late = Path::new(&reviews[1].execution.worktree).join("late.txt");
    fs::write(&late, "unrecorded").unwrap();
    let repair = runtime.jobs().unwrap().remove(0);
    assert!(repair.in_source());
    assert!(!source.join("late.txt").exists());
    assert_eq!(fs::read_to_string(late).unwrap(), "unrecorded");
    execute(&mut runtime, &repair);
    assert!(source.join("reports/review_one.txt").is_file());
    assert!(source.join("reports/review_two.txt").is_file());
}

#[test]
fn failed_batch_agent_keeps_its_prepared_workspace_and_partial_edits_on_retry() {
    let (temp, _source, mut runtime) = configured(&["owner", "review_one", "review_two"], 1);
    let script = temp.path().join("agent.sh");
    let original = fs::read_to_string(&script).unwrap();
    let owner = runtime.jobs().unwrap().remove(0);
    execute(&mut runtime, &owner);
    history(&runtime, &owner, "OWNER HISTORY");
    for review in runtime.jobs().unwrap() {
        execute(&mut runtime, &review);
    }
    let repair = runtime.jobs().unwrap().remove(0);
    fs::write(
        &script,
        original.replace(
            "echo fixed > .cache/owner",
            "echo fixed > .cache/owner\n      echo partial > partial.txt\n      exit 19",
        ),
    )
    .unwrap();
    let root = runtime.root.clone();
    let result = perform(
        &repair,
        &root,
        |_| {},
        |head| {
            runtime.emit(EventKind::Prepared {
                execution_id: repair.execution.id.clone(),
                head,
            })
        },
    );
    assert!(result.is_err());
    runtime.finish(&repair.execution, result).unwrap();
    append_pi_turn(&runtime, &repair, "OWNER REPAIR HISTORY");
    fs::write(&script, original).unwrap();
    runtime
        .intervene(
            "owner",
            "Continue the failed repair without losing partial work",
        )
        .unwrap();
    let retry = runtime.jobs().unwrap().remove(0);
    assert_eq!(retry.execution.worktree, repair.execution.worktree);
    assert!(retry.in_source());
    assert!(retry.retained_workspace().is_none());
    execute(&mut runtime, &retry);
    let path = Path::new(&retry.execution.worktree);
    assert_eq!(
        fs::read_to_string(path.join("partial.txt")).unwrap().trim(),
        "partial"
    );
    assert!(path.join("reports/review_one.txt").exists());
    assert!(path.join("reports/review_two.txt").exists());
}
