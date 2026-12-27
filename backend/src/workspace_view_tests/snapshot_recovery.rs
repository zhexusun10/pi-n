use super::*;

#[cfg(target_os = "macos")]
#[test]
fn current_provenance_metadata_is_ignored_after_load() {
    let temp = tempfile::tempdir().unwrap();
    let legacy_extra: crate::workspace_metadata::Extra =
        serde_json::from_value(serde_json::json!({
            "attributes": [["com.apple.provenance", [1, 2, 3]]],
            "security": [], "protected": false, "flags": 64, "owner": null, "efs": false
        }))
        .unwrap();
    let view = View {
        schema: VIEW_SCHEMA,
        source: "/legacy/source".into(),
        root_mode: 0o755,
        root_extra: legacy_extra.clone(),
        entries: BTreeMap::from([(
            "legacy".into(),
            Entry::Directory {
                mode: 0o755,
                extra: legacy_extra,
            },
        )]),
        hardlinks: Default::default(),
        repositories: BTreeMap::new(),
        git_entries: None,
        git_file: false,
        git_file_metadata: None,
        git_link: false,
        git_link_metadata: None,
        git_config: vec![],
        git_files: BTreeMap::new(),
        git_global: vec![],
    };
    save(temp.path(), &view).unwrap();

    let loaded = load(temp.path()).unwrap();
    assert_eq!(
        loaded.root_extra,
        crate::workspace_metadata::Extra::default()
    );
    assert!(matches!(
        loaded.entries.get("legacy"),
        Some(Entry::Directory { extra, .. })
            if *extra == crate::workspace_metadata::Extra::default()
    ));
}

#[test]
fn reused_slot_prunes_ignored_leftover_directories() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("plain");
    fs::create_dir_all(source.join("src/pkg")).unwrap();
    fs::write(source.join("src/pkg/mod.py"), "pkg\n").unwrap();
    let first = workspace::materialize_shadow_repo(&source, &[]).unwrap();
    let target = slot(&temp, "reused");
    workspace::prepare(&source, &target, &first, &[]).unwrap();
    assert_eq!(bytes(&target.join("src/pkg/mod.py")), b"pkg\n");

    // An earlier execution in this slot left an ignored cache behind. Graph
    // `checkout -f` rewrites tracked files only, so just the enclosing
    // directory survives and the scan records it.
    fs::create_dir_all(target.join("src/pkg/__pycache__")).unwrap();
    fs::write(
        target.join("src/pkg/__pycache__/mod.cpython-312.pyc"),
        "cache\n",
    )
    .unwrap();

    fs::remove_dir_all(source.join("src/pkg")).unwrap();
    let second = workspace::materialize_shadow_repo(&source, &[]).unwrap();
    workspace::prepare(&source, &target, &second, &[]).unwrap();
    assert!(
        !target.join("src/pkg").exists(),
        "an ignored-only leftover directory must not block a reused slot"
    );
    validate_ready(&target, &source).unwrap();
}

#[test]
fn reused_slot_keeps_unrecorded_project_content() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    fs::create_dir_all(source.join("src/pkg")).unwrap();
    fs::write(source.join("src/pkg/mod.py"), "pkg\n").unwrap();
    let base = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "unrecorded");
    workspace::prepare(&source, &target, &base, &[]).unwrap();

    // Caches are pruned, but an unrecorded authored file is never discarded.
    fs::create_dir_all(target.join("src/pkg/__pycache__")).unwrap();
    fs::write(target.join("src/pkg/__pycache__/mod.pyc"), "cache\n").unwrap();
    fs::write(target.join("notes.md"), "authored\n").unwrap();
    let error = workspace::prepare(&source, &target, &base, &[]).unwrap_err();
    assert!(
        error.contains("notes.md") && error.contains("unexpected entry"),
        "{error}"
    );
    assert_eq!(
        bytes(&target.join("src/pkg/__pycache__/mod.pyc")),
        b"cache\n"
    );
    assert_eq!(bytes(&target.join("notes.md")), b"authored\n");
}

#[test]
fn old_unhashed_state_directories_are_never_read_or_rewritten() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let base = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "state-legacy");
    let run = target.parent().unwrap();
    let old = run.join(".pi-n-state").join("state-legacy");
    fs::create_dir_all(&old).unwrap();
    fs::write(old.join("keep.txt"), "old data").unwrap();
    workspace::prepare(&source, &target, &base, &[]).unwrap();
    assert_eq!(
        fs::read_to_string(old.join("keep.txt")).unwrap(),
        "old data"
    );
    assert_ne!(crate::workspace_state::root(&target).unwrap(), old);
    assert!(crate::workspace_state::process_root(&target)
        .unwrap()
        .is_dir());
}

