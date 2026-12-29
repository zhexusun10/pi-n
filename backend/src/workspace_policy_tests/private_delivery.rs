#[cfg(feature = "fixture")]
use super::*;

#[cfg(feature = "fixture")]
#[test]
fn planner_keeps_published_parent_visible_after_private_handoff_and_removal() {
    // Private readers consume sealed heads directly. Publish the parents
    // as terminals before the Planner adds children that reuse their slots.
    let (_temp, source, mut runtime) =
        adaptive(false, private_graph(&["a", "b", "c", "d"], &[]), true, 4);
    for mut job in runtime.jobs().unwrap() {
        prepare_private(&mut runtime, &mut job);
        finish_private(&mut runtime, &job, &format!("{}.txt", job.execution.node), "done");
    }
    let mut jobs = Vec::new();
    runtime.collect_jobs(DispatchMode::PublicationOnly, &[], &mut jobs).unwrap();
    assert!(jobs.is_empty());
    deliver_batch(&mut runtime);
    let parent = runtime.state.latest_attempt("a").unwrap();
    let first_head = parent.after.clone().unwrap();
    let slot = parent.worktree.clone();
    assert!(runtime.state.mode.compile_view().published.heads.contains(&first_head));
    let expanded = private_graph(
        &["a", "b", "c", "d", "aa", "bb", "cc", "dd"],
        &[("a", "aa"), ("b", "bb"), ("c", "cc"), ("d", "dd")],
    );
    runtime.revise_graph(expanded, PlanningSummary::default()).unwrap();
    let mut next = runtime.jobs().unwrap();
    assert_eq!(next.len(), 4);
    let mut child = next.remove(next.iter().position(|job| job.execution.node == "aa").unwrap());
    assert_eq!(child.execution.worktree, slot, "must exercise a physical handoff");
    prepare_private(&mut runtime, &mut child);
    finish_private(&mut runtime, &child, "aa.txt", "done");
    // A reused directory advances to the child's commit, but the DAG keeps
    // the sealed producer head (including across removal of this consumer).
    let child_head = runtime.state.latest_attempt("aa").unwrap().after.clone().unwrap();
    assert_ne!(child_head, first_head);
    assert_eq!(workspace::git(Path::new(&slot), &["rev-parse", "HEAD"]).unwrap(), child_head);
    assert!(!runtime.state.mode.compile_view().published.heads.contains(&child_head));
    assert_eq!(runtime.state.nodes["a"].head.as_ref(), Some(&first_head));
    let statuses = runtime.planner_node_statuses(&runtime.state.mode.compile_view().graph);
    assert_eq!(statuses["a"], "completed");
    assert_eq!(statuses["aa"], "awaiting_integration");
    assert!(source.join("a.txt").is_file());
    assert!(!source.join("aa.txt").exists());

    // The unpublished child is removed; its head will never be delivered.
    let mut revised = runtime.state.mode.compile_view().graph.clone();
    revised.nodes.retain(|node| node.id != "aa");
    revised.edges.retain(|edge| edge.to != "aa");
    runtime.revise_graph(revised, PlanningSummary::default()).unwrap();
    for mut job in next {
        prepare_private(&mut runtime, &mut job);
        finish_private(&mut runtime, &job, &format!("{}.txt", job.execution.node), "done");
    }
    assert!(runtime.jobs().unwrap().is_empty());
    assert_delivery(&runtime, &["bb", "cc", "dd"], &[]);
    deliver_batch(&mut runtime);
    assert!(runtime.jobs().unwrap().is_empty());
    let reopened = runtime.open_run(&runtime.state.run_id).unwrap();
    assert_eq!(reopened.state.phase, "completed");
    assert_eq!(reopened.planner_node_statuses(&reopened.state.mode.compile_view().graph)["a"], "completed");
    assert_eq!(reopened.state.nodes["a"].head, Some(first_head));
    assert!(!reopened.state.mode.compile_view().published.heads.contains(&child_head));
    assert_eq!(fs::read_to_string(source.join("a.txt")).unwrap(), "a attempt 1");
    assert!(!source.join("aa.txt").exists());
}

