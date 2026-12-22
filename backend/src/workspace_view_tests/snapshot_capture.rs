use super::*;

fn observed_change(error: &SourceError) -> &str {
    let SourceError::Changed(message) = error else {
        panic!("expected an observed source change, got {error:?}");
    };
    message
}

#[test]
fn parallel_project_collection_survives_snapshot_and_fork() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    // Exercise the parallel collector through real snapshot/materialization,
    // not just through its independent worker tests.
    for index in 0..300 {
        fs::write(source.join(format!("file-{index:04}.txt")), "before\n").unwrap();
    }
    let user_head = workspace::project_git(&source, &["rev-parse", "HEAD"]).unwrap();
    let user_index = bytes(&source.join(".git/index"));
    let base = workspace::snapshot_repository(&source).unwrap();
    let node = slot(&temp, "parallel-collection");
    workspace::prepare(&source, &node, &base, &[]).unwrap();
    fs::write(node.join("file-0000.txt"), "after!\n").unwrap();
    fs::remove_file(node.join("file-0299.txt")).unwrap();
    fs::write(node.join("- new 中文.txt"), b"raw\0bytes\xff\r\n").unwrap();
    let head = workspace::snapshot_node(&node, &source, "parallel-collection").unwrap();
    let child = slot(&temp, "parallel-fork");
    workspace::prepare(&source, &child, &base, &[head]).unwrap();
    assert_eq!(bytes(&child.join("file-0000.txt")), b"after!\n");
    for index in 1..299 {
        assert_eq!(
            bytes(&child.join(format!("file-{index:04}.txt"))),
            b"before\n"
        );
    }
    assert!(!child.join("file-0299.txt").exists());
    assert_eq!(bytes(&child.join("- new 中文.txt")), b"raw\0bytes\xff\r\n");
    assert_eq!(bytes(&source.join("file-0000.txt")), b"before\n");
    assert!(source.join("file-0299.txt").is_file());
    assert!(!source.join("- new 中文.txt").exists());
    assert_eq!(bytes(&source.join(".git/index")), user_index);
    assert_eq!(
        workspace::project_git(&source, &["rev-parse", "HEAD"]).unwrap(),
        user_head
    );
}

#[test]
fn source_capture_keeps_identity_checks_and_revalidates_live_files() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let base = workspace::snapshot_repository(&source).unwrap();
    let tree =
        workspace::repository_git(&source, &["rev-parse", &format!("{base}^{{tree}}")]).unwrap();
    let head = workspace::repository_git(
        &source,
        &["commit-tree", &tree, "-p", &base, "-m", "capture identity"],
    )
    .unwrap();
    let target = record_path(&source, &head).unwrap();
    let view = inspect_scoped(&source, &source, &[]).unwrap();
    let identity = view_identity(&view).unwrap();
    let user_head = workspace::project_git(&source, &["rev-parse", "HEAD"]).unwrap();
    let user_index = bytes(&source.join(".git/index"));

    let error = capture_source(&source, &head, "wrong identity").unwrap_err();
    assert!(observed_change(&error).contains("Source changed while capturing"), "{error}");
    assert!(!target.exists());
    // An unspecified identity accepts a freshly inspected view, while an
    // explicit matching identity reuses its immutable evidence unchanged.
    capture_source_scoped(&source, &head, &[]).unwrap();
    let recorded = bytes(&target.join("view.json"));
    let checksum = bytes(&target.join("checksum"));
    capture_source_with_view(&source, &head, &identity, &[], view.clone()).unwrap();
    assert_eq!(bytes(&target.join("view.json")), recorded);
    assert_eq!(bytes(&target.join("checksum")), checksum);

    let next = workspace::repository_git(
        &source,
        &["commit-tree", &tree, "-p", &head, "-m", "stale capture"],
    )
    .unwrap();
    fs::write(source.join("tracked.txt"), "changed after inspection\n").unwrap();
    let error = capture_source_with_view(&source, &next, &identity, &[], view).unwrap_err();
    assert!(
        observed_change(&error).contains("Source changed while copying project Git")
            && observed_change(&error).contains("tracked.txt modified"),
        "{error}"
    );
    assert!(!record_path(&source, &next).unwrap().exists());
    let views_dir = record_path(&source, &next).unwrap().parent().unwrap().to_path_buf();
    assert!(
        !fs::read_dir(&views_dir)
            .unwrap()
            .filter_map(Result::ok)
            .any(|entry| entry.file_name().to_string_lossy().contains(".pending-")),
        "failed view capture must clean up its pending staging directory"
    );
    assert_eq!(
        bytes(&source.join("tracked.txt")),
        b"changed after inspection\n"
    );
    assert_eq!(bytes(&source.join(".git/index")), user_index);
    assert_eq!(
        workspace::project_git(&source, &["rev-parse", "HEAD"]).unwrap(),
        user_head
    );
    assert_eq!(bytes(&target.join("view.json")), recorded);
    assert_eq!(bytes(&target.join("checksum")), checksum);
}

