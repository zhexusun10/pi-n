use super::*;

#[test]
fn automatic_environment_never_owns_same_named_project_files() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    fs::create_dir_all(source.join(".venv")).unwrap();
    fs::write(source.join(".venv/native"), "native project environment").unwrap();
    workspace::git(&source, &["add", "-f", ".venv/native"]).unwrap();
    workspace::git(&source, &["commit", "-qm", "native environment file"]).unwrap();
    let config = crate::environment_automatic::resolve(&source, false)
        .unwrap()
        .0
        .unwrap();
    assert!(config.launch.state_bound());
    assert!(config.exclusions().is_empty());
    config.check_tracked(&source).unwrap();
    let base = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "environment");
    workspace::prepare(&source, &target, &base, &[]).unwrap();
    let run = "48b8e1d1-2428-42a2-9b28-9d90f631f9d1";
    let store =
        crate::environment::Environments::new(&temp.path().join("data"), run, &config).unwrap();
    let initial = store.initialize(&source).unwrap();
    assert_eq!(initial.domain.contract, "native-workspace-v1");
    let generation = uuid::Uuid::new_v4().to_string();
    let before = store
        .prepare(&target, &initial, &generation, &base, false, false)
        .unwrap();
    let state = store.state_root(&target).unwrap();
    let launch = config.launch.expanded(&target);
    for key in [
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "XDG_CACHE_HOME",
        "npm_config_cache",
        "CONDA_ENVS_PATH",
    ] {
        assert!(
            workspace::scope_contains(Path::new(&launch.variables[key]), &state),
            "{key}"
        );
        assert!(
            !workspace::scope_contains(Path::new(&launch.variables[key]), &target),
            "{key}"
        );
    }
    assert!(!target.join(".agent-home").exists());
    assert!(!target.join(".runtime-cache").exists());
    fs::create_dir_all(state.join(".agent-home")).unwrap();
    fs::write(state.join(".agent-home/config"), "inherited state").unwrap();
    fs::create_dir_all(state.join(".runtime-cache/npm")).unwrap();
    fs::write(state.join(".runtime-cache/npm/cache"), "rebuildable").unwrap();
    let after = store.seal(&target, &before, &base).unwrap();
    store
        .verify_view(&target, &after)
        .unwrap();
    fs::write(state.join(".runtime-cache/npm/cache"), "cache changed").unwrap();
    store
        .verify_view(&target, &after)
        .unwrap();
    assert_eq!(
        bytes(&target.join(".venv/native")),
        b"native project environment"
    );
    assert!(store.exclusions(&after.launch_ref).unwrap().is_empty());
}

#[test]
fn runtime_artifacts_are_collected_but_rebuildable_caches_still_require_tracking() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    for (path, value) in [
        ("node_modules/pkg/index.js", "dep\n"),
        (".next/build-id", "build\n"),
        ("standalone.pyc", "sourceless module\n"),
        ("standalone.pyo", "legacy sourceless module\n"),
        ("src/__pycache__/mod.pyc", "bytecode\n"),
        ("tsconfig.tsbuildinfo", "cache\n"),
        ("dist/authored.txt", "authored\n"),
    ] {
        fs::create_dir_all(source.join(path).parent().unwrap()).unwrap();
        fs::write(source.join(path), value).unwrap();
    }
    // A generated-looking file that the user committed is authored content.
    fs::write(
        source.join("committed.tsbuildinfo"),
        "tracked compiler state\n",
    )
    .unwrap();
    workspace::git(&source, &["add", "-f", "committed.tsbuildinfo"]).unwrap();
    workspace::git(&source, &["commit", "-qm", "commit compiler state"]).unwrap();

    let assert_collected = |target: &Path| {
        assert_eq!(bytes(&target.join("node_modules/pkg/index.js")), b"dep\n");
        assert_eq!(bytes(&target.join(".next/build-id")), b"build\n");
        assert_eq!(
            bytes(&target.join("standalone.pyc")),
            b"sourceless module\n"
        );
        assert_eq!(
            bytes(&target.join("standalone.pyo")),
            b"legacy sourceless module\n"
        );
        assert!(
            !target.join("src/__pycache__").exists(),
            "__pycache__ must not be collected"
        );
        assert!(
            !target.join("tsconfig.tsbuildinfo").exists(),
            "tsbuildinfo must not be collected"
        );
        // An ambiguous authored directory and a committed generated file stay.
        assert_eq!(bytes(&target.join("dist/authored.txt")), b"authored\n");
        assert_eq!(
            bytes(&target.join("committed.tsbuildinfo")),
            b"tracked compiler state\n"
        );
    };

    // Default snapshot (scanned/staged project view).
    let base = workspace::snapshot_repository(&source).unwrap();
    let target = slot(&temp, "generated");
    workspace::prepare(&source, &target, &base, &[]).unwrap();
    assert_collected(&target);

    // A non-empty exclusion forces the forced-`git add` path too.
    let scoped = workspace::snapshot_repository_scoped(&source, &[".venv".into()]).unwrap();
    let forced = slot(&temp, "generated-forced-add");
    workspace::prepare(&source, &forced, &scoped, &[]).unwrap();
    assert_collected(&forced);
}