#[test]
fn existing_immutable_view_refreshes_the_local_ready_gate_without_rewriting_evidence() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let base = workspace::snapshot_repository(&source).unwrap();
    let node = slot(&temp, "shared-record");
    workspace::prepare(&source, &node, &base, &[]).unwrap();
    fs::write(node.join("tracked.txt"), "new project bytes").unwrap();
    let head = workspace::snapshot_node(&node, &source, "shared-record").unwrap();
    let record = record_path(&source, &head).unwrap();
    let original = fs::read(record.join("view.json")).unwrap();
    // Another slot can publish the same immutable commit before this slot
    // refreshes its own gate after moving HEAD. Reuse must finish local setup.
    fs::write(ready(&node).unwrap(), &base).unwrap();
    assert!(validate_ready(&node, &source).is_err());
    capture_node_scoped(&node, &source, &head, &[], None).unwrap();
    validate_ready(&node, &source).unwrap();
    assert_eq!(fs::read(record.join("view.json")).unwrap(), original);

    fs::write(ready(&node).unwrap(), &base).unwrap();
    fs::write(record.join("checksum"), "damaged").unwrap();
    assert!(capture_node_scoped(&node, &source, &head, &[], None).is_err());
    assert_eq!(
        fs::read_to_string(ready(&node).unwrap()).unwrap(),
        base,
        "corrupt shared evidence must never authorize a launch"
    );
}

#[test]
fn snapshot_readiness_recovery_refuses_unproven_or_changed_work_without_mutation() {
    for damage in [
        "dirty",
        "dirty-recorded",
        "checksum",
        "missing-checksum",
        "missing-view",
        "unknown-commit",
        "wrong-tree",
        "discarded-history",
        "missing-gate",
        "invalid-gate",
        "binding",
        "git-binding",
        "merge",
    ] {
        let temp = tempfile::tempdir().unwrap();
        let source = source(&temp);
        let base = workspace::snapshot_repository(&source).unwrap();
        let node = slot(&temp, "snapshot-recovery-refusal");
        let prepared = workspace::prepare(&source, &node, &base, &[]).unwrap();
        fs::write(node.join("tracked.txt"), "snapshot bytes\n").unwrap();
        let identity = stage_node_snapshot(&node, &source, &[]).unwrap().unwrap();
        let message = format!("snapshot\n\nworkspace-view:{identity}");
        workspace::git(&node, &["commit", "-m", &message]).unwrap();
        let snapshot = workspace::git(&node, &["rev-parse", "HEAD"]).unwrap();
        let immutable = record_path(&source, &snapshot).unwrap();
        if matches!(
            damage,
            "dirty-recorded" | "checksum" | "missing-checksum" | "missing-view"
        ) {
            capture_node_scoped(&node, &source, &snapshot, &[], None).unwrap();
            fs::write(ready(&node).unwrap(), &prepared).unwrap();
        }
        match damage {
            "dirty" | "dirty-recorded" => {
                fs::write(node.join("tracked.txt"), "later unfinished work\n").unwrap()
            }
            "checksum" => fs::write(immutable.join("checksum"), "damaged").unwrap(),
            "missing-checksum" => fs::remove_file(immutable.join("checksum")).unwrap(),
            "missing-view" => fs::remove_file(immutable.join("view.json")).unwrap(),
            "unknown-commit" => {
                workspace::git(
                    &node,
                    &["commit", "--allow-empty", "-m", "not a host snapshot"],
                )
                .unwrap();
            }
            "wrong-tree" | "discarded-history" => {
                let tree =
                    workspace::git(&node, &["rev-parse", &format!("{prepared}^{{tree}}")]).unwrap();
                let head = if damage == "wrong-tree" {
                    workspace::git(
                        &node,
                        &["commit-tree", &tree, "-p", &snapshot, "-m", &message],
                    )
                    .unwrap()
                } else {
                    workspace::git(&node, &["commit-tree", &tree, "-m", &message]).unwrap()
                };
                workspace::git(&node, &["update-ref", "HEAD", &head]).unwrap();
            }
            "missing-gate" => fs::remove_file(ready(&node).unwrap()).unwrap(),
            "invalid-gate" => fs::write(ready(&node).unwrap(), "invalid").unwrap(),
            "binding" => fs::write(binding(&node).unwrap(), "another source").unwrap(),
            "git-binding" => {
                workspace::project_git(
                    &node,
                    &["config", "core.worktree", source.to_str().unwrap()],
                )
                .unwrap();
            }
            "merge" => fs::write(
                workspace::private_git_dir(&node)
                    .unwrap()
                    .join("MERGE_HEAD"),
                &prepared,
            )
            .unwrap(),
            _ => unreachable!(),
        }
        let head = workspace::git(&node, &["rev-parse", "HEAD"]).unwrap();
        let gate = fs::read(ready(&node).unwrap()).ok();
        let index = fs::read(workspace::private_git_dir(&node).unwrap().join("index")).unwrap();
        let project = bytes(&node.join("tracked.txt"));
        let evidence = fs::read(immutable.join("view.json")).ok();
        let checksum = fs::read(immutable.join("checksum")).ok();
        let error =
            workspace::recover_snapshot_readiness(&node, &source, &prepared, &[]).unwrap_err();
        assert!(!error.is_empty(), "{damage}");
        assert_eq!(fs::read(ready(&node).unwrap()).ok(), gate, "{damage}");
        assert_eq!(
            workspace::git(&node, &["rev-parse", "HEAD"]).unwrap(),
            head,
            "{damage}"
        );
        assert_eq!(
            fs::read(workspace::private_git_dir(&node).unwrap().join("index")).unwrap(),
            index,
            "{damage}"
        );
        assert_eq!(bytes(&node.join("tracked.txt")), project, "{damage}");
        assert_eq!(
            fs::read(immutable.join("view.json")).ok(),
            evidence,
            "{damage}"
        );
        assert_eq!(
            fs::read(immutable.join("checksum")).ok(),
            checksum,
            "{damage}"
        );
        assert_eq!(
            bytes(&source.join("tracked.txt")),
            b"committed\n",
            "{damage}"
        );
    }
}

