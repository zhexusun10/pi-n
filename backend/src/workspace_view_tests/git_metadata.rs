use super::*;

#[test]
fn git_inspection_keeps_effective_path_scopes_and_git_path_expansion() {
    fn check(project: &Path, name: &str, key: &str, local: bool) {
        let file = workspace::project_git(project, &["config", "--path", "--get", key]).unwrap();
        let scope =
            workspace::project_git(project, &["config", "--null", "--show-scope", "--get", key])
                .unwrap();
        assert_eq!(
            matches!(scope.split('\0').next(), Some("local" | "worktree")),
            local
        );
        let files = inspect_git(project).unwrap().4;
        if Path::new(&file).is_absolute() {
            let expected = crate::native::host_path(Path::new(&file))
                .to_string_lossy()
                .replace('\\', "/");
            assert_eq!(files.get(name), Some(&(expected, local)));
        } else {
            assert!(!files.contains_key(name));
        }
    }
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let external = crate::native::host_path(&temp.path().join("path with spaces"))
        .to_string_lossy()
        .replace('\\', "/");
    workspace::project_git(&source, &["config", "core.excludesfile", &external]).unwrap();
    workspace::project_git(
        &source,
        &["config", "core.attributesfile", "relative attrs"],
    )
    .unwrap();
    check(&source, "excludes", "core.excludesfile", true);
    check(&source, "attributes", "core.attributesfile", true);

    let include = crate::native::host_path(&temp.path().join("paths.inc"))
        .to_string_lossy()
        .replace('\\', "/");
    workspace::project_git(
        &source,
        &[
            "config",
            "--file",
            &include,
            "core.attributesfile",
            &external,
        ],
    )
    .unwrap();
    workspace::project_git(&source, &["config", "--add", "include.path", &include]).unwrap();
    check(&source, "attributes", "core.attributesfile", true);
    workspace::project_git(&source, &["config", "extensions.worktreeConfig", "true"]).unwrap();
    let worktree_path = format!("{external}-worktree");
    workspace::project_git(
        &source,
        &[
            "config",
            "--worktree",
            "core.attributesfile",
            &worktree_path,
        ],
    )
    .unwrap();
    check(&source, "attributes", "core.attributesfile", true);

    // Use a slot-owned HOME/global config, never mutate the host's settings.
    let other = tempfile::tempdir().unwrap();
    let source = self::source(&other);
    let base = workspace::snapshot_repository(&source).unwrap();
    let node = slot(&other, "config-paths");
    workspace::prepare(&source, &node, &base, &[]).unwrap();
    workspace::project_git(
        &node,
        &[
            "config",
            "--global",
            "core.excludesfile",
            "~/ignore with spaces",
        ],
    )
    .unwrap();
    check(&node, "excludes", "core.excludesfile", false);
}

#[cfg(unix)]
#[test]
fn git_root_discovery_handles_newlines_without_splitting_a_path() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let multiline = temp.path().join("project\nwith-newline");
    fs::rename(&source, &multiline).unwrap();
    let (common, current, git_file, git_link) = git_roots(&multiline).unwrap().unwrap();
    assert_eq!(current, multiline.join(".git").canonicalize().unwrap());
    assert_eq!(common, current);
    assert!(!git_file && !git_link);
}

#[test]
fn git_configuration_literal_values_are_not_path_rewritten() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    workspace::project_git(&source, &["config", "user.name", "Literal {workspace}"]).unwrap();
    workspace::project_git(
        &source,
        &["config", "remote.self.url", source.to_str().unwrap()],
    )
    .unwrap();
    let base = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "literal-settings");
    workspace::prepare(&source, &target, &base, &[]).unwrap();
    for key in ["user.name", "remote.self.url"] {
        assert_eq!(
            workspace::project_git(&target, &["config", "--get", key]).unwrap(),
            workspace::project_git(&source, &["config", "--get", key]).unwrap()
        );
    }
}