#[test]
fn offline_dependencies_and_runnable_output_survive_snapshots_forks_and_source_drift() {
    for project_git in [false, true] {
        for scoped in [false, true] {
            let temp = tempfile::tempdir().unwrap();
            let source = if project_git {
                source(&temp)
            } else {
                let source = temp.path().join("source");
                fs::create_dir_all(&source).unwrap();
                source
            };
            fs::write(source.join(".gitignore"), "node_modules/\n.next/\n").unwrap();
            fs::create_dir_all(source.join("node_modules/offline-local")).unwrap();
            fs::create_dir_all(source.join(".next/server")).unwrap();
            fs::write(
                source.join("node_modules/offline-local/index.js"),
                "exports.value='captured';\n",
            )
            .unwrap();
            fs::write(
                source.join(".next/server/value.cjs"),
                "module.exports='build';\n",
            )
            .unwrap();
            fs::write(source.join("app.cjs"), "console.log(require('offline-local').value+':'+require('./.next/server/value.cjs'));\n").unwrap();
            // No manifest/lockfile or registry access: the installed bytes are
            // the only available dependency, as with offline/local patches.
            let index = project_git.then(|| bytes(&source.join(".git/index")));
            let head = project_git
                .then(|| workspace::project_git(&source, &["rev-parse", "HEAD"]).unwrap());
            let exclusions = if scoped {
                vec!["managed-env".into()]
            } else {
                vec![]
            };
            let base = workspace::snapshot_repository_scoped(&source, &exclusions).unwrap();
            let run = |root: &Path| {
                let output = std::process::Command::new(crate::native::trusted_node().unwrap())
                    .arg("app.cjs")
                    .current_dir(root)
                    .env_remove("NODE_PATH")
                    .env_remove("NODE_OPTIONS")
                    .output()
                    .unwrap();
                assert!(
                    output.status.success(),
                    "{}",
                    String::from_utf8_lossy(&output.stderr)
                );
                String::from_utf8(output.stdout).unwrap().trim().to_string()
            };
            // A recorded base is authoritative. Preparing a node must not
            // refresh a dependency from today's live source directory.
            fs::write(
                source.join("node_modules/offline-local/index.js"),
                "exports.value='source-later';\n",
            )
            .unwrap();
            let node = slot(&temp, "offline-dependencies");
            workspace::prepare(&source, &node, &base, &[]).unwrap();
            assert_eq!(run(&node), "captured:build");
            assert_eq!(run(&source), "source-later:build");
            fs::write(
                node.join("node_modules/offline-local/index.js"),
                "exports.value='node-patch';\n",
            )
            .unwrap();
            assert!(workspace::repository_status(&node, &exclusions)
                .unwrap()
                .contains("node_modules/offline-local/index.js"));
            let result = workspace::snapshot_node_scoped(
                &node,
                &source,
                "offline",
                Some(RUN_ID),
                &exclusions,
            )
            .unwrap();
            verify_result(&node, &source, &result).unwrap();
            let child = slot(&temp, "offline-fork");
            workspace::prepare(&source, &child, &base, std::slice::from_ref(&result)).unwrap();
            assert_eq!(run(&child), "node-patch:build");
            verify_result(&child, &source, &result).unwrap();
            fs::write(
                child.join("node_modules/offline-local/index.js"),
                "exports.value='child-only';\n",
            )
            .unwrap();
            assert_eq!(run(&node), "node-patch:build");
            assert_eq!(run(&source), "source-later:build");
            assert!(
                verify_result(&child, &source, &result).is_err(),
                "dependency edits must be observable"
            );
            fs::create_dir_all(child.join("node_modules/new-local")).unwrap();
            fs::write(
                child.join("node_modules/new-local/index.js"),
                "module.exports=1;\n",
            )
            .unwrap();
            assert!(
                workspace::repository_status(&child, &exclusions)
                    .unwrap()
                    .contains("node_modules/new-local/index.js"),
                "new ignored dependencies must not be hidden from private status"
            );
            if let (Some(index), Some(head)) = (index, head) {
                assert_eq!(bytes(&source.join(".git/index")), index);
                assert_eq!(
                    workspace::project_git(&source, &["rev-parse", "HEAD"]).unwrap(),
                    head
                );
            } else {
                assert!(!source.join(".git").exists());
            }
        }
    }
}