#[cfg(feature = "fixture")]
#[test]
fn live_planner_refills_only_its_private_batch_and_respects_draft_deletions() {
    let plan = planned(
        &["root", "spare", "a", "b", "c", "d", "e", "child"],
        &["a", "b", "c", "d", "e", "child"],
        &[("root", "a"), ("root", "b"), ("root", "c"), ("root", "d"), ("root", "e"), ("a", "child")],
    );
    let (_temp, source, mut runtime) = adaptive(false, plan, true, 4);
    let roots = runtime.jobs().unwrap();
    assert_eq!(roots.len(), 2);
    for job in roots {
        finish_shared(&mut runtime, &job, "done");
    }
    let poll = |runtime: &mut Runtime| {
        let count = runtime.state.executions.len();
        let mut jobs = Vec::new();
        runtime.collect_jobs(DispatchMode::PublicationOnly, &[], &mut jobs).unwrap();
        assert!(jobs.is_empty());
        assert_eq!(runtime.state.executions.len(), count);
    };
    let mut first = runtime.jobs().unwrap();
    assert_eq!(first.len(), 4);
    for job in &mut first {
        prepare_private(&mut runtime, job);
    }
    let planner = |id: &str| PlanningSummary {
        planning_id: id.into(), status: Some("running".into()), ..Default::default()
    };
    runtime.emit(EventKind::PlannerWorkspaceSelected { planning: planner("edit") }).unwrap();
    let mut draft = runtime.state.mode.compile_view().graph.clone();
    draft.nodes.last_mut().unwrap().task = "changed child".into();
    runtime.emit(EventKind::PlannerPreviewProgress { graph: draft.clone() }).unwrap();
    assert_eq!(first[0].execution.node, "a");
    finish_private(&mut runtime, &first[0], "a.txt", "done");
    poll(&mut runtime);
    assert_eq!(runtime.state.mode.compile_view().preview_graph.as_ref(), Some(&draft));
    assert_eq!(runtime.state.nodes["e"].status, "waiting");
    assert!(runtime.state.mode.compile_view().publication.is_none());

    // Only normal dispatch may refill the free slot, even for an unchanged peer.
    runtime.emit(EventKind::PlannerTurnAborted {
        planning: PlanningSummary { status: Some("failed".into()), ..planner("edit") },
    }).unwrap();
    let mut next = runtime.jobs().unwrap();
    assert_eq!(next.len(), 1);
    assert_eq!(next[0].execution.node, "e");
    prepare_private(&mut runtime, &mut next[0]);
    runtime.emit(EventKind::PlannerWorkspaceSelected { planning: planner("retry") }).unwrap();
    let mut deleted = draft.clone();
    deleted.nodes.retain(|node| node.id != "e");
    deleted.edges.retain(|edge| edge.to != "e");
    runtime.validate_published_nodes(&deleted).unwrap();
    runtime.emit(EventKind::PlannerPreviewProgress { graph: deleted.clone() }).unwrap();
    for job in first[1..].iter().chain(&next) {
        finish_private(&mut runtime, job, &format!("{}.txt", job.execution.node), "done");
    }

    // Shared source writes are already delivered, even before the first receipt.
    let mut invalid = draft.clone();
    invalid.nodes.retain(|node| node.id != "spare");
    assert!(runtime.validate_published_nodes(&invalid).unwrap_err().contains("published"));
    runtime.emit(EventKind::PlannerPreviewProgress { graph: invalid }).unwrap();
    poll(&mut runtime);
    assert!(runtime.state.mode.compile_view().publication.is_none());
    assert_eq!(runtime.state.phase, "running");

    // Only unaffected terminals can publish. Neither e nor the intermediate
    // result a is eligible while the private child is being revised.
    runtime.emit(EventKind::PlannerPreviewProgress { graph: deleted }).unwrap();
    poll(&mut runtime);
    assert_delivery(&runtime, &["b", "c", "d"], &[]);
    deliver_batch(&mut runtime);
    poll(&mut runtime);
    assert!(!source.join("e.txt").exists() && !source.join("a.txt").exists());
    assert_eq!(runtime.state.phase, "running");

    runtime.emit(EventKind::PlannerPreviewProgress { graph: draft.clone() }).unwrap();
    poll(&mut runtime);
    assert_delivery(&runtime, &["e"], &[]);
    deliver_batch(&mut runtime);
    poll(&mut runtime);
    assert!(source.join("e.txt").is_file() && !source.join("a.txt").exists());
    assert_eq!(runtime.planner_node_statuses(&draft)["e"], "completed");
    assert_eq!(runtime.state.nodes["child"].status, "waiting");
    runtime.revise_graph(draft, PlanningSummary::default()).unwrap();
    let mut jobs = runtime.jobs().unwrap();
    assert_eq!(jobs.len(), 1);
    let child = &mut jobs[0];
    assert_eq!(child.execution.node, "child");
    assert_eq!(child.task, "changed child");
    prepare_private(&mut runtime, child);
    assert!(Path::new(&child.execution.worktree).join("a.txt").is_file());
    finish_private(&mut runtime, child, "child.txt", "done");
    assert!(runtime.jobs().unwrap().is_empty());
    assert_delivery(&runtime, &["a", "child"], &[]);
    deliver_batch(&mut runtime);
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "completed");
}

#[cfg(feature = "fixture")]
#[test]
fn live_planner_does_not_settle_a_failed_private_batch() {
    let (_temp, _source, mut runtime) = adaptive(false, private_graph(&["a", "b", "c", "d"], &[]), true, 4);
    let jobs = runtime.jobs().unwrap();
    assert_eq!(jobs.len(), 4);
    for job in jobs {
        runtime.finish(&job.execution, Err("worker failed".into())).unwrap();
    }
    let mut ready = Vec::new();
    runtime.collect_jobs(DispatchMode::PublicationOnly, &[], &mut ready).unwrap();
    assert!(ready.is_empty());
    assert_eq!(runtime.state.phase, "running");
    assert!(runtime.state.mode.compile_view().publication.is_none());
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "needs_attention");
}

#[cfg(feature = "fixture")]
#[test]
fn private_parent_handoff_requires_the_current_physical_owner() {
    for reassigned in [false, true] {
        let (_temp, _source, mut runtime) =
            setup(true, private_graph(&["a", "b", "child"], &[("a", "child")]));
        runtime.approve().unwrap();
        let mut jobs = runtime.jobs().unwrap();
        for job in &mut jobs {
            prepare_private(&mut runtime, job);
            finish_private(
                &mut runtime,
                job,
                &format!("{}.txt", job.execution.node),
                "done",
            );
        }
        let parent = &jobs
            .iter()
            .find(|job| job.execution.node == "a")
            .unwrap()
            .execution;
        let retained = Path::new(&parent.worktree).join("failed-owner.txt");
        if reassigned {
            let mut occupant = parent.clone();
            occupant.id = Uuid::new_v4().to_string();
            occupant.session_id = occupant.id.clone();
            occupant.node = "b".into();
            occupant.after = None;
            occupant.completed_at = None;
            runtime
                .emit(EventKind::Started {
                    execution: occupant.clone(),
                    message_sequences: Some(vec![]),
                    fresh_restart: false,
                })
                .unwrap();
            fs::write(&retained, "retain the new owner's partial work").unwrap();
            runtime
                .finish(&occupant, Err("preparation interrupted".into()))
                .unwrap();
        }
        let mut child = runtime.jobs().unwrap().remove(0);
        assert_eq!(child.execution.node, "child");
        assert_eq!(child.execution.worktree == parent.worktree, !reassigned);
        assert_eq!(child.inherits_workspace(), !reassigned);
        assert_eq!(child.parent_heads, [runtime.state.nodes["a"].head.clone().unwrap()]);
        assert!(child.require_parent_heads);
        assert!(runtime.state.mode.compile_view().publication.is_none());
        prepare_private(&mut runtime, &mut child);
        assert!(Path::new(&child.execution.worktree).join("a.txt").is_file());
        if reassigned {
            assert_eq!(
                fs::read_to_string(retained).unwrap(),
                "retain the new owner's partial work"
            );
            assert!(!Path::new(&child.execution.worktree)
                .join("failed-owner.txt")
                .exists());
        }
    }
}

