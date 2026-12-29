use super::*;

// A header alone represents a session that never received its opening input.
fn persist_private_opening(runtime: &Runtime, job: &Job) {
    let execution = &job.execution;
    let dir = runtime.root.join("sessions").join(&execution.id);
    fs::create_dir_all(&dir).unwrap();
    let header = serde_json::json!({
        "type": "session", "version": 3, "piNFormat": 1, "piNRunId": runtime.state.run_id,
        "id": execution.session_id, "cwd": execution.worktree,
    });
    let user = serde_json::json!({
        "type": "message", "id": "opening", "parentId": null,
        "message": {"role": "user", "content": job.task, "timestamp": execution.started_at, "piNTurnId":job.turn_id()},
    });
    let file = dir.join(format!("test_{}.jsonl", execution.session_id));
    fs::write(file, format!("{header}\n{user}\n")).unwrap();
}

#[cfg(feature = "fixture")]
#[test]
fn paused_private_nodes_resume_in_place_before_delivery_or_new_work() {
    for (git, paused_count, has_session) in [(true, 1, true), (false, 3, true), (false, 1, false)] {
        let producers = ["done", "failed", "a", "b", "c"];
        let mut plan = with_shared_join(private_graph(&producers, &[]), &producers);
        for id in ["child", "child2", "child3", "child4", "child5"] {
            plan.nodes.push(Node {
                id: id.into(), task: id.into(), isolated_workspace: Some(true),
            });
            // These children depend on the failed branch, not on the
            // paused peers. The shared reader independently needs all five.
            for from in ["done", "failed"] {
                plan.edges.push(Edge { from: from.into(), to: id.into(), feedback: false });
            }
        }
        let (_temp, source, mut runtime) = adaptive(git, plan, true, 5);
        let mut paused = Vec::new();
        for mut job in runtime.jobs().unwrap() {
            prepare_private(&mut runtime, &mut job);
            if ["a", "b", "c"][..paused_count].contains(&job.execution.node.as_str()) {
                let path = Path::new(&job.execution.worktree);
                fs::write(path.join("tracked.txt"), "unfinished staged edit").unwrap();
                workspace::git(path, &["add", "tracked.txt"]).unwrap();
                fs::write(path.join("partial.txt"), "unfinished untracked work").unwrap();
                fs::remove_file(path.join("deleted.txt")).unwrap();
                if has_session {
                    persist_private_opening(&runtime, &job);
                }
                paused.push(job.execution);
            } else if job.execution.node == "failed" {
                runtime
                    .finish(&job.execution, Err("provider failed".into()))
                    .unwrap();
            } else {
                finish_private(
                    &mut runtime,
                    &job,
                    &format!("{}.txt", job.execution.node),
                    "done",
                );
            }
        }
        let source_head = runtime.latest_source_head().to_owned();
        for (round, restart) in [false, true].into_iter().enumerate() {
            runtime.pause(true).unwrap();
            runtime.request_execution_stop(None).unwrap();
            for execution in &paused {
                runtime.finish(execution, Err(ExecutionFailure::new(FailureKind::UserPaused, "stopped"))).unwrap();
            }
            fs::write(source.join("external.txt"), format!("source edit {round}")).unwrap();
            if restart {
                let root = runtime.root.clone();
                drop(runtime);
                runtime = Runtime::open(&root).unwrap();
                runtime.recover_on_startup().unwrap();
            }
            runtime.pause(false).unwrap();
            let mut resumed = runtime.jobs().unwrap();
            assert_eq!(
                resumed.len(),
                paused_count,
                "Continue must dispatch paused nodes, not publish them"
            );
            assert!(runtime.state.mode.compile_view().batch_handoff.is_none());
            assert!(runtime.state.mode.compile_view().publication.is_none());
            assert_eq!(runtime.state.nodes["child"].status, "blocked");
            assert_eq!(runtime.state.nodes["failed"].status, "failed");
            assert!(!source.join("done.txt").exists());
            assert!(!source.join("partial.txt").exists());
            for job in &mut resumed {
                let previous = paused
                    .iter()
                    .find(|e| e.node == job.execution.node)
                    .unwrap();
                assert_ne!(job.execution.id, previous.id);
                assert_eq!(job.execution.attempt, previous.attempt);
                assert_eq!(job.execution.session_id, previous.session_id);
                assert_eq!(job.execution.worktree, previous.worktree);
                assert!(!job.in_source());
                assert!(job.fork_source().is_none());

                assert!(job.retained_workspace().is_some());
                assert_eq!(job.is_continuation(), has_session);
                assert_eq!(job.recovers_initial(), !has_session);
                let path = PathBuf::from(&job.execution.worktree);
                let head = workspace::git(&path, &["rev-parse", "HEAD"]).unwrap();
                let staged = workspace::git(&path, &["diff", "--cached"]).unwrap();
                prepare_private(&mut runtime, job);
                assert_eq!(workspace::git(&path, &["rev-parse", "HEAD"]).unwrap(), head);
                assert_eq!(
                    workspace::git(&path, &["diff", "--cached"]).unwrap(),
                    staged
                );
                assert_eq!(
                    fs::read_to_string(path.join("partial.txt")).unwrap(),
                    "unfinished untracked work"
                );
                assert!(!path.join("deleted.txt").exists());
                assert!(
                    !path.join("external.txt").exists(),
                    "source edits must not enter the retained batch"
                );
                assert_eq!(job.expected_source_head, source_head);
            }
            assert_eq!(runtime.latest_source_head(), source_head);
            assert_eq!(
                fs::read_to_string(source.join("external.txt")).unwrap(),
                format!("source edit {round}")
            );
            assert!(
                runtime.jobs().unwrap().is_empty(),
                "a failed dependency must still hold its children"
            );
            paused = resumed.into_iter().map(|job| job.execution).collect();
        }
        for execution in &paused {
            let head = workspace::snapshot_node_for_run(
                Path::new(&execution.worktree),
                &source,
                &execution.node,
                Some(&runtime.state.run_id),
            )
            .unwrap();
            runtime
                .finish(execution, Ok((head, "done".into())))
                .unwrap();
        }
        assert!(runtime.jobs().unwrap().is_empty());
        assert_eq!(
            runtime.state.phase, "needs_attention",
            "the reader still needs the failed producer"
        );
        assert!(runtime.state.mode.compile_view().publication.is_none());
        runtime.resume_node("failed").unwrap();
        let mut failed_retry = runtime.jobs().unwrap().remove(0);
        assert_eq!(failed_retry.execution.node, "failed");
        prepare_private(&mut runtime, &mut failed_retry);
        finish_private(&mut runtime, &failed_retry, "failed.txt", "done");
        assert!(runtime.jobs().unwrap().is_empty());
        assert_delivery(&runtime, &producers, &["reader"]);
        deliver_batch(&mut runtime);
        let mut children = runtime.jobs().unwrap();
        assert_eq!(children.len(), 5);
        let reader = children.remove(0);
        assert_eq!(reader.execution.node, "reader");
        assert!(runtime.jobs().unwrap().is_empty());
        finish_shared(&mut runtime, &reader, "verified");
        children.extend(runtime.jobs().unwrap());
        assert_eq!(children.len(), 5);
        assert_eq!(children[0].execution.node, "child");
        assert!(children.iter().all(|job| !job.in_source()));
        assert!(source.join("partial.txt").is_file());
        assert_eq!(
            fs::read_to_string(source.join("external.txt")).unwrap(),
            "source edit 1"
        );
        prepare_private(&mut runtime, &mut children[0]);
        assert_eq!(
            fs::read_to_string(Path::new(&children[0].execution.worktree).join("external.txt"))
                .unwrap(),
            "source edit 1",
            "a private consumer of a shared writer must collect current source files"
        );
    }
}

