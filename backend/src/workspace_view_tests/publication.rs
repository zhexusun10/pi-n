use super::*;

#[test]
fn publication_rejects_unbound_git_without_inference_from_the_archived_view() {
    let temp = tempfile::tempdir().unwrap();
    let repo = source(&temp);
    workspace::snapshot_repository(&repo).unwrap();
    let binding = workspace::SourceBinding::Plain;
    assert!(binding.resolve(&repo).unwrap_err().contains("Unsupported source binding"));
}

#[test]
fn recorded_links_reject_incompatible_evidence_and_preserve_the_record() {
    let temp = tempfile::tempdir().unwrap();
    let repo = source(&temp);
    let head = workspace::snapshot_repository(&repo).unwrap();
    let record = record_path(&repo, &head).unwrap();
    let path = record.join("view.json");
    let checksum = fs::read(record.join("checksum")).unwrap();
    let mut view: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    // Omitting null or false metadata would otherwise decode to the same
    // normalized checksum as an explicitly recorded value.
    for (parent, field) in [
        ("/root_extra", "efs"), ("/root_extra", "owner"),
        ("", "git_entries"), ("", "git_file_metadata"), ("", "git_link_metadata"),
    ] {
        let mut incomplete = view.clone();
        incomplete.pointer_mut(parent).unwrap().as_object_mut().unwrap().remove(field).unwrap();
        let bytes = serde_json::to_vec(&incomplete).unwrap();
        fs::write(&path, &bytes).unwrap();
        let error = recorded_links(&repo, &head).unwrap_err();
        assert!(error.contains("Unsupported project-view format") && error.contains(field), "{error}");
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert_eq!(fs::read(record.join("checksum")).unwrap(), checksum);
    }
    view["schema"] = serde_json::json!(VIEW_SCHEMA - 1);
    let unsupported = serde_json::to_vec(&view).unwrap();
    fs::write(&path, &unsupported).unwrap();
    assert!(recorded_links(&repo, &head).unwrap_err().contains("Unsupported project-view schema"));
    assert_eq!(fs::read(&path).unwrap(), unsupported);
    assert_eq!(fs::read(record.join("checksum")).unwrap(), checksum);
    fs::remove_file(&path).unwrap();
    assert!(recorded_links(&repo, &head).is_err(), "partial records are not absent");
    assert!(recorded_links(&repo, &"0".repeat(40)).unwrap().is_empty());
}

#[test]
fn publication_retains_empty_directories_added_to_source_after_fork() {
    for (plain, hardlinks, source_file_edit) in [
        (false, false, false),
        (true, false, false),
        (false, true, false),
        (true, true, false),
        (false, false, true),
        (true, false, true),
        (false, true, true),
        (true, true, true),
    ] {
        if hardlinks && !cfg!(unix) {
            continue;
        }
        let temp = tempfile::tempdir().unwrap();
        let source = if plain {
            let source = temp.path().join("plain");
            fs::create_dir(&source).unwrap();
            fs::write(source.join("tracked.txt"), "committed\n").unwrap();
            source
        } else {
            source(&temp)
        };
        if hardlinks {
            fs::hard_link(source.join("tracked.txt"), source.join("alias.txt")).unwrap();
        }
        let base = workspace::snapshot_repository(&source).unwrap();
        let node = slot(&temp, "source-late-node");
        workspace::prepare(&source, &node, &base, &[]).unwrap();
        fs::write(node.join("result"), "result").unwrap();
        let head = workspace::snapshot_node(&node, &source, "node").unwrap();
        fs::create_dir_all(source.join("late-empty/nested")).unwrap();
        if source_file_edit {
            fs::write(source.join("late-file"), "source edit").unwrap();
        }
        let published =
            crate::graph_merge::merge_graph(&source, &[head], || panic!("no conflict")).unwrap();
        let recorded = load(&record_path(&source, &published).unwrap()).unwrap();
        let follow = slot(&temp, "source-late-follow");
        workspace::prepare(&source, &follow, &published, &[]).unwrap();
        assert!(
            follow.join("late-empty/nested").is_dir(),
            "plain={plain}, hardlinks={hardlinks}, source_file_edit={source_file_edit}, recorded={:?}",
            recorded.entries.keys().collect::<Vec<_>>()
        );
    }
}