#[cfg(feature = "fixture")]
#[test]
fn private_topology_batch_refills_slots_and_delivers_all_peers_together_across_restart() {
    for restart in [false, true] {
        let (_temp, source, mut runtime) = adaptive(
            false,
            private_graph(
                &["child", "a", "b", "c", "d", "overflow1", "overflow2"],
                &[("a", "child")],
            ),
            true,
            4,
        );
        let mut first = runtime.jobs().unwrap();
        assert_eq!(first.len(), 4);
        let members = runtime.state.mode.compile_view().plan.as_ref().unwrap().execution_batches[0].clone();
        assert!(crate::snapshot_view::snapshot_metadata(&runtime.state).unwrap().get("privateBatch").is_none());
        for job in &mut first {
            prepare_private(&mut runtime, job);
        }
        for job in &first[..2] {
            finish_private(
                &mut runtime,
                job,
                &format!("{}.txt", job.execution.node),
                "done",
            );
        }
        let baseline = runtime.latest_source_head().to_owned();
        if restart {
            finish_private(&mut runtime, &first[2], "c.txt", "done");
            finish_private(&mut runtime, &first[3], "d.txt", "done");
            let root = runtime.root.clone();
            drop(runtime);
            runtime = Runtime::open(&root).unwrap();
            runtime.recover_on_startup().unwrap();
            assert_eq!(runtime.state.mode.compile_view().plan.as_ref().unwrap().execution_batches[0], members);
            runtime.resume_scheduling().unwrap();
        }
        fs::write(
            source.join("external.txt"),
            "source edit during private batch",
        )
        .unwrap();
        let mut next = runtime.jobs().unwrap();
        // After reopening there is also a spare slot for a's child.
        let child = restart.then(|| next.pop().unwrap());
        assert_eq!(
            next.iter()
                .map(|j| j.execution.node.as_str())
                .collect::<Vec<_>>(),
            ["overflow1", "overflow2"]
        );
        assert!(runtime.state.mode.compile_view().publication.is_none());
        assert_eq!(runtime.state.nodes["child"].status, if restart { "running" } else { "waiting" });
        for job in &mut next {
            assert!(!job.in_source());
            assert_eq!(job.expected_source_head, baseline);
            assert!(
                first
                    .iter()
                    .all(|old| old.execution.worktree != job.execution.worktree),
                "unpublished sibling slots are not recyclable"
            );
            prepare_private(&mut runtime, job);
            assert!(!Path::new(&job.execution.worktree)
                .join("external.txt")
                .exists());
            finish_private(
                &mut runtime,
                job,
                &format!("{}.txt", job.execution.node),
                "done",
            );
        }
        if !restart {
            assert!(runtime.state.mode.compile_view().publication.is_none());
            finish_private(&mut runtime, &first[2], "c.txt", "done");
            finish_private(&mut runtime, &first[3], "d.txt", "done");
        }
        let mut child = child.unwrap_or_else(|| runtime.jobs().unwrap().remove(0));
        assert_eq!(child.execution.node, "child");
        assert!(child.inherits_workspace());
        assert_eq!(child.execution.worktree, first[0].execution.worktree);
        prepare_private(&mut runtime, &mut child);
        assert!(!Path::new(&child.execution.worktree).join("external.txt").exists());
        finish_private(&mut runtime, &child, "child.txt", "done");
        assert!(runtime.jobs().unwrap().is_empty());
        assert_eq!(runtime.state.mode.compile_view().publication.as_ref().unwrap().heads.len(), 7);
        for name in &members {
            assert!(!source.join(format!("{name}.txt")).exists());
        }
        deliver_batch(&mut runtime);
        assert!(runtime.state.mode.compile_view().batch_handoff.is_none());
        for name in &members {
            assert!(source.join(format!("{name}.txt")).is_file());
        }
        assert_eq!(
            runtime
                .state
                .events
                .iter()
                .filter(|e| matches!(e.kind, EventKind::PublicationCompleted { .. }))
                .count(),
            1
        );
        assert!(runtime.jobs().unwrap().is_empty());
        assert!(source.join("child.txt").is_file());
    }
}

#[cfg(feature = "fixture")]
#[test]
fn independent_private_retry_does_not_wait_for_running_siblings() {
    for stopped in [false, true] {
        let (_temp, source, mut runtime) =
            adaptive(false, private_graph(&["a", "b", "c", "d"], &[]), true, 4);
        let mut first = runtime.jobs().unwrap();
        for job in &mut first {
            prepare_private(&mut runtime, job);
        }
        let original = first[0].execution.clone();
        fs::write(
            Path::new(&original.worktree).join("partial.txt"),
            "retained",
        )
        .unwrap();
        if stopped {
            runtime.request_execution_stop(Some("a")).unwrap();
        }
        runtime
            .finish(&original, Err("provider failed or user stopped".into()))
            .unwrap();
        for job in &first[2..] {
            finish_private(
                &mut runtime,
                job,
                &format!("{}.txt", job.execution.node),
                "done",
            );
        }
        let merger = Execution {
            merger_target: Some(crate::model::MergerTarget::Node("b".into())),
            id: Uuid::new_v4().to_string(),
            node: "merge:b".into(),
            ..first[1].execution.clone()
        };
        let mut alias = runtime.state.clone();
        alias.mode.compile_mut().mergers.push(Execution {
            worktree: original.worktree.clone(),
            ..merger.clone()
        });
        assert!(
            !alias.can_resume_node("a"),
            "even a differently named Merger cannot overlap the retained directory"
        );
        runtime
            .emit(EventKind::MergerStarted {
                execution: merger.clone(),
            })
            .unwrap();
        assert!(
            runtime.state.can_resume_node("a"),
            "an unrelated private Merger must not disable Continue"
        );
        runtime.resume_node("a").unwrap();
        let mut retry = runtime.jobs().unwrap().remove(0);
        assert_eq!(runtime.state.nodes["b"].status, "running");
        assert_eq!(retry.execution.worktree, original.worktree);
        assert_eq!(retry.execution.session_id, original.session_id);
        assert_eq!(
            retry.execution.attempt,
            original.attempt + usize::from(!stopped)
        );
        prepare_private(&mut runtime, &mut retry);
        assert_eq!(
            fs::read_to_string(Path::new(&retry.execution.worktree).join("partial.txt")).unwrap(),
            "retained"
        );
        finish_private(&mut runtime, &retry, "a.txt", "done");
        assert!(runtime.jobs().unwrap().is_empty());
        assert!(runtime.state.mode.compile_view().publication.is_none());
        assert!(!source.join("a.txt").exists() && !source.join("c.txt").exists());
        runtime
            .emit(EventKind::MergerFinished {
                execution_id: merger.id,
                head: merger.before,
                output_bytes: 0,
                metrics: None,
            })
            .unwrap();
        finish_private(&mut runtime, &first[1], "b.txt", "done");
        runtime.jobs().unwrap();
        assert_eq!(runtime.state.mode.compile_view().publication.as_ref().unwrap().heads.len(), 4);
        deliver_batch(&mut runtime);
    }
}