#[cfg(feature = "fixture")]
#[test]
fn paused_private_node_stop_holds_delivery_until_followup_finishes() {
    for (git, has_session, restart) in [
        (true, true, false),
        (false, true, true),
        (false, false, true),
    ] {
        let (_temp, source, mut runtime) = adaptive(
            git,
            with_shared_join(
                private_graph(&["a", "b", "c", "d", "later"], &[("b", "later")]),
                &["a", "c", "d", "later"],
            ),
            true,
            0,
        );
        let mut jobs = runtime.jobs().unwrap();
        for job in &mut jobs {
            prepare_private(&mut runtime, job);
        }
        let original = runtime
            .state
            .executions
            .iter()
            .find(|e| e.node == "a")
            .unwrap()
            .clone();
        let path = Path::new(&original.worktree);
        fs::write(path.join("tracked.txt"), "paused staged edit").unwrap();
        workspace::git(path, &["add", "tracked.txt"]).unwrap();
        fs::write(path.join("partial.txt"), "unfinished work").unwrap();
        fs::remove_file(path.join("deleted.txt")).unwrap();
        let staged = workspace::git(path, &["diff", "--cached"]).unwrap();
        if has_session {
            let job = jobs.iter().find(|job| job.execution.id == original.id).unwrap();
            persist_private_opening(&runtime, job);
        }
        runtime.request_execution_stop(Some("a")).unwrap();
        runtime.finish(&original, Err(ExecutionFailure::new(FailureKind::UserPaused, "stopped"))).unwrap();
        assert!(
            !runtime.state.paused,
            "node stop must not interrupt sibling workers"
        );
        assert!(runtime.jobs().unwrap().is_empty());
        for job in jobs.iter().filter(|j| j.execution.node != "a") {
            finish_private(
                &mut runtime,
                job,
                &format!("{}.txt", job.execution.node),
                "done",
            );
        }
        let mut later = runtime.jobs().unwrap().remove(0);
        assert_eq!(later.execution.node, "later");
        prepare_private(&mut runtime, &mut later);
        assert!(!Path::new(&later.execution.worktree).join("partial.txt").exists());
        finish_private(&mut runtime, &later, "later.txt", "done");
        assert!(runtime.jobs().unwrap().is_empty());
        assert!(
            runtime.state.mode.compile_view().publication.is_none(),
            "the shared reader still needs the stopped writer"
        );
        assert!(runtime.state.mode.compile_view().batch_handoff.is_none());
        assert_eq!(runtime.state.phase, "needs_attention");
        assert!(runtime.state.can_resume_node("a"));
        assert_eq!(runtime.state.nodes["later"].status, "completed");
        assert!(!source.join("later.txt").exists());
        assert!(!source.join("b.txt").exists());
        assert!(!source.join("partial.txt").exists());
        let root = runtime.root.clone();
        if restart {
            drop(runtime);
            runtime = Runtime::open(&root).unwrap();
            runtime.recover_on_startup().unwrap();
            assert!(runtime.jobs().unwrap().is_empty());
            assert!(runtime.state.mode.compile_view().publication.is_none());
        }
        runtime
            .intervene("a", "finish the unfinished work")
            .unwrap();
        runtime.intervene("a", "keep the staged changes").unwrap();
        let sequences: Vec<_> = runtime.state.nodes["a"]
            .pending_messages
            .iter()
            .map(|m| m.sequence)
            .collect();
        if restart {
            drop(runtime);
            runtime = Runtime::open(&root).unwrap();
            runtime.recover_on_startup().unwrap();
            assert_eq!(runtime.state.nodes["a"].pending_messages.len(), 2);
        }
        runtime.resume_after_intervention().unwrap();
        fs::write(source.join("external.txt"), "source edit during pause").unwrap();
        let mut resumed = runtime.jobs().unwrap();
        assert_eq!(
            resumed.len(),
            1,
            "a follow-up must resume the paused writer before any handoff"
        );
        let job = &mut resumed[0];
        assert_eq!(job.execution.node, "a");
        assert_eq!(job.execution.worktree, original.worktree);
        assert_eq!(job.execution.session_id, original.session_id);
        assert_eq!(
            job.execution.attempt,
            original.attempt + 1,
            "a new human turn still advances the logical attempt"
        );
        assert!(job.fork_source().is_none());
        assert!(job.retained_workspace().is_some());
        assert!(!job.in_source() && !job.is_continuation());
        assert_eq!(job.recovers_initial(), !has_session);
        assert!(
            job.task.contains("finish the unfinished work")
                && job.task.contains("keep the staged changes")
        );
        assert!(runtime.state.nodes["a"].pending_messages.is_empty());
        assert!(runtime.state.events.iter().any(|e| matches!(&e.kind,
            EventKind::Started { execution, message_sequences: Some(claim), .. }
                if execution.id == job.execution.id && claim == &sequences)));
        prepare_private(&mut runtime, job);
        assert_eq!(job.expected_source_head, original.before);
        assert_eq!(workspace::git(path, &["diff", "--cached"]).unwrap(), staged);
        assert_eq!(
            fs::read_to_string(path.join("partial.txt")).unwrap(),
            "unfinished work"
        );
        assert!(!path.join("deleted.txt").exists() && !path.join("external.txt").exists());
        assert!(runtime.jobs().unwrap().is_empty());
        assert_eq!(runtime.state.nodes["later"].status, "completed");
        assert!(runtime.state.mode.compile_view().publication.is_none());
        finish_private(&mut runtime, job, "a.txt", "done");
        assert!(runtime.jobs().unwrap().is_empty());
        assert!(runtime
            .state
            .mode.compile_view().batch_handoff
            .as_ref()
            .unwrap()
            .recovery_execution_ids
            .is_empty());
        assert_delivery(&runtime, &["a", "b", "c", "d", "later"], &["reader"]);
        deliver_batch(&mut runtime);
        finish_reader(&mut runtime);
        assert!(source.join("partial.txt").is_file() && source.join("b.txt").is_file());
        assert_eq!(
            fs::read_to_string(source.join("external.txt")).unwrap(),
            "source edit during pause"
        );
        assert!(source.join("later.txt").is_file());
        assert!(runtime.jobs().unwrap().is_empty());
    }
}

