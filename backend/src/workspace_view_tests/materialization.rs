use super::*;

#[test]
fn fork_inherits_explicit_project_commits_without_internal_snapshots() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let base = workspace::snapshot_repository(&source).unwrap();
    let a = slot(&temp, "a");
    workspace::prepare(&source, &a, &base, &[]).unwrap();
    fs::write(a.join("tracked.txt"), "agent change\n").unwrap();
    workspace::project_git(&a, &["add", "tracked.txt"]).unwrap();
    workspace::project_git(&a, &["commit", "-qm", "actual task commit"]).unwrap();
    let agent_head = workspace::project_git(&a, &["rev-parse", "HEAD"]).unwrap();
    let result = workspace::snapshot_node(&a, &source, "a").unwrap();
    assert_eq!(
        workspace::project_git(&a, &["rev-parse", "HEAD"]).unwrap(),
        agent_head
    );
    let b = slot(&temp, "b");
    workspace::prepare(&source, &b, &result, &[]).unwrap();
    assert_eq!(
        workspace::project_git(&b, &["rev-parse", "HEAD"]).unwrap(),
        agent_head
    );
    assert_eq!(
        workspace::project_git(&b, &["log", "--all", "--format=%s"]).unwrap(),
        "actual task commit\nproject history"
    );
    assert!(workspace::project_git(&b, &["cat-file", "-e", &result]).is_err());
    fs::write(b.join("tracked.txt"), "independent fork\n").unwrap();
    assert_eq!(bytes(&a.join("tracked.txt")), b"agent change\n");
    assert_eq!(bytes(&source.join("tracked.txt")), b"committed\n");
}

#[test]
fn plain_project_stays_without_git_and_keeps_empty_directories() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("plain");
    fs::create_dir_all(source.join("empty")).unwrap();
    fs::write(source.join(".env"), "plain config\n").unwrap();
    let base = workspace::materialize_shadow_repo(&source, &[]).unwrap();
    let target = slot(&temp, "plain");
    workspace::prepare(&source, &target, &base, &[]).unwrap();
    assert!(!target.join(".git").exists());
    assert!(target.join("empty").is_dir());
    assert_eq!(bytes(&target.join(".env")), b"plain config\n");
    assert!(workspace::project_git(&target, &["rev-parse", "--show-toplevel"]).is_err());
    fs::write(target.join("result"), "task result").unwrap();
    let result = workspace::snapshot_node(&target, &source, "plain").unwrap();
    let fork = slot(&temp, "plain-fork");
    workspace::prepare(&source, &fork, &base, &[result]).unwrap();
    assert!(!fork.join(".git").exists());
    assert_eq!(bytes(&fork.join("result")), b"task result");
}