#[test]
fn git_metadata_scan_keeps_generated_looking_entries_but_not_runtime_locks() {
    let temp = tempfile::tempdir().unwrap();
    for file in [
        "HEAD",
        "node_modules/pkg/cache.tsbuildinfo",
        "index.lock",
        "refs/heads/topic.lock",
        "worktrees/other/state",
    ] {
        let path = temp.path().join(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "metadata bytes").unwrap();
    }
    let mut entries = BTreeMap::new();
    scan(temp.path(), Path::new(""), &mut entries, true).unwrap();
    let blob = git2::Oid::hash_object(git2::ObjectType::Blob, b"metadata bytes")
        .unwrap()
        .to_string();
    for name in ["HEAD", "node_modules/pkg/cache.tsbuildinfo"] {
        assert!(
            matches!(entries.get(name), Some(Entry::File { blob: actual, .. }) if actual == &blob)
        );
    }
    for name in [
        "index.lock",
        "refs/heads/topic.lock",
        "worktrees",
        "worktrees/other/state",
    ] {
        assert!(!entries.contains_key(name), "{name}");
    }
}

#[test]
fn in_place_generated_filter_matches_cloning_for_nested_views_and_hardlinks() {
    fn cloning_reference(view: &View, tracked: &std::collections::BTreeSet<String>) -> View {
        let keep = |name: &str| {
            !workspace::is_generated_artifact(Path::new(name)) || tracked.contains(name)
        };
        let mut view = view.clone();
        view.entries.retain(|name, _| keep(name));
        view.hardlinks.retain(keep);
        view.repositories.retain(|name, nested| {
            *nested = cloning_reference(nested, tracked);
            keep(name)
        });
        view
    }
    let temp = tempfile::tempdir().unwrap();
    let mut view = inspect(temp.path()).unwrap();
    let entry = Entry::File {
        mode: 0o644,
        blob: "a".repeat(40),
        extra: Default::default(),
    };
    for name in [
        "keep.txt",
        "alias.txt",
        "untracked.tsbuildinfo",
        "tracked.TSBUILDINFO",
    ] {
        view.entries.insert(name.into(), entry.clone());
    }
    // Git evidence is not project-generated content and must remain untouched.
    view.git_entries = Some(view.entries.clone());
    view.hardlinks = serde_json::from_value(serde_json::json!({
        "aliases": { "alias.txt": "keep.txt", "untracked.tsbuildinfo": "keep.txt", "tracked.TSBUILDINFO": "keep.txt" },
        "outside": { "keep.txt": 2, "untracked.tsbuildinfo": 1 }
    })).unwrap();
    let mut nested = view.clone();
    nested.repositories.insert("child".into(), view.clone());
    view.repositories
        .insert("node_modules".into(), nested.clone());
    view.repositories
        .insert("__pycache__".into(), nested.clone());
    view.repositories.insert("nested".into(), nested);
    for tracked in [
        std::collections::BTreeSet::new(),
        std::collections::BTreeSet::from([
            "tracked.TSBUILDINFO".to_string(),
            "__pycache__".to_string(),
        ]),
    ] {
        let expected = cloning_reference(&view, &tracked);
        let mut actual = view.clone();
        strip_generated(&mut actual, &tracked);
        // Compare every serialized field, not the weaker normalized equality.
        assert_eq!(
            serde_json::to_vec(&actual).unwrap(),
            serde_json::to_vec(&expected).unwrap()
        );
    }
}

#[test]
fn completed_view_check_tolerates_recorded_generated_artifacts() {
    let temp = tempfile::tempdir().unwrap();
    let source = source(&temp);
    let base = workspace::snapshot_repository(&source).unwrap();
    let node = slot(&temp, "tolerant");
    workspace::prepare(&source, &node, &base, &[]).unwrap();
    fs::write(node.join("result.txt"), "r\n").unwrap();
    let head = workspace::snapshot_node(&node, &source, "node").unwrap();
    verify_result(&node, &source, &head).unwrap();

    // Simulate a view recorded before the generated-artifact policy: it still
    // lists an untracked generated artifact that the current scan omits.
    let record = record_path(&source, &head).unwrap();
    let mut view = load(&record).unwrap();
    view.entries.insert(
        "__pycache__/old.pyc".into(),
        Entry::Directory {
            mode: 0,
            extra: crate::workspace_metadata::Extra::default(),
        },
    );
    save(&record, &view).unwrap();

    let recorded_bytes = bytes(&record.join("view.json"));
    let recorded_checksum = bytes(&record.join("checksum"));
    verify_result(&node, &source, &head).unwrap();
    assert_eq!(bytes(&record.join("view.json")), recorded_bytes);
    assert_eq!(bytes(&record.join("checksum")), recorded_checksum);

    // A real content change is still detected.
    fs::write(node.join("result.txt"), "changed\n").unwrap();
    assert!(verify_result(&node, &source, &head).is_err());
}