#[cfg(feature = "fixture")]
#[test]
fn private_followup_runs_beside_disjoint_publication_without_changing_its_inputs() {
    for (finish_first, restart) in [(false, false), (true, false), (false, true)] {
        let (_temp, source, mut runtime) =
            adaptive(false, private_graph(&["a", "b", "c", "d"], &[]), true, 0);
        let mut jobs = runtime.jobs().unwrap();
        for job in &mut jobs {
            prepare_private(&mut runtime, job);
            if job.execution.node != "a" {
                finish_private(
                    &mut runtime,
                    job,
                    &format!("{}.txt", job.execution.node),
                    "done",
                );
            }
        }
        let original = runtime
            .state
            .executions
            .iter()
            .find(|e| e.node == "a")
            .unwrap()
            .clone();
        fs::write(
            Path::new(&original.worktree).join("partial.txt"),
            "unfinished",
        )
        .unwrap();
        runtime.request_execution_stop(Some("a")).unwrap();
        runtime.finish(&original, Err(ExecutionFailure::new(FailureKind::UserPaused, "stopped"))).unwrap();
        // Only completed, independent terminals are eligible. Recovery must
        // not be appended to their receipt, even when the last writer stopped.
        assert!(runtime.emit(EventKind::BatchHandoffRequested {
            recovery_execution_ids: vec![original.id.clone()],
            consumers: vec![],
        }).is_err());
        assert!(runtime.jobs().unwrap().is_empty());
        assert_delivery(&runtime, &["b", "c", "d"], &[]);
        let heads = runtime.state.mode.compile_view().publication.as_ref().unwrap().heads.clone();
        assert!(runtime.intervene("b", "unsafe input writer").is_err());
        assert!(
            runtime
                .edit_node_message("a", &original.id, "a", "rewrite history", None)
                .is_err(),
            "history edits cannot borrow the disjoint follow-up exception"
        );
        runtime.intervene("a", "finish independently").unwrap();
        runtime.intervene("a", "second turn").unwrap();
        assert_eq!(runtime.state.phase, "publishing");
        assert_eq!(runtime.state.mode.compile_view().publication.as_ref().unwrap().heads, heads);
        let replay = runtime.store.load(&runtime.state.run_id).unwrap();
        assert_eq!(replay.phase, "publishing");
        assert_eq!(replay.nodes["a"].pending_messages.len(), 2);
        let mut resumed = runtime.jobs().unwrap();
        assert_eq!(
            resumed.len(),
            1,
            "independent private follow-up must not wait for publication"
        );
        let job = &mut resumed[0];
        assert_eq!(job.execution.worktree, original.worktree);
        assert!(!job.in_source());
        prepare_private(&mut runtime, job);
        assert_eq!(runtime.state.phase, "publishing");
        assert_eq!(runtime.state.mode.compile_view().publication.as_ref().unwrap().heads, heads);
        assert!(runtime.jobs().unwrap().is_empty());
        if restart {
            let root = runtime.root.clone();
            drop(runtime);
            runtime = Runtime::open(&root).unwrap();
            runtime.recover_on_startup().unwrap();
            assert_eq!(runtime.state.phase, "publication_failed");
            assert!(runtime.state.paused);
            assert_eq!(runtime.state.mode.compile_view().publication.as_ref().unwrap().heads, heads);
            assert_eq!(runtime.state.nodes["a"].status, "failed");
            assert!(
                runtime.state.nodes["a"].pending_messages.is_empty(),
                "claimed turns must not be resent after a crash"
            );
            assert!(runtime.jobs().unwrap().is_empty());
            assert!(Path::new(&original.worktree).join("partial.txt").is_file());
            assert!(!source.join("partial.txt").exists());
            continue;
        }
        if finish_first {
            finish_private(&mut runtime, job, "a.txt", "done");
            assert_eq!(runtime.state.phase, "publishing");
            assert_eq!(runtime.state.mode.compile_view().publication.as_ref().unwrap().heads, heads);
        }
        deliver_batch(&mut runtime);
        runtime.cleanup_worktrees().unwrap();
        assert!(
            Path::new(&original.worktree).is_dir(),
            "first delivery cannot reclaim a live or undelivered result"
        );
        assert!(!source.join("partial.txt").exists());
        if !finish_first {
            finish_private(&mut runtime, job, "a.txt", "done");
        }
        assert!(runtime.jobs().unwrap().is_empty());
        deliver_batch(&mut runtime);
        assert!(source.join("partial.txt").exists());
        assert!(runtime.jobs().unwrap().is_empty());
        assert_eq!(runtime.state.phase, "completed");
    }
}