#[test]
fn complete_project_view_keeps_dirty_index_names_bytes_and_native_git() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    fs::write(source.join("tracked.txt"), "staged\n").unwrap();
    workspace::git(&source, &["add", "tracked.txt"]).unwrap();
    fs::write(source.join("tracked.txt"), "unstaged\r\n").unwrap();
    fs::write(source.join(".gitignore"), "ignored/\n.venv/\n").unwrap();
    for (path, value) in [
        (".env", "native secret\n"),
        ("ignored/input", "ignored bytes\n"),
        (".venv/project-owned", "not runtime\n"),
        (".agent-home/native", "native home\n"),
        (".runtime-cache/native", "native cache\n"),
        (".pi-n-project/config", "project config\n"),
    ] {
        fs::create_dir_all(source.join(path).parent().unwrap()).unwrap();
        fs::write(source.join(path), value).unwrap();
    }
    fs::create_dir_all(source.join("nested/empty")).unwrap();
    let user_head = workspace::project_git(&source, &["rev-parse", "HEAD"]).unwrap();
    let user_index = bytes(&source.join(".git/index"));
    let status =
        workspace::project_git(&source, &["status", "--porcelain", "--ignored", "-z"]).unwrap();
    let base = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "node-a");
    workspace::prepare(&source, &target, &base, &[]).unwrap();
    assert!(target.join(".git").is_dir());
    assert!(target.join("nested/empty").is_dir());
    assert_eq!(
        workspace::project_git(&target, &["symbolic-ref", "HEAD"]).unwrap(),
        "refs/heads/feature/current"
    );
    assert_eq!(
        workspace::project_git(&target, &["rev-parse", "HEAD"]).unwrap(),
        user_head
    );
    assert_eq!(
        workspace::project_git(&target, &["status", "--porcelain", "--ignored", "-z"]).unwrap(),
        status
    );
    assert_eq!(
        workspace::project_git(&target, &["log", "--all", "--format=%s"]).unwrap(),
        "project history"
    );
    assert!(workspace::project_git(&target, &["cat-file", "-e", &base]).is_err());
    assert!(!target.join(".git/objects/info/alternates").exists());
    assert_eq!(bytes(&source.join(".git/index")), user_index);
    for file in [
        "tracked.txt",
        ".env",
        "ignored/input",
        ".venv/project-owned",
        ".agent-home/native",
        ".runtime-cache/native",
        ".pi-n-project/config",
    ] {
        assert_eq!(
            bytes(&target.join(file)),
            bytes(&source.join(file)),
            "{file}"
        );
    }
    assert_eq!(
        workspace::git(&target, &["rev-parse", "HEAD"]).unwrap(),
        base
    );
    // Native Git and backend Git must not accidentally resolve the same index.
    assert_ne!(
        workspace::project_git(&target, &["rev-parse", "--git-dir"]).unwrap(),
        workspace::git(&target, &["rev-parse", "--git-dir"]).unwrap()
    );
}

