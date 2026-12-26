use crate::{keyed_gates::KeyedGates, source_error::SourceError};
use serde::{Deserialize, Serialize};
#[cfg(any(target_os = "macos", windows))]
use std::process::Command;
use std::{
    collections::hash_map::DefaultHasher,
    fs,
    hash::{Hash, Hasher},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
};

#[path = "workspace_blob.rs"]
mod blob;
mod checkout_space;
mod collection;
mod preparation_error;
pub(crate) use preparation_error::PreparationError;
mod git_command;
mod shadow_gc;
mod snapshot;

pub(crate) use blob::verify_git_blob;
#[cfg(test)]
pub(crate) use checkout_space::TEST_DISK_SPACE;
pub(crate) use checkout_space::{
    available_bytes, check as check_checkout_space, checkout_bytes, checkout_requirement,
    checkout_shortage, record_checkout_bytes, rewrite_bytes, DISK_HEADROOM,
};
#[cfg(test)]
pub(crate) use collection::collection_excluded;
#[cfg(all(test, target_os = "macos"))]
pub(crate) use collection::resolve_disk_relative;
#[cfg(test)]
use collection::{filtered_status_for, ignored_host_metadata};
pub(crate) use collection::{
    collection_excluded_with_index, collection_excluded_with_index_hint, copy_ordinary_files,
    generated_artifact_pathspecs, has_tracked_scoped, ignored_target_pathspecs,
    is_generated_artifact, is_host_metadata, is_host_metadata_path, is_reserved_pi_n_runtime_path,
    is_under_target_dir, project_ignored_paths_raw, project_tracked_paths, raw_checkout_attributes,
    repository_status, scope_contains, scope_contains_at, stage_scoped_local, tracked_path_matches,
    unstage_scoped, validate_scope_layout_at, TrackedPathIndex,
};
pub use git_command::git;
use git_command::run_git_bytes_allowing;
pub(crate) use git_command::{
    check_committed_patch, check_staged_patch, check_staged_patch_against, git_bytes, git_file_url,
    fetch_project_upstream, merge_graph_head, project_git, project_git_bytes,
};
#[cfg(test)]
use git_command::{git_command_failure, git_read};
#[cfg(test)]
pub(crate) use git_command::GIT_PROCESSES;
#[cfg(test)]
pub(crate) use shadow_gc::{
    prune_shadow_run_refs, prune_shadow_run_refs_for_source_with_views, prune_shadow_unreachable,
    prune_shadow_unreachable_for_source_with_views,
};
pub(crate) use shadow_gc::{
    prune_shadow_agent_views_locked, prune_shadow_run_refs_for_source_with_retention,
    prune_shadow_unreachable_for_source_with_retention,
};
pub(crate) use snapshot::{
    collect_run_source, collect_source_snapshot, commit_summary_record, live_tree_scoped,
    recover_snapshot_readiness, RunSource, SourceBinding,
    snapshot_detached_planner_scoped,
    snapshot_merger_scoped, snapshot_node_scoped, snapshot_repository_scoped,
    SNAPSHOT_COMMIT_MESSAGE,
};
pub use snapshot::{
    pin_repository_head, snapshot_execution, snapshot_execution_for_run, snapshot_node,
    snapshot_node_for_run, snapshot_repository,
};

mod roots;
mod discovery;
mod slot_git;
mod shadow;
mod checkout;
pub use roots::{cache_root, data_root};
pub(crate) use roots::{direct_only, host_cache_root, native_runtime_parent, validate_compile_workspace, workspaces_parent};
pub use discovery::{detect, inspect_directory, pick_folder, pick_repository, PickResult, RepositoryInfo, WorkspaceDirectory};
#[cfg(test)]
use slot_git::graph_metadata_name;
use slot_git::{allocate_private_git, private_slot_layout, SlotGitGuard};
pub(crate) use slot_git::{has_private_git, private_git_dir, reclaim_orphan_git_metadata, remove_private_git, MergerGitView};
use shadow::{bridge_plain_snapshot, capture_shadow_repo, ensure_graph_metadata, ensure_shadow_metadata, missing_shadow_error,
    rollback_shadow_head, MISSING_SHADOW_ERROR, STALE_SHADOW_ERROR};
