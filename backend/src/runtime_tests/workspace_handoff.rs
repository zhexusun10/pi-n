use super::*;

#[cfg(feature = "fixture")]
#[test]
fn dependency_chain_hands_off_one_workspace_and_earlier_node_messages_use_the_terminal_tree() {
    let graph = Graph {
        nodes: ["a", "b", "c"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: [("a", "b"), ("b", "c")]
            .into_iter()
            .map(|(from, to)| Edge {
                from: from.into(),
                to: to.into(),
                feedback: false,
            })
            .collect(),
    };
    let (_temp, _source, mut runtime) = setup(true, graph);
    let script = _temp.path().join("chain-agent.sh");
    fs::write(&script, r#"task=$(cat)
case "$task" in a|b|c) name="$task" ;; *) name=a ;; esac
echo "$name" > "$name.txt"
if printf '%s' "$task" | grep -q 'add a final adjustment'; then echo 'shared final tree' > from-a-followup.txt; fi
printf '%s\n' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Completed"}]}}'
"#).unwrap();
    let config = runtime.state.config.as_mut().unwrap();
    config.engine = "pi".into();
    config.pi_command = "/bin/sh".into();
    config.pi_args = vec![script.to_string_lossy().into()];
    runtime.approve().unwrap();
    let mut shared_path = None;
    let mut terminal_head = None;
    for name in ["a", "b", "c"] {
        let job = runtime.jobs().unwrap().remove(0);
        assert_eq!(job.execution.node, name);
        if let Some(path) = &shared_path {
            assert_eq!(
                &job.execution.worktree, path,
                "a dependency must take over its parent's directory"
            );
            assert!(job.inherit_workspace);
        }
        let root_dir = runtime.root.clone();
        let result = perform(
            &job,
            &root_dir,
            &[],
            |_| {},
            |head| {
                runtime.emit(EventKind::Prepared {
                    execution_id: job.execution.id.clone(),
                    head,
                })
            },
        );
        let head = result.as_ref().unwrap().0.clone();
        runtime.finish(&job.execution, result).unwrap();
        shared_path = Some(job.execution.worktree.clone());
        terminal_head = Some(head);
    }
    let path = PathBuf::from(shared_path.unwrap());
    assert!(
        path.join("a.txt").exists() && path.join("b.txt").exists() && path.join("c.txt").exists()
    );
    let root = runtime.run_workspace_root();
    let worktree_count = fs::read_dir(root)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|entry| {
            entry.file_name() != ".files"
                && entry.file_name() != ".pi-n-git"
                && entry.file_name() != ".pi-n-state"
                && entry.file_type().unwrap().is_dir()
        })
        .count();
    assert_eq!(
        worktree_count, 1,
        "linear dependencies should retain exactly one physical worktree"
    );

    let old_session = runtime
        .latest_node_execution("a")
        .unwrap()
        .session_id
        .clone();
    runtime.intervene("a", "add a final adjustment").unwrap();
    let reply = runtime.jobs().unwrap().remove(0);
    assert_eq!(reply.execution.node, "a");
    assert_eq!(reply.execution.worktree, path.to_string_lossy());
    assert_eq!(reply.execution.before, terminal_head.unwrap());
    assert_eq!(reply.execution.session_id, old_session);
    assert!(reply.inherit_workspace);
    let root_dir = runtime.root.clone();
    let result = perform(
        &reply,
        &root_dir,
        &[],
        |_| {},
        |head| {
            runtime.emit(EventKind::Prepared {
                execution_id: reply.execution.id.clone(),
                head,
            })
        },
    );
    let new_head = result.as_ref().unwrap().0.clone();
    runtime.finish(&reply.execution, result).unwrap();
    for name in ["a", "b", "c"] {
        assert_eq!(runtime.state.nodes[name].status, "completed");
        assert_eq!(
            runtime.state.nodes[name].head.as_deref(),
            Some(new_head.as_str())
        );
    }
    assert!(
        runtime.jobs().unwrap().is_empty(),
        "editing a node in the terminal workspace must not rerun descendants"
    );
    assert!(path.join("from-a-followup.txt").exists());
}