#[cfg(unix)]
#[test]
fn legacy_foreign_ownership_is_inherited_without_privileged_chown() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let temp = tempfile::tempdir().unwrap();
    let project_metadata = fs::metadata(temp.path()).unwrap();
    let source = temp.path().join("plain");
    fs::create_dir(&source).unwrap();
    fs::write(source.join("original"), "unchanged source").unwrap();
    let base = workspace::materialize_shadow_repo(&source, &[]).unwrap();
    let upstream = slot(&temp, "upstream");
    workspace::prepare(&source, &upstream, &base, &[]).unwrap();
    let upstream_file = upstream.join("output");
    fs::write(&upstream_file, "task output").unwrap();
    #[cfg(target_os = "macos")]
    {
        let xattr = std::ffi::CString::new("com.example.pi-n-test").unwrap();
        let upstream_path = std::ffi::CString::new(std::os::unix::ffi::OsStrExt::as_bytes(
            upstream_file.as_os_str(),
        ))
        .unwrap();
        assert_eq!(
            unsafe {
                libc::setxattr(
                    upstream_path.as_ptr(),
                    xattr.as_ptr(),
                    b"preserved".as_ptr().cast(),
                    b"preserved".len(),
                    0,
                    0,
                )
            },
            0
        );
    }
    let upstream_meta = fs::symlink_metadata(&upstream_file).unwrap();
    let upstream_extra =
        crate::workspace_metadata::capture(&upstream_file, &upstream_meta).unwrap();
    let result = workspace::snapshot_node(&upstream, &source, "upstream").unwrap();

    let mut recorded = Vec::new();
    for head in [&base, &result] {
        let record = record_path(&source, head).unwrap();
        let mut legacy = serde_json::to_value(load(&record).unwrap()).unwrap();
        legacy["root_extra"]["owner"] =
            serde_json::json!([project_metadata.uid(), project_metadata.gid()]);
        for (name, entry) in legacy["entries"].as_object_mut().unwrap() {
            let owner = if name == "output" {
                (u32::MAX - 1, u32::MAX - 2)
            } else {
                (project_metadata.uid(), project_metadata.gid())
            };
            entry["extra"]["owner"] = serde_json::json!([owner.0, owner.1]);
        }
        save(&record, &serde_json::from_value(legacy).unwrap()).unwrap();
        let original_view = fs::read(record.join("view.json")).unwrap();
        let original_checksum = fs::read(record.join("checksum")).unwrap();
        recorded.push((record, original_view, original_checksum));
    }

    let identity = node_identity_scoped(&upstream, &source, &[])
        .unwrap()
        .unwrap();
    assert!(record_matches(&source, &result, &identity).unwrap());
    let downstream = slot(&temp, "downstream");
    let inherited = downstream.join("output");
    workspace::prepare(&source, &downstream, &base, &[result.clone()]).unwrap();
    let actual = fs::symlink_metadata(&inherited).unwrap();
    assert_eq!(
        (actual.uid(), actual.gid()),
        (project_metadata.uid(), project_metadata.gid())
    );
    assert_eq!(actual.mode() & 0o7777, upstream_meta.mode() & 0o7777);
    assert!(crate::workspace_metadata::capture(&inherited, &actual)
        .unwrap()
        .identical(&upstream_extra));
    assert_ne!(actual.ino(), upstream_meta.ino());
    assert_eq!(fs::read(&inherited).unwrap(), b"task output");
    assert_eq!(fs::read(&upstream_file).unwrap(), b"task output");
    let upstream_after = fs::symlink_metadata(&upstream_file).unwrap();
    assert_eq!(
        (upstream_after.uid(), upstream_after.gid()),
        (upstream_meta.uid(), upstream_meta.gid())
    );
    assert!(!source.join("output").exists());
    assert_eq!(
        fs::read(source.join("original")).unwrap(),
        b"unchanged source"
    );
    for (record, original_view, original_checksum) in recorded {
        assert_eq!(fs::read(record.join("view.json")).unwrap(), original_view);
        assert_eq!(
            fs::read(record.join("checksum")).unwrap(),
            original_checksum
        );
    }
    validate_ready(&downstream, &source).unwrap();

    // A previous failed preparation can leave this slot and its Git merge
    // present without a ready marker. Retry the retained slot as-is.
    fs::remove_file(ready(&downstream).unwrap()).unwrap();
    assert!(validate_ready(&downstream, &source).is_err());
    workspace::prepare(&source, &downstream, &base, std::slice::from_ref(&result)).unwrap();
    assert_eq!(fs::read(&inherited).unwrap(), b"task output");
    assert_ne!(
        fs::symlink_metadata(&inherited).unwrap().ino(),
        upstream_meta.ino()
    );
    validate_ready(&downstream, &source).unwrap();

    // Where another supplementary group is available, verify an actual
    // ownership-only change rather than relying solely on synthetic evidence.
    let count = unsafe { libc::getgroups(0, std::ptr::null_mut()) };
    if count > 0 {
        let mut groups = vec![0 as libc::gid_t; count as usize];
        let count = unsafe { libc::getgroups(count, groups.as_mut_ptr()) };
        assert!(count >= 0);
        groups.truncate(count as usize);
        let changed = groups
            .into_iter()
            .filter(|gid| *gid != upstream_meta.gid())
            .any(|gid| {
                std::os::unix::fs::chown(&upstream_file, None, Some(gid)).is_ok()
                    && fs::symlink_metadata(&upstream_file)
                        .is_ok_and(|metadata| metadata.gid() != upstream_meta.gid())
            });
        if changed {
            assert_ne!(
                fs::symlink_metadata(&upstream_file).unwrap().gid(),
                upstream_meta.gid()
            );
            assert_eq!(
                workspace::snapshot_node(&upstream, &source, "upstream").unwrap(),
                result
            );
            verify_result(&upstream, &source, &result).unwrap();
        }
    }

    // Ignoring host ownership must not hide actual project-permission changes.
    fs::set_permissions(
        &upstream_file,
        fs::Permissions::from_mode((upstream_meta.mode() & 0o7777) ^ 0o100),
    )
    .unwrap();
    assert!(verify_result(&upstream, &source, &result).is_err());
}