#[test]
fn untracked_pi_n_runtime_directory_is_excluded_from_byte_snapshots_and_preparation() {
    let temp = tempfile::tempdir().unwrap();
    let repo = source(&temp);
    fs::create_dir_all(repo.join(".pi-n/shadow_repos/nested/.git")).unwrap();
    fs::write(repo.join(".pi-n/events.sqlite-shm"), b"initial-shm").unwrap();
    fs::write(repo.join(".pi-n/events.sqlite-wal"), b"initial-wal").unwrap();
    fs::write(
        repo.join(".pi-n/shadow_repos/nested/.git/HEAD"),
        "ref: refs/heads/main\n",
    )
    .unwrap();
    fs::create_dir_all(repo.join(".pi-n-project")).unwrap();
    fs::write(repo.join(".pi-n-project/config"), "keep me\n").unwrap();

    let view_before = inspect(&repo).unwrap();
    assert!(
        !view_before
            .entries
            .keys()
            .any(|key| key == ".pi-n" || key.starts_with(".pi-n/")),
        "untracked .pi-n runtime dir must not enter project view"
    );
    assert!(view_before.entries.contains_key(".pi-n-project/config"));

    let base = workspace::snapshot_repository(&repo).unwrap();
    // Mutating another Pi^n instance's live SQLite WAL/SHM files inside
    // `.pi-n/` must not invalidate snapshot binding or preparation.
    fs::write(repo.join(".pi-n/events.sqlite-shm"), b"mutated-shm").unwrap();
    fs::write(repo.join(".pi-n/events.sqlite-wal"), b"mutated-wal").unwrap();
    assert_eq!(inspect(&repo).unwrap(), view_before);

    let target = slot(&temp, "node-without-runtime-dir");
    workspace::prepare(&repo, &target, &base, &[]).unwrap();
    assert!(!target.join(".pi-n").exists());
    assert_eq!(
        fs::read_to_string(target.join(".pi-n-project/config")).unwrap(),
        "keep me\n"
    );
}

#[test]
fn view_unobservable_preserves_directories_with_tracked_descendants_in_reserved_or_generated_dirs() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fs::create_dir_all(root.join("dir_reserved/.pi-n")).unwrap();
    fs::write(root.join("dir_reserved/.pi-n/tracked.txt"), "keep").unwrap();
    fs::write(root.join("dir_reserved/.pi-n/events.sqlite-shm"), "tmp").unwrap();

    fs::create_dir_all(root.join("dir_generated/__pycache__")).unwrap();
    fs::write(root.join("dir_generated/__pycache__/tracked.pyc"), "keep").unwrap();

    fs::create_dir_all(root.join("dir_untracked/.pi-n")).unwrap();
    fs::write(root.join("dir_untracked/.pi-n/events.sqlite-shm"), "tmp").unwrap();
    fs::create_dir_all(root.join("dir_untracked/__pycache__")).unwrap();
    fs::write(root.join("dir_untracked/__pycache__/ephemeral.pyc"), "tmp").unwrap();

    let tracked = std::collections::BTreeSet::from([
        "dir_reserved/.pi-n/tracked.txt".to_string(),
        "dir_generated/__pycache__/tracked.pyc".to_string(),
    ]);
    let index = workspace::TrackedPathIndex::new(root, &tracked);

    assert!(
        !view_unobservable(root, Path::new("dir_reserved"), &index).unwrap(),
        "directory with tracked file inside .pi-n must stay observable"
    );
    assert!(
        !view_unobservable(root, Path::new("dir_generated"), &index).unwrap(),
        "directory with tracked file inside __pycache__ must stay observable"
    );
    assert!(
        view_unobservable(root, Path::new("dir_untracked"), &index).unwrap(),
        "directory containing only untracked runtime/generated leftovers is unobservable"
    );
}