#[test]
fn publication_refuses_to_guess_when_common_view_evidence_is_missing() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let base = workspace::snapshot_repository(&source).unwrap();
    let node = slot(&temp, "missing-common-node");
    workspace::prepare(&source, &node, &base, &[]).unwrap();
    fs::write(node.join("result"), "result").unwrap();
    let head = workspace::snapshot_node(&node, &source, "node").unwrap();
    fs::create_dir(source.join("late-empty")).unwrap();
    let input = workspace::snapshot_repository(&source).unwrap();
    assert_ne!(base, input);
    fs::remove_dir_all(record_path(&source, &base).unwrap()).unwrap();
    let error =
        crate::graph_merge::merge_graph(&source, &[head], || panic!("no conflict")).unwrap_err();
    assert!(error.contains("common project-view evidence"), "{error}");
    assert!(!source.join("result").exists());
    assert!(source.join("late-empty").is_dir());
}

#[test]
fn publication_keeps_source_metadata_when_the_user_commits_after_the_fork() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    fs::write(source.join("untracked"), "initial dirty file").unwrap();
    let base = workspace::snapshot_repository(&source).unwrap();
    let node = slot(&temp, "source-commit-node");
    workspace::prepare(&source, &node, &base, &[]).unwrap();
    fs::write(node.join("result"), "result").unwrap();
    let head = workspace::snapshot_node(&node, &source, "node").unwrap();
    fs::write(source.join("user-commit"), "user history").unwrap();
    workspace::project_git(&source, &["add", "user-commit"]).unwrap();
    workspace::project_git(&source, &["commit", "-qm", "user commit"]).unwrap();
    fs::create_dir_all(source.join("late-empty/nested")).unwrap();
    let published =
        crate::graph_merge::merge_graph(&source, &[head], || panic!("no conflict")).unwrap();
    let follow = slot(&temp, "source-commit-follow");
    workspace::prepare(&source, &follow, &published, &[]).unwrap();
    assert!(follow.join("late-empty/nested").is_dir());
}

#[test]
fn publication_does_not_reintroduce_source_changes_reverted_after_fork() {
    for capture_clean_first in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let source = source(&temp);
        if capture_clean_first {
            workspace::snapshot_repository(&source).unwrap();
        }
        fs::write(source.join("tracked.txt"), "temporary source edit\n").unwrap();
        let base = workspace::snapshot_repository(&source).unwrap();
        let node = slot(&temp, "reverted-source-node");
        workspace::prepare(&source, &node, &base, &[]).unwrap();
        fs::write(node.join("result"), "result").unwrap();
        let head = workspace::snapshot_node(&node, &source, "node").unwrap();
        fs::write(source.join("tracked.txt"), "committed\n").unwrap();
        crate::graph_merge::merge_graph(&source, &[head], || panic!("no conflict")).unwrap();
        assert_eq!(
            bytes(&source.join("tracked.txt")),
            b"committed\n",
            "capture_clean_first={capture_clean_first}"
        );
        assert_eq!(bytes(&source.join("result")), b"result");
    }
}