#[cfg(windows)]
#[cfg(windows)]
#[test]
fn efs_encrypted_entries_stay_encrypted_and_readable() {
    use std::os::windows::fs::MetadataExt;
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let file = source.join("tracked.txt");
    if let Err(error) = crate::workspace_metadata::set_encrypted(&file, true) {
        // The host volume genuinely lacks EFS; report it instead of pretending.
        eprintln!("EFS is unavailable on this Windows host volume: {error}");
        return;
    }
    assert_ne!(
        fs::symlink_metadata(&file).unwrap().file_attributes() & 0x4000,
        0
    );
    let base = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "efs");
    workspace::prepare(&source, &target, &base, &[]).unwrap();
    let metadata = fs::symlink_metadata(target.join("tracked.txt")).unwrap();
    assert_ne!(
        metadata.file_attributes() & 0x4000,
        0,
        "private project entry lost native EFS encryption"
    );
    assert_eq!(bytes(&target.join("tracked.txt")), b"committed\n");
    let result = workspace::snapshot_node(&target, &source, "efs").unwrap();
    let fork = slot(&temp, "efs-fork");
    workspace::prepare(&source, &fork, &result, &[]).unwrap();
    assert_ne!(
        fs::symlink_metadata(fork.join("tracked.txt"))
            .unwrap()
            .file_attributes()
            & 0x4000,
        0
    );
}

#[test]
fn named_streams_and_readonly_flags_survive_private_materialization() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    fs::write(source.join("tracked.txt:business"), "native stream").unwrap();
    let mut permissions = fs::metadata(source.join("tracked.txt"))
        .unwrap()
        .permissions();
    permissions.set_readonly(true);
    fs::set_permissions(source.join("tracked.txt"), permissions).unwrap();
    let base = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "streams");
    workspace::prepare(&source, &target, &base, &[]).unwrap();
    assert_eq!(
        bytes(&target.join("tracked.txt:business")),
        b"native stream"
    );
    assert!(fs::metadata(target.join("tracked.txt"))
        .unwrap()
        .permissions()
        .readonly());
}

