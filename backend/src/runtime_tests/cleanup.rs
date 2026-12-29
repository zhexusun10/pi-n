use super::*;

#[cfg(feature = "fixture")]
#[test]
fn fixture_runs_remain_unmanaged_on_replay_and_approval() {
    let (_temp, _source, runtime) = setup(true, single());
    let root = runtime.root.clone();
    let run_id = runtime.state.run_id.clone();
    drop(runtime);
    let mut replayed = Runtime::open(&root).unwrap();
    assert_eq!(replayed.state.run_id, run_id);
    assert!(replayed.state.mode.compile_view().environment_policy.is_none());
    replayed.approve().unwrap();
    assert!(replayed.state.mode.compile_view().environment_policy.is_none());
    assert!(replayed
        .state
        .mode.compile_view().config
        .as_ref()
        .unwrap()
        .environment
        .is_none());
    assert!(replayed.state.mode.compile_view().environment_baseline.is_none());
    assert!(replayed
        .store
        .load(&run_id)
        .unwrap()
        .mode.compile_view().environment_policy
        .is_none());
}

#[cfg(not(feature = "fixture"))]
#[test]
fn missing_environment_input_is_rejected_before_private_checkout() {
    let (_temp, _, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let mut job = runtime.jobs().unwrap().remove(0);
    assert!(job.config.environment.is_some() && !job.in_source());
    assert!(job.plan.environment.selected.take().is_some());
    let checkout = Path::new(&job.execution.worktree);
    assert!(!checkout.exists());
    let failure = perform(
        &job, &runtime.root,
        |_| panic!("missing environment reached Pi"),
        |_| panic!("missing environment reached Prepared"),
    ).unwrap_err();
    assert!(failure.as_str().contains("Missing managed environment input"), "{failure}");
    assert!(!checkout.exists(), "preflight must not compose an unusable checkout");
}

#[cfg(not(feature = "fixture"))]
#[test]
fn new_graph_runs_require_composite_evidence_and_retain_managed_workspaces() {
    let (_temp, source, mut runtime) = setup(true, single());
    let mut config = runtime.state.mode.compile_view().config.clone().unwrap();
    config.max_parallel = 0;
    let mut graph = single();
    graph.nodes[0].isolated_workspace = Some(true);
    for name in ["parallel-a", "parallel-b", "parallel-c"] {
        graph.nodes.push(Node {
            isolated_workspace: Some(true),
            id: name.into(),
            task: name.into(),
        });
    }
    runtime.create(graph, config).unwrap();
    assert_eq!(
        runtime.state.mode.compile_view().environment_policy.as_deref(),
        Some("automatic-pending")
    );
    runtime.set_route("graph").unwrap();
    runtime.approve().unwrap();
    assert!(runtime.state.mode.compile_view().environment_baseline.is_none());
    let mut jobs = runtime.jobs().unwrap();
    assert_eq!(
        runtime.state.mode.compile_view().environment_policy.as_deref(),
        Some("automatic-lazy")
    );
    assert!(runtime.state.mode.compile_view().environment_baseline.is_some());
    assert_eq!(jobs.len(), 4);
    assert!(jobs.iter().all(|job| !job.in_source() && job.plan.environment.selected.is_some()));
    let mut job = jobs.remove(0);
    assert_admitted_source(&mut runtime, &mut job);
    for other in jobs {
        runtime
            .finish(&other.execution, Err("test admission only".into()))
            .unwrap();
    }
    let checkout = Path::new(&job.execution.worktree);
    workspace::prepare(&source, checkout, &job.execution.before, &[]).unwrap();
    runtime
        .finish(
            &job.execution,
            Ok((job.execution.before.clone(), "unsealed result".into())),
        )
        .unwrap();
    assert_eq!(runtime.state.nodes["task"].status, "failed");
    assert!(runtime.state.nodes["task"]
        .error
        .as_deref()
        .unwrap()
        .contains("Missing composite execution evidence"));
    assert!(runtime.state.executions[0].result.is_none());
    assert!(runtime.state.executions[0].after.is_none());
    runtime.cleanup_worktrees().unwrap();
    assert!(checkout.is_dir(), "managed partial work is retained");
    let run_id = runtime.state.run_id.clone();
    runtime.delete_run(&run_id).unwrap();
    assert!(
        !checkout.exists(),
        "explicit deletion still cleans the managed layout"
    );
    assert!(source.join("tracked.txt").is_file());
}

#[test]
fn cached_graph_workspaces_keep_durable_cleanup_when_the_source_moves() {
    let (temp, source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let mut job = runtime.jobs().unwrap().remove(0);
    assert_admitted_source(&mut runtime, &mut job);
    let checkout = PathBuf::from(&job.execution.worktree);
    assert!(checkout.starts_with(
        crate::native::host_path(&workspace::workspaces_parent(&runtime.root))
            .join(".pi-n-worktrees")
            .join(&runtime.state.run_id)
    ));
    assert!(
        !temp.path().join(".pi-n-worktrees").exists(),
        "new workspaces are not project-adjacent"
    );
    workspace::prepare_with_merger_expected_for_run(
        &source,
        &checkout,
        &job.execution.before,
        &[],
        &job.expected_source_head,
        Some(&runtime.state.run_id),
        || Err("unexpected conflict".into()),
    )
    .unwrap();
    assert!(runtime.store.owned_cleanup_targets(&runtime.state.run_id).unwrap().iter().any(|target| {
        matches!(target, crate::cleanup::Target::Workspace { parent, bucket, .. }
            if parent == &workspace::workspaces_parent(&runtime.root).canonicalize().unwrap() && bucket == ".pi-n-worktrees")
    }));
    runtime
        .finish(&job.execution, Err("stopped".into()))
        .unwrap();
    fs::rename(&source, temp.path().join("moved-source")).unwrap();
    runtime.cleanup_worktrees().unwrap();
    assert!(
        checkout.exists(),
        "an unfinished current private batch retains its work"
    );
    let run_id = runtime.state.run_id.clone();
    runtime.delete_run(&run_id).unwrap();
    assert!(!checkout.exists());
    assert!(temp.path().join("moved-source/tracked.txt").is_file());
}

#[test]
fn cleanup_refuses_linked_workspace_roots_without_deleting_external_data() {
    let name = ".pi-n-worktrees";
    let (temp, _source, runtime) = setup_direct(true);
    let outside = temp.path().join("external");
    let retained = outside.join(&runtime.state.run_id);
    fs::create_dir_all(&retained).unwrap();
    fs::write(retained.join("marker"), "external data").unwrap();
    crate::path_safety::directory_link(&outside, &temp.path().join(name));
    assert!(runtime
        .cleanup_worktrees()
        .unwrap_err()
        .contains("Refusing"));
    assert_eq!(
        fs::read_to_string(retained.join("marker")).unwrap(),
        "external data"
    );
}

#[test]
fn cleanup_uses_physical_source_parent_and_preserves_alias_parent_workspaces() {
    let (temp, source, mut runtime) = setup_direct(true);
    let alias_parent = temp.path().join("alias-parent");
    fs::create_dir(&alias_parent).unwrap();
    let alias = alias_parent.join("source-alias");
    crate::path_safety::directory_link(&source, &alias);
    let crate::model::RunData::Direct(direct) = &mut runtime.state.mode else { panic!() };
    direct.config.repository = alias.to_string_lossy().into();
    let actual = temp
        .path()
        .join(".pi-n-worktrees")
        .join(&runtime.state.run_id);
    let decoy = alias_parent
        .join(".pi-n-worktrees")
        .join(&runtime.state.run_id);
    let other = temp
        .path()
        .join(".pi-n-worktrees")
        .join(Uuid::new_v4().to_string());
    for path in [&actual, &decoy, &other] {
        fs::create_dir_all(path).unwrap();
        fs::write(path.join("marker"), "retained").unwrap();
    }
    runtime.cleanup_worktrees().unwrap();
    assert!(!actual.exists());
    assert_eq!(
        fs::read_to_string(decoy.join("marker")).unwrap(),
        "retained"
    );
    assert_eq!(
        fs::read_to_string(other.join("marker")).unwrap(),
        "retained"
    );
}

#[test]
fn cleanup_unlinks_nested_directory_links_without_following_their_targets() {
    let (temp, _source, runtime) = setup_direct(true);
    let owned = temp
        .path()
        .join(".pi-n-worktrees")
        .join(&runtime.state.run_id);
    let outside = temp.path().join("external");
    fs::create_dir_all(&owned).unwrap();
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("marker"), "external data").unwrap();
    crate::path_safety::directory_link(&outside, &owned.join("nested-link"));
    runtime.cleanup_worktrees().unwrap();
    assert!(!owned.exists());
    assert_eq!(
        fs::read_to_string(outside.join("marker")).unwrap(),
        "external data"
    );
}

#[test]
fn reset_with_missing_source_preserves_owned_workspace_until_run_deletion() {
    let (temp, source, mut runtime) = setup(true, single());
    let retained = temp
        .path()
        .join(".pi-n-worktrees")
        .join(&runtime.state.run_id);
    fs::create_dir_all(&retained).unwrap();
    fs::write(retained.join("marker"), "retained").unwrap();
    fs::rename(&source, temp.path().join("moved-source")).unwrap();
    let run_id = runtime.state.run_id.clone();
    runtime.reset_workspace().unwrap();
    assert!(
        retained.exists(),
        "the saved Run still owns its recovery files"
    );
    runtime.delete_run(&run_id).unwrap();
    assert!(!retained.exists());
    assert_eq!(
        fs::read_to_string(temp.path().join("moved-source/tracked.txt")).unwrap(),
        "original"
    );
}

#[test]
fn deleting_a_historical_run_recursively_cleans_its_nodes_without_changing_selection() {
    for git in [false, true] {
        let (temp, source, mut runtime) = setup(git, single());
        let historical = runtime.state.run_id.clone();
        let config = runtime.state.mode.compile_view().config.clone().unwrap();
        runtime.create(single(), config).unwrap();
        runtime.set_route("graph").unwrap();
        let current = runtime.state.run_id.clone();
        for name in [".pi-n-worktrees", ".pi-n-workspaces"] {
            for id in [&historical, &current] {
                let path = temp
                    .path()
                    .join(name)
                    .join(id)
                    .join("node/retry/dependencies");
                fs::create_dir_all(&path).unwrap();
                fs::write(path.join("large-file"), "owned node data").unwrap();
            }
        }
        runtime.delete_run(&historical).unwrap();
        for name in [".pi-n-worktrees", ".pi-n-workspaces"] {
            assert_eq!(
                temp.path().join(name).join(&historical).exists(),
                name == ".pi-n-workspaces"
            );
            assert!(temp
                .path()
                .join(name)
                .join(&current)
                .join("node/retry/dependencies/large-file")
                .is_file());
        }
        assert_eq!(runtime.state.run_id, current);
        assert_eq!(
            runtime.store.selected_run().unwrap().as_deref(),
            Some(current.as_str())
        );
        assert!(!runtime.store.contains_run(&historical).unwrap());
        assert!(source.join("tracked.txt").is_file());
    }
}

#[test]
fn deleting_a_run_cleans_recorded_planner_workspaces_and_preserves_unrecorded_siblings() {
    let (temp, source, mut runtime) = setup(true, single());
    let first = Uuid::new_v4().to_string();
    let latest = Uuid::new_v4().to_string();
    let failed_revision = Uuid::new_v4().to_string();
    runtime
        .create_with_planning(
            String::new(),
            single(),
            runtime.state.mode.compile_view().config.clone().unwrap(),
            Some(first.clone()),
            None,
        )
        .unwrap();
    let run_id = runtime.state.run_id.clone();
    let owner = run_id.clone();
    let legacy = temp
        .path()
        .join(".pi-n-worktrees")
        .join(&owner)
        .join(&first);
    let failed = temp
        .path()
        .join(".pi-n-worktrees")
        .join(&owner)
        .join(&failed_revision);
    let sibling = temp
        .path()
        .join(".pi-n-worktrees")
        .join(Uuid::new_v4().to_string())
        .join(Uuid::new_v4().to_string());
    runtime
        .store
        .remember_cleanup_targets(
            &run_id,
            &BTreeSet::from([
                crate::cleanup::Target::Workspace {
                    parent: temp.path().canonicalize().unwrap(),
                    bucket: ".pi-n-worktrees".into(),
                    owner: owner.clone(),
                    checkout: None,
                },
                crate::cleanup::Target::Data {
                    bucket: "planning".into(),
                    id: failed_revision.clone(),
                },
            ]),
        )
        .unwrap();
    for path in [&legacy, &failed, &sibling] {
        fs::create_dir_all(path.join("node/dependencies")).unwrap();
        fs::write(path.join("node/dependencies/marker"), "owned").unwrap();
    }
    for (id, workspace) in [
        (&first, &legacy),
        (&latest, &source),
        (&failed_revision, &failed),
    ] {
        let attempt = runtime.root.join("planning").join(id);
        fs::create_dir_all(&attempt).unwrap();
        fs::write(
            attempt.join("planner-workspace"),
            workspace.to_string_lossy().as_bytes(),
        )
        .unwrap();
    }
    fs::write(
        runtime
            .root
            .join("planning")
            .join(&failed_revision)
            .join("request.json"),
        serde_json::json!({"revisionRunId": run_id}).to_string(),
    )
    .unwrap();
    runtime
        .emit(EventKind::GraphRevised {
            graph: Some(single()),
            planning_id: latest.clone(),
            planning: PlanningSummary {
                planning_id: latest.clone(),
                ..Default::default()
            },
            invalidated: Vec::new(),
            source_head: None,
        })
        .unwrap();
    assert_eq!(runtime.state.mode.compile_view().planning_id.as_deref(), Some(latest.as_str()));
    runtime.delete_run(&run_id).unwrap();
    assert!(
        !legacy.exists(),
        "Created's earlier planning marker must not be forgotten"
    );
    assert!(
        !failed.exists(),
        "failed revision requests also own their private copies"
    );
    assert!(
        sibling.join("node/dependencies/marker").is_file(),
        "do not remove another owner's siblings"
    );
    assert!(
        source.join("tracked.txt").is_file(),
        "modern source cwd is not a deletion target"
    );
}

#[test]
fn serial_cleanup_removes_owned_private_leftovers_but_never_the_source_cwd() {
    let (temp, source, mut runtime) = setup_direct(true);
    for name in [".pi-n-worktrees", ".pi-n-workspaces"] {
        fs::create_dir_all(
            temp.path()
                .join(name)
                .join(&runtime.state.run_id)
                .join("old-node/dependencies"),
        )
        .unwrap();
    }
    let id = runtime.state.run_id.clone();
    runtime.delete_run(&id).unwrap();
    assert!(!temp.path().join(".pi-n-worktrees").join(&id).exists());
    assert!(temp.path().join(".pi-n-workspaces").join(&id).is_dir());
    assert_eq!(
        fs::read_to_string(source.join("tracked.txt")).unwrap(),
        "original"
    );
}

#[test]
fn clearing_history_cleans_every_saved_run_and_preserves_unknown_directories() {
    let (temp, source, mut runtime) = setup(true, single());
    let mut ids = vec![runtime.state.run_id.clone()];
    for _ in 0..2 {
        runtime
            .create(single(), runtime.state.mode.compile_view().config.clone().unwrap())
            .unwrap();
        ids.push(runtime.state.run_id.clone());
    }
    let unknown = Uuid::new_v4().to_string();
    for id in &ids {
        runtime
            .store
            .remember_cleanup_targets(
                id,
                &BTreeSet::from([crate::cleanup::Target::Workspace {
                    parent: temp.path().canonicalize().unwrap(),
                    bucket: ".pi-n-worktrees".into(),
                    owner: id.clone(),
                    checkout: None,
                }]),
            )
            .unwrap();
    }
    for name in [".pi-n-worktrees", ".pi-n-workspaces"] {
        for id in ids.iter().chain(std::iter::once(&unknown)) {
            let path = temp.path().join(name).join(id).join("nested/node");
            fs::create_dir_all(&path).unwrap();
            fs::write(path.join("marker"), "workspace").unwrap();
        }
    }
    runtime.clear_history().unwrap();
    for name in [".pi-n-worktrees", ".pi-n-workspaces"] {
        for id in &ids {
            assert_eq!(
                temp.path().join(name).join(id).exists(),
                name == ".pi-n-workspaces"
            );
        }
        assert!(temp
            .path()
            .join(name)
            .join(&unknown)
            .join("nested/node/marker")
            .is_file());
    }
    assert!(runtime.store.runs().unwrap().is_empty());
    assert!(source.join("tracked.txt").is_file());
}

#[test]
fn failed_historical_cleanup_keeps_database_ownership_for_retry() {
    let (temp, _source, mut runtime) = setup(true, single());
    let old_id = runtime.state.run_id.clone();
    runtime
        .create(single(), runtime.state.mode.compile_view().config.clone().unwrap())
        .unwrap();
    let retained = temp.path().join(".pi-n-worktrees").join(&old_id);
    fs::create_dir_all(&retained).unwrap();
    let outside = temp.path().join("outside");
    fs::create_dir_all(outside.join(&old_id)).unwrap();
    fs::remove_dir_all(temp.path().join(".pi-n-worktrees")).unwrap();
    crate::path_safety::directory_link(&outside, &temp.path().join(".pi-n-worktrees"));
    assert!(runtime.delete_run(&old_id).is_err());
    assert!(runtime.store.contains_run(&old_id).unwrap());
    assert!(
        retained.is_dir(),
        "validate all targets before deleting the first one"
    );
    assert!(outside.join(&old_id).is_dir());
}

#[test]
fn deleting_a_noncurrent_running_run_is_rejected() {
    let (temp, _source, mut worker) = setup(true, single());
    worker.approve().unwrap();
    worker.jobs().unwrap();
    let id = worker.state.run_id.clone();
    let path = temp.path().join(".pi-n-worktrees").join(&id);
    fs::create_dir_all(&path).unwrap();
    let mut idle = worker.open_run("").unwrap();
    assert!(idle.delete_run(&id).unwrap_err().contains("running"));
    assert!(path.is_dir());
    assert!(worker.store.contains_run(&id).unwrap());
}

#[test]
fn reset_retains_failed_workspaces_until_explicit_run_deletion() {
    let (temp, source, mut runtime) = setup(true, single());
    runtime.approve().unwrap();
    let job = runtime.jobs().unwrap().remove(0);
    let path = Path::new(&job.execution.worktree);
    fs::create_dir_all(path).unwrap();
    let other = temp.path().join(".pi-n-worktrees").join("other-run");
    fs::create_dir_all(&other).unwrap();
    runtime
        .emit(EventKind::Failed {
            node: job.execution.node,
            execution_id: Some(job.execution.id),
            error: "test".into(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
    let run_id = runtime.state.run_id.clone();
    runtime
        .store
        .remember_cleanup_targets(
            &run_id,
            &BTreeSet::from([crate::cleanup::Target::Workspace {
                parent: workspace::workspaces_parent(&runtime.root)
                    .canonicalize()
                    .unwrap(),
                bucket: ".pi-n-worktrees".into(),
                owner: run_id.clone(),
                checkout: None,
            }]),
        )
        .unwrap();
    runtime.reset_workspace().unwrap();
    assert!(path.exists(), "failed work belongs to the saved Run");
    assert_eq!(
        runtime.store.load(&run_id).unwrap().nodes["task"].status,
        "failed"
    );
    runtime.delete_run(&run_id).unwrap();
    assert!(!path.exists());
    assert!(other.exists());
    assert!(source.exists());
}

#[test]
fn deleting_last_plain_directory_run_removes_only_unused_shadow_repo() {
    let (_temp, source, mut runtime) = setup(false, single());
    let shadow = workspace::shadow_repo_dir(&source).unwrap();
    assert!(shadow.exists());

    let first = runtime.state.run_id.clone();
    let config = runtime.state.mode.compile_view().config.clone().unwrap();
    runtime.create(single(), config).unwrap();
    let second = runtime.state.run_id.clone();
    assert_ne!(first, second);
    assert!(shadow.exists());

    runtime.delete_run(&first).unwrap();
    assert!(
        shadow.exists(),
        "a remaining run still needs the shadow repo"
    );

    runtime.delete_run(&second).unwrap();
    assert!(
        !shadow.exists(),
        "the final conversation should release the shadow repo"
    );
}

#[test]
fn publication_reclaims_shadow_and_failure_retains_it() {
    for git in [false, true] {
        check_publication_reclaims_shadow(git);
    }
}

fn prepare_shadow_publication(git: bool) -> (TempDir, PathBuf, Runtime) {
    let (temp, source, mut runtime) = setup(git, single());
    workspace::remove_shadow_repo(&source).unwrap();
    runtime.approve().unwrap();
    let job = runtime.jobs().unwrap().remove(0);
    prepare_edit_job(&mut runtime, &job);
    finish_prepared_turn(&mut runtime, &job, "completed");
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "publishing");
    (temp, source, runtime)
}

fn check_publication_reclaims_shadow(git: bool) {
    let (_temp, source, mut runtime) = prepare_shadow_publication(git);
    // A failed publication keeps the snapshot for retry and evidence.
    runtime
        .emit(EventKind::PublicationFailed {
            error: "conflict".into(),
        })
        .unwrap();
    runtime.reclaim_shadow(&source).unwrap();
    let shadow = workspace::shadow_repo_if_exists(&source).unwrap().unwrap();
    assert!(runtime.store.shadow_repo_in_use(&shadow).unwrap());
    // Retry writes the merged result back to the source.
    runtime.retry_publication().unwrap();
    let publication = runtime.state.mode.compile_view().publication.clone().unwrap();
    let published =
        crate::graph_merge::merge_graph(&source, &publication.heads, || Err("conflict".into()))
            .unwrap();
    runtime
        .emit(EventKind::PublicationCompleted { head: published })
        .unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "completed");
    // A launchable result owns its code snapshot until the Run is deleted.
    let pinned = git && !cfg!(feature = "fixture");
    assert_eq!(runtime.state.mode.compile_view().published.result.is_some(), pinned);
    assert_eq!(runtime.shadow_reclaimable(&source).unwrap(), !pinned);
    runtime.reclaim_shadow(&source).unwrap();
    if pinned {
        assert!(runtime.store.shadow_repo_in_use(&shadow).unwrap());
        runtime.result_descriptor().unwrap();
        runtime.delete_run(&runtime.state.run_id.clone()).unwrap();
    }
    assert!(workspace::shadow_repo_if_exists(&source).unwrap().is_none());
    assert_eq!(fs::read_to_string(source.join("task.txt")).unwrap(), "completed");
    assert!(!runtime.store.shadow_repo_in_use(&shadow).unwrap());
    assert!(!runtime.store.referenced_shadow_repos().unwrap().contains(&crate::path_identity::path_key(&shadow)));
}

#[test]
fn shared_source_reclaims_after_last_incomplete_run() {
    let (_temp, source, mut runtime) = prepare_shadow_publication(false);
    let run_id = runtime.state.run_id.clone();
    let publication = runtime.state.mode.compile_view().publication.clone().unwrap();
    let published =
        crate::graph_merge::merge_graph(&source, &publication.heads, || Err("conflict".into()))
            .unwrap();
    runtime
        .emit(EventKind::PublicationCompleted { head: published })
        .unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    assert!(runtime.shadow_reclaimable(&source).unwrap());
    // A second, still-incomplete Run on the same source keeps the snapshot.
    let config = runtime.state.mode.compile_view().config.clone().unwrap();
    let mut other = Snapshot {
        run_id: Uuid::new_v4().to_string(),
        ..Default::default()
    };
    runtime
        .store
        .append(
            &mut other,
            EventKind::Created {
                goal: String::new(),
                graph: single(),
                config,
                planning_id: None,
                planning: None,
            },
        )
        .unwrap();
    assert!(runtime
        .store
        .shadow_repo_needed_by_other_run(&run_id, &source)
        .unwrap());
    runtime.reclaim_shadow(&source).unwrap();
    assert!(workspace::shadow_repo_if_exists(&source).unwrap().is_some());
    // Once every other Run is completed, the last finisher reclaims it.
    let mut other = runtime.store.load(&other.run_id).unwrap();
    runtime
        .store
        .append(
            &mut other,
            EventKind::PublicationCompleted {
                head: "deadbeef".into(),
            },
        )
        .unwrap();
    runtime.reclaim_shadow(&source).unwrap();
    assert!(workspace::shadow_repo_if_exists(&source).unwrap().is_none());
}

#[test]
fn completed_runs_release_only_snapshots_with_no_pending_downstream() {
    let (_temp, source, mut runtime) = setup(false, single());
    workspace::remove_shadow_repo(&source).unwrap();
    runtime.approve().unwrap();
    let mut job = runtime.jobs().unwrap().remove(0);
    assert_admitted_source(&mut runtime, &mut job);
    // An unfinished Run never releases its snapshot.
    assert!(!runtime.shadow_reclaimable(&source).unwrap());
    // A Graph Run that completed without publishing keeps its only copy.
    runtime.state.phase = "completed".into();
    assert!(!runtime.shadow_reclaimable(&source).unwrap());
    // A Direct Run cannot reclaim another Run's graph snapshot, even if
    // its projection carries an unrelated publication head.
    let mut direct = runtime.open_run("").unwrap();
    direct.open_direct_fixture("work".into(), runtime.state.mode.compile_view().config.clone().unwrap(), None).unwrap();
    let task = direct.jobs().unwrap().remove(0);
    direct.finish(&task.execution, Ok((String::new(), "done".into()))).unwrap();
    assert!(direct.jobs().unwrap().is_empty());
    assert_eq!(direct.state.phase, "completed");
    assert_direct_slot(&direct.state, "work");
    direct.state.mode.compile_mut().published.head = Some("unrelated-head".into());
    assert!(!direct.shadow_reclaimable(&source).unwrap());
    direct.reclaim_shadow(&source).unwrap();
    assert!(workspace::shadow_repo_if_exists(&source).unwrap().is_some());
}

#[test]
fn clear_history_rejects_active_merger_and_launching_result_runs() {
    let (_temp, _source, mut runtime) = setup(true, single());
    let config = runtime.state.mode.compile_view().config.clone().unwrap();
    let other_id = runtime.state.run_id.clone();
    runtime.create(single(), config).unwrap();

    let result_input = crate::environment::CompositeResult {
        domain: crate::environment::Domain {
            platform: "test".into(),
            arch: "test".into(),
            baseline: "base".into(),
            policy: "test".into(),
            contract: "test".into(),
        },
        code_ref: "code".into(),
        environment_ref: "env".into(),
        launch_ref: "launch".into(),
        layout: None,
        generation: "generation".into(),
        selected_from: vec![],
        inheritance: None,
    };
    let mut other = runtime.store.load(&other_id).unwrap();
    runtime
        .store
        .append(
            &mut other,
            EventKind::ResultExecutionStarted {
                input: result_input,
                args: vec![],
            },
        )
        .unwrap();
    assert_eq!(other.phase, "launching_result");

    let error = runtime.clear_history().unwrap_err();
    assert!(error.contains("another Run is active"), "{error}");

    runtime
        .store
        .append(
            &mut other,
            EventKind::ResultExecutionFailed {
                generation: "generation".into(),
                error: "stopped".into(),
            },
        )
        .unwrap();
    runtime
        .store
        .append(
            &mut other,
            EventKind::MergerStarted {
                execution: Execution {
                    merger_target: Some(crate::model::MergerTarget::Node("task".into())),
                    id: "merger-active".into(),
                    node: "merge:task".into(),
                    revision: 1,
                    attempt: 1,
                    session_id: "s1".into(),
                    worktree: "w1".into(),
                    before: String::new(),
                    workspace_lineage: vec![],
                    after: None,
                    input: None,
                    result: None,
                    status: "running".into(),
                    output: String::new(),
                    output_bytes: 0,
                    pid: None,
                    started_at: 0,
                    completed_at: None,
                    metrics: None,
                },
            },
        )
        .unwrap();
    // Simulate a running merger when phase itself is not planning/publishing/merging/launching_result.
    assert!(!matches!(
        other.phase.as_str(),
        "planning" | "publishing" | "merging" | "launching_result"
    ));
    assert!(other
        .mode.compile_view().mergers
        .iter()
        .any(|merger| merger.status == "running"));

    let error = runtime.clear_history().unwrap_err();
    assert!(error.contains("another Run is active"), "{error}");
}