#[test]
fn node_snapshot_record_comparison_validates_each_attempt_and_its_actual_head() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let base = workspace::snapshot_repository(&source).unwrap();
    let node = slot(&temp, "record-comparison");
    workspace::prepare(&source, &node, &base, &[]).unwrap();

    let first = stage_node_snapshot_with_record(&node, &source, &[]).unwrap();
    assert_eq!(
        first.record_matches(&source, &base).unwrap(),
        record_matches(&source, &base, first.identity.as_deref().unwrap()).unwrap(),
    );
    fs::write(node.join("tracked.txt"), "different bytes\n").unwrap();
    let next = stage_node_snapshot_with_record(&node, &source, &[]).unwrap();
    assert!(!next.record_matches(&source, &base).unwrap());
    assert_ne!(first.identity, next.identity);

    let head = workspace::snapshot_node(&node, &source, "record-comparison").unwrap();
    assert_ne!(head, base);
    let continued = stage_node_snapshot_with_record(&node, &source, &[]).unwrap();
    // A retained node can have a result HEAD different from its prepared base;
    // that record must be checked independently of the base comparison.
    assert!(continued.record_matches(&source, &head).unwrap());
    fs::write(
        record_path(&source, &head).unwrap().join("checksum"),
        "damaged",
    )
    .unwrap();
    assert!(continued
        .record_matches(&source, &head)
        .unwrap_err()
        .contains("Damaged project-view evidence"));

    // Reusing a comparison within one operation never bypasses validation on
    // the next attempt, even when the project files have not changed.
    fs::write(
        record_path(&source, &base).unwrap().join("checksum"),
        "damaged",
    )
    .unwrap();
    assert!(stage_node_snapshot_with_record(&node, &source, &[])
        .err()
        .unwrap()
        .contains("Damaged project-view evidence"));
}

#[test]
fn node_snapshot_base_comparison_uses_normalized_view_identity() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let base = workspace::snapshot_repository(&source).unwrap();
    let node = slot(&temp, "normalized-record-comparison");
    workspace::prepare(&source, &node, &base, &[]).unwrap();

    let (mut observed, _) = node_view(&node, &source, &[]).unwrap().unwrap();
    let identity = node_view_identity(&observed).unwrap();
    observed
        .git_entries
        .as_mut()
        .expect("project Git evidence")
        .insert(
            "index".into(),
            Entry::File {
                mode: 0o644,
                blob: "0".repeat(40),
                extra: Default::default(),
            },
        );
    assert_ne!(
        serde_json::to_vec(&load(&record_path(&source, &base).unwrap()).unwrap()).unwrap(),
        serde_json::to_vec(&observed).unwrap(),
        "the synthetic index difference is present in serialized evidence",
    );
    assert_eq!(node_view_identity(&observed).unwrap(), identity);

    assert_eq!(
        reject_undeliverable_special_changes(&node, &source, &observed, &identity).unwrap(),
        Some((base, true)),
        "volatile Git index state is excluded from the current view identity",
    );
}