#[test]
fn metadata_materialization_requires_full_equality_and_never_hides_a_restore() {
    use crate::workspace_metadata::Extra;
    let plain = Extra::default();
    let secured: Extra = serde_json::from_value(serde_json::json!({
        "attributes": [], "security": [1, 2, 3], "protected": false,
        "flags": 0, "owner": null, "efs": false
    }))
    .unwrap();
    let file = |mode: u32, extra: Extra| Entry::File {
        mode,
        blob: String::new(),
        extra,
    };

    // Identical kind, mode and full metadata (including the ACL) is the only
    // case that may skip a restore.
    assert!(metadata_materialized(
        Some(&file(0, plain.clone())),
        &file(0, plain.clone())
    ));
    // A mode change (for example a read-only bit cleared before a rewrite) is
    // not already materialized.
    assert!(!metadata_materialized(
        Some(&file(1, plain.clone())),
        &file(0, plain.clone())
    ));
    // A security-descriptor difference requires a restore just like a mode edit.
    assert!(!metadata_materialized(
        Some(&file(0, secured.clone())),
        &file(0, plain.clone())
    ));
    // A missing or differently-typed on-disk entry never counts as materialized.
    assert!(!metadata_materialized(None, &file(0, plain.clone())));
    assert!(!metadata_materialized(
        Some(&Entry::Directory {
            mode: 0,
            extra: plain.clone()
        }),
        &file(0, plain.clone())
    ));
}

#[cfg(unix)]
#[test]
fn current_unix_ownership_is_normalized_only_after_checksum_validation() {
    let temp = tempfile::tempdir().unwrap();
    let extra = serde_json::json!({
        "attributes": [], "security": [], "protected": false, "flags": 0,
        "owner": [123456, 654321], "efs": false
    });
    let view = serde_json::json!({
        "schema": VIEW_SCHEMA,
        "source": "/legacy/source",
        "root_mode": 0o750,
        "root_extra": extra,
        "entries": {"file": {"kind": "file", "mode": 0o640, "blob": "blob", "extra": extra}},
        "hardlinks": {"aliases": {}, "outside": {}},
        "repositories": {},
        "git_entries": null,
        "git_file": false,
        "git_file_metadata": null,
        "git_link": false,
        "git_link_metadata": null,
        "git_config": [],
        "git_files": {},
        "git_global": []
    });
    let raw = serde_json::to_vec(&view).unwrap();
    fs::write(temp.path().join("view.json"), &raw).unwrap();
    // This fixture has no volatile Git entries; its sorted JSON is the identity.
    let checksum = git2::Oid::hash_object(git2::ObjectType::Blob, &raw).unwrap();
    fs::write(temp.path().join("checksum"), checksum.to_string()).unwrap();
    let loaded = load(temp.path()).unwrap();
    assert_eq!(loaded.root_mode, 0o750);
    assert!(serde_json::to_value(&loaded.root_extra).unwrap()["owner"].is_null());
    let Some(Entry::File { mode, extra, .. }) = loaded.entries.get("file") else {
        panic!("missing legacy file");
    };
    assert_eq!(*mode, 0o640);
    assert!(serde_json::to_value(extra).unwrap()["owner"].is_null());
    assert_eq!(fs::read(temp.path().join("view.json")).unwrap(), raw);

    let mut damaged: serde_json::Value = serde_json::from_slice(&raw).unwrap();
    damaged["root_extra"]["owner"] = serde_json::json!([1, 2]);
    fs::write(
        temp.path().join("view.json"),
        serde_json::to_vec(&damaged).unwrap(),
    )
    .unwrap();
    assert!(load(temp.path())
        .unwrap_err()
        .contains("Damaged project-view evidence"));
}

#[cfg(unix)]
#[test]
fn named_pipes_are_reconstructed_and_survive_forks() {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let fifo = source.join("events");
    let value = std::ffi::CString::new(fifo.as_os_str().as_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(value.as_ptr(), 0o640) }, 0);
    fs::set_permissions(&fifo, fs::Permissions::from_mode(0o640)).unwrap();
    let base = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "fifo");
    workspace::prepare(&source, &target, &base, &[]).unwrap();
    let metadata = fs::symlink_metadata(target.join("events")).unwrap();
    assert!(metadata.file_type().is_fifo());
    assert_eq!(metadata.permissions().mode() & 0o777, 0o640);
    let result = workspace::snapshot_node(&target, &source, "fifo").unwrap();
    let fork = slot(&temp, "fifo-fork");
    workspace::prepare(&source, &fork, &result, &[]).unwrap();
    assert!(fs::symlink_metadata(fork.join("events"))
        .unwrap()
        .file_type()
        .is_fifo());
    fs::remove_file(target.join("events")).unwrap();
    // Files-only publication cannot deliver the removal of a special entry, so
    // the task result is refused explicitly instead of silently dropping it.
    let error = workspace::snapshot_node(&target, &source, "fifo-delete").unwrap_err();
    assert!(
        error.contains("files-only publication cannot deliver"),
        "{error}"
    );
    assert!(fs::symlink_metadata(fork.join("events"))
        .unwrap()
        .file_type()
        .is_fifo());
}

