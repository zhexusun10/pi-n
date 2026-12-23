use super::*;

#[test]
fn named_parents_resolve_against_their_own_run_refs() {
    let (temp, source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let base = collect_source_snapshot(&source, &[], true).unwrap();
    let other_run = Uuid::new_v4().to_string();
    for (id, content) in [(&runtime.state.run_id, "first"), (&other_run, "second")] {
        let path = temp.path().join(content);
        workspace::prepare(&source, &path, &base, &[]).unwrap();
        fs::write(path.join("tracked.txt"), content).unwrap();
        workspace::snapshot_node_for_run(&path, &source, "task", Some(id)).unwrap();
    }
    let target = temp.path().join("named-parent");
    workspace::prepare_with_merger_expected_for_run(
        &source,
        &target,
        &base,
        &["task".into()],
        &base,
        Some(&runtime.state.run_id),
        || Err("unexpected conflict".into()),
    )
    .unwrap();
    assert_eq!(
        fs::read_to_string(target.join("tracked.txt")).unwrap(),
        "first"
    );
}

#[test]
fn parallel_snapshots_of_one_host_repository_do_not_race_ref_locks() {
    let (temp, source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let run_id = runtime.state.run_id.clone();
    let base = collect_source_snapshot(&source, &[], true).unwrap();
    let mut paths = Vec::new();
    for i in 0..8 {
        let path = temp.path().join(format!("worker{i}"));
        workspace::prepare(&source, &path, &base, &[]).unwrap();
        fs::write(path.join(format!("worker{i}.txt")), format!("{i}")).unwrap();
        paths.push(path);
    }
    std::thread::scope(|scope| {
        let workers: Vec<_> = paths
            .iter()
            .enumerate()
            .map(|(i, path)| {
                let source = &source;
                let run_id = &run_id;
                scope.spawn(move || {
                    workspace::snapshot_node_for_run(
                        path,
                        source,
                        &format!("worker{i}"),
                        Some(run_id),
                    )
                })
            })
            .collect();
        for (i, worker) in workers.into_iter().enumerate() {
            let head = worker.join().unwrap().unwrap();
            assert_eq!(
                workspace::repository_git(
                    &source,
                    &[
                        "rev-parse",
                        &format!("refs/pi-n/runs/{run_id}/nodes/worker{i}")
                    ]
                )
                .unwrap(),
                head
            );
        }
    });
}

#[test]
fn new_runs_force_collect_gitignored_project_files_without_creating_run_file_snapshots() {
    let (_temp, source, mut runtime) = setup(true, single());
    fs::write(source.join(".gitignore"), ".cache/\n").unwrap();
    fs::create_dir(source.join(".cache")).unwrap();
    fs::write(source.join(".cache/package"), "ordinary bytes").unwrap();
    runtime.approve().unwrap();

    let run_root = runtime.run_workspace_root();
    assert!(!run_root.join(".files").exists());
    let mut job = runtime.jobs().unwrap().remove(0);
    attach(&mut runtime, &mut job);
    let workspace_path = Path::new(&job.execution.worktree);
    workspace::prepare(&source, workspace_path, &job.execution.before, &[]).unwrap();
    workspace::copy_ordinary_files(&source, workspace_path, &[], &runtime.root).unwrap();
    assert_eq!(
        fs::read_to_string(workspace_path.join(".cache/package")).unwrap(),
        "ordinary bytes"
    );
    assert!(workspace::git(workspace_path, &["ls-files"])
        .unwrap()
        .contains(".cache/package"));
    assert!(!run_root.join(".files").exists());
    let serialized = serde_json::to_value(&runtime.state).unwrap();
    assert!(serialized.get("sourceFiles").is_none());
}

#[test]
fn retired_file_channel_events_are_rejected() {
    for event in [
        serde_json::json!({"type":"source_files_recorded", "files":{"head":"old", "version":"old"}}),
        serde_json::json!({"type":"workspace_files_changed", "execution_id":"old"}),
    ] {
        assert!(serde_json::from_value::<EventKind>(event).is_err());
    }
}

#[test]
fn approval_captures_planner_files_before_allocating_graph_workspaces() {
    for standard_git in [true, false] {
        let (temp, source, mut runtime) = setup(standard_git, single());
        let old_head = workspace::verify(&source).unwrap();
        assert!(runtime.jobs().unwrap().is_empty());
        assert!(!temp.path().join(".pi-n-worktrees").exists());
        // Both staged and unstaged planner changes, new files, and deletions.
        fs::write(source.join("tracked.txt"), "staged").unwrap();
        workspace::repository_git(&source, &["add", "tracked.txt"]).unwrap();
        fs::write(source.join("tracked.txt"), "final planner content").unwrap();
        fs::write(source.join("new.txt"), "created by planner").unwrap();
        fs::remove_file(source.join("deleted.txt")).unwrap();
        runtime.approve().unwrap();
        assert_ne!(runtime.state.base, old_head);
        let mut job = runtime.jobs().unwrap().remove(0);
        attach(&mut runtime, &mut job);
        let node = Path::new(&job.execution.worktree);
        assert_ne!(node, source);
        assert!(!node.exists());
        workspace::prepare(&source, node, &job.execution.before, &[]).unwrap();
        assert_eq!(
            fs::read_to_string(node.join("tracked.txt")).unwrap(),
            "final planner content"
        );
        assert_eq!(
            fs::read_to_string(node.join("new.txt")).unwrap(),
            "created by planner"
        );
        assert!(!node.join("deleted.txt").exists());
        assert!(
            workspace::repository_git(&source, &["status", "--porcelain"])
                .unwrap()
                .is_empty()
        );
        // A planner-authored single 'task' stays a graph after event replay.
        let id = runtime.state.run_id.clone();
        let replay = runtime.store.load(&id).unwrap();
        assert_eq!(replay.plan_type.as_deref(), Some("graph"));
        assert_eq!(
            crate::snapshot_view::snapshot_metadata(&replay).unwrap()["planType"],
            "graph"
        );
        if !standard_git {
            fs::remove_dir_all(workspace::shadow_repo_dir(&source).unwrap()).unwrap();
        }
    }
}

#[test]
fn explicit_serial_route_still_uses_source() {
    let (_temp, source, mut runtime) = setup(true, single());
    runtime.set_route("serial").unwrap();
    runtime.approve().unwrap();
    let job = runtime.jobs().unwrap().remove(0);
    assert_eq!(Path::new(&job.execution.worktree), source);
}

#[test]
fn moved_binding_blocks_approval_without_migrating_or_snapshotting() {
    let (temp, source, mut runtime) = setup(true, single());
    fs::write(source.join("planner.txt"), "retain planner work").unwrap();
    let moved = temp.path().join("moved");
    fs::rename(&source, &moved).unwrap();
    let before = workspace::git(&moved, &["rev-parse", "HEAD"]).unwrap();
    assert!(runtime.approve().unwrap_err().contains("项目绑定已失效"));
    assert!(!runtime.state.approved);
    assert!(runtime.state.executions.is_empty());
    assert_eq!(
        workspace::git(&moved, &["rev-parse", "HEAD"]).unwrap(),
        before
    );
    assert_eq!(
        fs::read_to_string(moved.join("planner.txt")).unwrap(),
        "retain planner work"
    );
    assert!(!source.exists());
}

#[test]
fn moved_binding_blocks_scheduling_and_publication() {
    let (temp, source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    fs::rename(&source, temp.path().join("moved")).unwrap();
    assert!(runtime.jobs().err().unwrap().contains("项目绑定已失效"));
    assert!(runtime.state.executions.is_empty());
    runtime.pause(true).unwrap();
    assert!(runtime.pause(false).unwrap_err().contains("项目绑定已失效"));
    assert!(runtime.state.paused);
    assert!(runtime
        .resolved("task")
        .unwrap_err()
        .contains("项目绑定已失效"));
    runtime
        .emit(EventKind::PublicationStarted {
            repository: source.to_string_lossy().into(),
            heads: vec![runtime.state.base.clone()],
        })
        .unwrap();
    runtime
        .emit(EventKind::PublicationFailed {
            error: "interrupted".into(),
        })
        .unwrap();
    assert!(runtime
        .retry_publication()
        .unwrap_err()
        .contains("项目绑定已失效"));
    assert_eq!(runtime.state.phase, "publication_failed");
    assert!(
        crate::graph_merge::merge_graph(&source, &[], || panic!("must not launch merger"))
            .unwrap_err()
            .contains("项目绑定已失效")
    );
    assert!(!source.exists());
}

#[test]
fn viewing_another_project_does_not_change_a_valid_run_binding() {
    let (temp, source, mut runtime) = setup(true, single());
    let other = temp.path().join("other");
    fs::create_dir(&other).unwrap();
    workspace::validate_binding(&other).unwrap();
    // Read-only status must not initialize Git or change the runtime binding.
    assert!(!other.join(".git").exists());
    assert!(!workspace::shadow_repo_dir(&other).unwrap().exists());
    runtime.approve().unwrap();
    let job = runtime.jobs().unwrap().remove(0);
    assert_eq!(Path::new(&job.config.repository), source);
}

#[test]
fn plan_and_approve_do_not_materialize_a_plain_directory() {
    let (_temp, source, mut runtime) = setup(false, single());
    workspace::remove_shadow_repo(&source).unwrap();
    assert!(workspace::shadow_repo_if_exists(&source).unwrap().is_none());
    runtime.approve().unwrap();
    assert_eq!(runtime.state.base, "");
    assert!(workspace::shadow_repo_if_exists(&source).unwrap().is_none());
}

#[test]
fn first_graph_dispatch_materializes_once() {
    let (_temp, source, mut runtime) = setup(false, single());
    workspace::remove_shadow_repo(&source).unwrap();
    runtime.approve().unwrap();
    let mut job = runtime.jobs().unwrap().remove(0);
    assert!(job.materialize_source);
    assert!(job.execution.before.is_empty());
    attach(&mut runtime, &mut job);
    let snapshots = |runtime: &Runtime| {
        runtime
            .state
            .events
            .iter()
            .filter(|event| matches!(event.kind, EventKind::SourceSnapshotted { .. }))
            .count()
    };
    assert_eq!(snapshots(&runtime), 1);
    assert!(workspace::shadow_repo_if_exists(&source).unwrap().is_some());
    let head = job.execution.before.clone();
    assert!(!head.is_empty());
    runtime
        .emit(EventKind::Prepared {
            execution_id: job.execution.id.clone(),
            head: head.clone(),
        })
        .unwrap();
    assert_eq!(runtime.state.executions[0].before, head);
    // A second worker reuses the snapshot without another event.
    attach(&mut runtime, &mut job);
    assert_eq!(snapshots(&runtime), 1);
}

#[test]
fn serial_run_never_materializes_a_plain_directory() {
    let (_temp, source, mut runtime) = setup(false, single());
    workspace::remove_shadow_repo(&source).unwrap();
    runtime.set_route("serial").unwrap();
    runtime.approve().unwrap();
    assert_eq!(runtime.state.base, "");
    let job = runtime.jobs().unwrap().remove(0);
    assert_eq!(Path::new(&job.execution.worktree), source);
    assert!(!job.materialize_source);
    assert_eq!(
        workspace::snapshot_execution(Path::new(&job.execution.worktree), &source, "task").unwrap(),
        ""
    );
    assert!(workspace::shadow_repo_if_exists(&source).unwrap().is_none());
}

#[test]
fn fresh_workspace_path_uses_short_node_name_and_avoids_collisions() {
    let (_temp, _source, mut runtime) = setup(true, single());

    let first = runtime.fresh_workspace_path("audit_backend");
    assert_eq!(
        Path::new(&first).file_name().and_then(|n| n.to_str()),
        Some("audit_backend")
    );

    // Existing execution path (including case-insensitive match) forces -2.
    runtime.state.executions.push(Execution {
        id: "exec-1".into(),
        node: "audit_backend".into(),
        revision: 1,
        attempt: 1,
        session_id: "s1".into(),
        worktree: first.clone(),
        before: String::new(),
        workspace_lineage: vec![],
        after: None,
        input: None,
        result: None,
        status: "completed".into(),
        output: String::new(),
        output_bytes: 0,
        pid: None,
        started_at: 0,
        completed_at: None,
        metrics: None,
    });
    let second = runtime.fresh_workspace_path("Audit_Backend");
    assert_eq!(
        Path::new(&second).file_name().and_then(|n| n.to_str()),
        Some("Audit_Backend-2")
    );

    // Existing directory on disk also forces the next suffix.
    fs::create_dir_all(runtime.run_workspace_root().join("audit_backend-2")).unwrap();
    let third = runtime.fresh_workspace_path("audit_backend");
    assert_eq!(
        Path::new(&third).file_name().and_then(|n| n.to_str()),
        Some("audit_backend-3")
    );

    // Names starting with "publication-" are escaped so slot scans never skip them.
    let pub_node = runtime.fresh_workspace_path("publication-check");
    assert_eq!(
        Path::new(&pub_node).file_name().and_then(|n| n.to_str()),
        Some("n-publication-check")
    );

    // Paths outside the run workspace root (e.g. source-direct executions) must not
    // collide with node slot names inside the run workspace root.
    let repo_name = _source
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap()
        .to_string();
    runtime.state.executions.push(Execution {
        id: "exec-source".into(),
        node: repo_name.clone(),
        revision: 1,
        attempt: 1,
        session_id: "s-source".into(),
        worktree: _source.to_string_lossy().into_owned(),
        before: String::new(),
        workspace_lineage: vec![],
        after: None,
        input: None,
        result: None,
        status: "completed".into(),
        output: String::new(),
        output_bytes: 0,
        pid: None,
        started_at: 0,
        completed_at: None,
        metrics: None,
    });
    let same_as_repo = runtime.fresh_workspace_path(&repo_name);
    assert_eq!(
        Path::new(&same_as_repo).file_name().and_then(|n| n.to_str()),
        Some(repo_name.as_str())
    );
}

#[test]
fn record_job_source_preserves_history_edit_base_and_clears_materialize_source() {
    let (_temp, source, mut runtime) = setup(
        false,
        Graph {
            nodes: vec![Node {
                isolated_workspace: None,
                id: "worker".into(),
                task: "do work".into(),
            }],
            edges: vec![],
        },
    );
    workspace::remove_shadow_repo(&source).unwrap();
    runtime.approve().unwrap();
    let mut job = runtime.jobs().unwrap().remove(0);

    // Simulate a history-edit job whose anchor base happened to match
    // `expected_source_head`. `EventKind::Started` already cleared
    // `node.edit_execution_id` during dispatch, so `record_job_source` must
    // consult `job.history_edit` rather than the cleared node field.
    assert!(runtime.state.nodes["worker"].edit_execution_id.is_none());
    let pinned_base = "1111111111111111111111111111111111111111";
    let refreshed_head = "2222222222222222222222222222222222222222";
    job.history_edit = true;
    job.materialize_source = true;
    job.execution.before = pinned_base.into();
    job.expected_source_head = pinned_base.into();

    runtime
        .record_job_source(&mut job, &source, refreshed_head, None)
        .unwrap();
    assert_eq!(
        job.execution.before, pinned_base,
        "history-edit job must keep its pinned anchor base"
    );
    assert_eq!(job.expected_source_head, refreshed_head);
    assert!(
        !job.materialize_source,
        "record_job_source must clear materialize_source so perform() does not re-collect outside source_lock"
    );

    // A non-pinned source-based job adopts the refreshed source snapshot and
    // also clears materialize_source.
    let mut source_job = job.clone();
    source_job.history_edit = false;
    source_job.feedback_workspace = None;
    source_job.materialize_source = true;
    source_job.execution.before = pinned_base.into();
    source_job.expected_source_head = pinned_base.into();
    runtime
        .record_job_source(&mut source_job, &source, refreshed_head, None)
        .unwrap();
    assert_eq!(source_job.execution.before, refreshed_head);
    assert_eq!(source_job.expected_source_head, refreshed_head);
    assert!(!source_job.materialize_source);
}