#[test]
fn node_snapshot_staging_matches_fresh_scan_and_refreshes_between_attempts() {
    for format in ["plain", "sha1", "sha256"] {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("tracked.txt"), "initial\r\n").unwrap();
        fs::write(source.join("removed.txt"), "remove me").unwrap();
        fs::write(source.join(".gitignore"), "ignored/\n").unwrap();
        fs::write(source.join(".gitattributes"), "*.txt text eol=lf\n").unwrap();
        if format != "plain" {
            let result = workspace::git(
                &source,
                &["init", "-q", &format!("--object-format={format}")],
            );
            if format == "sha256" && result.is_err() {
                continue; // Older system Git lacks SHA-256 support.
            }
            result.unwrap();
            configure_author(&source);
            workspace::project_git(&source, &["add", "."]).unwrap();
            workspace::project_git(&source, &["commit", "-qm", "source"]).unwrap();
        }
        let base = workspace::snapshot_repository(&source).unwrap();
        let node = slot(&temp, "node");
        workspace::prepare(&source, &node, &base, &[]).unwrap();
        let metadata = workspace::private_git_dir(&node).unwrap();
        let native_index = fs::read(node.join(".git/index")).ok();
        fs::write(node.join("tracked.txt"), "first\r\n").unwrap();
        fs::remove_file(node.join("removed.txt")).unwrap();
        fs::create_dir_all(node.join("ignored/empty")).unwrap();
        fs::write(node.join("ignored/raw.bin"), b"\0raw\r\n\xff").unwrap();

        let first_identity = stage_node_snapshot(&node, &source, &[]).unwrap().unwrap();
        assert_eq!(
            Some(first_identity.clone()),
            node_identity_scoped(&node, &source, &[]).unwrap()
        );
        let first_tree = workspace::git(&node, &["write-tree"]).unwrap();
        // The independent collector is the reference for the exact graph tree,
        // including raw bytes, ignored files, deletions and index modes.
        stage_project(&node, &metadata).unwrap();
        assert_eq!(
            workspace::git(&node, &["write-tree"]).unwrap(),
            first_tree,
            "{format}"
        );
        assert_eq!(
            workspace::git_bytes(&node, &["show", ":tracked.txt"], None, None).unwrap(),
            b"first\r\n"
        );
        assert_eq!(
            workspace::git_bytes(&node, &["show", ":ignored/raw.bin"], None, None).unwrap(),
            b"\0raw\r\n\xff"
        );
        assert!(workspace::git(&node, &["show", ":removed.txt"]).is_err());

        // A later capture must read current bytes, even for a same-size edit:
        // there is no observation cache shared across snapshot attempts.
        fs::write(node.join("tracked.txt"), "other\r\n").unwrap();
        let next_identity = stage_node_snapshot(&node, &source, &[]).unwrap().unwrap();
        assert_ne!(next_identity, first_identity);
        let next_tree = workspace::git(&node, &["write-tree"]).unwrap();
        assert_ne!(next_tree, first_tree);
        stage_project(&node, &metadata).unwrap();
        assert_eq!(workspace::git(&node, &["write-tree"]).unwrap(), next_tree);
        assert_eq!(fs::read(node.join(".git/index")).ok(), native_index);

        let head = workspace::snapshot_node(&node, &source, "node").unwrap();
        verify_result(&node, &source, &head).unwrap();
        assert!(load(&record_path(&source, &head).unwrap())
            .unwrap()
            .entries
            .contains_key("ignored/empty"));
    }
}

#[test]
fn cold_source_staging_reuses_inspected_view_and_validates_duplicate_blobs() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("plain-source");
    fs::create_dir(&source).unwrap();
    for index in 0..48u32 {
        fs::write(
            source.join(format!("unique-{index:02}.txt")),
            format!("payload-{index}\n"),
        )
        .unwrap();
    }
    fs::write(source.join("dup-a.txt"), "shared-bytes\n").unwrap();
    fs::write(source.join("dup-b.txt"), "shared-bytes\n").unwrap();
    let view = inspect_source_scoped(&source, &[]).unwrap();

    let shadow_stale = temp.path().join("stale-shadow.git");
    workspace::git(
        &source,
        &[
            "--git-dir",
            shadow_stale.to_str().unwrap(),
            "--work-tree",
            source.to_str().unwrap(),
            "init",
            "-q",
        ],
    )
    .unwrap();
    fs::write(source.join("dup-b.txt"), "grown-shared-bytes\n").unwrap();
    let err = stage_project_with_view(&source, &shadow_stale, &view).unwrap_err();
    assert!(
        observed_change(&err).contains("Project changed while binding its byte snapshot"),
        "{err}"
    );
    fs::write(source.join("dup-b.txt"), "edited-bytes\n").unwrap();
    let err = stage_project_with_view(&source, &shadow_stale, &view).unwrap_err();
    assert!(
        observed_change(&err).contains("Project changed while binding its byte snapshot"),
        "{err}"
    );
    fs::write(source.join("dup-b.txt"), "shared-bytes\n").unwrap();
    fs::write(source.join("unique-10.txt"), "same-len-edit").unwrap();
    let err = stage_project_with_view(&source, &shadow_stale, &view).unwrap_err();
    assert!(
        observed_change(&err).contains("Project changed while binding its byte snapshot"),
        "{err}"
    );
    fs::write(source.join("unique-10.txt"), "payload-10\n").unwrap();

    let head = workspace::materialize_shadow_repo(&source, &[]).unwrap();
    let node = slot(&temp, "cold-source-node");
    workspace::prepare(&source, &node, &head, &[]).unwrap();
    assert_eq!(bytes(&node.join("dup-a.txt")), b"shared-bytes\n");
    assert_eq!(bytes(&node.join("dup-b.txt")), b"shared-bytes\n");
    assert_eq!(bytes(&node.join("unique-10.txt")), b"payload-10\n");
}