#[test]
fn worktree_specific_git_configuration_survives_private_rebinding() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    workspace::project_git(&source, &["config", "extensions.worktreeConfig", "true"]).unwrap();
    workspace::project_git(
        &source,
        &["config", "--local", "user.name", "Common author"],
    )
    .unwrap();
    workspace::project_git(
        &source,
        &["config", "--worktree", "user.name", "Worktree author"],
    )
    .unwrap();
    workspace::project_git(
        &source,
        &[
            "config",
            "--worktree",
            "core.worktree",
            source.to_str().unwrap(),
        ],
    )
    .unwrap();
    let base = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "worktree-settings");
    workspace::prepare(&source, &target, &base, &[]).unwrap();
    assert_eq!(
        workspace::project_git(&target, &["config", "--get", "user.name"]).unwrap(),
        "Worktree author"
    );
    assert_eq!(
        workspace::project_git(&target, &["config", "--local", "--get", "user.name"]).unwrap(),
        "Common author"
    );
    validate_ready(&target, &source).unwrap();
    assert!(crate::path_identity::same_path(
        Path::new(&workspace::project_git(&target, &["rev-parse", "--show-toplevel"]).unwrap()),
        &target
    ));
}

#[test]
fn linked_source_keeps_a_gitfile_bound_only_to_private_metadata() {
    let temp = tempfile::tempdir().unwrap();
    let main = source(&temp);
    let source = temp.path().join("linked-source");
    workspace::git(
        &main,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "linked",
            source.to_str().unwrap(),
        ],
    )
    .unwrap();
    let base = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "linked");
    workspace::prepare(&source, &target, &base, &[]).unwrap();
    let main_ref =
        workspace::project_git(&main, &["rev-parse", "--symbolic-full-name", "HEAD"]).unwrap();
    let native_git = PathBuf::from(
        workspace::project_git(&target, &["rev-parse", "--absolute-git-dir"]).unwrap(),
    );
    assert_eq!(
        bytes(&native_git.join("logs").join(&main_ref)),
        bytes(&main.join(".git/logs").join(&main_ref)),
        "linked copy must retain common branch reflogs"
    );
    let native_file = fs::symlink_metadata(target.join(".git")).unwrap();
    let original_file = fs::symlink_metadata(source.join(".git")).unwrap();
    assert_eq!(mode(&native_file), mode(&original_file));
    assert_eq!(
        crate::workspace_metadata::capture(&target.join(".git"), &native_file).unwrap(),
        crate::workspace_metadata::capture(&source.join(".git"), &original_file).unwrap()
    );
    assert!(target.join(".git").is_file());
    validate_ready(&target, &source).unwrap();
    let metadata = workspace::project_git(&target, &["rev-parse", "--absolute-git-dir"]).unwrap();
    assert!(workspace::scope_contains(
        Path::new(&metadata),
        &crate::workspace_state::process_root(&target).unwrap()
    ));
    assert_eq!(
        workspace::project_git(&target, &["branch", "--show-current"]).unwrap(),
        "linked"
    );
}

#[test]
fn sha256_repository_prepares_and_materializes_project_bytes() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("sha256-source");
    fs::create_dir(&source).unwrap();
    if workspace::git(&source, &["init", "-q", "--object-format=sha256"]).is_err() {
        eprintln!("Git lacks SHA-256 object format support; skipping");
        return;
    }
    configure_author(&source);
    fs::write(source.join("tracked.txt"), "sha256 committed\n").unwrap();
    fs::create_dir_all(source.join("nested/empty")).unwrap();
    workspace::git(&source, &["add", "tracked.txt"]).unwrap();
    workspace::git(&source, &["commit", "-qm", "sha256 history"]).unwrap();
    let base = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "sha256");
    workspace::prepare(&source, &target, &base, &[]).unwrap();
    // The recorded blob identity stays the SHA-1 content hash even though the
    // graph tree is SHA-256; the complete-view comparison must still succeed.
    assert_eq!(bytes(&target.join("tracked.txt")), b"sha256 committed\n");
    assert!(target.join("nested/empty").is_dir());
    verify_result(
        &target,
        &source,
        &workspace::git(&target, &["rev-parse", "HEAD"]).unwrap(),
    )
    .unwrap();
}