#[cfg(feature = "fixture")]
#[test]
fn failed_private_retries_keep_partial_work_and_successful_siblings_private_across_restart() {
    for (git, has_session, recovery) in [
        (true, true, "node"),
        (false, true, "run"),
        (false, false, "message"),
    ] {
        let (_temp, source, mut runtime) = adaptive(
            git,
            with_shared_join(
                private_graph(&["a", "b", "c", "d", "child"], &[("b", "child")]),
                &["a", "c", "d", "child"],
            ),
            true,
            0,
        );
        let mut jobs = runtime.jobs().unwrap();
        for job in &mut jobs {
            prepare_private(&mut runtime, job);
            if job.execution.node != "a" {
                finish_private(
                    &mut runtime,
                    job,
                    &format!("{}.txt", job.execution.node),
                    "done",
                );
            }
        }
        let original = runtime
            .state
            .executions
            .iter()
            .find(|e| e.node == "a")
            .unwrap()
            .clone();
        let path = Path::new(&original.worktree);
        fs::write(path.join("committed.txt"), "agent commit before failure").unwrap();
        workspace::git(path, &["add", "committed.txt"]).unwrap();
        workspace::git(path, &["commit", "-qm", "agent work"]).unwrap();
        let head = workspace::git(path, &["rev-parse", "HEAD"]).unwrap();
        fs::write(path.join("tracked.txt"), "unfinished staged work").unwrap();
        workspace::git(path, &["add", "tracked.txt"]).unwrap();
        fs::write(path.join("partial.txt"), "unfinished untracked work").unwrap();
        fs::write(path.join(".gitignore"), "ignored.txt\n").unwrap();
        fs::write(path.join("ignored.txt"), "unfinished ignored work").unwrap();
        fs::remove_file(path.join("deleted.txt")).unwrap();
        let staged = workspace::git(path, &["diff", "--cached"]).unwrap();
        if has_session {
            persist_private_opening(&runtime, jobs.iter().find(|j| j.execution.id == original.id).unwrap());
        }
        runtime
            .finish(&original, Err("unknown provider failure".into()))
            .unwrap();
        let mut child = runtime.jobs().unwrap().remove(0);
        assert_eq!(child.execution.node, "child");
        prepare_private(&mut runtime, &mut child);
        assert!(Path::new(&child.execution.worktree).join("b.txt").is_file());
        finish_private(&mut runtime, &child, "child.txt", "done");
        let root = runtime.root.clone();
        let mut previous = original.clone();
        for round in 0..2 {
            assert!(runtime.jobs().unwrap().is_empty());
            assert_eq!(runtime.state.phase, "needs_attention");
            assert!(runtime.state.mode.compile_view().publication.is_none() && runtime.state.mode.compile_view().batch_handoff.is_none());
            assert_eq!(runtime.state.nodes["child"].status, "completed");
            assert_eq!(runtime.state.nodes["b"].status, "completed");
            for file in [
                "b.txt",
                "c.txt",
                "partial.txt",
                "committed.txt",
                "ignored.txt",
            ] {
                assert!(
                    !source.join(file).exists(),
                    "a failed batch must not leak any member to source"
                );
            }
            assert!(source.join("deleted.txt").exists());
            drop(runtime);
            runtime = Runtime::open(&root).unwrap();
            runtime.recover_on_startup().unwrap();
            match recovery {
                "node" => runtime.resume_node("a").unwrap(),
                "run" => runtime.pause(false).unwrap(),
                _ => {
                    runtime
                        .intervene("a", "finish the task before delivery")
                        .unwrap();
                    runtime.resume_after_intervention().unwrap();
                }
            }
            // The queued retry must survive a second restart without a handoff.
            drop(runtime);
            runtime = Runtime::open(&root).unwrap();
            runtime.recover_on_startup().unwrap();
            runtime.resume_scheduling().unwrap();
            fs::write(source.join("external.txt"), "source edit while recovering").unwrap();
            let mut retry = runtime.jobs().unwrap().remove(0);
            assert_eq!(retry.execution.node, "a");
            assert_eq!(retry.execution.worktree, original.worktree);
            assert_eq!(retry.execution.session_id, original.session_id);
            assert_eq!(retry.execution.attempt, previous.attempt + 1);
            assert!(!retry.in_source());
            assert!(retry.fork_source().is_none());
            assert!(retry.retained_workspace().is_some());
            assert_eq!(retry.recovers_initial(), !has_session);
            prepare_private(&mut runtime, &mut retry);
            assert_eq!(
                retry.expected_source_head,
                if round == 0 { &original.before } else { &head }.as_str()
            );
            assert_eq!(workspace::git(path, &["rev-parse", "HEAD"]).unwrap(), head);
            assert_eq!(workspace::git(path, &["diff", "--cached"]).unwrap(), staged);
            assert!(path.join("partial.txt").exists() && path.join("ignored.txt").exists());
            assert!(!path.join("deleted.txt").exists() && !path.join("external.txt").exists());
            assert!(runtime.jobs().unwrap().is_empty());
            assert!(!source.join("child.txt").exists());
            assert_eq!(runtime.state.nodes["child"].status, "completed");
            assert_eq!(runtime.state.nodes["a"].status, "running");
            assert_eq!(runtime.state.nodes["reader"].status, "waiting");
            assert!(runtime.state.mode.compile_view().publication.is_none());
            previous = retry.execution.clone();
            if round == 0 {
                runtime
                    .finish(&retry.execution, Err("protocol failure on retry".into()))
                    .unwrap();
            } else {
                finish_private(&mut runtime, &retry, "a.txt", "done");
            }
        }
        assert!(runtime.jobs().unwrap().is_empty());
        assert_eq!(runtime.state.mode.compile_view().publication.as_ref().unwrap().heads.len(), 5);
        assert!(runtime
            .state
            .mode.compile_view().batch_handoff
            .as_ref()
            .unwrap()
            .recovery_execution_ids
            .is_empty());
        assert_delivery(&runtime, &["a", "b", "c", "d", "child"], &["reader"]);
        deliver_batch(&mut runtime);
        finish_reader(&mut runtime);
        for file in [
            "a.txt",
            "b.txt",
            "c.txt",
            "partial.txt",
            "committed.txt",
            "ignored.txt",
            "external.txt",
        ] {
            assert!(
                source.join(file).exists(),
                "completed batch must deliver every successful member: {file}"
            );
        }
        assert!(!source.join("deleted.txt").exists());

        assert_eq!(
            runtime
                .state
                .events
                .iter()
                .filter(|e| matches!(e.kind, EventKind::PublicationCompleted { .. }))
                .count(),
            1
        );
        assert_eq!(
            runtime
                .state
                .executions
                .iter()
                .filter(|e| e.node == "b" || e.node == "c")
                .count(),
            2
        );
        assert!(source.join("child.txt").exists());
        assert!(runtime.jobs().unwrap().is_empty());
        assert_eq!(runtime.state.executions.iter().filter(|e| e.node == "child").count(), 1);
    }
}