#[cfg(unix)]
#[test]
fn workspace_free_publication_preserves_file_metadata_and_empty_directories() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    fs::create_dir_all(source.join("source-empty/nested")).unwrap();
    let base = workspace::snapshot_repository(&source).unwrap();
    let node = slot(&temp, "metadata-publication-node");
    workspace::prepare(&source, &node, &base, &[]).unwrap();
    fs::write(node.join("tracked.txt"), "updated bytes\n").unwrap();
    fs::set_permissions(node.join("tracked.txt"), fs::Permissions::from_mode(0o600)).unwrap();
    fs::create_dir_all(node.join("node-empty/nested")).unwrap();
    let head = workspace::snapshot_node(&node, &source, "metadata-publication").unwrap();

    let published =
        crate::graph_merge::merge_graph(&source, &[head], || panic!("no conflict")).unwrap();
    let follow = slot(&temp, "metadata-publication-follow");
    workspace::prepare(&source, &follow, &published, &[]).unwrap();
    assert_eq!(bytes(&follow.join("tracked.txt")), b"updated bytes\n");
    assert_eq!(
        fs::metadata(follow.join("tracked.txt"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    assert!(follow.join("source-empty/nested").is_dir());
    assert!(follow.join("node-empty/nested").is_dir());
    verify_result(&follow, &source, &published).unwrap();
}

#[cfg(unix)]
#[test]
fn workspace_free_publication_rejects_conflicting_file_metadata() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    fs::set_permissions(source.join("tracked.txt"), fs::Permissions::from_mode(0o644)).unwrap();
    let base = workspace::snapshot_repository(&source).unwrap();
    let mut heads = Vec::new();
    for (name, mode) in [("metadata-left", 0o600), ("metadata-right", 0o640)] {
        let node = slot(&temp, name);
        workspace::prepare(&source, &node, &base, &[]).unwrap();
        fs::set_permissions(node.join("tracked.txt"), fs::Permissions::from_mode(mode)).unwrap();
        heads.push(workspace::snapshot_node(&node, &source, name).unwrap());
    }
    let error =
        crate::graph_merge::merge_graph(&source, &heads, || panic!("no Git conflict")).unwrap_err();
    assert!(error.contains("metadata composition conflict"), "{error}");
    assert_eq!(bytes(&source.join("tracked.txt")), b"committed\n");
}

#[cfg(unix)]
#[test]
fn workspace_free_publication_keeps_link_target_whitespace() {
    use std::os::unix::fs::symlink;

    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    symlink(" target \n", source.join("link")).unwrap();
    let base = workspace::snapshot_repository(&source).unwrap();
    let node = slot(&temp, "link-publication-node");
    workspace::prepare(&source, &node, &base, &[]).unwrap();
    fs::write(node.join("result"), "result").unwrap();
    let head = workspace::snapshot_node(&node, &source, "link-publication").unwrap();
    let published =
        crate::graph_merge::merge_graph(&source, &[head], || panic!("no conflict")).unwrap();
    let follow = slot(&temp, "link-publication-follow");
    workspace::prepare(&source, &follow, &published, &[]).unwrap();
    assert_eq!(
        fs::read_link(follow.join("link")).unwrap(),
        Path::new(" target \n")
    );
    verify_result(&follow, &source, &published).unwrap();
}

#[cfg(unix)]
#[test]
fn publication_rejects_hardlinks_with_divergent_composed_contents() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    fs::write(source.join("a"), "same\n").unwrap();
    fs::write(source.join("b"), "same\n").unwrap();
    let base = workspace::snapshot_repository(&source).unwrap();
    let linked = slot(&temp, "hardlink-publication-linked");
    workspace::prepare(&source, &linked, &base, &[]).unwrap();
    fs::remove_file(linked.join("b")).unwrap();
    fs::hard_link(linked.join("a"), linked.join("b")).unwrap();
    let linked_head = workspace::snapshot_node(&linked, &source, "link").unwrap();
    let edited = slot(&temp, "hardlink-publication-edited");
    workspace::prepare(&source, &edited, &base, &[]).unwrap();
    fs::write(edited.join("a"), "different\n").unwrap();
    let edited_head = workspace::snapshot_node(&edited, &source, "edit").unwrap();

    let error = crate::graph_merge::merge_graph(&source, &[linked_head, edited_head], || {
        panic!("no Git conflict")
    })
    .unwrap_err();
    assert!(error.contains("Hardlinked task paths"), "{error}");
    assert_eq!(bytes(&source.join("a")), b"same\n");
    assert_eq!(bytes(&source.join("b")), b"same\n");
}