#[cfg(windows)]
#[test]
fn node_snapshot_staging_keeps_exact_index_executable_bits() {
    for sha256 in [false, true] {
        check_node_index_executable_bits(sha256);
    }
}

#[cfg(windows)]
fn check_node_index_executable_bits(sha256: bool) {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("source");
    fs::create_dir(&source).unwrap();
    fs::write(source.join("script.sh"), "echo original\n").unwrap();
    if sha256 {
        workspace::git(&source, &["init", "-q", "--object-format=sha256"]).unwrap();
        configure_author(&source);
        workspace::git(&source, &["add", "script.sh"]).unwrap();
        workspace::git(&source, &["update-index", "--chmod=+x", "script.sh"]).unwrap();
        workspace::git(&source, &["commit", "-qm", "executable source script"]).unwrap();
    }
    let base = workspace::snapshot_repository(&source).unwrap();
    let node = slot(&temp, "node");
    workspace::prepare(&source, &node, &base, &[]).unwrap();
    let mode = |name: &str| {
        let output = workspace::git(&node, &["ls-files", "--stage", "-z"]).unwrap();
        let header = output
            .split('\0')
            .filter_map(|entry| entry.split_once('\t'))
            .find_map(|(header, path)| (path == name).then_some(header))
            .unwrap();
        u32::from_str_radix(header.split_whitespace().next().unwrap(), 8).unwrap()
    };
    if sha256 {
        assert_eq!(
            mode("script.sh"),
            0o100755,
            "source capture must retain its tracked executable bit"
        );
    }
    // Windows permissions cannot express this bit. The graph's previous
    // index, not the default mode of a newly built index, owns it.
    workspace::git(&node, &["update-index", "--chmod=+x", "script.sh"]).unwrap();
    fs::write(node.join("script.sh"), "echo changed\n").unwrap();
    stage_node_snapshot(&node, &source, &[]).unwrap();
    assert_eq!(mode("script.sh"), 0o100755);
    // A differently spelled new path must not borrow that executable bit
    // through libgit2's case-insensitive path lookup.
    fs::rename(node.join("script.sh"), node.join("temporary-name")).unwrap();
    fs::rename(node.join("temporary-name"), node.join("Script.sh")).unwrap();
    stage_node_snapshot(&node, &source, &[]).unwrap();
    assert_eq!(mode("Script.sh"), 0o100644);
    let head = workspace::snapshot_node(&node, &source, "node").unwrap();
    verify_result(&node, &source, &head).unwrap();
}

#[test]
fn node_snapshot_staging_keeps_scoped_removal_and_live_environment_files() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("source");
    fs::create_dir(&source).unwrap();
    fs::write(source.join("input.txt"), "input").unwrap();
    let exclusions = vec![".venv".to_string()];
    let base = workspace::snapshot_repository_scoped(&source, &exclusions).unwrap();
    let node = slot(&temp, "node");
    workspace::prepare(&source, &node, &base, &[]).unwrap();
    fs::create_dir(node.join(".venv")).unwrap();
    fs::write(node.join(".venv/runtime"), "must remain live, not in Git").unwrap();
    fs::write(node.join("result.txt"), "result").unwrap();
    // Simulate an agent accidentally staging its managed environment.
    workspace::git(&node, &["add", "-f", "--", ".venv/runtime"]).unwrap();
    assert!(workspace::git(&node, &["show", ":.venv/runtime"]).is_ok());
    stage_node_snapshot(&node, &source, &exclusions)
        .unwrap()
        .unwrap();
    let tree = workspace::git(&node, &["write-tree"]).unwrap();
    workspace::stage_scoped_local(&node, &exclusions).unwrap();
    assert_eq!(workspace::git(&node, &["write-tree"]).unwrap(), tree);
    assert!(workspace::git(&node, &["show", ":.venv/runtime"]).is_err());
    assert_eq!(
        workspace::git(&node, &["show", ":result.txt"]).unwrap(),
        "result"
    );
    assert_eq!(
        bytes(&node.join(".venv/runtime")),
        b"must remain live, not in Git"
    );
    let head =
        workspace::snapshot_node_scoped(&node, &source, "node", Some(RUN_ID), &exclusions).unwrap();
    verify_result_scoped(&node, &source, &head, &exclusions).unwrap();
}