#[test]
fn snapshot_readiness_seal_reuse_finishes_only_the_local_gate() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let base = workspace::snapshot_repository(&source).unwrap();
    let node = slot(&temp, "seal-gate-reuse");
    let prepared = workspace::prepare(&source, &node, &base, &[]).unwrap();
    fs::write(node.join("tracked.txt"), "snapshot bytes\n").unwrap();
    let head = workspace::snapshot_node(&node, &source, "seal-gate-reuse").unwrap();
    let record = record_path(&source, &head).unwrap();
    let original = bytes(&record.join("view.json"));
    fs::write(ready(&node).unwrap(), &prepared).unwrap();
    assert_eq!(
        seal_prepared_scoped(&node, &source, &[], None).unwrap(),
        head
    );
    validate_ready(&node, &source).unwrap();
    assert_eq!(bytes(&record.join("view.json")), original);
    fs::write(ready(&node).unwrap(), &prepared).unwrap();
    fs::write(record.join("checksum"), "damaged").unwrap();
    assert!(seal_prepared_scoped(&node, &source, &[], None).is_err());
    assert_eq!(fs::read_to_string(ready(&node).unwrap()).unwrap(), prepared);
}

#[test]
fn prepared_reuse_rejects_corrupt_view_even_with_the_original_checksum() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let base = workspace::snapshot_repository(&source).unwrap();
    let node = slot(&temp, "corrupt-reuse");
    workspace::prepare(&source, &node, &base, &[]).unwrap();
    let head = workspace::snapshot_node(&node, &source, "corrupt-reuse").unwrap();
    let record = record_path(&source, &head).unwrap();
    let checksum = fs::read(record.join("checksum")).unwrap();
    let mut damaged: serde_json::Value =
        serde_json::from_slice(&fs::read(record.join("view.json")).unwrap()).unwrap();
    damaged["entries"]["tracked.txt"]["extra"]["security"] = serde_json::json!([9, 8, 7]);
    fs::write(
        record.join("view.json"),
        serde_json::to_vec(&damaged).unwrap(),
    )
    .unwrap();

    let error = seal_prepared_scoped(&node, &source, &[], None).unwrap_err();
    assert!(error.contains("Damaged project-view evidence"), "{error}");
    assert!(workspace::snapshot_node(&node, &source, "corrupt-reuse")
        .unwrap_err()
        .contains("Damaged project-view evidence"));
    assert_eq!(workspace::git(&node, &["rev-parse", "HEAD"]).unwrap(), head);
    assert_eq!(fs::read(record.join("checksum")).unwrap(), checksum);
}

#[test]
fn snapshot_does_not_repair_bad_checksum_or_partial_evidence_from_live_files() {
    for damage in ["checksum", "missing-checksum", "missing-view"] {
        let temp = tempfile::tempdir().unwrap();
        let source = source(&temp);
        let base = workspace::snapshot_repository(&source).unwrap();
        let node = slot(&temp, "partial-record");
        workspace::prepare(&source, &node, &base, &[]).unwrap();
        let head = workspace::snapshot_node(&node, &source, "partial-record").unwrap();
        let record = record_path(&source, &head).unwrap();
        match damage {
            "checksum" => fs::write(record.join("checksum"), "damaged").unwrap(),
            "missing-checksum" => fs::remove_file(record.join("checksum")).unwrap(),
            "missing-view" => fs::remove_file(record.join("view.json")).unwrap(),
            _ => unreachable!(),
        }
        assert!(
            workspace::snapshot_node(&node, &source, "partial-record").is_err(),
            "{damage}"
        );
        assert_eq!(
            workspace::git(&node, &["rev-parse", "HEAD"]).unwrap(),
            head,
            "{damage}"
        );
    }
}