pub use shadow::{materialize_shadow_repo, remove_shadow_repo, shadow_repo_dir, shadow_repo_if_exists};
pub(crate) use shadow::remove_shadow_repo_if;
pub use checkout::{prepare, prepare_with_merger, prepare_with_merger_expected, verify_prepared_ancestor};
pub(crate) use checkout::{independent_heads, prepare_composition, prepare_with_checkout_gate,
    prepare_with_merger_expected_for_run_scoped};
#[cfg(test)]
pub(crate) use checkout::prepare_with_merger_expected_for_run;
#[cfg(test)]
pub(crate) use slot_git::hide_private_git;

static HOST_REF_LOCKS: KeyedGates<PathBuf> = KeyedGates::new();
static HOST_INDEX_LOCKS: KeyedGates<PathBuf> = KeyedGates::new();
static SHADOW_USE_LOCKS: KeyedGates<PathBuf, RwLock<()>> = KeyedGates::new();

/// Shared/exclusive lifecycle lock keyed by shadow directory path.
/// Active shadow operations hold a shared `read()` lock; background orphan GC
/// uses non-blocking `try_write()` so it never deletes an actively-used shadow
/// repository and never deadlocks against `host_index_lock` / `host_ref_lock`.
pub(crate) fn shadow_use_lock(shadow: &Path) -> Result<Arc<RwLock<()>>, String> {
    SHADOW_USE_LOCKS.get(PathBuf::from(crate::path_identity::path_key(shadow)))
}

pub(crate) fn host_ref_lock(repository: &Path) -> Result<Arc<Mutex<()>>, String> {
    HOST_REF_LOCKS.get(PathBuf::from(crate::path_identity::path_key(repository)))
}

/// Serializes mutations of the source shadow index independently from ref
/// imports. Node result imports only need the ref lock, so a large source
/// `git add` no longer blocks node completion.
pub(crate) fn host_index_lock(repository: &Path) -> Result<Arc<Mutex<()>>, String> {
    HOST_INDEX_LOCKS.get(PathBuf::from(crate::path_identity::path_key(repository)))
}

pub(crate) fn legacy_source_branch(repository: &Path, snapshot: &str) -> Result<Option<String>, String> {
    let git = is_standard_git(repository);
    if !git && !crate::workspace_view::has_record(repository, snapshot) {
        return Ok(None);
    }
    let branch = crate::workspace_view::recorded_source_branch(repository, snapshot)
        .map_err(|error| format!("Cannot verify the original checkout; refusing publication: {error}"))?;
    if git != branch.is_some() {
        return Err("Source checkout type changed; restore the original project before continuing".into());
    }
    Ok(branch)
}

/// Full symbolic name (also for unborn branches) or HEAD for a detached
/// checkout. A failed lookup or lossy UTF-8 conversion is not a branch ID.
pub(crate) fn source_branch(repository: &Path) -> Result<String, String> {
    let (bytes, code) = run_git_bytes_allowing(
        repository, &["symbolic-ref", "-q", "HEAD"], None, None, false, &[1],
    )?;
    if code == Some(1) {
        return Ok("HEAD".into());
    }
    let name = String::from_utf8(bytes).map_err(|_| "Non-UTF-8 Git branch name")?;
    Ok(name.trim_end_matches(['\r', '\n']).into())
}

/// Only a confirmed unborn local branch has no source commit. A failed
/// revision lookup (e.g. a damaged ref) is not permission to publish.
pub(crate) fn source_commit(path: &Path) -> Result<Option<String>, String> {
    let error = match git(path, &["rev-parse", "--verify", "HEAD"]) {
        Ok(head) => return Ok(Some(head)),
        Err(error) => error,
    };
    let branch = git(path, &["symbolic-ref", "-q", "HEAD"])?;
    if !branch.starts_with("refs/heads/") {
        return Err(error);
    }
    let unborn = match git2::Repository::open(path) {
        Ok(repo) => repo
            .head()
            .is_err_and(|e| e.code() == git2::ErrorCode::UnbornBranch),
        // Git may understand an object/ref format libgit2 cannot open.
        // show-ref --exists distinguishes an absent ref (2) from errors.
        Err(_) => {
            let (_, code) = run_git_bytes_allowing(
                path,
                &["show-ref", "--exists", &branch],
                None,
                None,
                false,
                &[2],
            )?;
            code == Some(2)
        }
    };
    if unborn {
        Ok(None)
    } else {
        Err(error)
    }
}