#[cfg(unix)]
#[test]
fn task_changes_to_special_entries_fail_instead_of_being_silently_unpublished() {
    use std::os::unix::ffi::OsStrExt;
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let fifo = source.join("events");
    let value = std::ffi::CString::new(fifo.as_os_str().as_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(value.as_ptr(), 0o600) }, 0);
    let base = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "fifo-task");
    workspace::prepare(&source, &target, &base, &[]).unwrap();
    fs::remove_file(target.join("events")).unwrap();
    let error = workspace::snapshot_node(&target, &source, "fifo-task").unwrap_err();
    assert!(
        error.contains("files-only publication cannot deliver"),
        "{error}"
    );
}

#[test]
fn native_directory_links_rebind_to_the_private_project_and_survive_fork() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    fs::create_dir(source.join("assets")).unwrap();
    fs::write(source.join("assets/business"), "source").unwrap();
    crate::path_safety::directory_link(&source.join("assets"), &source.join("alias"));
    let base = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "native-links");
    workspace::prepare(&source, &target, &base, &[]).unwrap();
    assert!(crate::workspace_symlinks::is_link(
        &fs::symlink_metadata(target.join("alias")).unwrap()
    ));
    assert!(crate::path_identity::same_path(
        &target.join("alias"),
        &target.join("assets")
    ));
    fs::write(target.join("alias/business"), "private task").unwrap();
    assert_eq!(bytes(&target.join("assets/business")), b"private task");
    assert_eq!(bytes(&source.join("assets/business")), b"source");
    let result = workspace::snapshot_node(&target, &source, "native-links").unwrap();
    let fork = slot(&temp, "native-link-fork");
    workspace::prepare(&source, &fork, &result, &[]).unwrap();
    assert!(crate::path_identity::same_path(
        &fork.join("alias"),
        &fork.join("assets")
    ));
    fs::write(fork.join("alias/business"), "fork only").unwrap();
    assert_eq!(bytes(&fork.join("assets/business")), b"fork only");
    assert_eq!(bytes(&target.join("assets/business")), b"private task");
}

#[cfg(unix)]
#[test]
fn live_unix_sockets_are_refused_without_exposing_a_partial_workspace() {
    // Unix-domain socket paths have a small platform limit (SUN_LEN on macOS).
    // Keep both the temporary directory prefix and project-relative socket name
    // short so long TMPDIR/APFS mount paths do not make the fixture fail before
    // the snapshot code ever sees the socket.
    let temp = tempfile::Builder::new().prefix("s").tempdir().unwrap();
    let source = temp.path();
    workspace::git(source, &["init", "-q"]).unwrap();
    configure_author(source);
    fs::write(source.join("tracked.txt"), "project file").unwrap();
    workspace::git(source, &["add", "tracked.txt"]).unwrap();
    workspace::git(source, &["commit", "-qm", "base"]).unwrap();
    let _listener = std::os::unix::net::UnixListener::bind(source.join("s")).unwrap();
    let error = workspace::snapshot_repository(source).unwrap_err();
    assert!(error.contains("live Unix socket"), "{error}");
}