#[cfg(feature = "fixture")]
#[test]
fn failed_private_retry_rejects_missing_or_rewritten_work_without_borrowing_sibling_slots() {
    for missing in [true, false] {
        let names = ["a", "b", "c", "d"];
        let (temp, source, mut runtime) =
            adaptive(true, with_shared_join(private_graph(&names, &[]), &names), true, 0);
        let mut jobs = runtime.jobs().unwrap();
        for job in &mut jobs {
            prepare_private(&mut runtime, job);
            if job.execution.node == "a" {
                fs::write(
                    Path::new(&job.execution.worktree).join("partial.txt"),
                    "preserve me",
                )
                .unwrap();
                runtime
                    .finish(&job.execution, Err("provider failed".into()))
                    .unwrap();
            } else {
                finish_private(
                    &mut runtime,
                    job,
                    &format!("{}.txt", job.execution.node),
                    "done",
                );
            }
        }
        let original = runtime
            .state
            .executions
            .iter()
            .find(|e| e.node == "a")
            .unwrap()
            .clone();
        let path = Path::new(&original.worktree);
        let head = workspace::git(path, &["rev-parse", "HEAD"]).unwrap();
        let parked = temp.path().join("parked");
        if missing {
            fs::rename(path, &parked).unwrap();
        } else {
            let tree = workspace::git(path, &["rev-parse", "HEAD^{tree}"]).unwrap();
            let rewritten =
                workspace::git(path, &["commit-tree", &tree, "-m", "unrelated root"]).unwrap();
            workspace::git(path, &["reset", "--soft", &rewritten]).unwrap();
        }
        for _ in 0..2 {
            assert!(runtime.jobs().unwrap().is_empty());
            assert!(runtime.state.mode.compile_view().publication.is_none());
            runtime.resume_node("a").unwrap();
            let retry = runtime.jobs().unwrap().remove(0);
            assert_eq!(
                retry.execution.worktree, original.worktree,
                "damaged recovery must never adopt a sibling's slot"
            );
            let error = perform_with_merger(
                &retry,
                &runtime.root,
                |_| {},
                |_| Ok(()),
                |_| Err("unexpected merger".into()),
            )
            .unwrap_err();
            assert!(
                error.as_str().contains("missing or reassigned") || error.as_str().contains("prepared Git history"),
                "{error}"
            );
            runtime.finish(&retry.execution, Err(error)).unwrap();
            assert!(!source.join("partial.txt").exists() && !source.join("b.txt").exists());
            let root = runtime.root.clone();
            drop(runtime);
            runtime = Runtime::open(&root).unwrap();
            runtime.recover_on_startup().unwrap();
            runtime.resume_scheduling().unwrap();
        }
        if missing {
            fs::rename(parked, path).unwrap();
        } else {
            workspace::git(path, &["reset", "--soft", &head]).unwrap();
        }
        runtime.resume_node("a").unwrap();
        let mut retry = runtime.jobs().unwrap().remove(0);
        prepare_private(&mut runtime, &mut retry);
        assert_eq!(
            fs::read_to_string(path.join("partial.txt")).unwrap(),
            "preserve me"
        );
        finish_private(&mut runtime, &retry, "a.txt", "done");
        runtime.jobs().unwrap();
        assert_delivery(&runtime, &names, &["reader"]);
        deliver_batch(&mut runtime);
        finish_reader(&mut runtime);
        assert!(source.join("partial.txt").exists() && source.join("b.txt").exists());
    }
}

// The last execution owns its recorded slot, not a junction substituted
// after admission. Its hidden Git metadata still exists after the swap.
fn redirected_private_slot(resolve: bool) {
    let (temp, source, mut runtime) =
        adaptive(false, private_graph(&["peer", "target"], &[]), true, 2);
    let mut jobs = runtime.jobs().unwrap();
    let (peer, target) = jobs.split_at_mut(1);
    let (peer, target) = (&mut peer[0], &mut target[0]);
    prepare_private(&mut runtime, peer);
    prepare_private(&mut runtime, target);
    let slot = Path::new(&target.execution.worktree);
    let other = Path::new(&peer.execution.worktree);
    fs::write(other.join("peer.txt"), "peer partial").unwrap();
    fs::write(slot.join("mine.txt"), "own partial").unwrap();
    let retry = if resolve {
        runtime.finish(&peer.execution, Err("failed".into())).unwrap();
        runtime.finish(&target.execution, Err(ExecutionFailure::new(
            FailureKind::WorkspaceConflict, "Workspace composition blocked",
        ))).unwrap();
        None
    } else {
        runtime.finish(&target.execution, Err("failed".into())).unwrap();
        runtime.resume_node("target").unwrap();
        let retry = runtime.jobs().unwrap().remove(0);
        assert!(retry.retained_workspace().is_some());
        assert_eq!(retry.execution.worktree, target.execution.worktree);
        assert_eq!(runtime.state.nodes["peer"].status, "running");
        Some(retry)
    };
    let parked = temp.path().join("parked");
    let index = workspace::private_git_dir(slot).unwrap().join("index");
    let before = fs::read(&index).unwrap();
    let head = workspace::git(slot, &["rev-parse", "HEAD"]).unwrap();
    let peer_index = workspace::private_git_dir(other).unwrap().join("index");
    let peer_before = fs::read(&peer_index).unwrap();
    fs::rename(slot, &parked).unwrap();
    crate::path_safety::directory_link(other, slot);
    let error = if let Some(retry) = retry {
        perform_with_merger(
            &retry, &runtime.root, |_| {},
            |_| Err("redirected workspace reached Prepared".into()),
            |_| Err("unexpected merger".into()),
        ).unwrap_err().into_message()
    } else {
        runtime.resolved("target").unwrap_err()
    };
    crate::path_safety::remove_directory_link(slot);
    fs::rename(&parked, slot).unwrap();
    assert!(error.contains("redirected private workspace"), "{error}");
    assert_eq!(workspace::git(slot, &["rev-parse", "HEAD"]).unwrap(), head);
    assert_eq!(fs::read(&index).unwrap(), before);
    assert_eq!(fs::read(peer_index).unwrap(), peer_before);
    assert_eq!(fs::read_to_string(slot.join("mine.txt")).unwrap(), "own partial");
    assert_eq!(fs::read_to_string(other.join("peer.txt")).unwrap(), "peer partial");
    assert!(!source.join("peer.txt").exists() && !other.join("mine.txt").exists());
    assert!(!runtime.state.events.iter().any(|e| matches!(e.kind, EventKind::WorkspaceResolved { .. })));
}