#[test]
fn source_alternates_are_imported_without_borrowed_dangling_snapshot_objects() {
    let temp = tempfile::tempdir().unwrap();
    let pool = source(&temp);
    let hidden = workspace::project_git_bytes(
        &pool,
        &["hash-object", "-w", "--stdin"],
        Some(b"internal bookkeeping must not leak"),
    )
    .unwrap();
    let hidden = String::from_utf8(hidden).unwrap().trim().to_string();
    let source = temp.path().join("borrowed");
    workspace::project_git(
        &pool,
        &[
            "clone",
            "--shared",
            "-q",
            pool.to_str().unwrap(),
            source.to_str().unwrap(),
        ],
    )
    .unwrap();
    fs::write(source.join("staged-only"), "staged business").unwrap();
    workspace::project_git(&source, &["add", "staged-only"]).unwrap();
    let base = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "alternate-free");
    workspace::prepare(&source, &target, &base, &[]).unwrap();
    assert!(!target.join(".git/objects/info/alternates").exists());
    assert_eq!(
        workspace::project_git(&target, &["log", "--all", "--format=%s"]).unwrap(),
        "project history"
    );
    assert_eq!(
        workspace::project_git(&target, &["show", ":staged-only"]).unwrap(),
        "staged business"
    );
    assert!(workspace::project_git(&target, &["cat-file", "-e", &hidden]).is_err());
    workspace::project_git(&target, &["fsck", "--full", "--no-dangling"]).unwrap();
}

#[cfg(unix)]
#[test]
fn symbolic_git_directories_are_rebound_to_private_metadata() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let shared = temp.path().join("shared-git");
    fs::rename(source.join(".git"), &shared).unwrap();
    std::os::unix::fs::symlink(&shared, source.join(".git")).unwrap();
    let branch = workspace::project_git(&source, &["branch", "--show-current"]).unwrap();
    let base = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "git-link");
    workspace::prepare(&source, &target, &base, &[]).unwrap();
    let metadata = fs::symlink_metadata(target.join(".git")).unwrap();
    assert!(metadata.file_type().is_symlink());
    let resolved = target.join(".git").canonicalize().unwrap();
    assert!(workspace::scope_contains(
        &resolved,
        &crate::workspace_state::process_root(&target).unwrap()
    ));
    assert_eq!(
        workspace::project_git(&target, &["branch", "--show-current"]).unwrap(),
        branch
    );
    assert_eq!(
        workspace::project_git(&target, &["log", "--format=%s"]).unwrap(),
        "project history"
    );
    workspace::project_git(&target, &["config", "user.name", "Private"]).unwrap();
    workspace::project_git(
        &target,
        &["config", "user.email", "private@example.invalid"],
    )
    .unwrap();
    fs::write(target.join("task"), "private").unwrap();
    workspace::project_git(&target, &["add", "task"]).unwrap();
    workspace::project_git(&target, &["commit", "-qm", "private task"]).unwrap();
    assert_eq!(
        workspace::project_git(&source, &["log", "--format=%s"]).unwrap(),
        "project history"
    );
    assert!(workspace::project_git(&source, &["cat-file", "-e", "HEAD:task"]).is_err());
    let result = workspace::snapshot_node(&target, &source, "git-link").unwrap();
    let fork = slot(&temp, "git-link-fork");
    workspace::prepare(&source, &fork, &result, &[]).unwrap();
    assert!(fs::symlink_metadata(fork.join(".git"))
        .unwrap()
        .file_type()
        .is_symlink());
    assert_eq!(
        workspace::project_git(&fork, &["log", "-1", "--format=%s"]).unwrap(),
        "private task"
    );
}