#[test]
fn large_external_hardlink_counts_are_retained_and_released_with_the_slot_state() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let outside = temp.path().join("outside");
    fs::create_dir(&outside).unwrap();
    for index in 0..16 {
        fs::hard_link(
            source.join("tracked.txt"),
            outside.join(format!("external-{index}")),
        )
        .unwrap();
    }
    for index in 0..32 {
        fs::hard_link(
            source.join("tracked.txt"),
            source.join(format!("alias-{index}")),
        )
        .unwrap();
    }
    let base = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "many-links");
    workspace::prepare(&source, &target, &base, &[]).unwrap();
    let identity = crate::workspace_metadata::file_identity(
        &target.join("tracked.txt"),
        &fs::metadata(target.join("tracked.txt")).unwrap(),
    )
    .unwrap();
    assert_eq!(
        identity.1, 49,
        "32 project aliases + 16 external links + target"
    );
    let state = crate::workspace_state::root(&target).unwrap();
    assert!(state.join("project-links").is_dir());
    eprintln!(
        "witnesses={}",
        fs::read_dir(state.join("project-links")).unwrap().count()
    );
    eprintln!(
        "external before={:?}",
        crate::workspace_metadata::file_identity(
            &outside.join("external-0"),
            &fs::metadata(outside.join("external-0")).unwrap()
        )
        .unwrap()
    );
    crate::workspace_state::reclaim(&target).unwrap();
    assert!(!state.exists());
    eprintln!(
        "state removed={} external after={:?}",
        !state.exists(),
        crate::workspace_metadata::file_identity(
            &outside.join("external-0"),
            &fs::metadata(outside.join("external-0")).unwrap()
        )
        .unwrap()
    );
    // Releasing the slot state removes the witnesses that mirrored the
    // external link count; the private inode keeps only its in-project links.
    let private = target.join("tracked.txt");
    let metadata = fs::metadata(&private).unwrap();
    assert_eq!(
        crate::workspace_metadata::file_identity(&private, &metadata)
            .unwrap()
            .1,
        33
    );
    assert_eq!(
        crate::workspace_metadata::file_identity(
            &outside.join("external-0"),
            &fs::metadata(outside.join("external-0")).unwrap()
        )
        .unwrap()
        .1,
        49,
        "the source inode is independent of the private witnesses"
    );
}

#[test]
fn hardlinks_keep_alias_semantics_and_counts_without_sharing_source_or_sibling_inodes() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    fs::hard_link(source.join("tracked.txt"), source.join("same-inode")).unwrap();
    fs::hard_link(
        source.join("tracked.txt"),
        temp.path().join("outside-alias"),
    )
    .unwrap();
    let base = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "hardlinks");
    workspace::prepare(&source, &target, &base, &[]).unwrap();
    let identity = |path: &Path| {
        crate::workspace_metadata::file_identity(path, &fs::metadata(path).unwrap()).unwrap()
    };
    let id = identity(&target.join("tracked.txt"));
    assert_eq!(id.1, 3);
    assert_eq!(id, identity(&target.join("same-inode")));
    assert_ne!(id.0, identity(&source.join("tracked.txt")).0);
    fs::write(target.join("tracked.txt"), "private task").unwrap();
    assert_eq!(bytes(&target.join("same-inode")), b"private task");
    assert_ne!(bytes(&source.join("tracked.txt")), b"private task");
    let result = workspace::snapshot_node(&target, &source, "hardlinks").unwrap();
    let fork = slot(&temp, "hardlink-fork");
    workspace::prepare(&source, &fork, &result, &[]).unwrap();
    assert_eq!(identity(&fork.join("tracked.txt")).1, 3);
    assert_ne!(identity(&fork.join("tracked.txt")).0, id.0);
    fs::write(fork.join("same-inode"), "fork only").unwrap();
    assert_eq!(bytes(&fork.join("tracked.txt")), b"fork only");
    assert_eq!(bytes(&target.join("tracked.txt")), b"private task");
}