#[cfg(unix)]
#[test]
fn publication_retains_unchanged_special_entries_in_the_composed_view() {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::FileTypeExt;

    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let fifo = CString::new(source.join("events").as_os_str().as_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    let base = workspace::snapshot_repository(&source).unwrap();
    let node = slot(&temp, "fifo-publication-node");
    workspace::prepare(&source, &node, &base, &[]).unwrap();
    fs::write(node.join("result"), "result").unwrap();
    let head = workspace::snapshot_node(&node, &source, "fifo-publication").unwrap();
    let published =
        crate::graph_merge::merge_graph(&source, &[head], || panic!("no conflict")).unwrap();
    let follow = slot(&temp, "fifo-publication-follow");
    workspace::prepare(&source, &follow, &published, &[]).unwrap();
    assert!(fs::symlink_metadata(follow.join("events"))
        .unwrap()
        .file_type()
        .is_fifo());
    verify_result(&follow, &source, &published).unwrap();
}

/// A publication that changes only a file's executable bit must record that
/// mode: the composed view is what a later result workspace is verified against.
#[cfg(unix)]
#[test]
fn workspace_free_composition_records_a_mode_only_change() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let base = workspace::snapshot_repository(&source).unwrap();
    let node = slot(&temp, "node");
    workspace::prepare(&source, &node, &base, &[]).unwrap();
    fs::set_permissions(node.join("tracked.txt"), fs::Permissions::from_mode(0o755)).unwrap();
    let head = workspace::snapshot_node(&node, &source, "node").unwrap();
    let published =
        crate::graph_merge::merge_graph(&source, &[head], || Err("no conflict".into())).unwrap();
    assert!(
        source
            .join("tracked.txt")
            .metadata()
            .unwrap()
            .permissions()
            .mode()
            & 0o111
            != 0,
        "delivery keeps the tree's executable bit"
    );

    // The composed record must agree with the tree's executable bit, not with
    // the earlier view that still describes the unchanged bytes.
    let recorded = load(&record_path(&source, &published).unwrap()).unwrap();
    match recorded.entries.get("tracked.txt") {
        Some(Entry::File { mode, .. }) => {
            assert_eq!(
                mode & 0o111,
                0o111,
                "composed view keeps the executable bit"
            )
        }
        other => panic!("missing recorded file entry: {other:?}"),
    }
    let follow = slot(&temp, "follow-up");
    workspace::prepare(&source, &follow, &published, &[]).unwrap();
    verify_result(&follow, &source, &published).unwrap();
}