#[test]
fn nested_repositories_keep_native_history_and_staging_without_graph_objects() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let nested = source.join("nested");
    fs::create_dir(&nested).unwrap();
    workspace::project_git(&nested, &["init", "-q"]).unwrap();
    configure_author(&nested);
    fs::write(nested.join("business"), "base").unwrap();
    workspace::project_git(&nested, &["add", "business"]).unwrap();
    workspace::project_git(&nested, &["commit", "-qm", "nested history"]).unwrap();
    fs::write(nested.join("business"), "staged").unwrap();
    workspace::project_git(&nested, &["add", "business"]).unwrap();
    fs::write(nested.join("business"), "dirty").unwrap();
    fs::create_dir(nested.join("empty")).unwrap();
    let base = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "nested");
    workspace::prepare(&source, &target, &base, &[]).unwrap();
    let child = target.join("nested");
    assert!(child.join(".git").is_dir());
    assert!(child.join("empty").is_dir());
    assert_eq!(
        workspace::project_git(&child, &["log", "--all", "--format=%s"]).unwrap(),
        "nested history"
    );
    assert_eq!(
        workspace::project_git(&child, &["show", ":business"]).unwrap(),
        "staged"
    );
    assert_eq!(bytes(&child.join("business")), b"dirty");
    assert!(workspace::project_git(&child, &["cat-file", "-e", &base]).is_err());
    fs::write(child.join("business"), "task").unwrap();
    workspace::project_git(&child, &["add", "business"]).unwrap();
    let result = workspace::snapshot_node(&target, &source, "nested").unwrap();
    let fork = slot(&temp, "nested-fork");
    workspace::prepare(&source, &fork, &result, &[]).unwrap();
    assert_eq!(
        workspace::project_git(&fork.join("nested"), &["show", ":business"]).unwrap(),
        "task"
    );
    assert_eq!(bytes(&source.join("nested/business")), b"dirty");
}

#[test]
fn submodules_rebind_gitfiles_and_preserve_dirty_project_contents() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let seed = temp.path().join("dependency");
    fs::create_dir(&seed).unwrap();
    workspace::project_git(&seed, &["init", "-q"]).unwrap();
    configure_author(&seed);
    fs::write(seed.join("business"), "dependency").unwrap();
    workspace::project_git(&seed, &["add", "business"]).unwrap();
    workspace::project_git(&seed, &["commit", "-qm", "dependency history"]).unwrap();
    workspace::project_git(
        &source,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            seed.to_str().unwrap(),
            "modules/dependency",
        ],
    )
    .unwrap();
    workspace::project_git(&source, &["commit", "-qam", "project dependency"]).unwrap();
    fs::write(
        source.join("modules/dependency/business"),
        "dirty dependency",
    )
    .unwrap();
    let base = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "submodule");
    workspace::prepare(&source, &target, &base, &[]).unwrap();
    let child = target.join("modules/dependency");
    assert!(child.join(".git").is_file());
    assert_eq!(bytes(&child.join("business")), b"dirty dependency");
    let metadata = PathBuf::from(
        workspace::project_git(&child, &["rev-parse", "--absolute-git-dir"]).unwrap(),
    );
    assert!(workspace::scope_contains(
        &metadata,
        &crate::workspace_state::process_root(&target).unwrap()
    ));
    assert_eq!(
        workspace::project_git(&child, &["log", "--format=%s"]).unwrap(),
        "dependency history"
    );
    assert!(workspace::project_git(&target, &["submodule", "status"])
        .unwrap()
        .contains("modules/dependency"));
    configure_author(&child);
    fs::write(child.join("business"), "private dependency task").unwrap();
    workspace::project_git(&child, &["add", "business"]).unwrap();
    workspace::project_git(&child, &["commit", "-qm", "dependency task commit"]).unwrap();
    let result = workspace::snapshot_node(&target, &source, "submodule").unwrap();
    let fork = slot(&temp, "submodule-fork");
    workspace::prepare(&source, &fork, &result, &[]).unwrap();
    assert_eq!(
        workspace::project_git(
            &fork.join("modules/dependency"),
            &["log", "-1", "--format=%s"]
        )
        .unwrap(),
        "dependency task commit"
    );
    assert_eq!(
        bytes(&fork.join("modules/dependency/business")),
        b"private dependency task"
    );
    validate_ready(&fork, &source).unwrap();
    assert_eq!(
        bytes(&source.join("modules/dependency/business")),
        b"dirty dependency"
    );
}