#[test]
fn metadata_only_changes_get_an_immutable_reference_and_survive_fork() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let base = workspace::snapshot_repository(&source).unwrap();
    let a = slot(&temp, "metadata-a");
    workspace::prepare(&source, &a, &base, &[]).unwrap();
    fs::create_dir_all(a.join("new-empty/nested")).unwrap();
    let result = workspace::snapshot_node(&a, &source, "a").unwrap();
    assert_ne!(base, result);
    let b = slot(&temp, "metadata-b");
    workspace::prepare(&source, &b, &result, &[]).unwrap();
    assert!(b.join("new-empty/nested").is_dir());
    verify_result(
        &b,
        &source,
        &workspace::git(&b, &["rev-parse", "HEAD"]).unwrap(),
    )
    .unwrap();
}

#[test]
fn source_snapshots_advance_when_only_project_metadata_changes() {
    for (plain, scoped) in [(false, false), (false, true), (true, false), (true, true)] {
        let temp = tempfile::tempdir().unwrap();
        let source = if plain {
            let source = temp.path().join("plain");
            fs::create_dir(&source).unwrap();
            fs::write(source.join("tracked.txt"), "committed\n").unwrap();
            source
        } else {
            source(&temp)
        };
        let exclusions = if scoped {
            vec!["managed".to_string()]
        } else {
            vec![]
        };
        fs::create_dir(source.join("managed")).unwrap();
        fs::write(source.join("managed/cache"), "cache").unwrap();
        let first = workspace::snapshot_repository_scoped(&source, &exclusions).unwrap();
        fs::create_dir_all(source.join("source-empty/nested")).unwrap();
        let second = workspace::snapshot_repository_scoped(&source, &exclusions).unwrap();
        assert_ne!(
            first, second,
            "metadata-only change needs a new view reference"
        );
        let follow = slot(&temp, "source-metadata-follow");
        workspace::prepare(&source, &follow, &second, &[]).unwrap();
        assert!(follow.join("source-empty/nested").is_dir());

        // The normal plain-folder entry point must also advance on metadata-only
        // changes instead of reusing stale evidence.
        if plain {
            fs::create_dir(source.join("another-empty")).unwrap();
            let third = workspace::materialize_shadow_repo(&source, &exclusions).unwrap();
            assert_ne!(second, third);
            let follow = slot(&temp, "source-metadata-materialized");
            workspace::prepare(&source, &follow, &third, &[]).unwrap();
            assert!(follow.join("another-empty").is_dir());
        }
    }
}

#[test]
fn concurrent_file_removal_reports_snapshot_change_with_path_instead_of_bare_not_found() {
    let temp = tempfile::tempdir().unwrap();
    let repo = source(&temp);
    fs::write(repo.join("ephemeral.tmp"), "volatile\n").unwrap();
    let view = inspect_source_scoped(&repo, &[]).unwrap();
    let shadow = workspace::shadow_repo_dir(&repo).unwrap();
    workspace::materialize_shadow_repo(&repo, &[]).unwrap();
    fs::remove_file(repo.join("ephemeral.tmp")).unwrap();
    let err = stage_project_with_view(&repo, &shadow, &view).unwrap_err();
    assert!(
        observed_change(&err).contains("Project changed while binding its byte snapshot")
            && observed_change(&err).contains("ephemeral.tmp disappeared"),
        "{err}"
    );
}