pub fn is_standard_git(path: &Path) -> bool {
    if !path.exists() {
        return false;
    }
    if path.join(".git").exists() {
        return true;
    }
    if let Ok(top) = git(path, &["rev-parse", "--show-toplevel"]) {
        let top_buf = PathBuf::from(top);
        if let (Ok(c1), Ok(c2)) = (path.canonicalize(), top_buf.canonicalize()) {
            if crate::path_identity::same_path(&c1, &c2) {
                return true;
            }
        }
    }
    false
}

fn canonical_workspace_path(path: &Path) -> Result<PathBuf, String> {
    path.canonicalize()
        .map_err(|error| format!("Cannot resolve workspace path {}: {error}", path.display()))
}

pub(crate) fn normalize_workspace_display_path(path: &Path) -> String {
    crate::native::host_path(path).to_string_lossy().to_string()
}

/// Confirm a recorded source snapshot is still part of the shadow repository's
/// history. Live working-tree edits are deliberately ignored here: node
/// composition reads recorded snapshots, and publication commits pending user
/// edits as its base, so user work never blocks progress.
pub fn check_shadow_base(repository: &Path, expected_head: &str) -> Result<(), String> {
    if shadow_repo_if_exists(repository)?.is_none() {
        // Not materialized yet: the Run has not dispatched its first node.
        return if expected_head.is_empty() {
            Ok(())
        } else {
            Err(STALE_SHADOW_ERROR.to_string())
        };
    }
    let head = repository_git(repository, &["rev-parse", "HEAD"])?;
    if head == expected_head {
        return Ok(());
    }
    repository_git(
        repository,
        &["merge-base", "--is-ancestor", expected_head, "HEAD"],
    )
    .map(|_| ())
    .map_err(|_| {
        "Shadow repository no longer descends from the approved source snapshot; start a new run"
            .to_string()
    })
}

/// Run Git against either a normal checkout or the existing external shadow
/// repository. Publication must never create/rebaseline a shadow repository.
pub fn repository_git(repository: &Path, args: &[&str]) -> Result<String, String> {
    if private_git_dir(repository).is_some() {
        return git(repository, args);
    }
    let repository = repository.canonicalize().map_err(|e| e.to_string())?;
    let shadow = match shadow_repo_if_exists(&repository) {
        Ok(Some(shadow)) => shadow,
        Ok(None) if is_standard_git(&repository) => return git(&repository, args),
        Ok(None) => return Err(MISSING_SHADOW_ERROR.into()),
        Err(error) => return Err(error),
    };
    let mut command = vec![
        "--git-dir",
        shadow.to_str().ok_or("Invalid shadow path")?,
        "--work-tree",
        repository.to_str().ok_or("Invalid repository path")?,
    ];
    command.extend_from_slice(args);
    git(&repository, &command)
}

/// Inspect the index belonging to the physical working tree, not a source
/// Graph snapshot that may predate newly staged user files. Private node slots
/// still resolve through host Git, and plain folders use their shadow index.
pub(crate) fn working_tree_git(repository: &Path, args: &[&str]) -> Result<String, String> {
    if is_standard_git(repository) {
        git(repository, args)
    } else {
        repository_git(repository, args)
    }
}

/// Read-only validation of the original binding. Never search, rebind, create a
/// shadow repository, or resolve a missing path relative to the backend cwd.
pub fn validate_binding(repository: &Path) -> Result<(), String> {
    if !repository.is_absolute() || !repository.is_dir() {
        return Err(format!(
            "项目绑定已失效：{}。原目录不存在、不可访问或不是绝对目录；请重新选择目录建立新绑定。",
            repository.display()
        ));
    }
    fs::read_dir(repository).map_err(|error| {
        format!(
            "项目绑定不可访问：{}：{error}。请重新选择目录建立新绑定。",
            repository.display()
        )
    })?;
    Ok(())
}