#[test]
fn git_config_subsections_with_dots_and_absolute_includes_survive_rebinding() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let included = temp.path().join("included.cfg");
    fs::write(&included, "[included]\n\tvalue = from-absolute-file\n").unwrap();
    workspace::project_git(
        &source,
        &["config", "remote.dotted.name.url", "ssh://example/repo"],
    )
    .unwrap();
    workspace::project_git(
        &source,
        &[
            "config",
            "--add",
            "include.path",
            included.to_str().unwrap(),
        ],
    )
    .unwrap();
    let base = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "config-includes");
    workspace::prepare(&source, &target, &base, &[]).unwrap();
    for key in ["remote.dotted.name.url", "included.value"] {
        assert_eq!(
            workspace::project_git(&target, &["config", "--get", key]).unwrap(),
            workspace::project_git(&source, &["config", "--get", key]).unwrap(),
            "{key}"
        );
    }
}

#[test]
fn relative_git_includes_and_matched_conditional_includes_fail_instead_of_being_ignored() {
    let relative_temp = tempfile::tempdir().unwrap();
    let relative = source(&relative_temp);
    fs::write(
        relative_temp.path().join("outside.cfg"),
        "[outside]
	value = yes
",
    )
    .unwrap();
    workspace::project_git(
        &relative,
        &["config", "--add", "include.path", "../outside.cfg"],
    )
    .unwrap();
    let error = workspace::snapshot_repository(&relative).unwrap_err();
    assert!(error.contains("relative Git include"), "{error}");

    let matched_temp = tempfile::tempdir().unwrap();
    let conditional = source(&matched_temp);
    let included = matched_temp.path().join("matched.cfg");
    fs::write(
        &included,
        "[matched]
	value = yes
",
    )
    .unwrap();
    let git_dir =
        workspace::project_git(&conditional, &["rev-parse", "--absolute-git-dir"]).unwrap();
    workspace::project_git(
        &conditional,
        &[
            "config",
            &format!("includeif.gitdir:{}.path", git_dir.replace('\\', "/")),
            included.to_str().unwrap(),
        ],
    )
    .unwrap();
    let error = workspace::snapshot_repository(&conditional).unwrap_err();
    assert!(error.contains("matched conditional Git include"), "{error}");

    let unmatched_temp = tempfile::tempdir().unwrap();
    let unmatched = source(&unmatched_temp);
    workspace::project_git(
        &unmatched,
        &[
            "config",
            "includeif.gitdir:/definitely/not/this/repository/.git/.path",
            included.to_str().unwrap(),
        ],
    )
    .unwrap();
    workspace::snapshot_repository(&unmatched).unwrap();
}

#[test]
fn implicit_ancestor_git_is_refused_before_a_partial_workspace_is_exposed() {
    let temp = tempfile::tempdir().unwrap();
    let parent = temp.path().join("parent-repo");
    fs::create_dir(&parent).unwrap();
    workspace::project_git(&parent, &["init", "-q"]).unwrap();
    let project = parent.join("project");
    fs::create_dir(&project).unwrap();
    fs::write(project.join("business.txt"), "nested project").unwrap();
    let error = workspace::snapshot_repository(&project).unwrap_err();
    assert!(error.contains("implicit ancestor Git"), "{error}");
}

#[test]
fn broken_nested_git_metadata_is_reported_instead_of_silently_omitted() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let nested = source.join("nested");
    fs::create_dir(&nested).unwrap();
    fs::write(nested.join(".git"), "gitdir: does-not-exist\n").unwrap();
    assert!(workspace::snapshot_repository(&source).is_err());
}