#[cfg(feature = "fixture")]
#[test]
fn resolved_private_inputs_wait_for_task_success_before_batch_delivery_across_restart() {
    for (git, prepared) in [(false, false), (false, true), (true, false), (true, true)] {
        let names = ["a", "b", "c", "d"];
        let plan = with_shared_join(private_graph(&names, &[]), &names);
        let (_temp, source, mut runtime) = adaptive(git, plan, true, 0);
        let mut resolved_id = String::new();
        for mut job in runtime.jobs().unwrap() {
            if job.execution.node == "a" && !prepared {
                // Materialized project inputs exist, but preparation has not yet
                // emitted Prepared or admitted an agent/session.
                assert_admitted_source(&mut runtime, &mut job);
                workspace::prepare(
                    &source,
                    Path::new(&job.execution.worktree),
                    &job.execution.before,
                    &[],
                )
                .unwrap();
            } else {
                prepare_private(&mut runtime, &mut job);
            }
            if job.execution.node == "a" {
                let path = Path::new(&job.execution.worktree);
                fs::write(path.join("resolved-input.txt"), "manual resolution").unwrap();
                workspace::snapshot_node_for_run(path, &source, "a", Some(&runtime.state.run_id))
                    .unwrap();
                runtime
                    .finish(&job.execution, Err(ExecutionFailure::new(FailureKind::WorkspaceConflict, "Workspace composition blocked")))
                    .unwrap();
                resolved_id = job.execution.id.clone();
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
        assert!(runtime.state.mode.compile_view().publication.is_none());
        let root = runtime.root.clone();
        drop(runtime);
        let mut runtime = Runtime::open(&root).unwrap();
        runtime.recover_on_startup().unwrap();
        let previous = runtime
            .state
            .executions
            .iter()
            .find(|execution| execution.id == resolved_id)
            .unwrap();
        // Admission pins source before preparation; only Prepared proves a task input.
        assert_eq!(previous.before, runtime.latest_source_head());
        assert_eq!(
            runtime
                .state
                .events
                .iter()
                .any(|event| matches!(&event.kind,
            EventKind::Prepared { execution_id, .. } if execution_id == &resolved_id)),
            prepared
        );
        runtime.resolved("a").unwrap();
        let resolved_head = runtime.state.nodes["a"].head.clone().unwrap();
        drop(runtime);
        let mut runtime = Runtime::open(&root).unwrap();
        runtime.recover_on_startup().unwrap();
        runtime.resume_scheduling().unwrap();
        let mut retry = runtime.jobs().unwrap().remove(0);
        assert!(runtime.state.mode.compile_view().publication.is_none() && runtime.state.mode.compile_view().batch_handoff.is_none());
        assert!(!source.join("resolved-input.txt").exists() && !source.join("b.txt").exists());
        let previous = runtime
            .state
            .executions
            .iter()
            .find(|execution| execution.id == resolved_id)
            .unwrap();
        assert_eq!(previous.status, "resolved");
        assert!(
            previous.after.is_none(),
            "acknowledging a repair must not manufacture a result"
        );
        assert_eq!(retry.execution.worktree, previous.worktree);
        assert_eq!(retry.execution.session_id, previous.session_id);
        assert!(!retry.in_source());
        assert!(retry.retained_workspace().is_some());
        assert_eq!(retry.execution.before, resolved_head);
        prepare_private(&mut runtime, &mut retry);
        assert_eq!(
            fs::read_to_string(Path::new(&retry.execution.worktree).join("resolved-input.txt"))
                .unwrap(),
            "manual resolution"
        );
        finish_private(&mut runtime, &retry, "a.txt", "done");
        assert!(runtime.jobs().unwrap().is_empty());
        assert_delivery(&runtime, &names, &["reader"]);
        assert!(!runtime.state.mode.compile_view().publication.as_ref().unwrap().heads.contains(&resolved_head));
        deliver_batch(&mut runtime);
        finish_reader(&mut runtime);
        assert_eq!(
            fs::read_to_string(source.join("resolved-input.txt")).unwrap(),
            "manual resolution"
        );
        runtime.jobs().unwrap();
        assert_eq!(runtime.state.phase, "completed");
        assert_eq!(
            runtime
                .state
                .events
                .iter()
                .filter(|event| matches!(event.kind, EventKind::PublicationCompleted { .. }))
                .count(),
            1
        );
    }
}

#[cfg(feature = "fixture")]
#[test]
fn resolved_rejects_missing_or_rewritten_preparation_evidence() {
    for damage in ["missing", "non-commit", "unrelated-pin", "rewritten", "recorded", "reassigned"] {
        let (_temp, source, mut runtime) =
            adaptive(true, private_graph(&["a", "b", "c", "d"], &[]), true, 0);
        let mut target = None;
        for mut job in runtime.jobs().unwrap() {
            if matches!(damage, "recorded" | "reassigned") && job.execution.node == "a" {
                prepare_private(&mut runtime, &mut job);
            } else {
                assert_admitted_source(&mut runtime, &mut job);
                workspace::prepare(
                    &source,
                    Path::new(&job.execution.worktree),
                    &job.execution.before,
                    &[],
                )
                .unwrap();
            }
            runtime
                .finish(&job.execution, Err(ExecutionFailure::new(FailureKind::WorkspaceConflict, "Workspace composition blocked")))
                .unwrap();
            if job.execution.node == "a" {
                target = Some(job.execution);
            }
        }
        let target = target.unwrap();
        let path = Path::new(&target.worktree);
        match damage {
            "reassigned" => {
                // A valid recorded base is not proof that this is still a's directory.
                let occupant = Execution {
                    id: Uuid::new_v4().to_string(),
                    // Reassign the worktree, not the previous node's Pi writer.
                    session_id: Uuid::new_v4().to_string(),
                    node: "b".into(),
                    ..target.clone()
                };
                runtime
                    .emit(EventKind::Started {
                        execution: occupant.clone(),
                        message_sequences: Some(vec![]),
                        fresh_restart: false,
                    })
                    .unwrap();
                runtime
                    .finish(&occupant, Err("provider failed".into()))
                    .unwrap();
            }
            "missing" => {
                workspace::git(path, &["update-ref", "-d", "refs/pi-n/base"]).unwrap();
            }
            "non-commit" => {
                let tree = workspace::git(path, &["rev-parse", "HEAD^{tree}"]).unwrap();
                workspace::git(path, &["update-ref", "refs/pi-n/base", &tree]).unwrap();
            }
            _ => {
                let tree = workspace::git(path, &["rev-parse", "HEAD^{tree}"]).unwrap();
                let head = workspace::git(path, &["commit-tree", &tree, "-m", "unrelated history"])
                    .unwrap();
                if damage == "unrelated-pin" {
                    workspace::git(path, &["update-ref", "refs/pi-n/base", &head]).unwrap();
                } else {
                    workspace::git(path, &["update-ref", "HEAD", &head]).unwrap();
                }
                if damage == "recorded" {
                    // A valid but different local ref must not override the
                    // stronger head already persisted by Prepared.
                    workspace::git(path, &["update-ref", "refs/pi-n/base", &head]).unwrap();
                }
            }
        }
        fs::write(path.join("repair.txt"), "retain uncommitted manual work").unwrap();
        let head = workspace::git(path, &["rev-parse", "HEAD"]).unwrap();
        let index_path = workspace::private_git_dir(path).unwrap().join("index");
        let index = fs::read(&index_path).unwrap();
        runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
        let error = runtime.resolved("a").unwrap_err();
        assert!(
            error.contains(match damage {
                "missing" | "non-commit" => "preparation base",
                "reassigned" => "reassigned",
                _ => "prepared Git history",
            }),
            "{damage}: {error}"
        );
        assert_eq!(runtime.state.nodes["a"].status, "blocked");
        assert_eq!(
            runtime
                .state
                .executions
                .iter()
                .find(|execution| execution.id == target.id)
                .unwrap()
                .status,
            "failed"
        );
        assert!(!runtime
            .state
            .events
            .iter()
            .any(|event| matches!(event.kind, EventKind::WorkspaceResolved { .. })));
        assert_eq!(workspace::git(path, &["rev-parse", "HEAD"]).unwrap(), head);
        assert_eq!(fs::read(index_path).unwrap(), index);
        assert_eq!(
            fs::read_to_string(path.join("repair.txt")).unwrap(),
            "retain uncommitted manual work"
        );
        assert!(!source.join("repair.txt").exists());
    }
}

#[cfg(feature = "fixture")]
#[test]
fn private_pipeline_defers_invalid_source_until_active_writers_drain() {
    let (_temp, source, mut runtime) = adaptive(
        false,
        private_graph(&["a", "b", "c", "d", "child"], &[("a", "child")]),
        true,
        0,
    );
    let mut first = runtime.jobs().unwrap();
    prepare_private(&mut runtime, &mut first[0]);
    finish_private(&mut runtime, &first[0], "a.txt", "done");
    let moved = source.with_file_name("moved-source");
    fs::rename(&source, &moved).unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    fs::rename(&moved, &source).unwrap();
    assert_eq!(runtime.state.nodes["child"].status, "waiting");
    assert_eq!(runtime.state.phase, "running");
    assert!(runtime.state.mode.compile_view().batch_handoff.is_none());
}

#[cfg(feature = "fixture")]
#[test]
fn private_pipeline_keeps_unpublished_input_required_on_preparation_retry() {
    let mut plan = private_graph(
        &["fast", "b", "c", "d", "child", "review"],
        &[("fast", "child"), ("fast", "review")],
    );
    plan.edges.push(Edge {
        from: "review".into(),
        to: "fast".into(),
        feedback: true,
    });
    let (_temp, source, mut runtime) = adaptive(false, plan, true, 0);
    let mut roots = runtime.jobs().unwrap();
    prepare_private(&mut runtime, &mut roots[0]);
    finish_private(&mut runtime, &roots[0], "fast.txt", "done");
    let mut next = runtime.jobs().unwrap();
    assert_eq!(next.len(), 2, "both private consumers can use the seal");
    let mut child = next.remove(0);
    assert_eq!(child.execution.node, "child");
    let review = &mut next[0];
    assert_eq!(review.execution.node, "review");
    assert!(review.require_parent_heads && review.feedback_source);
    assert_eq!(review.parent_heads, child.parent_heads);
    assert_ne!(review.execution.worktree, child.execution.worktree);
    prepare_private(&mut runtime, review);
    assert!(Path::new(&review.execution.worktree).join("fast.txt").is_file());
    assert!(runtime.state.mode.compile_view().publication.is_none());
    // Simulate a missing shadow commit without damaging the real parent.
    child.parent_heads[0] = "f".repeat(40);
    let error = perform(
        &child,
        &runtime.root,
        |_| {},
        |_| Err("unexpected fallback to source".into()),
    )
    .unwrap_err();
    assert!(error.as_str().contains("Cannot compose Graph workspace"), "{error}");
    runtime.finish(&child.execution, Err(error)).unwrap();
    runtime.resume_node("child").unwrap();
    let mut retry = runtime.jobs().unwrap().remove(0);
    assert!(retry.require_parent_heads);
    assert_eq!(retry.execution.worktree, child.execution.worktree);
    prepare_private(&mut runtime, &mut retry);
    assert!(Path::new(&retry.execution.worktree).join("fast.txt").is_file());
    assert_eq!(runtime.state.nodes["review"].status, "running");
    assert!(!source.join("fast.txt").exists());
}

#[cfg(feature = "fixture")]
#[test]
fn private_pipeline_forks_ready_children_and_joins_before_unrelated_writer_drains() {
    let (_temp, source, mut runtime) = adaptive(
        false,
        private_graph(
            &["fast", "slow", "other", "fourth", "left", "right", "later", "join"],
            &[
                ("fast", "left"),
                ("fast", "right"),
                ("slow", "later"),
                ("left", "join"),
                ("right", "join"),
            ],
        ),
        true,
        5,
    );
    let mut first = runtime.jobs().unwrap();
    assert_eq!(first.len(), 4);
    for job in &mut first {
        prepare_private(&mut runtime, job);
    }
    finish_private(&mut runtime, &first[0], "fast.txt", "done");
    let head = runtime.state.nodes["fast"].head.clone().unwrap();
    let baseline = runtime.latest_source_head().to_owned();
    fs::write(source.join("external.txt"), "not in the batch").unwrap();
    let mut children = runtime.jobs().unwrap();
    assert_eq!(children.len(), 2);
    assert_ne!(children[0].execution.worktree, children[1].execution.worktree);
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.nodes["later"].status, "waiting");
    for child in &mut children {
        assert_eq!(child.parent_heads, [head.clone()]);
        assert!(child.require_parent_heads && !child.in_source());
        assert_eq!(child.expected_source_head, baseline);
        assert_ne!(child.execution.worktree, first[0].execution.worktree);
        prepare_private(&mut runtime, child);
        let path = Path::new(&child.execution.worktree);
        assert!(path.join("fast.txt").is_file());
        assert!(!path.join("external.txt").exists() && !path.join("left.txt").exists());
        finish_private(&mut runtime, child, &format!("{}.txt", child.execution.node), "done");
        if child.execution.node == "left" {
            assert!(runtime.jobs().unwrap().is_empty(), "join still needs right");
        }
    }
    let mut join = runtime.jobs().unwrap().remove(0);
    assert_eq!(join.execution.node, "join");
    assert_eq!(join.parent_heads.len(), 2);
    prepare_private(&mut runtime, &mut join);
    for file in ["fast.txt", "left.txt", "right.txt"] {
        assert!(Path::new(&join.execution.worktree).join(file).is_file());
    }
    finish_private(&mut runtime, &join, "join.txt", "done");
    assert_eq!(runtime.state.nodes["fast"].head.as_ref(), Some(&head));
    assert_eq!(runtime.state.phase, "running");
    assert!(runtime.state.mode.compile_view().batch_handoff.is_none());
    assert!(!source.join("fast.txt").exists() && !source.join("join.txt").exists());
    for job in &first[1..] {
        finish_private(
            &mut runtime,
            job,
            &format!("{}.txt", job.execution.node),
            "done",
        );
    }
    let mut child = runtime.jobs().unwrap().remove(0);
    assert_eq!(child.execution.node, "later");
    assert!(child.inherits_workspace());
    prepare_private(&mut runtime, &mut child);
    assert!(!Path::new(&child.execution.worktree).join("join.txt").exists());
    finish_private(&mut runtime, &child, "later.txt", "done");
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "publishing");
    deliver_batch(&mut runtime);
    assert!(runtime.jobs().unwrap().is_empty());
    for file in ["fast.txt", "left.txt", "right.txt", "join.txt", "slow.txt", "later.txt", "external.txt"] {
        assert!(source.join(file).is_file(), "missing {file} after delivery");
    }
}