#[test]
fn fanout_allocates_one_workspace_per_parallel_branch_and_fanin_reclaims_extras() {
    let graph = Graph {
        nodes: ["root", "left", "right", "join"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: [
            ("root", "left"),
            ("root", "right"),
            ("left", "join"),
            ("right", "join"),
        ]
        .into_iter()
        .map(|(from, to)| Edge {
            from: from.into(),
            to: to.into(),
            feedback: false,
        })
        .collect(),
    };
    let (_temp, source, mut runtime) = setup(true, graph);
    runtime.approve().unwrap();
    let mut root_job = runtime.jobs().unwrap().remove(0);
    prepare_edit_job(&mut runtime, &mut root_job);
    let root_path = PathBuf::from(&root_job.execution.worktree);
    workspace::prepare(&source, &root_path, &root_job.execution.before, &[]).unwrap();
    fs::write(root_path.join("root.txt"), "root").unwrap();
    let root_head =
        workspace::snapshot_node_for_run(&root_path, &source, "root", Some(&runtime.state.run_id))
            .unwrap();
    runtime
        .finish(&root_job.execution, Ok((root_head, "completed".into())))
        .unwrap();

    let branches = runtime.jobs().unwrap();
    assert_eq!(branches.len(), 2);
    assert_ne!(
        branches[0].execution.worktree,
        branches[1].execution.worktree
    );
    assert!(branches
        .iter()
        .all(|job| Path::new(&job.execution.worktree) != root_path));
    let mut branch_count = 0;
    for job in &branches {
        let path = Path::new(&job.execution.worktree);
        workspace::prepare(&source, path, &job.execution.before, &job.parent_heads).unwrap();
        fs::write(
            path.join(format!("{}.txt", job.execution.node)),
            &job.execution.node,
        )
        .unwrap();
        let head = workspace::snapshot_node_for_run(
            path,
            &source,
            &job.execution.node,
            Some(&runtime.state.run_id),
        )
        .unwrap();
        branch_count += 1;
        runtime
            .finish(&job.execution, Ok((head, "completed".into())))
            .unwrap();
    }
    let join = runtime.jobs().unwrap().remove(0);
    assert_eq!(join.execution.node, "join");
    let path = Path::new(&join.execution.worktree);
    workspace::prepare(&source, path, &join.execution.before, &join.parent_heads).unwrap();
    for name in ["root", "left", "right"] {
        assert!(path.join(format!("{name}.txt")).exists());
    }
    fs::write(path.join("join.txt"), "joined").unwrap();
    let head = workspace::snapshot_node_for_run(path, &source, "join", Some(&runtime.state.run_id))
        .unwrap();
    runtime
        .finish(&join.execution, Ok((head, "completed".into())))
        .unwrap();
    let worktree_count = fs::read_dir(runtime.run_workspace_root())
        .unwrap()
        .filter_map(Result::ok)
        .filter(|entry| {
            entry.file_name() != ".files"
                && entry.file_name() != ".pi-n-git"
                && entry.file_name() != ".pi-n-state"
                && entry.file_type().unwrap().is_dir()
        })
        .count();
    assert!(
        worktree_count >= 3,
        "unpublished inputs remain owned until delivery"
    );
    assert!(root_path.is_dir());
    for branch in &branches {
        let historical = runtime
            .state
            .executions
            .iter()
            .find(|e| e.id == branch.execution.id)
            .unwrap();
        assert!(Path::new(&branch.execution.worktree).is_dir());
        assert_eq!(
            runtime.state.nodes[&branch.execution.node].head,
            runtime.state.nodes["join"].head
        );
        assert_ne!(
            historical.after, runtime.state.nodes["join"].head,
            "historical attempts retain their original result"
        );
    }
    assert_eq!(branch_count, 2);
}

#[test]
fn graph_followup_on_terminal_workspace_updates_without_rerunning_descendants() {
    let graph = Graph {
        nodes: ["parent", "child", "independent"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: vec![Edge {
            from: "parent".into(),
            to: "child".into(),
            feedback: false,
        }],
    };
    let (_temp, source, mut runtime) = setup(true, graph);
    runtime.approve().unwrap();
    let mut first = runtime.jobs().unwrap();
    assert_eq!(first.len(), 2);
    for job in &mut first {
        prepare_edit_job(&mut runtime, job);
        finish_retained_turn(&mut runtime, job);
    }
    let parent = runtime.latest_node_execution("parent").unwrap().clone();
    let independent = runtime.latest_node_execution("independent").unwrap().clone();
    assert_ne!(parent.worktree, independent.worktree);

    let mut child = runtime.jobs().unwrap().remove(0);
    assert_eq!(child.execution.node, "child");
    assert_eq!(child.execution.worktree, parent.worktree);
    assert!(child.inherit_workspace);
    assert_ne!(child.execution.session_id, parent.session_id);
    assert!(child.resume_execution_id.is_none() && child.session_fork.is_none());
    prepare_edit_job(&mut runtime, &mut child);
    let child_head = finish_retained_turn(&mut runtime, &child);
    // The child owns the checkout, not the parent's conversation.
    let owner = runtime.state.workspace_owner(&parent).unwrap();
    assert_eq!(owner.id, child.execution.id);
    assert_eq!(Some(&owner.before), parent.after.as_ref());

    runtime.intervene("parent", "continue parent").unwrap();
    assert_eq!(runtime.state.nodes["parent"].status, "dirty");
    // Unchanged until the follow-up actually produces a new result.
    assert_eq!(runtime.state.nodes["child"].status, "completed");
    assert_eq!(runtime.state.nodes["independent"].status, "completed");
    let mut next = runtime.jobs().unwrap().remove(0);
    assert_eq!(next.execution.node, "parent");
    assert_eq!(next.task, "continue parent");
    assert!(next.resume_execution_id.is_some());
    assert_eq!(next.resume_execution_id.as_ref(), Some(&parent.id));
    assert_eq!(next.execution.session_id, parent.session_id);
    assert!(next.session_fork.is_none());
    assert_eq!(next.execution.worktree, child.execution.worktree);
    assert!(next.inherit_workspace);
    assert_eq!(next.execution.before, child_head);
    prepare_edit_job(&mut runtime, &mut next);
    let changed_parent = finish_retained_turn(&mut runtime, &next);
    assert_ne!(changed_parent, child_head);
    let terminal_file = Path::new(&next.execution.worktree).join("child.txt");
    assert_eq!(fs::read_to_string(terminal_file).unwrap(), child.task);
    assert!(!source.join("child.txt").exists());
    assert_eq!(runtime.state.nodes["parent"].status, "completed");
    assert_eq!(runtime.state.nodes["child"].status, "completed");
    assert_eq!(
        runtime.state.nodes["child"].head.as_deref(),
        Some(changed_parent.as_str())
    );
    assert_eq!(runtime.state.nodes["independent"].status, "completed");
    assert_eq!(runtime.state.nodes["independent"].head, independent.after);
    assert!(
        runtime.jobs().unwrap().is_empty(),
        "the terminal descendant is not rerun after a shared-workspace reply"
    );
}

#[test]
fn graph_followup_on_missing_terminal_forks_its_own_history_from_the_sealed_result() {
    let (temp, _source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let mut first = runtime.jobs().unwrap().remove(0);
    prepare_edit_job(&mut runtime, &mut first);
    let head = finish_retained_turn(&mut runtime, &first);
    let previous = &first.execution;
    let path = Path::new(&previous.worktree);
    // Leave the recorded owner, Git and state metadata in place. None of
    // these can substitute for the missing checkout when binding a writer.
    assert!(crate::path_identity::same_path(
        path.parent().unwrap(),
        &runtime.run_workspace_root()
    ));
    fs::rename(path, temp.path().join("retired")).unwrap();
    assert!(!path.exists());
    assert!(workspace::private_git_dir(path).is_some());
    assert!(crate::workspace_state::process_root(path).unwrap().is_dir());
    assert_eq!(runtime.state.workspace_owner(previous).unwrap().id, previous.id);

    runtime.intervene("task", "continue task").unwrap();
    let mut next = runtime.jobs().unwrap().remove(0);
    assert_eq!(next.task, "continue task");
    assert_eq!(next.execution.before, head);
    assert_ne!(next.execution.worktree, previous.worktree);
    assert!(!next.source_direct && !next.inherit_workspace && next.preserved_workspace.is_none());
    assert_ne!(next.execution.session_id, previous.session_id);
    assert!(next.resume_execution_id.is_none());
    let fork = next.session_fork.as_ref().unwrap();
    assert_eq!(fork.node, previous.node);
    assert_eq!(fork.id, previous.id);
    assert_eq!(fork.session_id, previous.session_id);
    assert_eq!(fork.worktree, previous.worktree);
    prepare_edit_job(&mut runtime, &mut next);
    let task = Path::new(&next.execution.worktree).join("task.txt");
    assert_eq!(fs::read_to_string(task).unwrap(), first.task);
    assert!(!path.exists());
    // This helper stops at Prepared, before production would write the fork.
    assert!(runtime.node_session_missing(&next.execution));
    assert!(!runtime.node_session_missing(previous));
}

#[test]
fn resolved_preparation_is_not_a_completed_node_execution() {
    let (_temp, _source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let mut first = runtime.jobs().unwrap().remove(0);
    prepare_edit_job(&mut runtime, &mut first);
    let path = Path::new(&first.execution.worktree);
    fs::write(path.join("tracked.txt"), "human merged inputs").unwrap();
    workspace::git(path, &["add", "-A"]).unwrap();
    workspace::git(path, &["commit", "-q", "-m", "resolved"]).unwrap();
    runtime
        .emit(EventKind::Failed {
            node: "task".into(),
            execution_id: Some(first.execution.id.clone()),
            error: ExecutionFailure::new(FailureKind::WorkspaceConflict, "Workspace composition blocked"),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
    runtime
        .emit(EventKind::Blocked {
            node: "task".into(),
            error: "Resolve".into(),
        })
        .unwrap();
    runtime.resolved("task").unwrap();
    assert_eq!(runtime.state.executions[0].status, "resolved");
    assert_eq!(runtime.state.executions[0].after, None);
    assert_eq!(runtime.state.nodes["task"].status, "dirty");
    // Resolving preparation does not create a Pi conversation. Passive input
    // joins the original task without converting it into a stale continuation.
    runtime.intervene("task", "continue").unwrap();
    assert_eq!(runtime.state.executions.len(), 1);
    assert_eq!(runtime.state.nodes["task"].pending_messages.len(), 1);
    let head = runtime.state.nodes["task"].head.clone().unwrap();
    let replayed = runtime.store.load(&runtime.state.run_id).unwrap();
    assert_eq!(replayed.executions[0].status, "resolved");
    assert_eq!(replayed.nodes["task"].status, "dirty");
    assert_eq!(replayed.nodes["task"].pending_messages.len(), 1);
    let retry = runtime.jobs().unwrap().remove(0);
    assert_eq!(retry.execution.before, head);
    assert!(retry.task.starts_with("self-contained task"));
    assert!(retry.task.contains("continue"));
    assert!(!retry.continuation);
}

#[test]
fn shadow_prepare_uses_approved_snapshot_despite_live_edits() {
    let (_temp, source, mut runtime) = setup(false, single());
    runtime.approve().unwrap();
    // The plain-directory snapshot is created lazily on first dispatch.
    let mut job = runtime.jobs().unwrap().remove(0);
    assert_admitted_source(&mut runtime, &mut job);
    let base = job.execution.before.clone();
    let node = Path::new(&job.execution.worktree);
    fs::write(source.join("tracked.txt"), "edited after approval").unwrap();
    // Live edits never block preparation: the node starts from the approved
    // snapshot, and publication later commits the edit as its base.
    workspace::prepare(&source, node, &base, &[]).unwrap();
    assert_eq!(
        fs::read_to_string(node.join("tracked.txt")).unwrap(),
        "original"
    );
    assert!(!workspace::repository_status(&source, &[])
        .unwrap()
        .is_empty());
    // Publication commits the live edit as its base instead of rejecting it.
    let published =
        crate::graph_merge::merge_graph(&source, &[], || panic!("no merge expected")).unwrap();
    assert_ne!(published, base);
    assert_eq!(
        fs::read_to_string(source.join("tracked.txt")).unwrap(),
        "edited after approval"
    );
    assert!(workspace::repository_status(&source, &[])
        .unwrap()
        .is_empty());
    // The earlier recorded base remains composable for nodes scheduled against it.
    workspace::prepare(&source, node, &base, &[]).unwrap();
    assert_eq!(
        fs::read_to_string(node.join("tracked.txt")).unwrap(),
        "original"
    );
    // A later recorded source snapshot does not invalidate an earlier base either.
    fs::write(source.join("later.txt"), "later source").unwrap();
    assert_ne!(
        workspace::snapshot_repository_scoped(&source, &[]).unwrap(),
        published
    );
    workspace::prepare(&source, node, &base, &[]).unwrap();
    assert_eq!(
        fs::read_to_string(node.join("tracked.txt")).unwrap(),
        "original"
    );
    assert!(!node.join("later.txt").exists());
}

#[test]
fn shadow_source_edits_do_not_block_downstream_handoff() {
    let graph = Graph {
        nodes: vec![
            Node {
                isolated_workspace: None,
                id: "parent".into(),
                task: "parent task".into(),
            },
            Node {
                isolated_workspace: None,
                id: "child".into(),
                task: "child task".into(),
            },
        ],
        edges: vec![Edge {
            from: "parent".into(),
            to: "child".into(),
            feedback: false,
        }],
    };
    let (_temp, source, mut runtime) = setup(false, graph);
    runtime.approve().unwrap();
    let mut parent = runtime.jobs().unwrap().remove(0);
    assert_admitted_source(&mut runtime, &mut parent);
    let parent_path = Path::new(&parent.execution.worktree);
    workspace::prepare(&source, parent_path, &parent.execution.before, &[]).unwrap();
    fs::write(parent_path.join("parent.txt"), "parent result").unwrap();
    let parent_head = workspace::snapshot_node_for_run(
        parent_path,
        &source,
        "parent",
        Some(&runtime.state.run_id),
    )
    .unwrap();
    runtime
        .finish(&parent.execution, Ok((parent_head, "completed".into())))
        .unwrap();

    // The user edits the source directory while the graph is still running.
    fs::write(source.join("tracked.txt"), "user edit during run").unwrap();

    let mut child = runtime.jobs().unwrap().remove(0);
    assert_admitted_source(&mut runtime, &mut child);
    assert_eq!(child.execution.node, "child");
    let child_path = Path::new(&child.execution.worktree);
    // Handoff composes the recorded snapshots instead of failing on the dirty source.
    workspace::prepare_with_merger_expected_for_run(
        &source,
        child_path,
        &child.execution.before,
        &child.parent_heads,
        &child.expected_source_head,
        Some(&runtime.state.run_id),
        || Err("unexpected merge".into()),
    )
    .unwrap();
    assert_eq!(
        fs::read_to_string(child_path.join("tracked.txt")).unwrap(),
        "original"
    );
    assert_eq!(
        fs::read_to_string(child_path.join("parent.txt")).unwrap(),
        "parent result"
    );
    // Publication commits the user edit and merges the node result on top.
    let child_head =
        workspace::snapshot_node_for_run(child_path, &source, "child", Some(&runtime.state.run_id))
            .unwrap();
    crate::graph_merge::merge_graph(&source, &[child_head], || panic!("no conflict")).unwrap();
    assert_eq!(
        fs::read_to_string(source.join("tracked.txt")).unwrap(),
        "user edit during run"
    );
    assert_eq!(
        fs::read_to_string(source.join("parent.txt")).unwrap(),
        "parent result"
    );
    assert!(workspace::repository_status(&source, &[])
        .unwrap()
        .is_empty());
}

#[cfg(feature = "fixture")]
#[test]
fn feedback_delivers_review_bytes_to_source_and_forks_only_owner_history() {
    let graph = Graph {
        nodes: ["owner", "review"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: [("owner", "review", false), ("review", "owner", true)]
            .into_iter()
            .map(|(from, to, feedback)| Edge {
                from: from.into(),
                to: to.into(),
                feedback,
            })
            .collect(),
    };
    let (_temp, source, mut runtime) = setup(true, graph);
    runtime.approve().unwrap();
    let mut owner = runtime.jobs().unwrap().remove(0);
    prepare_edit_job(&mut runtime, &mut owner);
    feedback_workspace::history(&runtime, &owner, "owner");
    let owner_session = owner.execution.session_id.clone();
    let owner_id = owner.execution.id.clone();
    let owner_path = Path::new(&owner.execution.worktree);
    workspace::prepare(&source, owner_path, &owner.execution.before, &[]).unwrap();
    fs::write(owner_path.join("tracked.txt"), "owner result").unwrap();
    let owner_head =
        workspace::snapshot_node_for_run(owner_path, &source, "owner", Some(&runtime.state.run_id))
            .unwrap();
    runtime
        .finish(&owner.execution, Ok((owner_head, "completed".into())))
        .unwrap();

    let review = runtime.jobs().unwrap().remove(0);
    assert_eq!(review.execution.node, "review");
    let review_path = Path::new(&review.execution.worktree);
    workspace::prepare(
        &source,
        review_path,
        &review.execution.before,
        &review.parent_heads,
    )
    .unwrap();
    fs::create_dir(review_path.join("reports")).unwrap();
    fs::write(review_path.join("reports/audit.json"), "review evidence").unwrap();
    let review_head = workspace::snapshot_node_for_run(
        review_path,
        &source,
        "review",
        Some(&runtime.state.run_id),
    )
    .unwrap();
    runtime
        .finish(
            &review.execution,
            Ok((review_head.clone(), "please adjust\n<FEEDBACK>".into())),
        )
        .unwrap();
    runtime
        .apply_feedback("review", "please adjust\n<FEEDBACK>")
        .unwrap();

    assert_eq!(runtime.state.nodes["owner"].status, "dirty");
    assert!(runtime.state.nodes["review"].head.is_none());
    assert!(runtime
        .jobs_with_pending_feedback(true, &[])
        .unwrap()
        .is_empty());
    workspace_policy::deliver_batch(&mut runtime);
    let jobs = runtime.jobs_with_pending_feedback(true, &[]).unwrap();
    let rework = jobs
        .iter()
        .find(|job| job.execution.node == "owner")
        .unwrap();
    assert_ne!(rework.execution.session_id, owner_session);
    assert!(rework.resume_execution_id.is_none());
    assert_eq!(rework.session_fork.as_ref().unwrap().id, owner_id);
    assert!(rework.source_direct);
    assert_eq!(Path::new(&rework.execution.worktree), source.as_path());
    assert_eq!(rework.task, "Feedback:\nplease adjust");
    assert!(!rework.task.contains("<FEEDBACK>"));
    assert_eq!(
        fs::read_to_string(source.join("reports/audit.json")).unwrap(),
        "review evidence"
    );
    assert_eq!(
        runtime
            .state
            .executions
            .iter()
            .find(|e| e.id == review.execution.id)
            .unwrap()
            .after
            .as_ref(),
        Some(&review_head)
    );
    assert!(runtime.state.pending_feedback.is_empty());
}

#[test]
fn completed_shadow_graph_intervention_accepts_source_changes() {
    let graph = Graph {
        nodes: vec![
            Node {
                isolated_workspace: None,
                id: "parent".into(),
                task: "parent task".into(),
            },
            Node {
                isolated_workspace: None,
                id: "child".into(),
                task: "child task".into(),
            },
        ],
        edges: vec![Edge {
            from: "parent".into(),
            to: "child".into(),
            feedback: false,
        }],
    };
    let (_temp, source, mut runtime) = setup(false, graph);
    runtime.approve().unwrap();
    let base = runtime.state.base.clone();
    for name in ["parent", "child"] {
        let mut job = runtime.jobs().unwrap().remove(0);
        assert_admitted_source(&mut runtime, &mut job);
        let path = Path::new(&job.execution.worktree);
        workspace::prepare(&source, path, &job.execution.before, &runtime.parents(name)).unwrap();
        fs::write(path.join(format!("{name}.txt")), name).unwrap();
        let head =
            workspace::snapshot_node_for_run(path, &source, name, Some(&runtime.state.run_id))
                .unwrap();
        runtime
            .finish(&job.execution, Ok((head, "completed".into())))
            .unwrap();
    }
    runtime.jobs().unwrap();
    let publication = runtime.state.publication.clone().unwrap();
    let published = crate::graph_merge::merge_graph(&source, &publication.heads, || {
        Err("merge conflict".into())
    })
    .unwrap();
    runtime
        .emit(EventKind::PublicationCompleted {
            head: published.clone(),
        })
        .unwrap();
    assert_ne!(published, base);
    fs::write(source.join("tracked.txt"), "external edit").unwrap();
    // Explicit node updates accept live source edits instead of failing fast.
    runtime.intervene("parent", "again").unwrap();
    assert_eq!(runtime.state.nodes["parent"].status, "dirty");
    // The follow-up only recomputes downstream once its result changes.
    assert_eq!(runtime.state.nodes["child"].status, "completed");
    let replay = runtime.store.load(&runtime.state.run_id).unwrap();
    assert_eq!(replay.published_head.as_deref(), Some(published.as_str()));
    fs::remove_dir_all(workspace::shadow_repo_dir(&source).unwrap()).unwrap();
}

#[test]
fn child_inherits_parent_files_with_a_fresh_task_and_session() {
    let graph = Graph {
        nodes: vec![
            Node {
                isolated_workspace: None,
                id: "parent".into(),
                task: "parent task".into(),
            },
            Node {
                isolated_workspace: None,
                id: "child".into(),
                task: "child task".into(),
            },
        ],
        edges: vec![Edge {
            from: "parent".into(),
            to: "child".into(),
            feedback: false,
        }],
    };
    let (_temp, source, mut runtime) = setup(true, graph);
    runtime.approve().unwrap();
    let mut parent = runtime.jobs().unwrap().remove(0);
    assert_admitted_source(&mut runtime, &mut parent);
    let path = Path::new(&parent.execution.worktree);
    workspace::prepare(&source, path, &parent.execution.before, &[]).unwrap();
    fs::write(path.join("from-parent.txt"), "parent result").unwrap();
    let head =
        workspace::snapshot_node_for_run(path, &source, "parent", Some(&runtime.state.run_id))
            .unwrap();
    runtime
        .finish(
            &parent.execution,
            Ok((head, "PRIVATE PARENT CONVERSATION".into())),
        )
        .unwrap();
    let child = runtime.jobs().unwrap().remove(0);
    assert_ne!(child.execution.session_id, parent.execution.session_id);
    assert_eq!(child.execution.worktree, parent.execution.worktree);
    assert_eq!(child.task.trim(), "child task");
    let path = Path::new(&child.execution.worktree);
    workspace::prepare(
        &source,
        path,
        &child.execution.before,
        &runtime.parents("child"),
    )
    .unwrap();
    assert_eq!(
        fs::read_to_string(path.join("from-parent.txt")).unwrap(),
        "parent result"
    );
    assert!(!source.join("from-parent.txt").exists());
}