#[test]
fn slot_reuse_rebinds_readonly_git_config_and_pack_objects() {
    let temp = tempfile::tempdir().unwrap();
    let repo = source(&temp);
    workspace::git(&repo, &["gc", "--quiet"]).unwrap();

    // Mark .git/config and packfiles read-only before capturing view A.
    let mut cfg_perms = fs::metadata(repo.join(".git/config"))
        .unwrap()
        .permissions();
    cfg_perms.set_readonly(true);
    fs::set_permissions(repo.join(".git/config"), cfg_perms).unwrap();
    let base_a = workspace::snapshot_repository(&repo).unwrap();

    // Reused slot prepares base_a (exercises install_git_scoped with read-only config).
    let reused = slot(&temp, "reused-readonly-git");
    workspace::prepare(&repo, &reused, &base_a, &[]).unwrap();
    assert!(reused.join("tracked.txt").is_file());

    // Advance repo to commit B (still read-only .git/config), then reprepare the
    // same slot so rebind_git_scoped must remove read-only .git/config & packs.
    fs::write(repo.join("b.txt"), "b").unwrap();
    workspace::git(&repo, &["add", "-A"]).unwrap();
    workspace::git(&repo, &["commit", "-qm", "b"]).unwrap();
    let base_b = workspace::snapshot_repository(&repo).unwrap();

    for entry in fs::read_dir(reused.join(".git/objects/pack"))
        .unwrap()
        .flatten()
    {
        let mut perms = fs::metadata(entry.path()).unwrap().permissions();
        perms.set_readonly(true);
        let _ = fs::set_permissions(entry.path(), perms);
    }
    workspace::prepare(&repo, &reused, &base_b, &[]).unwrap();
    assert!(reused.join("b.txt").is_file());
    validate_ready(&reused, &repo).unwrap();
}

#[test]
fn validate_nested_bindings_catches_broken_nested_git_symlink() {
    let temp = tempfile::tempdir().unwrap();
    let repo = source(&temp);
    fs::create_dir(repo.join("sub")).unwrap();
    let base = workspace::snapshot_repository(&repo).unwrap();
    let node = slot(&temp, "broken-nested-git");
    workspace::prepare(&repo, &node, &base, &[]).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(temp.path().join("missing-git"), node.join("sub/.git")).unwrap();
    #[cfg(windows)]
    if std::os::windows::fs::symlink_dir(temp.path().join("missing-git"), node.join("sub/.git"))
        .is_err()
    {
        return;
    }
    let err = validate_ready(&node, &repo).unwrap_err();
    assert!(
        err.contains("symbolic .git must resolve to a repository directory"),
        "{err}"
    );
}

#[test]
fn install_git_scoped_preserves_empty_multivar_reset_entries() {
    let temp = tempfile::tempdir().unwrap();
    let repo = source(&temp);
    workspace::project_git(&repo, &["config", "--add", "credential.helper", ""]).unwrap();
    workspace::project_git(
        &repo,
        &["config", "--add", "credential.helper", "/custom/helper"],
    )
    .unwrap();
    let base = workspace::snapshot_repository(&repo).unwrap();
    let node = slot(&temp, "empty-multivar");
    workspace::prepare(&repo, &node, &base, &[]).unwrap();
    let values = workspace::project_git(
        &node,
        &["config", "--local", "--get-all", "credential.helper"],
    )
    .unwrap();
    assert_eq!(
        values.lines().collect::<Vec<_>>(),
        vec!["", "/custom/helper"],
        "empty multivar reset entry must not be overwritten by subsequent values"
    );
}