#[cfg(feature = "fixture")]
#[test]
fn resumed_batch_retains_source_baseline_and_new_batches_refresh_it() {
    let (_temp, source, mut runtime) = adaptive(true, private_graph(&["a", "b", "c"], &[]), true, 0);
    assert!(serde_json::from_value::<EventKind>(serde_json::json!({
        "type":"execution_batch_started","nodes":["a","b","c"],"isolated":true
    }))
    .is_err());
    let current = EventKind::ExecutionBatchStarted {
        nodes: vec!["a".into(), "b".into(), "c".into()],
        isolated: true,
        resumed: false,
    };
    runtime.emit(current.clone()).unwrap();
    let head = workspace::snapshot_repository(&source).unwrap();
    runtime
        .emit(EventKind::SourceSnapshotted { head: head.clone() })
        .unwrap();
    runtime
        .emit(EventKind::ExecutionBatchStarted {
            nodes: vec!["a".into()],
            isolated: true,
            resumed: true,
        })
        .unwrap();
    assert_eq!(runtime.latest_source_head(), head);
    assert_eq!(
        runtime.store.load(&runtime.state.run_id).unwrap().phase,
        "running"
    );
    let root = runtime.root.clone();
    drop(runtime);
    runtime = Runtime::open(&root).unwrap();
    runtime.recover_on_startup().unwrap();
    assert_eq!(runtime.latest_source_head(), head);
    assert_eq!(runtime.state.mode.compile_view().isolated_workspaces, Some(true));
    assert!(runtime.state.paused, "restart retains the scheduling pause");
    runtime.resume_scheduling().unwrap();
    runtime.emit(current).unwrap();
    assert_eq!(
        runtime.latest_source_head(),
        "",
        "new batches must still refresh source"
    );
}