#[test]
fn redirected_private_retry_cannot_borrow_a_live_writer() {
    redirected_private_slot(false);
}

#[test]
fn redirected_private_resolution_cannot_import_a_failed_peers_work() {
    redirected_private_slot(true);
}

#[cfg(feature = "fixture")]
#[test]
fn crash_before_private_preparation_holds_successful_siblings_and_retries_in_the_same_slot() {
    let (_temp, source, mut runtime) = adaptive(false, private_graph(&["a", "b", "c", "d"], &[]), true, 0);
    let mut jobs = runtime.jobs().unwrap();
    let original = jobs[0].execution.clone();
    assert_eq!(original.node, "a");
    for job in &mut jobs[1..] {
        prepare_private(&mut runtime, job);
        finish_private(
            &mut runtime,
            job,
            &format!("{}.txt", job.execution.node),
            "done",
        );
    }
    let root = runtime.root.clone();
    drop(runtime);
    let mut runtime = Runtime::open(&root).unwrap();
    runtime.recover_on_startup().unwrap();
    assert_eq!(runtime.state.nodes["a"].status, "failed");
    assert!(runtime.state.paused && runtime.state.mode.compile_view().publication.is_none());
    runtime.pause(false).unwrap();
    let mut retry = runtime.jobs().unwrap().remove(0);
    assert_eq!(retry.execution.worktree, original.worktree);
    assert_eq!(retry.execution.session_id, original.session_id);
    assert!(retry.recovers_initial() && !retry.in_source());
    assert!(!source.join("b.txt").exists());
    prepare_private(&mut runtime, &mut retry);
    finish_private(&mut runtime, &retry, "a.txt", "done");
    runtime.jobs().unwrap();
    assert_eq!(runtime.state.mode.compile_view().publication.as_ref().unwrap().heads.len(), 4);
    deliver_batch(&mut runtime);
    assert!(source.join("a.txt").exists() && source.join("b.txt").exists());
}

#[cfg(feature = "fixture")]
#[test]
fn failed_private_batch_runs_independent_forks_and_joins_but_holds_delivery() {
    let (_temp, source, mut runtime) = adaptive(
        false,
        with_shared_join(
            private_graph(
                &["a", "b", "c", "d", "x", "y", "z", "join"],
                &[("b", "x"), ("b", "y"), ("c", "z"), ("x", "join"), ("y", "join")],
            ),
            &["a", "d", "z", "join"],
        ),
        true,
        0,
    );
    let mut failed = Vec::new();
    for mut job in runtime.jobs().unwrap() {
        prepare_private(&mut runtime, &mut job);
        if job.execution.node != "b" {
            failed.push(job.execution.clone());
            fs::write(
                Path::new(&job.execution.worktree)
                    .join(format!("partial-{}.txt", job.execution.node)),
                "retained",
            )
            .unwrap();
            runtime
                .finish(&job.execution, Err("provider failed".into()))
                .unwrap();
        } else {
            finish_private(
                &mut runtime,
                &job,
                &format!("{}.txt", job.execution.node),
                "done",
            );
        }
    }
    let mut children = runtime.jobs().unwrap();
    assert_eq!(children.len(), 2);
    assert_eq!(runtime.state.nodes["z"].status, "blocked");
    for child in &mut children {
        prepare_private(&mut runtime, child);
        let file = format!("{}.txt", child.execution.node);
        finish_private(&mut runtime, child, &file, "done");
    }
    let mut join = runtime.jobs().unwrap().remove(0);
    assert_eq!(join.execution.node, "join");
    prepare_private(&mut runtime, &mut join);
    let path = Path::new(&join.execution.worktree);
    assert!(path.join("x.txt").is_file() && path.join("y.txt").is_file());
    assert!(!path.join("partial-a.txt").exists());
    finish_private(&mut runtime, &join, "join.txt", "done");
    for previous in &failed {
        assert!(runtime.jobs().unwrap().is_empty());
        assert_eq!(runtime.state.phase, "needs_attention");
        assert!(runtime.state.mode.compile_view().publication.is_none());
        assert_eq!(runtime.state.nodes["join"].status, "completed");
        assert!(!source.join("join.txt").exists());
        assert!(!source.join("b.txt").exists());
        runtime.resume_node(&previous.node).unwrap();
        let mut retry = runtime.jobs().unwrap().remove(0);
        assert_eq!(retry.execution.node, previous.node);
        assert_eq!(retry.execution.worktree, previous.worktree);
        prepare_private(&mut runtime, &mut retry);
        assert_eq!(
            fs::read_to_string(
                Path::new(&retry.execution.worktree).join(format!("partial-{}.txt", previous.node))
            )
            .unwrap(),
            "retained"
        );
        finish_private(
            &mut runtime,
            &retry,
            &format!("{}.txt", previous.node),
            "done",
        );
        if previous.node == "c" {
            assert_eq!(runtime.state.nodes["d"].status, "failed");
            let mut z = runtime.jobs().unwrap().remove(0);
            assert_eq!(z.execution.node, "z");
            assert!(z.inherits_workspace());
            prepare_private(&mut runtime, &mut z);
            finish_private(&mut runtime, &z, "z.txt", "done");
        }
    }
    assert!(runtime.jobs().unwrap().is_empty());
    assert_delivery(&runtime, &["a", "b", "c", "d", "x", "y", "z", "join"], &["reader"]);
    deliver_batch(&mut runtime);
    finish_reader(&mut runtime);
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "completed");
    for file in ["a.txt", "b.txt", "c.txt", "partial-a.txt", "partial-c.txt", "join.txt", "z.txt"] {
        assert!(source.join(file).exists());
    }
}