pub fn verify(repository: &Path) -> Result<String, String> {
    validate_binding(repository)?;
    if is_standard_git(repository) {
        let root = git(repository, &["rev-parse", "--show-toplevel"])?;
        canonical_workspace_path(repository)?;
        canonical_workspace_path(Path::new(&root))?;
        if !crate::path_identity::same_path(repository, Path::new(&root)) {
            return Err("Choose the Git repository root".into());
        }

        git(repository, &["rev-parse", "--verify", "HEAD"]).map_err(|error| {
            if error.contains("Needed a single revision") || error.contains("unknown revision") {
                "绑定的 Git 仓库还没有任何提交（HEAD 不存在）；请先完成一次提交再运行。".to_string()
            } else {
                error
            }
        })
    } else {
        if !repository.is_dir() {
            return Err(format!(
                "Directory does not exist: {}",
                repository.display()
            ));
        }
        let canonical = canonical_workspace_path(repository)?;
        materialize_shadow_repo(&canonical, &[])
            .map_err(|error| format!("工作区快照缺少可解析的 HEAD：{error}"))
    }
}

#[cfg(test)]
#[path = "workspace_tests.rs"]
mod workspace_tests;

#[cfg(all(test, windows))]
#[path = "git_console_tests.rs"]
mod git_console_tests;

#[cfg(test)]
mod status_filter_tests {
    use super::*;

    #[test]
    fn ignored_host_metadata_is_platform_specific_and_scoped() {
        let raw = concat!(
            "!! ._late\0",
            "!! nested/.DS_Store\0",
            "!! node_modules/build.o\0",
            "!! managed/._cache\0",
            "?? ._new\0",
            " M .DS_Store\0",
        )
        .to_string();
        let root = Path::new("/nonexistent-pi-n-status-root");
        let exclusions = vec!["managed".to_string()];

        let macos = filtered_status_for(raw.clone(), root, &exclusions, true);
        assert!(!macos.contains("._late"), "{macos}");
        assert!(!macos.contains("nested/.DS_Store"), "{macos}");
        assert!(!macos.contains("._new"), "{macos}");
        assert!(macos.contains(" M .DS_Store"), "{macos}");

        let other = filtered_status_for(raw, root, &exclusions, false);
        assert!(other.contains("!! ._late"), "{other}");
        assert!(other.contains("!! nested/.DS_Store"), "{other}");
        // This legacy status helper reports ignored host metadata only; private
        // project views enumerate ordinary ignored files in repository_status.
        assert!(!other.contains("node_modules"), "{other}");
        assert!(!other.contains("managed/._cache"), "{other}");
        assert!(other.contains("?? ._new"), "{other}");
        assert!(other.contains(" M .DS_Store"), "{other}");

        let ignored = ignored_host_metadata(
            "._late\0nested/.DS_Store\0node_modules/build.o\0managed/._cache\0",
            root,
            &exclusions,
        );
        assert!(ignored.contains("!! ._late"), "{ignored}");
        assert!(ignored.contains("!! nested/.DS_Store"), "{ignored}");
        assert!(!ignored.contains("node_modules"), "{ignored}");
        assert!(!ignored.contains("managed/._cache"), "{ignored}");
    }

    #[test]
    fn ignored_host_metadata_is_collected_from_git_ls_files() {
        let temp = tempfile::tempdir().unwrap();
        let repository = temp.path().join("repo");
        fs::create_dir(&repository).unwrap();
        git(&repository, &["init", "-q"]).unwrap();
        fs::write(repository.join(".gitignore"), ".DS_Store\n._*\n").unwrap();
        fs::create_dir(repository.join("nested")).unwrap();
        fs::write(repository.join("._late"), "late").unwrap();
        fs::write(repository.join("nested/.DS_Store"), "nested").unwrap();
        fs::write(repository.join("nested/keep.txt"), "keep").unwrap();
        let raw = repository_git(
            &repository,
            &[
                "ls-files",
                "--others",
                "--ignored",
                "--exclude-standard",
                "-z",
            ],
        )
        .unwrap();
        let result = ignored_host_metadata(&raw, &repository, &[]);
        assert!(result.contains("!! ._late"), "{result}");
        assert!(result.contains("!! nested/.DS_Store"), "{result}");
        assert!(!result.contains("nested/keep.txt"), "{result}");
    }
}