#[cfg(feature = "fixture")]
#[test]
fn batch_conflict_blocks_next_batch_until_publication_retry_resolves_it() {
    let (_temp, source, mut runtime) = adaptive(
        false,
        planned(
            &["a", "b", "c", "d", "join"],
            &["a", "b", "c", "d"],
            &[("a", "join"), ("b", "join"), ("c", "join"), ("d", "join")],
        ),
        true,
        0,
    );
    for mut job in runtime.jobs().unwrap() {
        prepare_private(&mut runtime, &mut job);
        finish_private(
            &mut runtime,
            &job,
            match job.execution.node.as_str() {
                "c" => "c.txt",
                "d" => "d.txt",
                _ => "conflict.txt",
            },
            "done",
        );
    }
    assert!(runtime.jobs().unwrap().is_empty());
    assert_delivery(&runtime, &["a", "b", "c", "d"], &["join"]);
    let publication = runtime.state.mode.compile_view().publication.clone().unwrap();
    let planner_statuses = |runtime: &Runtime| runtime.planner_node_statuses(&runtime.state.mode.compile_view().graph);
    assert_eq!(planner_statuses(&runtime)["a"], "awaiting_integration");
    let error = crate::graph_merge::merge_graph_scoped(&source, &publication.heads, &[], |_| {
        Err("repair required".into())
    })
    .unwrap_err();
    assert!(error.contains("repair required"));
    assert!(!source.join("conflict.txt").exists());
    runtime
        .emit(EventKind::PublicationFailed { error })
        .unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.nodes["join"].status, "waiting");
    assert!(runtime.take_shared_workspace_review().unwrap().is_none());
    runtime.state = runtime.store.load(&runtime.state.run_id).unwrap();
    assert_eq!(planner_statuses(&runtime)["a"], "awaiting_integration");
    runtime.retry_publication().unwrap();
    assert_delivery(&runtime, &["a", "b", "c", "d"], &["join"]);
    let head = crate::graph_merge::merge_graph_scoped(&source, &publication.heads, &[], |path| {
        fs::write(path.join("conflict.txt"), "resolved together")
            .map_err(|error| error.to_string())?;
        // The test resolver acts at the host Git boundary, as a successful
        // Merger does after importing/staging its project-file resolutions.
        workspace::git(path, &["add", "conflict.txt"]).map(|_| ())
    })
    .unwrap();
    runtime
        .emit_outputs(vec![EventKind::PublicationCompleted { head }])
        .unwrap();
    let join = runtime.jobs().unwrap().remove(0);
    assert_eq!(join.execution.node, "join");
    assert!(join.in_source());
    assert_eq!(planner_statuses(&runtime)["a"], "completed");
    assert_eq!(
        fs::read_to_string(source.join("conflict.txt")).unwrap(),
        "resolved together"
    );
}