#[cfg(unix)]
#[test]
fn materialized_publication_conflict_preserves_parent_directory_metadata_and_succeeds() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let repo = source(&temp);
    let base = workspace::snapshot_repository(&repo).unwrap();

    #[cfg(target_os = "macos")]
    let set_cargo_like_xattr = |dir: &Path| {
        use std::os::unix::ffi::OsStrExt;
        let xattr = std::ffi::CString::new("com.apple.fileprovider.ignore#P").unwrap();
        let c_path = std::ffi::CString::new(dir.as_os_str().as_bytes()).unwrap();
        assert_eq!(
            unsafe {
                libc::setxattr(
                    c_path.as_ptr(),
                    xattr.as_ptr(),
                    b"1".as_ptr().cast(),
                    1,
                    0,
                    0,
                )
            },
            0
        );
    };

    let mut heads = Vec::new();
    for (name, content) in [("left", "left-build\n"), ("right", "right-build\n")] {
        let node = slot(&temp, name);
        workspace::prepare(&repo, &node, &base, &[]).unwrap();
        let target_dir = node.join("backend/target");
        fs::create_dir_all(target_dir.join("debug")).unwrap();
        fs::write(target_dir.join("debug/pi-n"), content).unwrap();
        fs::set_permissions(&target_dir, fs::Permissions::from_mode(0o700)).unwrap();
        #[cfg(target_os = "macos")]
        set_cargo_like_xattr(&target_dir);
        heads.push(workspace::snapshot_node(&node, &repo, name).unwrap());
    }

    let extra_node = slot(&temp, "empty-dir");
    workspace::prepare(&repo, &extra_node, &base, &[]).unwrap();
    fs::create_dir_all(extra_node.join("src-tauri/resources")).unwrap();
    heads.push(workspace::snapshot_node(&extra_node, &repo, "empty-dir").unwrap());

    let expected_extra = {
        let left_record = record_path(&repo, &heads[0]).unwrap();
        let left_view = load(&left_record).unwrap();
        match left_view.entries.get("backend/target") {
            Some(Entry::Directory { extra, .. }) => extra.clone(),
            other => panic!("expected backend/target directory metadata, got {other:?}"),
        }
    };

    let mut saw_conflict = false;
    let published = crate::graph_merge::merge_graph_with_workspace(&repo, &heads, |ws| {
        saw_conflict = true;
        // Mirrors `resolve_with_merger_for_node_revision`: prepare the conflict
        // project view before the Merger runs, resolve, commit and seal.
        prepare_conflicts(&repo, ws)?;
        let target_dir = ws.join("backend/target");
        let meta = fs::symlink_metadata(&target_dir).map_err(|e| e.to_string())?;
        assert_eq!(
            meta.permissions().mode() & 0o777,
            0o700,
            "prepare_conflicts must inherit parent directory mode even from an unbound composition workspace"
        );
        assert_eq!(
            crate::workspace_metadata::capture(&target_dir, &meta)?,
            expected_extra,
            "prepare_conflicts must inherit parent directory xattrs before Merger runs"
        );
        assert!(
            ws.join("src-tauri/resources").is_dir(),
            "prepare_conflicts must inherit parent empty directories"
        );
        fs::write(target_dir.join("debug/pi-n"), "resolved-build\n").map_err(|e| e.to_string())?;
        workspace::git(ws, &["add", "-f", "--", "backend/target/debug/pi-n"])?;
        crate::graph_merge::finish_project_resolution(ws, &[])?;
        seal_prepared_scoped(ws, &repo, &[], None)?;
        Ok(())
    })
    .unwrap();

    assert!(saw_conflict);
    assert_eq!(
        bytes(&repo.join("backend/target/debug/pi-n")),
        b"resolved-build\n"
    );
    let follow = slot(&temp, "published-follow");
    workspace::prepare(&repo, &follow, &published, &[]).unwrap();
    let follow_meta = fs::symlink_metadata(follow.join("backend/target")).unwrap();
    assert_eq!(follow_meta.permissions().mode() & 0o777, 0o700);
    assert_eq!(
        crate::workspace_metadata::capture(&follow.join("backend/target"), &follow_meta).unwrap(),
        expected_extra
    );
    assert!(follow.join("src-tauri/resources").is_dir());
}