#[cfg(unix)]
#[test]
fn stat_reused_capture_caches_old_files_and_still_detects_content_or_metadata_changes() {
    use std::os::unix::ffi::OsStrExt;

    let temp = tempfile::tempdir().unwrap();
    let repo = source(&temp);
    let old_file = repo.join("old.txt");
    let fresh_file = repo.join("fresh.txt");
    fs::write(&old_file, "same-size-1\n").unwrap();
    fs::write(&fresh_file, "brand-new\n").unwrap();

    // Backdate `old.txt` past SAFE_STAT_AGE (2s) so it is eligible for stat reuse.
    // Note: `utimes` advances ctime to now, so we verify the ctime guard by
    // checking both: (a) a newly written/utimes file stays uncached (racy guard),
    // and (b) synthetic older cutoff caches `old.txt` and still catches mutations.
    let inspected_now = inspect_source_scoped_with_stats(&repo, &[]).unwrap();
    assert!(
        !inspected_now.stats.entries.contains_key("fresh.txt"),
        "newly created file within racy window must not be stat-cached"
    );

    // Build an inspection with a future safe cutoff (now + 10s) to exercise the
    // exact stat-reuse hit path deterministically without sleeping 2+ seconds.
    let future_cutoff = FileStatKey::safe_cutoff(
        std::time::SystemTime::now() + std::time::Duration::from_secs(10),
    );
    let (view, stats) = inspect_scoped_with_stats(&repo, &repo, &[], None, future_cutoff).unwrap();
    assert!(
        stats.entries.contains_key("old.txt"),
        "eligible file older than cutoff must populate stat cache"
    );
    assert!(
        stats.git_entries.contains_key("HEAD"),
        "eligible standard .git file must populate git stat cache"
    );

    // 1. Unchanged source succeeds through the stat-reuse fast path.
    let head_ok = "3333333333333333333333333333333333333333";
    let identity = view_identity(&view).unwrap();
    capture_source_with_inspection(
        &repo,
        head_ok,
        &identity,
        &[],
        SourceInspection {
            view: view.clone(),
            stats: stats.clone(),
        },
    )
    .unwrap();

    // 2. Same-length byte mutation on a stat-cached file MUST still be detected.
    std::thread::sleep(std::time::Duration::from_millis(20));
    fs::write(&old_file, "same-size-2\n").unwrap();
    let head_dirty = "4444444444444444444444444444444444444444";
    let err = capture_source_with_inspection(
        &repo,
        head_dirty,
        &identity,
        &[],
        SourceInspection {
            view: view.clone(),
            stats: stats.clone(),
        },
    )
    .unwrap_err();
    assert!(
        observed_change(&err).contains("Source changed while copying project Git")
            && observed_change(&err).contains("old.txt modified"),
        "{err}"
    );

    // 3. Metadata-only change (chmod mode/ctime) on a stat-cached file MUST be detected.
    let (view2, stats2) =
        inspect_scoped_with_stats(&repo, &repo, &[], None, future_cutoff).unwrap();
    let identity2 = view_identity(&view2).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(20));
    let c_path = std::ffi::CString::new(old_file.as_os_str().as_bytes()).unwrap();
    assert_eq!(unsafe { libc::chmod(c_path.as_ptr(), 0o755) }, 0);
    let head_mode = "5555555555555555555555555555555555555555";
    let err_mode = capture_source_with_inspection(
        &repo,
        head_mode,
        &identity2,
        &[],
        SourceInspection {
            view: view2,
            stats: stats2,
        },
    )
    .unwrap_err();
    assert!(
        observed_change(&err_mode).contains("Source changed while copying project Git")
            && observed_change(&err_mode).contains("old.txt modified"),
        "{err_mode}"
    );
}

#[cfg(windows)]
#[test]
fn windows_snapshot_detects_same_size_rewrite_with_preserved_mtime() {
    let temp = tempfile::tempdir().unwrap();
    let repo = source(&temp);
    let old_file = repo.join("old.txt");
    fs::write(&old_file, "same-size-1\n").unwrap();

    let old_time = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000);
    let set_old_time = || {
        fs::File::options()
            .write(true)
            .open(&old_file)
            .unwrap()
            .set_modified(old_time)
            .unwrap();
    };
    set_old_time();
    let inspected = inspect_source_scoped_with_stats(&repo, &[]).unwrap();
    let identity = view_identity(&inspected.view).unwrap();

    fs::write(&old_file, "same-size-2\n").unwrap();
    set_old_time();
    let head = "4444444444444444444444444444444444444444";
    let error = capture_source_with_inspection(&repo, head, &identity, &[], inspected).unwrap_err();
    assert!(!has_record(&repo, head));
    assert!(
        observed_change(&error).contains("Source changed while copying project Git")
            && observed_change(&error).contains("old.txt modified"),
        "{error}"
    );
}