#[cfg(feature = "fixture")]
#[test]
fn private_feedback_drains_affected_writers_but_not_unrelated_failed_peers() {
    let mut plan = planned(
        &["owner", "gate", "review", "peer", "affected", "a", "b", "last"],
        &["review", "peer", "affected", "a", "b", "last"],
        &[
            ("owner", "review"),
            ("gate", "review"),
            ("gate", "peer"),
            ("gate", "a"),
            ("gate", "b"),
            ("owner", "affected"),
            ("gate", "last"),
        ],
    );
    plan.edges.push(Edge {
        from: "review".into(),
        to: "owner".into(),
        feedback: true,
    });
    let (_temp, source, mut runtime) = adaptive(false, plan, true, 4);
    for job in runtime.jobs().unwrap() {
        finish_shared(&mut runtime, &job, "done");
    }
    let mut batch = runtime.jobs().unwrap();
    assert_eq!(batch.len(), 4);
    for job in &mut batch {
        prepare_private(&mut runtime, job);
        match job.execution.node.as_str() {
            "review" => {
                finish_private(&mut runtime, job, "review.txt", "read review.txt\n<FEEDBACK>")
            }
            "peer" => {
                runtime
                    .finish(&job.execution, Err("provider failed".into()))
                    .unwrap();
            }
            "affected" => {} // A pending rejection must drain this writer.
            name => finish_private(&mut runtime, job, &format!("{name}.txt"), "done"),
        }
    }
    let mut rest = runtime.jobs().unwrap();
    assert_eq!(rest.len(), 2, "unrelated work must still fill private slots");
    assert_eq!(runtime.state.nodes["affected"].status, "running");
    assert_eq!(runtime.state.mode.compile_view().feedback.pending.len(), 1);
    for (job, id) in rest.iter_mut().zip(["b", "last"]) {
        assert_eq!(job.execution.node, id);
        prepare_private(&mut runtime, job);
        finish_private(&mut runtime, job, &format!("{id}.txt"), "done");
    }
    assert!(runtime.jobs().unwrap().is_empty());
    assert!(runtime.state.mode.compile_view().publication.is_none());
    let affected = batch.iter().find(|job| job.execution.node == "affected").unwrap();
    finish_private(&mut runtime, affected, "obsolete.txt", "late result");
    assert!(runtime.jobs().unwrap().is_empty());
    assert_delivery(&runtime, &["review"], &["owner"]);
    assert_eq!(runtime.state.nodes["peer"].status, "failed");
    deliver_batch(&mut runtime);
    assert!(source.join("review.txt").exists());
    for name in ["peer", "a", "b", "last", "obsolete"] {
        assert!(!source.join(format!("{name}.txt")).exists());
    }

    let root = runtime.root.clone();
    drop(runtime);
    let mut runtime = Runtime::open(&root).unwrap();
    runtime.recover_on_startup().unwrap();
    runtime.resume_scheduling().unwrap();
    runtime.resume_node("peer").unwrap();
    let mut jobs = runtime.jobs().unwrap();
    assert_eq!(jobs.len(), 2);
    let repair = jobs.remove(jobs.iter().position(|job| job.execution.node == "owner").unwrap());
    assert!(repair.in_source() && repair.task.contains("read review.txt"));
    assert_eq!(runtime.state.mode.compile_view().feedback.counts["review->owner"], 1);
    let retry = &mut jobs[0];
    assert_eq!(retry.execution.node, "peer");
    assert_eq!(retry.execution.worktree, batch[1].execution.worktree);
    prepare_private(&mut runtime, retry);
    assert!(!Path::new(&retry.execution.worktree).join("review.txt").exists());
    finish_private(&mut runtime, retry, "peer.txt", "done");
    finish_shared(&mut runtime, &repair, "repaired");
    let mut rechecks = runtime.jobs().unwrap();
    assert_eq!(rechecks.len(), 2);
    for job in &mut rechecks {
        prepare_private(&mut runtime, job);
        let name = &job.execution.node;
        let output = if name == "review" { "<ACCEPT>" } else { "done" };
        finish_private(&mut runtime, job, &format!("{name}.txt"), output);
    }
    assert!(runtime.jobs().unwrap().is_empty());
    assert_delivery(&runtime, &["review", "peer", "a", "b", "affected", "last"], &[]);
    deliver_batch(&mut runtime);
    for name in ["review", "peer", "a", "b", "affected", "last"] {
        assert!(source.join(format!("{name}.txt")).is_file());
    }
    assert!(!source.join("obsolete.txt").exists());
}

#[cfg(feature = "fixture")]
#[test]
fn private_feedback_is_delivered_before_the_single_source_repair() {
    let mut plan = planned(
        &["owner", "r1", "r2", "r3", "r4"],
        &["r1", "r2", "r3", "r4"],
        &[
            ("owner", "r1"),
            ("owner", "r2"),
            ("owner", "r3"),
            ("owner", "r4"),
        ],
    );
    for name in ["r1", "r2", "r3", "r4"] {
        plan.edges.push(Edge {
            from: name.into(),
            to: "owner".into(),
            feedback: true,
        });
    }
    let (_temp, source, mut runtime) = adaptive(false, plan, true, 0);
    let owner = runtime.jobs().unwrap().remove(0);
    finish_shared(&mut runtime, &owner, "done");
    for mut job in runtime.jobs().unwrap() {
        prepare_private(&mut runtime, &mut job);
        let output = if job.execution.node == "r1" {
            "fix it\n<FEEDBACK>"
        } else {
            "<ACCEPT>"
        };
        finish_private(
            &mut runtime,
            &job,
            &format!("{}.txt", job.execution.node),
            output,
        );
    }
    assert!(runtime.jobs().unwrap().is_empty());
    assert!(runtime.state.nodes["owner"].feedback_workspace.is_none());
    assert_delivery(&runtime, &["r1"], &["owner"]);
    deliver_batch(&mut runtime);
    let repair = runtime.jobs().unwrap().remove(0);
    assert!(repair.in_source());
    assert_eq!(repair.execution.session_id, owner.execution.session_id);
    assert!(repair.task.contains("Feedback:\nfix it"));
    assert!(source.join("r1.txt").exists());
    for name in ["r2", "r3", "r4"] {
        assert!(!source.join(format!("{name}.txt")).exists(), "stale acceptance {name}");
    }
    assert_eq!(runtime.state.mode.compile_view().feedback.counts["r1->owner"], 1);
    fs::write(source.join("repair.txt"), "fresh feedback input").unwrap();
    finish_shared(&mut runtime, &repair, "repaired");
    let rechecks = runtime.jobs().unwrap();
    assert_eq!(rechecks.len(), 4);
    for mut job in rechecks {
        let anchor = job.fork_source().unwrap();
        assert_eq!(anchor.node, job.execution.node);
        assert!(!job.plan.environment.preserve_failed && job.retained_workspace().is_none());
        assert!(job.task.contains(if job.execution.node == "r1" {
            "feedback returned"
        } else {
            "upstream owner updated"
        }));
        prepare_private(&mut runtime, &mut job);
        assert_eq!(
            fs::read_to_string(Path::new(&job.execution.worktree).join("repair.txt")).unwrap(),
            "fresh feedback input"
        );
        finish_private(
            &mut runtime,
            &job,
            &format!("{}.txt", job.execution.node),
            "<ACCEPT>",
        );
    }
    assert!(runtime.jobs().unwrap().is_empty());
    assert_delivery(&runtime, &["r1", "r2", "r3", "r4"], &[]);
    deliver_batch(&mut runtime);
    for name in ["r1", "r2", "r3", "r4"] {
        assert_eq!(fs::read_to_string(source.join(format!("{name}.txt"))).unwrap(),
            format!("{name} attempt 2"));
    }
}