#[cfg(feature = "fixture")]
#[test]
fn retry_of_a_private_standalone_followup_does_not_trigger_graph_review() {
    let (_temp, source, mut runtime) = adaptive(false, private_graph(&["root"], &[]), true, 0);
    let mut root = runtime.jobs().unwrap().remove(0);
    prepare_private(&mut runtime, &mut root);
    finish_private(&mut runtime, &root, "initial-root.txt", "done");
    assert!(runtime.jobs().unwrap().is_empty());
    deliver_batch(&mut runtime);
    assert!(runtime.jobs().unwrap().is_empty());
    let names = ["root", "a", "b", "c"];
    runtime.revise_graph(planned(&names, &names, &[]), PlanningSummary::default()).unwrap();
    let jobs = runtime.jobs().unwrap();
    assert_eq!(jobs.len(), 3);
    for mut job in jobs {
        prepare_private(&mut runtime, &mut job);
        finish_private(&mut runtime, &job, &format!("initial-{}.txt", job.execution.node), "done");
    }
    assert!(runtime.jobs().unwrap().is_empty());
    deliver_batch(&mut runtime);
    assert!(runtime.jobs().unwrap().is_empty());
    assert!(runtime.take_shared_workspace_review().unwrap().is_some());
    for name in ["root", "a", "b", "c"] {
        runtime.intervene(name, "standalone follow-up").unwrap();
    }
    for mut job in runtime.jobs().unwrap() {
        prepare_private(&mut runtime, &mut job);
        if job.execution.node == "root" {
            fs::write(
                Path::new(&job.execution.worktree).join("partial-root.txt"),
                "retained",
            )
            .unwrap();
            runtime
                .finish(&job.execution, Err("provider failed".into()))
                .unwrap();
        } else {
            finish_private(
                &mut runtime,
                &job,
                &format!("{}.txt", job.execution.node),
                "done",
            );
        }
    }
    assert!(runtime.jobs().unwrap().is_empty());
    assert_delivery(&runtime, &["a", "b", "c"], &[]);
    deliver_batch(&mut runtime);
    assert!(!source.join("partial-root.txt").exists());
    assert!(runtime.jobs().unwrap().is_empty());
    assert!(runtime.take_shared_workspace_review().unwrap().is_none());
    runtime.resume_node("root").unwrap();
    let mut retry = runtime.jobs().unwrap().remove(0);
    assert!(!retry.in_source());
    prepare_private(&mut runtime, &mut retry);
    assert!(runtime.state.is_standalone(&retry.execution));
    assert!(Path::new(&retry.execution.worktree).join("partial-root.txt").is_file());
    finish_private(&mut runtime, &retry, "root.txt", "done");
    assert!(runtime.jobs().unwrap().is_empty());
    assert_delivery(&runtime, &["root"], &[]);
    deliver_batch(&mut runtime);
    assert!(source.join("partial-root.txt").is_file());
    runtime.jobs().unwrap();
    assert_eq!(runtime.state.phase, "completed");
    assert!(runtime.take_shared_workspace_review().unwrap().is_none());
}

#[cfg(feature = "fixture")]
#[test]
fn editing_completed_graph_node_branches_session_and_keeps_source_direct() {
    check_completed_edit(false);
    check_completed_edit(true);
}