#[test]
fn submodules_omit_duplicate_parent_git_modules_and_reuse_base_prepared_view() {
    let temp = tempfile::tempdir().unwrap();
    let repo = source(&temp);
    let seed = temp.path().join("dependency");
    fs::create_dir(&seed).unwrap();
    workspace::project_git(&seed, &["init", "-q"]).unwrap();
    configure_author(&seed);
    fs::write(seed.join("business"), "dependency").unwrap();
    workspace::project_git(&seed, &["add", "business"]).unwrap();
    workspace::project_git(&seed, &["commit", "-qm", "dependency history"]).unwrap();
    workspace::project_git(
        &repo,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            seed.to_str().unwrap(),
            "modules/dependency",
        ],
    )
    .unwrap();
    workspace::project_git(&repo, &["commit", "-qam", "add submodule"]).unwrap();

    let base = workspace::snapshot_repository(&repo).unwrap();
    let base_record = record_path(&repo, &base).unwrap();
    // Submodule Git database lives once under `repositories/<hash>/git` and is
    // not duplicated under parent `git/modules/modules/dependency`.
    assert!(
        !base_record
            .join("git/modules/modules/dependency")
            .exists(),
        "parent git record must not duplicate checked-out submodule gitdir"
    );
    assert!(nested_record(&base_record, "modules/dependency")
        .unwrap()
        .join("git/HEAD")
        .is_file());

    // Two fresh prepared slots from `base` must reuse `base` directly without
    // creating redundant empty commits or duplicate `agent-views` directories.
    let views_dir = base_record.parent().unwrap();
    let slot_a = slot(&temp, "submod-a");
    let slot_b = slot(&temp, "submod-b");
    let head_a = workspace::prepare(&repo, &slot_a, &base, &[]).unwrap();
    let head_b = workspace::prepare(&repo, &slot_b, &base, &[]).unwrap();
    assert_eq!(head_a, base, "fresh prepared slot A should reuse base commit");
    assert_eq!(head_b, base, "fresh prepared slot B should reuse base commit");
    let view_dirs: Vec<String> = fs::read_dir(views_dir)
        .unwrap()
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(view_dirs, vec![base]);
}

#[test]
fn parent_target_gitignore_preserves_submodule_target_files_and_reuses_base_view() {
    let temp = tempfile::tempdir().unwrap();
    let repo = source(&temp);
    fs::write(repo.join(".gitignore"), "target/\n").unwrap();
    workspace::project_git(&repo, &["add", ".gitignore"]).unwrap();
    workspace::project_git(&repo, &["commit", "-qm", "ignore target in parent"]).unwrap();

    let seed = temp.path().join("dependency");
    fs::create_dir_all(seed.join("target")).unwrap();
    workspace::project_git(&seed, &["init", "-q"]).unwrap();
    configure_author(&seed);
    fs::write(seed.join("target/keep.txt"), "tracked in submodule\n").unwrap();
    workspace::project_git(&seed, &["add", "target/keep.txt"]).unwrap();
    workspace::project_git(&seed, &["commit", "-qm", "track target file in submodule"]).unwrap();
    workspace::project_git(
        &repo,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            seed.to_str().unwrap(),
            "modules/dependency",
        ],
    )
    .unwrap();
    workspace::project_git(&repo, &["commit", "-qam", "add submodule"]).unwrap();

    let base = workspace::snapshot_repository(&repo).unwrap();
    let base_view = load(&record_path(&repo, &base).unwrap()).unwrap();
    assert!(
        base_view
            .entries
            .contains_key("modules/dependency/target/keep.txt"),
        "parent `.gitignore` `target/` must not drop submodule files"
    );
    assert!(base_view.repositories["modules/dependency"]
        .entries
        .contains_key("target/keep.txt"));

    let slot_dir = slot(&temp, "submod-target");
    let head = workspace::prepare(&repo, &slot_dir, &base, &[]).unwrap();
    assert_eq!(
        head, base,
        "fresh prepared slot must match recorded submodule view without creating a spurious commit"
    );
    // A submodule clone does not inherit the seed's local core.autocrlf=false,
    // so a Windows host may check the tracked file out with CRLF line endings.
    assert_eq!(
        String::from_utf8(bytes(&slot_dir.join("modules/dependency/target/keep.txt")))
            .unwrap()
            .replace("\r\n", "\n"),
        "tracked in submodule\n"
    );
}