#[test]
fn prepare_and_virtual_publication_skip_legacy_recorded_excluded_directories() {
    let temp = tempfile::tempdir().unwrap();
    let repo = source(&temp);
    let base = workspace::snapshot_repository(&repo).unwrap();

    let node = slot(&temp, "legacy-view-node");
    workspace::prepare(&repo, &node, &base, &[]).unwrap();
    fs::create_dir_all(node.join("backend/target/debug")).unwrap();
    fs::write(node.join("backend/target/debug/pi-n"), "binary\n").unwrap();
    fs::write(node.join("result.txt"), "ok\n").unwrap();
    let head = workspace::snapshot_node(&node, &repo, "legacy-view-node").unwrap();

    // Inject a now-excluded Cargo intermediate directory into the immutable
    // `view.json`, simulating a snapshot sealed before `CARGO_TARGET_CACHE_ENTRIES`
    // excluded `target/**/build` and `target/**/deps`.
    let record = record_path(&repo, &head).unwrap();
    let mut legacy_view = load(&record).unwrap();
    for dir in ["backend/target/debug/build", "backend/target/debug/deps"] {
        legacy_view.entries.insert(
            dir.to_string(),
            Entry::Directory {
                mode: 0o755,
                extra: crate::workspace_metadata::Extra::default(),
            },
        );
    }
    save(&record, &legacy_view).unwrap();

    // 1. Materialized preparation on a reused/composed slot must skip the
    //    now-excluded recorded directories so `verified == expected` passes.
    let composed = slot(&temp, "legacy-dir-composed");
    workspace::prepare(&repo, &composed, &base, &[]).unwrap();
    workspace::git(&composed, &["merge", "--no-edit", "--no-ff", &head]).unwrap();
    prepare(&repo, &composed, &base, &[head.clone()], &[], false).unwrap();

    // 2. Virtual publication must likewise omit the excluded directories from
    //    the sealed composed view.
    let published =
        crate::graph_merge::merge_graph(&repo, &[head], || panic!("no conflict")).unwrap();
    let pub_view = load(&record_path(&repo, &published).unwrap()).unwrap();
    assert!(!pub_view.entries.contains_key("backend/target/debug/build"));
    assert!(!pub_view.entries.contains_key("backend/target/debug/deps"));
    assert!(pub_view.entries.contains_key("backend/target/debug/pi-n"));
    assert_eq!(bytes(&repo.join("result.txt")), b"ok\n");
}

#[test]
fn parallel_nodes_building_gitignored_cargo_target_binaries_merge_without_conflict() {
    let temp = tempfile::tempdir().unwrap();
    let repo = source(&temp);
    fs::write(repo.join(".gitignore"), "backend/target/\nsrc-tauri/target/\n").unwrap();
    workspace::project_git(&repo, &["add", ".gitignore"]).unwrap();
    workspace::project_git(&repo, &["commit", "-qm", "ignore cargo target"]).unwrap();

    let base = workspace::snapshot_repository(&repo).unwrap();
    let left = slot(&temp, "cargo-left");
    let right = slot(&temp, "cargo-right");
    workspace::prepare(&repo, &left, &base, &[]).unwrap();
    workspace::prepare(&repo, &right, &base, &[]).unwrap();

    fs::write(left.join("left.txt"), "left\n").unwrap();
    fs::create_dir_all(left.join("backend/target/debug")).unwrap();
    fs::write(left.join("backend/target/debug/pi-n"), b"left-binary").unwrap();

    fs::write(right.join("right.txt"), "right\n").unwrap();
    fs::create_dir_all(right.join("backend/target/debug")).unwrap();
    fs::write(right.join("backend/target/debug/pi-n"), b"right-binary").unwrap();
    fs::create_dir_all(right.join("src-tauri/target/debug")).unwrap();
    fs::write(right.join("src-tauri/target/debug/pi-n-desktop"), b"desktop-binary").unwrap();

    let left_head = workspace::snapshot_node(&left, &repo, "left").unwrap();
    let right_head = workspace::snapshot_node(&right, &repo, "right").unwrap();

    let published = crate::graph_merge::merge_graph(
        &repo,
        &[left_head, right_head],
        || panic!("gitignored Cargo target binaries must not trigger a Merger conflict"),
    )
    .unwrap();
    assert_eq!(bytes(&repo.join("left.txt")), b"left\n");
    assert_eq!(bytes(&repo.join("right.txt")), b"right\n");
    assert!(!repo.join("backend/target/debug/pi-n").exists());
    assert!(!repo.join("src-tauri/target/debug/pi-n-desktop").exists());
    let pub_tree =
        workspace::repository_git(&repo, &["ls-tree", "-r", "--name-only", &published]).unwrap();
    assert!(!pub_tree.contains("backend/target/debug/pi-n"));
    assert!(!pub_tree.contains("src-tauri/target/debug/pi-n-desktop"));
}