fn check_completed_edit(private: bool) {
    let mut plan = private_graph(&["a", "b", "c", "d"], &[]);
    plan.nodes[0].isolated_workspace = Some(private);
    let (_temp, source, mut runtime) = adaptive(true, plan, true, 4);
    let mut jobs = runtime.jobs().unwrap();
    for job in &mut jobs {
        if !private && job.execution.node == "a" {
            fs::write(source.join("a.txt"), "original").unwrap();
            finish_shared(&mut runtime, job, "done");
            continue;
        }
        prepare_private(&mut runtime, job);
        finish_private(
            &mut runtime,
            job,
            &format!("{}.txt", job.execution.node),
            "done",
        );
    }
    assert!(runtime.jobs().unwrap().is_empty());
    deliver_batch(&mut runtime);
    runtime.jobs().unwrap();
    assert_eq!(runtime.state.phase, "completed");
    // Claim the initial Run's review so we verify the subsequent human history
    // edit does not trigger a second post-task review.
    assert!(runtime.take_shared_workspace_review().unwrap().is_some());

    let exec_a = runtime
        .state
        .executions
        .iter()
        .find(|e| e.node == "a")
        .unwrap()
        .clone();
    let session_dir = runtime.root.join("sessions").join(&exec_a.id);
    fs::create_dir_all(&session_dir).unwrap();
    let session_file = session_dir.join(format!("test_{}.jsonl", exec_a.session_id));
    let history = [
        serde_json::json!({"type":"session", "version":3, "piNFormat":1, "piNRunId":runtime.state.run_id, "id":exec_a.session_id, "cwd":exec_a.worktree}),
        serde_json::json!({"type":"message", "id":"m1", "parentId":null, "message":{"role":"user", "content":"a", "timestamp":exec_a.started_at}}),
        serde_json::json!({"type":"message", "id":"a1", "parentId":"m1", "message":{"role":"assistant", "content":[]}}),
    ]
    .iter()
    .map(|entry| format!("{entry}\n"))
    .collect::<String>();
    fs::write(&session_file, &history).unwrap();
    runtime.cleanup_worktrees().unwrap();
    assert_eq!(Path::new(&exec_a.worktree).exists(), !private);
    let published = runtime.state.mode.compile_view().published.heads.clone();
    let delivered = runtime.state.mode.compile_view().published.head.clone().unwrap();
    fs::write(source.join("a.txt"), "user edit after publication").unwrap();
    let original_a = fs::read_to_string(source.join("a.txt")).unwrap();

    runtime
        .edit_node_message("a", &exec_a.id, "a", "edited a", None)
        .unwrap();
    assert!(
        matches!(
            &runtime.state.events.last().unwrap().kind,
            EventKind::ConversationEdited {
                target,
                source_direct: true,
                first_turn: true,
                ..
            } if target == "a"
        ),
        "editing a completed Graph node must emit ConversationEdited with source_direct=true"
    );
    assert!(
        runtime.state.superseded_execution_ids.contains(&exec_a.id),
        "abandoned execution must be superseded"
    );
    assert_eq!(
        runtime
            .state
            .mode.compile_view().publication
            .as_ref()
            .map(|p| p.status.as_str()),
        Some("completed"),
        "source-direct edit must preserve completed publication"
    );
    assert_eq!(
        fs::read_to_string(source.join("a.txt")).unwrap(),
        original_a,
        "source-direct edit must not rewind delivered source files"
    );
    let branched = fs::read_to_string(&session_file).unwrap();
    assert!(
        branched.contains("\"customType\":\"pi-n-edit\""),
        "Pi session must record a branch marker:\n{branched}"
    );

    // ConversationEdited.source_direct is standalone intent, not permission
    // for a private node to write directly into the user's project.
    let mut followup = runtime.jobs().unwrap().remove(0);
    assert_eq!(followup.in_source(), !private);
    assert_eq!(Path::new(&followup.execution.worktree) == source, !private);
    if private {
        assert_ne!(followup.execution.worktree, exec_a.worktree);
        assert_eq!(followup.fork_source().unwrap().id, exec_a.id);
        prepare_private(&mut runtime, &mut followup);
        let path = Path::new(&followup.execution.worktree);
        assert_eq!(fs::read_to_string(path.join("a.txt")).unwrap(), original_a);
        fs::write(path.join("discarded.txt"), "obsolete").unwrap();
        crate::session_branch::fork_session_checked(
            &session_dir, &exec_a.session_id, Path::new(&exec_a.worktree),
            &runtime.root.join("sessions").join(&followup.execution.id),
            &followup.execution.session_id, path, followup.writer_seal.as_ref(),
        ).unwrap();
    } else {
        assert_eq!(followup.session_origin(), Some(exec_a.id.as_str()));
        assert_eq!(followup.execution.session_id, exec_a.session_id);
    }
    assert_eq!(followup.task, "edited a");
    assert!(runtime.state.is_standalone(&followup.execution));
    assert_eq!(runtime.state.phase, "followup");
    assert_eq!(runtime.state.nodes["a"].status, "running");

    // A second edit must still branch the standalone conversation.
    record_pi_turn(&mut runtime, &followup, "in progress");
    let check_receipt = |runtime: &Runtime| {
        // Starting a private writer opens a new write-back. Only a shared
        // standalone turn keeps the completed publication in the active slot.
        assert_eq!(runtime.state.mode.compile_view().publication.as_ref().map(|p| p.status.as_str()),
            (!private).then_some("completed"));
        assert_eq!(runtime.state.mode.compile_view().published.heads, published);
        assert_eq!(runtime.state.mode.compile_view().published.head.as_ref(), Some(&delivered));
        assert!(runtime.state.mode.compile_view().batch_handoff.is_none());
        assert_eq!(fs::read_to_string(source.join("a.txt")).unwrap(), original_a);
    };
    runtime
        .edit_node_message("a", &followup.execution.id, "edited a", "edited again", None)
        .unwrap();
    assert!(matches!(
        &runtime.state.events.last().unwrap().kind,
        EventKind::ConversationEdited {
            target,
            source_direct: true,
            ..
        } if target == "a"
    ));
    check_receipt(&runtime);
    // Re-edit the pending standalone turn before dispatch.
    assert_eq!(runtime.state.nodes["a"].status, "dirty");
    runtime
        .edit_node_message_at(
            "a",
            &followup.execution.id,
            "edited a",
            "edited third time",
            None,
            Some(0),
            None,
        )
        .unwrap();
    assert!(matches!(
        &runtime.state.events.last().unwrap().kind,
        EventKind::ConversationEdited {
            target,
            source_direct: true,
            ..
        } if target == "a"
    ));
    check_receipt(&runtime);
    // Simulate the driver settling the stopped superseded execution.
    runtime
        .finish(&followup.execution, Err("stopped for edit".into()))
        .unwrap();
    let mut followup2 = runtime.jobs().unwrap().remove(0);
    assert_eq!(followup2.in_source(), !private);
    assert_eq!(followup2.task, "edited third time");
    assert!(runtime.state.is_standalone(&followup2.execution));
    if private {
        assert_ne!(followup2.execution.worktree, followup.execution.worktree);
        prepare_private(&mut runtime, &mut followup2);
        assert!(!Path::new(&followup2.execution.worktree).join("discarded.txt").exists());
        finish_private(&mut runtime, &followup2, "updated.txt", "updated");
        assert!(runtime.jobs().unwrap().is_empty());
        assert_delivery(&runtime, &["a"], &[]);
        deliver_batch(&mut runtime);
    } else {
        assert_eq!(Path::new(&followup2.execution.worktree), source);
        fs::write(source.join("updated.txt"), "updated").unwrap();
        finish_shared(&mut runtime, &followup2, "updated");
        check_receipt(&runtime);
    }
    assert!(source.join("updated.txt").is_file() && !source.join("discarded.txt").exists());
    assert_eq!(fs::read_to_string(source.join("a.txt")).unwrap(), original_a);
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "completed");
    assert!(
        runtime.take_shared_workspace_review().unwrap().is_none(),
        "human source-direct history edit must not trigger post-task review"
    );
}