#[test]
fn missing_or_corrupt_view_evidence_fails_without_exposing_graph_git() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let base = workspace::snapshot_repository(&source).unwrap();
    let record = record_path(&source, &base).unwrap();
    fs::write(record.join("checksum"), "damaged").unwrap();
    let target = slot(&temp, "refused");
    assert!(workspace::prepare(&source, &target, &base, &[])
        .unwrap_err()
        .contains("Damaged project-view"));
    assert!(!target.join(".git").exists());
    assert!(!is_bound(&target));
    assert_eq!(
        workspace::project_git(&source, &["log", "--format=%s"]).unwrap(),
        "project history"
    );
}

#[test]
fn reused_slot_rebinds_project_git_to_the_new_base() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    fs::create_dir_all(source.join("src/pkg")).unwrap();
    fs::write(source.join("src/pkg/mod.py"), "pkg\n").unwrap();
    workspace::git(&source, &["add", "src/pkg/mod.py"]).unwrap();
    workspace::git(&source, &["commit", "-qm", "add pkg"]).unwrap();
    let first = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "reused-git");
    workspace::prepare(&source, &target, &first, &[]).unwrap();
    assert_eq!(
        workspace::project_git(&target, &["rev-parse", "HEAD"]).unwrap(),
        first
    );

    fs::create_dir_all(target.join("src/pkg/__pycache__")).unwrap();
    fs::write(
        target.join("src/pkg/__pycache__/mod.cpython-312.pyc"),
        "cache\n",
    )
    .unwrap();
    workspace::git(&source, &["rm", "-q", "-r", "src/pkg"]).unwrap();
    workspace::git(&source, &["commit", "-qm", "drop pkg"]).unwrap();
    let second = workspace::snapshot_repository(&source).unwrap();

    // The slot's native project Git still stops at the previous base, which
    // cannot describe this one. Reusing the slot must follow the new reference
    // instead of failing staging composition on a missing tree object.
    workspace::prepare(&source, &target, &second, &[]).unwrap();
    assert_eq!(
        workspace::project_git(&target, &["rev-parse", "HEAD"]).unwrap(),
        second
    );
    assert!(!target.join("src/pkg").exists());
    assert_eq!(
        workspace::project_git(&target, &["status", "--porcelain"]).unwrap(),
        ""
    );
    validate_ready(&target, &source).unwrap();

    // Reusing the same slot for an ancestor base keeps the objects readable,
    // but the native index must still describe the files on disk.
    workspace::prepare(&source, &target, &first, &[]).unwrap();
    assert_eq!(
        workspace::project_git(&target, &["rev-parse", "HEAD"]).unwrap(),
        first
    );
    assert_eq!(
        workspace::project_git(&target, &["status", "--porcelain"]).unwrap(),
        ""
    );
    assert_eq!(bytes(&target.join("src/pkg/mod.py")), b"pkg\n");
}

#[test]
fn poisoned_unrecorded_shadow_head_recovers_prior_recorded_ancestor_for_composition() {
    let temp = tempfile::tempdir().unwrap();
    let repo = source(&temp);
    fs::write(repo.join("tracked.txt"), "dirty-base\n").unwrap();
    let base = workspace::snapshot_repository(&repo).unwrap();
    let node = slot(&temp, "worker");
    workspace::prepare(&repo, &node, &base, &[]).unwrap();
    fs::write(node.join("node.txt"), "from-node\n").unwrap();
    let node_head = workspace::snapshot_node_for_run(
        &node,
        &repo,
        "worker",
        Some(&uuid::Uuid::new_v4().to_string()),
    )
    .unwrap();

    let tree = workspace::repository_git(&repo, &["rev-parse", &format!("{base}^{{tree}}")]).unwrap();
    let poisoned = workspace::repository_git(
        &repo,
        &["commit-tree", &tree, "-p", &base, "-m", "poisoned"],
    )
    .unwrap();
    workspace::repository_git(&repo, &["update-ref", "HEAD", &poisoned]).unwrap();
    assert!(!has_record(&repo, &poisoned));

    // A later source snapshot must walk past the unrecorded shadow HEAD,
    // inherit `base` as its recorded ancestor, and keep `composition_base` valid.
    fs::write(repo.join("source-later.txt"), "edited\n").unwrap();
    let pub_input = workspace::snapshot_repository(&repo).unwrap();
    assert_eq!(
        composition_base(&repo, &pub_input, &[node_head]).unwrap(),
        base
    );
}