#[cfg(feature = "fixture")]
#[test]
fn resolved_private_workspace_respects_managed_environment_exclusions() {
    let (_temp, _source, mut runtime) = adaptive(true, private_graph(&["a", "b", "c", "d"], &[]), true, 4);
    let mut jobs = runtime.jobs().unwrap();
    let mut target = jobs.remove(0);
    prepare_private(&mut runtime, &mut target);
    let slot = PathBuf::from(&target.execution.worktree);
    let node_bin = crate::native::trusted_node().unwrap();
    let platform = if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(windows) {
        "windows"
    } else {
        "linux"
    };
    runtime.state.mode.compile_mut().config.as_mut().unwrap().environment = Some(
        serde_json::from_value(serde_json::json!({
            "mode": "native-workspace",
            "platform": platform,
            "arch": std::env::consts::ARCH,
            "scopes": [".venv"],
            "layout": "fixed",
            "launch": {
                "entry": node_bin.to_string_lossy(),
                "shell": if cfg!(windows) {
                    crate::native::trusted_git_bash().unwrap().to_string_lossy().into_owned()
                } else {
                    "/bin/sh".into()
                },
                "path": [node_bin.parent().unwrap().to_string_lossy()],
                "variables": {}
            },
            "baseline": [node_bin.to_string_lossy(), "--version"],
            "discovery": true,
            "bestEffort": true
        }))
        .unwrap(),
    );
    fs::create_dir_all(slot.join(".venv")).unwrap();
    fs::write(slot.join(".venv/secret.txt"), "managed env file").unwrap();
    fs::write(slot.join("resolved.txt"), "user fix").unwrap();
    workspace::git(&slot, &["add", "resolved.txt"]).unwrap();
    workspace::git(&slot, &["commit", "-m", "manual resolution"]).unwrap();
    for peer in jobs {
        runtime
            .finish(&peer.execution, Err("stopped for test".into()))
            .unwrap();
    }
    runtime
        .finish(
            &target.execution,
            Err(ExecutionFailure::new(FailureKind::WorkspaceConflict, "Workspace composition blocked: test conflict")),
        )
        .unwrap();
    assert_eq!(runtime.state.nodes["a"].status, "blocked");
    runtime.resolved("a").unwrap();
    let head = runtime.state.nodes["a"].head.clone().unwrap();
    let tracked = workspace::git(&slot, &["ls-tree", "-r", "--name-only", &head]).unwrap();
    assert!(tracked.lines().any(|line| line == "resolved.txt"), "{tracked}");
    assert!(
        !tracked.lines().any(|line| line.starts_with(".venv/")),
        "resolved snapshot must exclude managed environment scope, got:\n{tracked}"
    );
}

#[cfg(feature = "fixture")]
#[test]
fn private_batch_delivery_excludes_pre_followup_and_invalidated_non_sender_commits() {
    // Part 1: follow-up before delivery must publish only the latest head of `a`,
    // and workspace cleanup must see zero undelivered private results afterward.
    {
        let (_temp, _source, mut runtime) =
            adaptive(false, private_graph(&["a", "b", "c", "d"], &[]), true, 4);
        let mut jobs = runtime.jobs().unwrap();
        let mut a = jobs.remove(0);
        let mut b = jobs.remove(0);
        prepare_private(&mut runtime, &mut a);
        finish_private(&mut runtime, &a, "a.txt", "v1");
        let old_a_head = runtime.state.nodes["a"].head.clone().unwrap();
        prepare_private(&mut runtime, &mut b);
        runtime
            .finish(&b.execution, Err("b failed".into()))
            .unwrap();
        for mut peer in jobs {
            prepare_private(&mut runtime, &mut peer);
            finish_private(
                &mut runtime,
                &peer,
                &format!("{}.txt", peer.execution.node),
                "done",
            );
        }
        // User follows up on `a` before `b` retries.
        runtime.intervene("a", "update a").unwrap();
        let mut a2 = runtime.jobs().unwrap().remove(0);
        assert_eq!(a2.execution.node, "a");
        prepare_private(&mut runtime, &mut a2);
        finish_private(&mut runtime, &a2, "a.txt", "v2");
        let new_a_head = runtime.state.nodes["a"].head.clone().unwrap();
        assert_ne!(old_a_head, new_a_head);

        runtime.resume_node("b").unwrap();
        let mut b2 = runtime.jobs().unwrap().remove(0);
        prepare_private(&mut runtime, &mut b2);
        finish_private(&mut runtime, &b2, "b.txt", "done");

        assert!(runtime.jobs().unwrap().is_empty());
        let heads = &runtime.state.mode.compile_view().publication.as_ref().unwrap().heads;
        assert!(heads.contains(&new_a_head));
        assert!(
            !heads.contains(&old_a_head),
            "superseded pre-followup head must not be included in PublicationStarted"
        );
        deliver_batch(&mut runtime);
        assert!(
            !crate::cleanup::has_undelivered_private_results(&runtime.state),
            "old pre-followup head must not block workspace cleanup after delivery"
        );
    }

    // Part 2: non-feedback descendant invalidated by `<FEEDBACK>` must not leak
    // its stale private commit into source during feedback handoff.
    {
        let mut plan = planned(
            &["owner", "review", "bystander", "p3", "p4"],
            &["review", "bystander", "p3", "p4"],
            &[
                ("owner", "review"),
                ("owner", "bystander"),
                ("owner", "p3"),
                ("owner", "p4"),
            ],
        );
        plan.edges.push(Edge {
            from: "review".into(),
            to: "owner".into(),
            feedback: true,
        });
        let (_temp, source, mut runtime) = adaptive(false, plan, true, 0);
        let owner = runtime.jobs().unwrap().remove(0);
        finish_shared(&mut runtime, &owner, "done");
        for mut job in runtime.jobs().unwrap() {
            prepare_private(&mut runtime, &mut job);
            let output = if job.execution.node == "review" {
                "fix owner\n<FEEDBACK>"
            } else {
                "done"
            };
            finish_private(
                &mut runtime,
                &job,
                &format!("{}.txt", job.execution.node),
                output,
            );
        }
        assert!(runtime.jobs().unwrap().is_empty());
        assert_delivery(&runtime, &["review"], &["owner"]);
        deliver_batch(&mut runtime);
        assert!(
            source.join("review.txt").exists(),
            "feedback sender commit must be delivered"
        );
        assert!(
            !source.join("bystander.txt").exists(),
            "invalidated non-sender descendant must not leak stale files into source"
        );
    }
}