#[cfg(unix)]
#[test]
fn publication_retry_accepts_existing_merger_commit_superseding_parent_metadata() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let repo = source(&temp);
    let base = workspace::snapshot_repository(&repo).unwrap();

    let mut heads = Vec::new();
    for (name, content) in [("left", "left\n"), ("right", "right\n")] {
        let node = slot(&temp, name);
        workspace::prepare(&repo, &node, &base, &[]).unwrap();
        let target_dir = node.join("backend/target");
        fs::create_dir_all(target_dir.join("debug")).unwrap();
        fs::write(target_dir.join("debug/pi-n"), content).unwrap();
        fs::set_permissions(&target_dir, fs::Permissions::from_mode(0o700)).unwrap();
        heads.push(workspace::snapshot_node(&node, &repo, name).unwrap());
    }

    let pub_path = slot(&temp, "publication-retry");
    // First attempt: Merger resolves and seals a merge commit with different
    // directory metadata, then fails before `prepared.json` is written (the
    // same retained state as a failed publication retry).
    let mut first_calls = 0usize;
    let first_err =
        crate::graph_merge::merge_graph_scoped_at(&repo, &heads, &[], &pub_path, None, |ws| {
            first_calls += 1;
            prepare_conflicts(&repo, ws)?;
            let target_dir = ws.join("backend/target");
            fs::set_permissions(&target_dir, fs::Permissions::from_mode(0o755))
                .map_err(|e| e.to_string())?;
            fs::write(target_dir.join("debug/pi-n"), "merged\n").map_err(|e| e.to_string())?;
            workspace::git(ws, &["add", "-f", "--", "backend/target/debug/pi-n"])?;
            crate::graph_merge::finish_project_resolution(ws, &[])?;
            seal_prepared_scoped(ws, &repo, &[], None)?;
            Err("simulated interruption after sealing merger commit".into())
        })
        .unwrap_err();
    assert_eq!(first_calls, 1);
    assert!(matches!(&first_err, SourceError::Failed(message) if message.contains("simulated interruption")), "{first_err}");

    // Second attempt: retry against the retained workspace whose HEAD is
    // already the sealed Merger commit descending from all parents.
    let published = crate::graph_merge::merge_graph_scoped_at(&repo, &heads, &[], &pub_path, None, |_| {
        panic!("retained merger commit already includes all parents")
    })
    .unwrap();

    assert_eq!(bytes(&repo.join("backend/target/debug/pi-n")), b"merged\n");
    let follow = slot(&temp, "retry-follow");
    workspace::prepare(&repo, &follow, &published, &[]).unwrap();
    assert_eq!(
        fs::symlink_metadata(follow.join("backend/target"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o755
    );

    // Independent parents with divergent metadata must still fail closed before
    // any Merger runs.
    let mut conflicting_heads = Vec::new();
    for (name, content, mode) in [
        ("conflict-a", "a\n", 0o700),
        ("conflict-b", "b\n", 0o750),
    ] {
        let node = slot(&temp, name);
        workspace::prepare(&repo, &node, &base, &[]).unwrap();
        let dir = node.join("divergent");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("file.txt"), content).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(mode)).unwrap();
        conflicting_heads.push(workspace::snapshot_node(&node, &repo, name).unwrap());
    }
    let conflict_err =
        crate::graph_merge::merge_graph_with_workspace(&repo, &conflicting_heads, |ws| {
            prepare_conflicts(&repo, ws)
        })
        .unwrap_err();
    assert!(
        conflict_err.contains("Project metadata composition conflict at divergent"),
        "{conflict_err}"
    );
}

#[cfg(unix)]
#[test]
fn prepare_conflicts_uses_common_composition_base_when_source_advances_after_fork() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let repo = source(&temp);
    fs::set_permissions(repo.join("tracked.txt"), fs::Permissions::from_mode(0o644)).unwrap();
    let base = workspace::snapshot_repository(&repo).unwrap();

    let mut heads = Vec::new();
    for (name, content) in [("left", "left\n"), ("right", "right\n")] {
        let node = slot(&temp, name);
        workspace::prepare(&repo, &node, &base, &[]).unwrap();
        fs::write(node.join("shared.txt"), content).unwrap();
        heads.push(workspace::snapshot_node(&node, &repo, name).unwrap());
    }

    // Source metadata advances after the nodes forked.
    fs::set_permissions(repo.join("tracked.txt"), fs::Permissions::from_mode(0o600)).unwrap();

    let published = crate::graph_merge::merge_graph_with_workspace(&repo, &heads, |ws| {
        prepare_conflicts(&repo, ws)?;
        assert_eq!(
            fs::symlink_metadata(ws.join("tracked.txt"))
                .map_err(|e| e.to_string())?
                .permissions()
                .mode()
                & 0o777,
            0o600,
            "prepare_conflicts must compose against the common ancestor so source metadata edits are preserved"
        );
        fs::write(ws.join("shared.txt"), "resolved\n").map_err(|e| e.to_string())?;
        workspace::git(ws, &["add", "-f", "--", "shared.txt"])?;
        crate::graph_merge::finish_project_resolution(ws, &[])?;
        seal_prepared_scoped(ws, &repo, &[], None)?;
        Ok(())
    })
    .unwrap();

    let follow = slot(&temp, "source-advanced-follow");
    workspace::prepare(&repo, &follow, &published, &[]).unwrap();
    assert_eq!(
        fs::symlink_metadata(follow.join("tracked.txt"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    assert_eq!(bytes(&repo.join("shared.txt")), b"resolved\n");
}
