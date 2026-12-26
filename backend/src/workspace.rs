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

#[derive(Default)]
struct SlotGitLock {
    owner: Mutex<(Option<std::thread::ThreadId>, usize)>,
    changed: std::sync::Condvar,
    views: std::sync::atomic::AtomicUsize,
}
struct SlotGitGuard(Arc<SlotGitLock>);
impl SlotGitGuard {
    fn acquire(path: &Path) -> Result<Self, String> {
        static LOCKS: KeyedGates<PathBuf, SlotGitLock> = KeyedGates::new();
        let key = PathBuf::from(crate::path_identity::path_key(path));
        let lock = LOCKS.get(key)?;
        let thread = std::thread::current().id();
        let mut owner = lock.owner.lock().map_err(|e| e.to_string())?;
        while owner.0.is_some_and(|current| current != thread) {
            owner = lock.changed.wait(owner).map_err(|e| e.to_string())?;
        }
        owner.0 = Some(thread);
        owner.1 += 1;
        drop(owner);
        Ok(Self(lock))
    }
}
impl Drop for SlotGitGuard {
    fn drop(&mut self) {
        if let Ok(mut owner) = self.0.owner.lock() {
            owner.1 -= 1;
            if owner.1 == 0 {
                owner.0 = None;
                self.0.changed.notify_all();
            }
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryInfo {
    pub path: String,
    pub name: String,
    pub branch: String,
    pub head: String,
    pub clean: bool,
    #[serde(default)]
    pub is_shadow: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDirectory {
    pub path: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub direct_only: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickResult {
    pub supported: bool,
    pub repository: Option<WorkspaceDirectory>,
    pub cancelled: bool,
}

#[cfg(test)]
fn inherited_host_data_dir() -> Option<&'static PathBuf> {
    static INHERITED: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    INHERITED
        .get_or_init(|| {
            // When `cargo test` runs inside a Pi^n agent subprocess, it
            // inherits the enclosing host app's live `PI_N_DATA_DIR` alongside
            // `PI_N_ENVIRONMENT_DATA`. Ignore that inherited host path so unit
            // tests never pollute real user data, while still honoring any
            // explicit `PI_N_DATA_DIR` override set by a caller or test.
            let env_data = crate::native::environment_path("PI_N_ENVIRONMENT_DATA")?;
            crate::native::environment_path("PI_N_DATA_DIR")
                .filter(|dir| crate::path_identity::same_path(dir, &env_data))
        })
        .as_ref()
}

pub fn data_root() -> PathBuf {
    #[cfg(test)]
    let configured = crate::native::environment_path("PI_N_DATA_DIR").filter(|dir| {
        inherited_host_data_dir()
            .is_none_or(|inherited| !crate::path_identity::same_path(dir, inherited))
    });
    #[cfg(not(test))]
    let configured = crate::native::environment_path("PI_N_DATA_DIR");
    let path = configured.unwrap_or_else(|| {
        // Unit tests must never write shadow/workspace data into the
        // checkout; integration fixtures call `ensure_test_data_root()`
        // explicitly because this library is compiled without `cfg(test)`.
        #[cfg(test)]
        {
            crate::ensure_test_data_root()
        }
        #[cfg(not(test))]
        {
            default_data_root(std::env::consts::OS, |name| {
                crate::native::environment_path(name)
            })
        }
    });
    let path = if path.is_relative() {
        std::env::current_dir()
            .map(|cwd| cwd.join(&path))
            .unwrap_or(path)
    } else {
        path
    };
    // The server canonicalizes this directory after creating it. Other
    // callers (notably the execution sandbox) must resolve the same root,
    // including configured relative paths and platform aliases.
    #[cfg(target_os = "macos")]
    {
        crate::path_identity::actual_path(&path)
            .unwrap_or_else(|_| path.canonicalize().unwrap_or(path))
    }
    #[cfg(not(target_os = "macos"))]
    {
        path.canonicalize().unwrap_or(path)
    }
}

/// Persistent browser/CLI runtime data defaults to an OS user-data directory
/// outside any project checkout so agents targeting Pi^n itself are never
/// blocked by the runtime-data-inside-project isolation guard. Kept separate
/// from the desktop app's `io.github.zhexusun10.pi-n/data` store (avoiding
/// `runtime.lock` contention) and from `default_cache_root()`.
fn default_data_root(platform: &str, env: impl Fn(&str) -> Option<PathBuf>) -> PathBuf {
    let home = if platform == "windows" {
        env("USERPROFILE").or_else(|| env("HOME"))
    } else {
        env("HOME").or_else(|| env("USERPROFILE"))
    }
    .unwrap_or_else(std::env::temp_dir);
    match platform {
        "windows" => env("APPDATA")
            .unwrap_or_else(|| home.join("AppData/Roaming"))
            .join("Pi-n")
            .join("data"),
        "macos" => home.join("Library/Application Support/Pi-n/data"),
        _ => env("XDG_DATA_HOME")
            .unwrap_or_else(|| home.join(".local/share"))
            .join("pi-n")
            .join("data"),
    }
}

/// Large disposable workspace/engine caches must not live beside the checkout.
/// Runtime records stay at data_root() so existing conversations remain visible.
fn default_cache_root(platform: &str, env: impl Fn(&str) -> Option<PathBuf>) -> PathBuf {
    let home = if platform == "windows" {
        env("USERPROFILE").or_else(|| env("HOME"))
    } else {
        env("HOME").or_else(|| env("USERPROFILE"))
    }
    .unwrap_or_else(std::env::temp_dir);
    match platform {
        "windows" => env("LOCALAPPDATA")
            .unwrap_or_else(|| home.join("AppData/Local"))
            .join("Pi-n"),
        "macos" => home.join("Library/Caches/Pi-n"),
        _ => env("XDG_CACHE_HOME")
            .unwrap_or_else(|| home.join(".cache"))
            .join("pi-n"),
    }
}

fn absolute_path(path: PathBuf) -> PathBuf {
    if path.is_relative() {
        std::env::current_dir()
            .map(|cwd| cwd.join(&path))
            .unwrap_or(path)
    } else {
        path
    }
}

fn absolute_cache_path(path: PathBuf) -> PathBuf {
    let path = absolute_path(path);
    #[cfg(target_os = "macos")]
    {
        crate::path_identity::actual_path(&path)
            .unwrap_or_else(|_| path.canonicalize().unwrap_or(path))
    }
    #[cfg(not(target_os = "macos"))]
    {
        path.canonicalize().unwrap_or(path)
    }
}

/// Host-user resource locks must not follow a per-backend cache override.
pub(crate) fn host_cache_root() -> PathBuf {
    absolute_cache_path(default_cache_root(std::env::consts::OS, |name| {
        std::env::var_os(name).map(PathBuf::from)
    }))
}

pub fn cache_root() -> PathBuf {
    absolute_cache_path(
        crate::native::environment_path("PI_N_CACHE_DIR").unwrap_or_else(|| {
            default_cache_root(std::env::consts::OS, |name| {
                std::env::var_os(name).map(PathBuf::from)
            })
        }),
    )
}

pub(crate) fn native_runtime_parent() -> PathBuf {
    // Keep the leaf spelling so storage can reject a linked/redirected parent.
    absolute_path(
        crate::native::environment_path("PI_N_NATIVE_RUNTIME_PARENT")
            .unwrap_or_else(|| cache_root().join("workspaces/.pi-n-workspaces")),
    )
}

pub(crate) fn workspaces_parent(data: &Path) -> PathBuf {
    absolute_cache_path(
        crate::native::environment_path("PI_N_WORKSPACE_PARENT").unwrap_or_else(|| {
            // Fixture/unit-test checkouts are disposable with their test data. Real
            // execution must stay outside both source and protected session data.
            if cfg!(any(test, feature = "fixture")) {
                data.join("workspaces")
            } else {
                cache_root().join("workspaces")
            }
        }),
    )
}

#[cfg(test)]
mod cache_path_tests {
    use super::*;

    #[test]
    fn windows_cache_defaults_to_local_appdata_not_desktop() {
        let profile = PathBuf::from("C:/Users/test");
        let local = PathBuf::from("D:/LocalAppData");
        let root = default_cache_root("windows", |name| match name {
            "USERPROFILE" => Some(profile.clone()),
            "LOCALAPPDATA" => Some(local.clone()),
            _ => None,
        });
        assert_eq!(root, local.join("Pi-n"));
        assert_eq!(
            default_cache_root("windows", |name| (name == "USERPROFILE")
                .then(|| profile.clone())),
            profile.join("AppData/Local/Pi-n")
        );
    }

    #[test]
    fn unix_caches_use_os_conventions() {
        let home = PathBuf::from("/users/test");
        let xdg = PathBuf::from("/custom/cache");
        let env = |name: &str| match name {
            "HOME" => Some(home.clone()),
            "XDG_CACHE_HOME" => Some(xdg.clone()),
            _ => None,
        };
        assert_eq!(
            default_cache_root("macos", env),
            home.join("Library/Caches/Pi-n")
        );
        assert_eq!(default_cache_root("linux", env), xdg.join("pi-n"));
        assert_eq!(
            default_cache_root("linux", |name| (name == "HOME").then(|| home.clone())),
            home.join(".cache/pi-n")
        );
    }

    #[test]
    fn default_data_root_uses_external_os_data_dirs_separate_from_caches() {
        let profile = PathBuf::from("C:/Users/test");
        let roaming = PathBuf::from("D:/RoamingAppData");
        let local = PathBuf::from("D:/LocalAppData");
        let win_env = |name: &str| match name {
            "USERPROFILE" => Some(profile.clone()),
            "APPDATA" => Some(roaming.clone()),
            "LOCALAPPDATA" => Some(local.clone()),
            _ => None,
        };
        assert_eq!(default_data_root("windows", win_env), roaming.join("Pi-n/data"));
        assert_ne!(default_data_root("windows", win_env), default_cache_root("windows", win_env));
        assert_eq!(
            default_data_root("windows", |name| (name == "USERPROFILE").then(|| profile.clone())),
            profile.join("AppData/Roaming/Pi-n/data")
        );

        let home = PathBuf::from("/users/test");
        let xdg_data = PathBuf::from("/custom/data");
        let xdg_cache = PathBuf::from("/custom/cache");
        let unix_env = |name: &str| match name {
            "HOME" => Some(home.clone()),
            "XDG_DATA_HOME" => Some(xdg_data.clone()),
            "XDG_CACHE_HOME" => Some(xdg_cache.clone()),
            _ => None,
        };
        assert_eq!(
            default_data_root("macos", unix_env),
            home.join("Library/Application Support/Pi-n/data")
        );
        assert_eq!(default_data_root("linux", unix_env), xdg_data.join("pi-n/data"));
        assert_ne!(default_data_root("linux", unix_env), default_cache_root("linux", unix_env));
        assert_eq!(
            default_data_root("linux", |name| (name == "HOME").then(|| home.clone())),
            home.join(".local/share/pi-n/data")
        );
    }
}

#[cfg(test)]
mod workspace_guard_tests {
    use super::*;

    #[test]
    fn desktop_allows_direct_but_not_compile() {
        // Isolate HOME from parallel tests and never touch the user's desktop.
        const MARKER: &str = "PI_N_TEST_DESKTOP_HOME";
        let Some(home) = std::env::var_os(MARKER) else {
            let temp = tempfile::tempdir().unwrap();
            let home = temp.path().canonicalize().unwrap();
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "workspace::workspace_guard_tests::desktop_allows_direct_but_not_compile"])
                .env(MARKER, &home)
                .env("HOME", &home)
                .env("USERPROFILE", &home)
                .status()
                .unwrap();
            assert!(status.success());
            return;
        };
        let desktop = PathBuf::from(home).join("Desktop");
        let project = desktop.join("project");
        fs::create_dir_all(&project).unwrap();
        let info = inspect_directory(Some(&desktop)).unwrap().unwrap();
        assert!(info.direct_only);
        let binding = Path::new(&info.path);
        validate_binding(binding).unwrap();
        assert!(detect(Some(binding)).unwrap().is_some());
        let config = serde_json::from_value(serde_json::json!({
            "repository": info.path, "model": "test/model"
        })).unwrap();
        #[cfg(feature = "fixture")]
        crate::server::validate_planning_preflight(&config, Some("serial")).unwrap();
        let error = crate::server::validate_planning_preflight(&config, Some("graph")).unwrap_err();
        assert!(error.contains("Direct") && error.contains("Compile"));
        assert_eq!(ensure_shadow_metadata(binding).unwrap_err(), error);
        assert!(!inspect_directory(Some(&project)).unwrap().unwrap().direct_only);
        validate_compile_workspace(&project).unwrap();
        #[cfg(unix)]
        {
            let alias = desktop.with_file_name("alias");
            std::os::unix::fs::symlink(&desktop, &alias).unwrap();
            assert_eq!(validate_compile_workspace(&alias).unwrap_err(), error);
        }
    }

    #[test]
    fn desktop_guard_matches_only_system_desktop_roots() {
        let home = PathBuf::from("C:/Users/test");
        let env = |name: &str| match name {
            "USERPROFILE" => Some(home.clone()),
            "OneDrive" => Some(home.join("OneDrive")),
            _ => None,
        };
        assert!(is_desktop_workspace(&home.join("Desktop"), "windows", env));
        assert!(is_desktop_workspace(
            &home.join("OneDrive").join("Desktop"),
            "windows",
            env
        ));
        assert!(is_desktop_workspace(
            &PathBuf::from(r"\\?\c:\users\test\desktop"),
            "windows",
            env
        ));
        assert!(!is_desktop_workspace(
            &home.join("DesktopX"),
            "windows",
            env
        ));
        assert!(!is_desktop_workspace(
            &home.join("Desktop").join("project"),
            "windows",
            env
        ));
        assert!(is_desktop_workspace(
            &PathBuf::from("/home/test/Desktop"),
            "linux",
            |name| (name == "HOME").then(|| PathBuf::from("/home/test"))
        ));
        assert!(!is_desktop_workspace(
            &PathBuf::from("/home/test/DesktopX"),
            "linux",
            |name| (name == "HOME").then(|| PathBuf::from("/home/test"))
        ));
        let mac_home = tempfile::tempdir().unwrap();
        let mac_desktop = mac_home.path().join("Desktop");
        fs::create_dir(&mac_desktop).unwrap();
        let mac_env = |name: &str| (name == "HOME").then(|| mac_home.path().to_path_buf());
        let lower_spelling = mac_home.path().join("desktop");
        assert_eq!(
            is_desktop_workspace(&lower_spelling, "macos", mac_env),
            crate::path_identity::same_path(&lower_spelling, &mac_desktop)
        );
        assert!(!is_desktop_workspace(
            &mac_desktop.join("Project"),
            "macos",
            mac_env
        ));
    }
}

/// Compile snapshots include ignored files. Never collect the entire system
/// desktop into shadow Git history, but allow projects underneath it.
fn is_desktop_workspace(
    candidate: &Path,
    platform: &str,
    env: impl Fn(&str) -> Option<PathBuf>,
) -> bool {
    let home = if platform == "windows" {
        env("USERPROFILE").or_else(|| env("HOME"))
    } else {
        env("HOME").or_else(|| env("USERPROFILE"))
    };
    let Some(home) = home else { return false };
    let mut roots = vec![home.join("Desktop")];
    if platform == "windows" {
        // Redirected desktops live under the OneDrive roots, not the profile.
        for key in ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"] {
            if let Some(root) = env(key) {
                roots.push(root.join("Desktop"));
            }
        }
    }
    if platform == "macos" {
        return roots
            .iter()
            .any(|root| crate::path_identity::same_path(candidate, root));
    }
    let normalize = |path: &Path| {
        let text = path.to_string_lossy();
        let text = text.strip_prefix(r"\\?\").unwrap_or(&text);
        let text = text.replace('\\', "/");
        let text = text.trim_end_matches('/').to_string();
        // Windows path bindings may differ only in case and separators.
        if platform == "windows" {
            text.to_lowercase()
        } else {
            text
        }
    };
    let target = normalize(candidate);
    roots.iter().any(|root| normalize(root) == target)
}

pub(crate) fn direct_only(candidate: &Path) -> bool {
    let probe = candidate
        .canonicalize()
        .unwrap_or_else(|_| candidate.to_path_buf());
    is_desktop_workspace(&probe, std::env::consts::OS, |name| {
        std::env::var_os(name).map(PathBuf::from)
    })
}

pub(crate) fn validate_compile_workspace(repository: &Path) -> Result<(), String> {
    if direct_only(repository) {
        return Err("系统桌面仅支持 Direct 模式。要使用 Compile，请选择具体的项目文件夹。".into());
    }
    Ok(())
}

/// Host-only graph metadata for a physical slot. Its .git, when present,
/// belongs to the independent native project view, never this graph database.
fn private_slot_layout(path: &Path) -> bool {
    path.parent()
        .and_then(Path::parent)
        .is_some_and(crate::workspace_state::is_managed_worktrees_bucket)
}

fn graph_metadata_name(slot: &str) -> Result<String, String> {
    Ok(format!(
        "{}.git",
        crate::workspace_state::slot_digest_for_name(slot)?
    ))
}

fn slot_metadata_dir(path: &Path) -> Result<PathBuf, String> {
    let run = path.parent().ok_or("Missing slot owner")?;
    if path.file_name().and_then(|name| name.to_str()).is_none() {
        return Err("Non-UTF-8 slot".into());
    }
    Ok(run
        .join(".pi-n-git")
        .join(format!("{}.git", crate::workspace_state::slot_digest(path)?)))
}

pub(crate) fn private_git_dir(path: &Path) -> Option<PathBuf> {
    if !private_slot_layout(path) {
        return None;
    }
    let metadata = slot_metadata_dir(path).ok()?;
    fs::symlink_metadata(&metadata)
        .ok()
        .filter(|m| m.is_dir() && !m.file_type().is_symlink())?;
    Some(metadata)
}

fn git_dir_has_head_commit(cwd: &Path, git_dir: &Path) -> bool {
    if !git_dir.join("HEAD").is_file() {
        return false;
    }
    if let Ok(repo) = git2::Repository::open(git_dir) {
        match repo.head() {
            Ok(head) => {
                if head.peel_to_commit().is_ok() {
                    return true;
                }
            }
            Err(error) if error.code() == git2::ErrorCode::UnbornBranch => return false,
            Err(_) => {}
        }
    }
    let Some(git_dir_str) = git_dir.to_str() else {
        return false;
    };
    let Some(work_tree_str) = cwd.to_str() else {
        return false;
    };
    run_git_bytes_allowing(
        cwd,
        &[
            "--git-dir",
            git_dir_str,
            "--work-tree",
            work_tree_str,
            "rev-parse",
            "--verify",
            "-q",
            "HEAD^{commit}",
        ],
        None,
        None,
        false,
        &[],
    )
    .is_ok()
}

pub(crate) fn has_private_git(path: &Path) -> bool {
    let Ok(_lease) = SlotGitGuard::acquire(path) else {
        return false;
    };
    // Hidden slot metadata can outlive the slot directory when the physical
    // workspace is removed (a reclaim that missed it, or a caller deleting the
    // slot directly), and interrupted allocation/init can leave a metadata
    // directory or unborn `git init` repo without a checked-out commit. Only a
    // real directory with an initialized repository whose HEAD resolves to a
    // commit is usable without re-preparation.
    if !path.is_dir() {
        return false;
    }
    if let Some(metadata) = private_git_dir(path) {
        return git_dir_has_head_commit(path, &metadata);
    }
    false
}

pub(crate) fn hide_private_git(path: &Path) -> Result<(), String> {
    if !crate::workspace_view::is_bound(path)
        && private_slot_layout(path)
        && path.join(".git").exists()
    {
        return Err(
            "Unsupported workspace layout; create a new Run instead of relocating project Git"
                .into(),
        );
    }
    Ok(())
}

fn allocate_private_git(path: &Path) -> Result<(), String> {
    if !private_slot_layout(path) {
        return Ok(());
    }
    if path.join(".git").exists() && !crate::workspace_view::is_bound(path) {
        return Err(
            "Unsupported workspace layout; create a new Run (existing workspace retained)".into(),
        );
    }
    let run = path.parent().ok_or("Missing slot owner")?;
    let target = slot_metadata_dir(path)?;
    crate::path_safety::real_child_path(run, &target, false)?;
    if target.join("HEAD").exists() && !target.join("workspace-layout-v4").is_file() {
        return Err(
            "Unsupported slot metadata; create a new Run (existing workspace retained)".into(),
        );
    }
    fs::create_dir_all(&target).map_err(|e| e.to_string())?;
    fs::write(
        target.join("workspace-layout-v4"),
        b"project-git-separated-v4\n",
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Remove the host-only metadata belonging to a reclaimed slot. The slot
/// directory itself is removed by the caller; this keeps its object database
/// from accumulating after the physical workspace is released.
pub(crate) fn remove_private_git(path: &Path) -> Result<(), String> {
    if !private_slot_layout(path) {
        return Ok(());
    }
    let Some(run) = path.parent() else {
        return Ok(());
    };
    if path.file_name().and_then(|name| name.to_str()).is_none() {
        return Ok(());
    }
    let metadata_root = run.join(".pi-n-git");
    let metadata = slot_metadata_dir(path)?;
    match fs::symlink_metadata(&metadata) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(format!(
                "Refusing linked Graph Git metadata: {}",
                metadata.display()
            ));
        }
        Ok(meta) if meta.is_dir() => {
            crate::workspace_cleanup::remove_tree(&metadata).map_err(|error| error.to_string())?;
        }
        Ok(_) => {
            return Err(format!(
                "Graph Git metadata is not a directory: {}",
                metadata.display()
            ));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.to_string()),
    }
    // Best effort: leave no empty metadata directory behind.
    if fs::read_dir(&metadata_root)
        .ok()
        .is_some_and(|mut entries| entries.next().is_none())
    {
        let _ = fs::remove_dir(&metadata_root);
    }
    Ok(())
}

/// Reclaim metadata left beside a Run root when its slot directory is already
/// gone. This is a migration and crash-recovery sweep, not a live-slot sweep.
pub(crate) fn reclaim_orphan_git_metadata(run_root: &Path) -> Result<(), String> {
    let metadata_root = run_root.join(".pi-n-git");
    let Ok(meta) = fs::symlink_metadata(&metadata_root) else {
        return Ok(());
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(format!(
            "Refusing linked Graph Git metadata directory: {}",
            metadata_root.display()
        ));
    }
    // Slot metadata names are digests. Preserve only metadata for live slots;
    // unrecognized names remain untouched below.
    let mut live = std::collections::BTreeSet::new();
    for entry in fs::read_dir(run_root).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        if entry
            .file_type()
            .map_err(|error| error.to_string())?
            .is_dir()
        {
            if let Some(name) = entry.file_name().to_str() {
                if let Ok(metadata) = graph_metadata_name(name) {
                    live.insert(metadata);
                }
            }
        }
    }
    let mut remaining = false;
    for entry in fs::read_dir(&metadata_root).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(slot) = name.strip_suffix(".git") else {
            remaining = true;
            continue;
        };
        if slot.len() != 16 || !slot.bytes().all(|b| b.is_ascii_hexdigit()) || live.contains(&name)
        {
            remaining = true;
            continue;
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(format!(
                "Refusing linked Graph Git metadata: {}",
                path.display()
            ));
        }
        if !path.join("workspace-layout-v4").is_file() {
            remaining = true;
            continue;
        }
        crate::workspace_cleanup::remove_tree(&path).map_err(|error| error.to_string())?;
    }
    if !remaining {
        let _ = fs::remove_dir(&metadata_root);
    }
    Ok(())
}

pub(crate) struct MergerGitView {
    path: PathBuf,
    lock: Arc<SlotGitLock>,
}
impl MergerGitView {
    pub(crate) fn open(path: &Path) -> Result<Self, String> {
        let lease = SlotGitGuard::acquire(path)?;
        if let Some(metadata) = private_git_dir(path) {
            if !crate::workspace_view::is_bound(path) {
                return Err(format!("Legacy/internal Git at {} is not an agent project view; prepare a complete view before launch", metadata.display()));
            }
        }
        lease
            .0
            .views
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(Self {
            path: path.to_path_buf(),
            lock: lease.0.clone(),
        })
    }
}
impl Drop for MergerGitView {
    fn drop(&mut self) {
        // Never hold a relocation lease while invoking the model or emitting
        // runtime events: another actor may hold Runtime's mutex while reading
        // Git. Only discovery and the short rename itself are serialized.
        if let Ok(_lease) = SlotGitGuard::acquire(&self.path) {
            self.lock
                .views
                .fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
            if let Err(error) = hide_private_git(&self.path) {
                eprintln!("Cannot hide Graph Git metadata: {error}");
            }
        }
    }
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

fn shadow_repo_path_for(resolved: &Path) -> PathBuf {
    let mut hasher = DefaultHasher::new();
    // Keep the historical hash input stable: changing it would orphan
    // existing shadow repositories and their snapshots.
    resolved.to_string_lossy().hash(&mut hasher);
    let hash = hasher.finish();
    let name = resolved
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "project".into());
    let safe_name: String = name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    data_root()
        .join("shadow_repos")
        .join(format!("{}_{:016x}.git", safe_name, hash))
}

pub fn shadow_repo_dir(target: &Path) -> Result<PathBuf, String> {
    let canonical = canonical_workspace_path(target)?;
    #[cfg(target_os = "macos")]
    {
        let actual =
            crate::path_identity::actual_path(&canonical).unwrap_or_else(|_| canonical.clone());
        let preferred = shadow_repo_path_for(&actual);
        if actual != canonical && !checked_shadow_directory(&preferred)? {
            let legacy = shadow_repo_path_for(&canonical);
            if checked_shadow_directory(&legacy)? {
                return Ok(legacy);
            }
        }
        return Ok(preferred);
    }
    #[cfg(not(target_os = "macos"))]
    Ok(shadow_repo_path_for(&canonical))
}

fn checked_shadow_directory(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => Err(format!(
            "Refusing shadow repository symlink {}",
            path.display()
        )),
        Ok(metadata) if !metadata.is_dir() => Err(format!(
            "Shadow repository path is not a directory: {}",
            path.display()
        )),
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}

#[cfg(test)]
mod shadow_safety_tests {
    use super::*;

    #[test]
    fn shadow_directory_validation_rejects_links_and_non_directories() {
        let temp = tempfile::tempdir().unwrap();
        let outside = temp.path().join("outside");
        let linked = temp.path().join("linked-shadow.git");
        fs::create_dir(&outside).unwrap();
        crate::path_safety::directory_link(&outside, &linked);
        assert!(checked_shadow_directory(&linked)
            .unwrap_err()
            .contains("symlink"));
        let file = temp.path().join("file");
        fs::write(&file, "not a directory").unwrap();
        assert!(checked_shadow_directory(&file)
            .unwrap_err()
            .contains("not a directory"));
        let real = temp.path().join("real-shadow.git");
        fs::create_dir(&real).unwrap();
        assert!(checked_shadow_directory(&real).unwrap());
    }
}

const MISSING_SHADOW_ERROR: &str =
    "临时 Git 快照不存在或已回收：快照在首次派发节点时建立，发布成功后删除。请开启新对话后重试。";

const STALE_SHADOW_ERROR: &str = "临时 Git 快照不存在：Compile 运行的快照在首次派发节点时建立，并在发布成功后回收。请开启新对话后重试。";

/// Return the existing host-only source database (Git or plain-directory binding).
/// Never creates, initializes, follows a symlink, or invokes Git.
pub fn shadow_repo_if_exists(target: &Path) -> Result<Option<PathBuf>, String> {
    let shadow = shadow_repo_dir(target)?;
    match checked_shadow_directory(&shadow)? {
        true => Ok(Some(shadow)),
        false => Ok(None),
    }
}

fn missing_shadow_error(target: &Path) -> String {
    format!("{STALE_SHADOW_ERROR}（工作区：{}）", target.display())
}

fn copy_shadow_git_settings(source: &Path, shadow: &Path) -> Result<(), String> {
    let shadow_text = shadow.to_str().ok_or("Invalid shadow path")?;
    for key in [
        "core.autocrlf",
        "core.eol",
        "core.filemode",
        "core.symlinks",
        "core.ignorecase",
        "core.safecrlf",
    ] {
        if let Ok(value) = git(source, &["config", "--local", "--get", key]) {
            git(source, &["--git-dir", shadow_text, "config", key, &value])?;
        }
    }
    // Local filter drivers are needed when .gitattributes refers to a filter
    // that is not defined in the global/system config. Only filter.* keys are
    // copied; remotes, credentials and other local settings stay out.
    if let Ok(entries) = git(
        source,
        &["config", "--local", "--null", "--get-regexp", "^filter\\."],
    ) {
        for entry in entries.split('\0').filter(|entry| !entry.is_empty()) {
            let Some((key, value)) = entry.split_once('\n') else {
                continue;
            };
            if !key.starts_with("filter.") {
                continue;
            }
            git(
                source,
                &["--git-dir", shadow_text, "config", "--add", key, value],
            )?;
        }
    }
    // .git/info/attributes is local (not a project file) and can alter text
    // conversion or filters. Mirror it into the private repository.
    if let Ok(info) = git(
        source,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "info/attributes",
        ],
    ) {
        let info = PathBuf::from(info);
        if info.is_file() {
            let destination = shadow.join("info");
            fs::create_dir_all(&destination).map_err(|error| error.to_string())?;
            fs::copy(&info, destination.join("attributes")).map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

fn ensure_shadow_metadata(target: &Path) -> Result<PathBuf, String> {
    let canonical_target = canonical_workspace_path(target)?;
    validate_compile_workspace(&canonical_target)?;
    let shadow_dir = shadow_repo_dir(&canonical_target)?;
    let shadow_parent = data_root().join("shadow_repos");
    if !checked_shadow_directory(&shadow_parent)? {
        fs::create_dir_all(&shadow_parent).map_err(|e| e.to_string())?;
        checked_shadow_directory(&shadow_parent)?;
    }
    if !checked_shadow_directory(&shadow_dir)? || !shadow_dir.join("HEAD").is_file() {
        fs::create_dir_all(&shadow_dir).map_err(|e| e.to_string())?;
        checked_shadow_directory(&shadow_dir)?;
        let git_dir_str = shadow_dir.to_str().ok_or("Invalid shadow path")?;
        let work_tree_str = canonical_target.to_str().ok_or("Invalid target path")?;
        let format = if is_standard_git(&canonical_target) {
            git(
                &canonical_target,
                &["rev-parse", "--show-object-format=storage"],
            )?
        } else {
            "sha1".into()
        };
        git(
            &canonical_target,
            &[
                "--git-dir",
                git_dir_str,
                "--work-tree",
                work_tree_str,
                "init",
                &format!("--object-format={format}"),
            ],
        )?;
        if is_standard_git(&canonical_target) {
            copy_shadow_git_settings(&canonical_target, &shadow_dir)?;
        }
        #[cfg(target_os = "macos")]
        git(
            &canonical_target,
            &[
                "--git-dir",
                git_dir_str,
                "config",
                "core.precomposeunicode",
                "false",
            ],
        )?;
    }
    if !checked_shadow_directory(&shadow_dir)? {
        return Err(format!(
            "Shadow repository is missing: {}",
            shadow_dir.display()
        ));
    }
    Ok(shadow_dir)
}

/// Initialize the host-only source database without collecting live files.
/// The source is read-only; even the first node import must never write a ref
/// or an internal commit into the user's .git.
/// Callers must hold `shadow_use_lock` (before `host_ref_lock`) per the strict
/// lock hierarchy.
fn ensure_graph_metadata(target: &Path) -> Result<PathBuf, String> {
    let shadow = ensure_shadow_metadata(target)?;
    if is_standard_git(target) {
        if let Ok(head) = git(target, &["rev-parse", "HEAD"]) {
            if repository_git(target, &["cat-file", "-e", &format!("{head}^{{commit}}")]).is_err() {
                let url = git_file_url(target)?;
                repository_git(
                    target,
                    &[
                        "fetch",
                        "-q",
                        "--no-tags",
                        "--no-write-fetch-head",
                        "--no-auto-gc",
                        &url,
                        &head,
                    ],
                )?;
            }
        }
    }
    Ok(shadow)
}

fn bridge_plain_snapshot(target: &Path) -> Result<String, String> {
    let head = repository_git(target, &["rev-parse", "HEAD"])?;
    if let (Ok(published), Ok(composed)) = (
        repository_git(
            target,
            &["rev-parse", "--verify", "refs/pi-n/published/source"],
        ),
        repository_git(
            target,
            &["rev-parse", "--verify", "refs/pi-n/published/composed"],
        ),
    ) {
        if repository_git(target, &["merge-base", "--is-ancestor", &published, &head]).is_ok()
            && repository_git(target, &["merge-base", "--is-ancestor", &composed, &head]).is_err()
        {
            let tree = repository_git(target, &["rev-parse", &format!("{head}^{{tree}}")])?;
            let bridge = repository_git(
                target,
                &[
                    "commit-tree",
                    &tree,
                    "-p",
                    &head,
                    "-p",
                    &composed,
                    "-m",
                    SNAPSHOT_COMMIT_MESSAGE,
                ],
            )?;
            repository_git(target, &["update-ref", "HEAD", &bridge])?;
            return Ok(bridge);
        }
    }
    Ok(head)
}

fn rollback_shadow_head(canonical: &Path, prior_head: Option<&str>) {
    if let Some(prev) = prior_head {
        let _ = repository_git(canonical, &["update-ref", "HEAD", prev]);
    } else if let Ok(sym) = repository_git(canonical, &["symbolic-ref", "HEAD"]) {
        let _ = repository_git(canonical, &["update-ref", "-d", &sym]);
    }
}

/// Materialize the external shadow repository for a plain directory: create
/// the metadata when needed, then force-collect the current source files into
/// one commit so a usable `HEAD` exists. This is the only lazy creation point.
pub fn materialize_shadow_repo(target: &Path, exclusions: &[String]) -> Result<String, String> {
    capture_shadow_repo(target, exclusions).map_err(SourceError::into_message)
}

fn capture_shadow_repo(target: &Path, exclusions: &[String]) -> Result<String, SourceError> {
    let canonical = canonical_workspace_path(target)?;
    let shadow_path = shadow_repo_dir(&canonical)?;
    let shadow_lock = shadow_use_lock(&shadow_path)?;
    let _shadow_guard = shadow_lock.read().map_err(|e| e.to_string())?;
    let index_lock = host_index_lock(&canonical)?;
    let _index_guard = index_lock.lock().map_err(|e| e.to_string())?;
    let shadow = {
        let lock = host_ref_lock(&canonical)?;
        let _guard = lock.lock().map_err(|e| e.to_string())?;
        let shadow = ensure_shadow_metadata(&canonical)?;
        let git_dir = shadow.to_str().ok_or("Invalid shadow path")?;
        let head_exists = git(
            &canonical,
            &["--git-dir", git_dir, "rev-parse", "-q", "--verify", "HEAD"],
        )
        .is_ok();
        if !head_exists {
            // A crashed first collection can leave a stale lock behind. Only a
            // missing `HEAD` justifies removing it; a valid repository keeps its lock.
            let lock = shadow.join("index.lock");
            if lock.exists() {
                fs::remove_file(&lock).map_err(|error| error.to_string())?;
            }
        }
        shadow
    };
    let git_dir = shadow.to_str().ok_or("Invalid shadow path")?;
    let work_tree = canonical.to_str().ok_or("Invalid target path")?;
    let inspected = crate::workspace_view::inspect_source_scoped_with_stats(&canonical, exclusions)?;
    let identity = crate::workspace_view::view_identity(&inspected.view)?;
    crate::workspace_view::stage_project_with_view(&canonical, &shadow, &inspected.view)?;
    let lock = host_ref_lock(&canonical)?;
    let _guard = lock.lock().map_err(|e| e.to_string())?;
    let prior_head = git(
        &canonical,
        &["--git-dir", git_dir, "rev-parse", "-q", "--verify", "HEAD"],
    )
    .ok();
    let head_exists = prior_head.is_some();
    let mut commit = vec![
        "--git-dir",
        git_dir,
        "--work-tree",
        work_tree,
        "commit",
        "-q",
    ];
    let mut head_moved = false;
    if !head_exists {
        // First collection of an empty or populated directory needs a HEAD.
        commit.push("--allow-empty");
    } else {
        let staged = git(
            &canonical,
            &[
                "--git-dir",
                git_dir,
                "--work-tree",
                work_tree,
                "diff",
                "--cached",
                "--name-only",
            ],
        )?;
        if staged.trim().is_empty() {
            // Git omits empty directories and most filesystem metadata. Reuse
            // HEAD only when its recorded project view is still equivalent.
            let head = bridge_plain_snapshot(&canonical)?;
            head_moved = prior_head.as_deref() != Some(head.as_str());
            let changed = match crate::workspace_view::source_record_changed(
                &canonical,
                &head,
                &inspected.view,
            ) {
                Ok(changed) => changed,
                Err(error) => {
                    if head_moved {
                        rollback_shadow_head(&canonical, prior_head.as_deref());
                    }
                    return Err(error.into());
                }
            };
            if !changed {
                if !crate::workspace_view::has_record(&canonical, &head) {
                    if let Err(error) = crate::workspace_view::capture_source_with_inspection(
                        &canonical, &head, &identity, exclusions, inspected,
                    ) {
                        if head_moved {
                            rollback_shadow_head(&canonical, prior_head.as_deref());
                        }
                        return Err(error);
                    }
                }
                return Ok(head);
            }
            commit.push("--allow-empty");
        }
    }
    commit.extend(["-m", "Pi^n source snapshot"]);
    if let Err(error) = git(&canonical, &commit) {
        if head_moved {
            rollback_shadow_head(&canonical, prior_head.as_deref());
        }
        return Err(error.into());
    }
    let head = match bridge_plain_snapshot(&canonical) {
        Ok(head) => head,
        Err(error) => {
            rollback_shadow_head(&canonical, prior_head.as_deref());
            return Err(error.into());
        }
    };
    if !crate::workspace_view::has_record(&canonical, &head) {
        if let Err(error) = crate::workspace_view::capture_source_with_inspection(
            &canonical, &head, &identity, exclusions, inspected,
        ) {
            rollback_shadow_head(&canonical, prior_head.as_deref());
            return Err(error);
        }
    }
    Ok(head)
}

pub fn remove_shadow_repo(target: &Path) -> Result<(), String> {
    remove_shadow_repo_if(target, |_| Ok(true))
}

pub(crate) fn remove_shadow_repo_if(
    target: &Path,
    reclaimable: impl FnOnce(&Path) -> Result<bool, String>,
) -> Result<(), String> {
    let canonical = canonical_workspace_path(target)?;
    let shadow = shadow_repo_dir(&canonical)?;
    // Acquire locks in the strict hierarchy: shadow_use_lock (write) ->
    // host_index_lock -> host_ref_lock so removal can never race a reader or
    // concurrent snapshot materialization.
    let shadow_lock = shadow_use_lock(&shadow)?;
    let _shadow_guard = shadow_lock.write().map_err(|e| e.to_string())?;
    let index_lock = host_index_lock(&canonical)?;
    let _index_guard = index_lock.lock().map_err(|e| e.to_string())?;
    let ref_lock = host_ref_lock(&canonical)?;
    let _ref_guard = ref_lock.lock().map_err(|e| e.to_string())?;
    if !checked_shadow_directory(&data_root().join("shadow_repos"))?
        || !checked_shadow_directory(&shadow)?
        || !reclaimable(&shadow)?
    {
        return Ok(());
    }
    crate::workspace_cleanup::remove_tree(&shadow).map_err(|error| error.to_string())
}

pub fn pick_folder() -> Result<Option<PathBuf>, String> {
    #[cfg(target_os = "macos")]
    {
        let script = r#"
            try
                tell application (path to frontmost application as text)
                    set chosenFolder to choose folder with prompt "请选择本地项目文件夹"
                    return POSIX path of chosenFolder
                end tell
            on error number -128
                return ""
            end try
        "#;
        let mut output = Command::new("osascript").arg("-e").arg(script).output();

        if !matches!(&output, Ok(out) if out.status.success()) {
            // Without Automation permission for the frontmost app, the dialog
            // belongs to this background osascript process; activate it so the
            // picker is not hidden behind the browser.
            let fallback_script = r#"
                try
                    activate
                    set chosenFolder to choose folder with prompt "请选择本地项目文件夹"
                    return POSIX path of chosenFolder
                on error number -128
                    return ""
                end try
            "#;
            output = Command::new("osascript")
                .arg("-e")
                .arg(fallback_script)
                .output();
        }

        match output {
            Ok(out) if out.status.success() => {
                let path_str = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !path_str.is_empty() {
                    Ok(Some(PathBuf::from(path_str)))
                } else {
                    Ok(None)
                }
            }
            Ok(out) => Err(format!(
                "macOS folder picker failed with exit status: {}",
                out.status
            )),
            Err(err) => Err(format!("macOS folder picker is unavailable: {err}")),
        }
    }
    #[cfg(target_os = "windows")]
    {
        // The script is constant: the selected path is returned through stdout,
        // never interpolated into PowerShell source. The backend is a background
        // process, so an unowned dialog can open behind the browser that started
        // the request. Give it an invisible topmost owner so the picker is
        // always visible above the page the user clicked from.
        let script = r#"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[System.Windows.Forms.Application]::EnableVisualStyles()
$owner = New-Object System.Windows.Forms.Form
$owner.Text = 'Pi^n folder picker'
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.Opacity = 0
$owner.Show()
try {
  $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
  $dialog.Description = 'Select a project folder'
  $dialog.ShowNewFolderButton = $false
  if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::Out.WriteLine($dialog.SelectedPath)
  }
} finally {
  $owner.Close()
  $owner.Dispose()
}
"#;
        let output = Command::new("powershell.exe")
            .args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-STA",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                script,
            ])
            .output()
            .map_err(|error| format!("Windows folder picker is unavailable: {error}"))?;
        if !output.status.success() {
            return Err(
                "Windows folder picker failed; use the absolute path prompt instead".into(),
            );
        }
        let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
        Ok((!path.is_empty()).then(|| PathBuf::from(path)))
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Ok(None)
    }
}

pub fn pick_repository() -> Result<PickResult, String> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        let folder = match pick_folder() {
            Ok(Some(folder)) => folder,
            Ok(None) => {
                return Ok(PickResult {
                    supported: true,
                    repository: None,
                    cancelled: true,
                });
            }
            Err(err) => {
                eprintln!("Native folder picker unavailable: {err}");
                return Ok(PickResult {
                    supported: false,
                    repository: None,
                    cancelled: false,
                });
            }
        };

        let info = inspect_directory(Some(&folder))?;
        if let Some(info) = info {
            Ok(PickResult {
                supported: true,
                repository: Some(info),
                cancelled: false,
            })
        } else {
            Err(format!(
                "所选目录「{}」无法初始化为有效工作区。",
                folder.display()
            ))
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Ok(PickResult {
            supported: false,
            repository: None,
            cancelled: false,
        })
    }
}

/// Navigation needs a directory identity, not a Git repository or its state.
/// Preserve the selected directory even when its .git metadata is unavailable.
pub fn inspect_directory(target: Option<&Path>) -> Result<Option<WorkspaceDirectory>, String> {
    let candidate = match target {
        Some(path) => path.to_path_buf(),
        None => std::env::current_dir().map_err(|error| error.to_string())?,
    };
    if !candidate.is_dir() {
        return Ok(None);
    }
    let canonical = canonical_workspace_path(&candidate)?;
    #[cfg(target_os = "macos")]
    let canonical = crate::path_identity::actual_path(&canonical).unwrap_or(canonical);
    validate_binding(&canonical)?;
    let path = normalize_workspace_display_path(&canonical);
    let name = canonical
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| path.clone());
    Ok(Some(WorkspaceDirectory {
        path,
        name,
        direct_only: direct_only(&canonical),
    }))
}

fn detect_git_metadata_fast(candidate: &Path) -> Option<(PathBuf, String, String)> {
    // Use `open` (not `discover`) so a corrupt `.git` entry inside `candidate`
    // never climbs into an unrelated parent repository.
    let repo = git2::Repository::open(candidate).ok()?;
    let workdir = repo.workdir()?;
    let top_level = workdir
        .canonicalize()
        .unwrap_or_else(|_| workdir.components().collect());
    let (branch, head) = match repo.head() {
        Ok(reference) => {
            let branch = if repo.head_detached().unwrap_or(false) {
                "HEAD".to_string()
            } else {
                reference.shorthand().unwrap_or("HEAD").to_string()
            };
            let head = reference
                .peel_to_commit()
                .ok()
                .and_then(|commit| commit.as_object().short_id().ok())
                .and_then(|buf| buf.as_str().ok().map(str::to_owned))
                .unwrap_or_default();
            (branch, head)
        }
        Err(_) => ("HEAD".to_string(), String::new()),
    };
    Some((top_level, branch, head))
}

/// Git-aware metadata for execution and internal discovery. Sidebar navigation
/// uses `inspect_directory` instead.
pub fn detect(target: Option<&Path>) -> Result<Option<RepositoryInfo>, String> {
    let candidate = match target {
        Some(path) => {
            if !path.exists() {
                return Ok(None);
            }
            path.to_path_buf()
        }
        None => match std::env::current_dir() {
            Ok(dir) => dir,
            Err(_) => return Ok(None),
        },
    };

    if is_standard_git(&candidate) {
        let (top_level, branch, head) = match detect_git_metadata_fast(&candidate) {
            Some(metadata) => metadata,
            None => {
                let top_level = match git(&candidate, &["rev-parse", "--show-toplevel"]) {
                    Ok(top) => PathBuf::from(top),
                    Err(_) => return Ok(None),
                };
                let branch = git(&top_level, &["rev-parse", "--abbrev-ref", "HEAD"])
                    .unwrap_or_else(|_| "HEAD".into());
                let head = git(&top_level, &["rev-parse", "--short", "HEAD"]).unwrap_or_default();
                (top_level, branch, head)
            }
        };
        #[cfg(target_os = "macos")]
        let top_level = crate::path_identity::actual_path(&top_level).unwrap_or(top_level);
        let path_str = normalize_workspace_display_path(&top_level);
        let name = top_level
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| path_str.clone());
        // 避免在添加/检测工作区时全量递归扫描大仓库的 untracked 状态导致 CPU 与 I/O 过载；
        // 前端仅消费分支与提交元信息，初始 clean 状态默认为 true。
        let clean = true;

        Ok(Some(RepositoryInfo {
            path: path_str,
            name,
            branch,
            head,
            clean,
            is_shadow: false,
        }))
    } else if candidate.is_dir() {
        // A pure filesystem report: never create, read or delete shadow Git
        // metadata here. The snapshot is materialized lazily on first dispatch.
        let canonical = canonical_workspace_path(&candidate)?;
        #[cfg(target_os = "macos")]
        let canonical = crate::path_identity::actual_path(&canonical).unwrap_or(canonical);
        let path_str = normalize_workspace_display_path(&canonical);
        let name = canonical
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| path_str.clone());

        Ok(Some(RepositoryInfo {
            path: path_str,
            name,
            branch: "shadow".into(),
            head: String::new(),
            clean: true,
            is_shadow: true,
        }))
    } else {
        Ok(None)
    }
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

pub fn prepare(
    repository: &Path,
    path: &Path,
    base: &str,
    parents: &[String],
) -> Result<String, String> {
    prepare_with_merger(repository, path, base, parents, || {
        Err("Workspace composition blocked; resolve and commit the merge manually".into())
    })
}

/// Materialize a private composition workspace (git base checkout and pinned
/// refs) without preparing its visible project view yet. Publication composes
/// several heads first and prepares/seals the composed view once, so preparing
/// the same tree twice would duplicate the whole evidence pass. The Merger's
/// conflict entry point prepares the view itself before any agent sees it.
pub(crate) fn prepare_composition(
    repository: &Path,
    path: &Path,
    base: &str,
    parents: &[String],
) -> Result<String, String> {
    prepare_with_merger_expected_for_run_scoped(
        repository,
        path,
        base,
        parents,
        base,
        None,
        &[],
        false,
        || Err("Workspace composition blocked; resolve and commit the merge manually".into()),
    )
}

pub fn prepare_with_merger(
    repository: &Path,
    path: &Path,
    base: &str,
    parents: &[String],
    resolve: impl FnMut() -> Result<(), String>,
) -> Result<String, String> {
    prepare_with_merger_expected(repository, path, base, parents, base, resolve)
}

/// Materializing a private workspace is dominated by writing the project files.
/// Git's own parallel checkout writes them on several workers, which is roughly
/// 40% faster on a few thousand files. Unknown configuration keys are ignored by
/// older Git versions, so this stays a pure speed-up.
fn checkout_parallelism() -> (String, &'static str) {
    let workers = std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(1)
        .min(8);
    (
        format!("checkout.workers={workers}"),
        "checkout.thresholdForParallelism=0",
    )
}

/// Allow a previously published graph to rerun from its original base, but
/// only if the user directory still matches the exact published snapshot.
pub fn prepare_with_merger_expected(
    repository: &Path,
    path: &Path,
    base: &str,
    parents: &[String],
    expected_source_head: &str,
    resolve: impl FnMut() -> Result<(), String>,
) -> Result<String, String> {
    prepare_with_merger_expected_for_run(
        repository,
        path,
        base,
        parents,
        expected_source_head,
        None,
        resolve,
    )
}

pub(crate) fn prepare_with_merger_expected_for_run(
    repository: &Path,
    path: &Path,
    base: &str,
    parents: &[String],
    expected_source_head: &str,
    run_id: Option<&str>,
    resolve: impl FnMut() -> Result<(), String>,
) -> Result<String, String> {
    prepare_with_merger_expected_for_run_scoped(
        repository,
        path,
        base,
        parents,
        expected_source_head,
        run_id,
        &[],
        true,
        resolve,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn prepare_with_merger_expected_for_run_scoped(
    repository: &Path,
    path: &Path,
    base: &str,
    parents: &[String],
    expected_source_head: &str,
    run_id: Option<&str>,
    exclusions: &[String],
    prepare_view: bool,
    resolve: impl FnMut() -> Result<(), String>,
) -> Result<String, String> {
    prepare_with_checkout_gate(
        repository, path, base, parents, expected_source_head, run_id, exclusions,
        prepare_view, checkout_space::check, resolve,
    )
    .map_err(PreparationError::into_message)
}

/// Select the final space gate explicitly. Only dispatched private jobs have
/// a live reservation. Both paths verify staged clones before Git writes.
#[allow(clippy::too_many_arguments)]
pub(crate) fn prepare_with_checkout_gate(
    repository: &Path,
    path: &Path,
    base: &str,
    parents: &[String],
    expected_source_head: &str,
    run_id: Option<&str>,
    exclusions: &[String],
    prepare_view: bool,
    check_space: impl Fn(&Path, &str, bool) -> Result<(), String>,
    mut resolve: impl FnMut() -> Result<(), String>,
) -> Result<String, PreparationError> {
    let run_id = run_id.or_else(|| {
        path.parent()?
            .file_name()?
            .to_str()
            .filter(|id| uuid::Uuid::parse_str(id).is_ok())
    });
    if let Some(id) = run_id {
        uuid::Uuid::parse_str(id).map_err(|_| "Invalid Run ID for parent snapshot")?;
    }
    if run_id.is_none()
        && parents.iter().any(|parent| {
            !matches!(parent.len(), 40 | 64) || !parent.bytes().all(|b| b.is_ascii_hexdigit())
        })
    {
        return Err("Named parent snapshots require a Run identity".into());
    }
    let canonical_repo = canonical_workspace_path(repository)?;
    // Public prepare callers may supply a user HEAD rather than a previously
    // captured internal input. Bind the live source exactly as it is now,
    // including uncommitted, untracked and ignored entries: the source folder
    // is the truth and its Git status is not our concern. Never re-read the
    // live source when a recorded view already exists (retry/fork/recovery);
    // a frozen base is opt-in through `snapshot_repository`, which production
    // takes once during planning.
    let captured_base = if !crate::workspace_view::has_record(&canonical_repo, base)
        && project_git(&canonical_repo, &["rev-parse", "HEAD"])
            .ok()
            .as_deref()
            == Some(base)
    {
        Some(snapshot_repository(&canonical_repo)?)
    } else {
        None
    };
    let base = captured_base.as_deref().unwrap_or(base);
    // A new destination is allowed to be absent; existing paths (including
    // dangling symlinks) must resolve successfully before comparing identity.
    let destination_exists = path.try_exists().map_err(|error| error.to_string())?;
    let canonical_path = if destination_exists || path.is_symlink() {
        Some(canonical_workspace_path(path)?)
    } else {
        None
    };
    if canonical_path
        .as_ref()
        .is_some_and(|path| crate::path_identity::same_path(path, &canonical_repo))
    {
        if is_standard_git(repository) {
            return git(repository, &["rev-parse", "HEAD"]).map_err(Into::into);
        } else {
            let shadow = shadow_repo_if_exists(&canonical_repo)?
                .ok_or_else(|| missing_shadow_error(&canonical_repo))?;
            let git_dir_str = shadow.to_str().ok_or("Invalid shadow path")?;
            return git(
                &canonical_repo,
                &["--git-dir", git_dir_str, "rev-parse", "HEAD"],
            )
            .map_err(Into::into);
        }
    }

    // Node composition only depends on the recorded source snapshot. Live
    // edits in the user directory must not block preparation or handoff;
    // final publication revalidates the working tree before writing back.
    if !is_standard_git(&canonical_repo) {
        check_shadow_base(&canonical_repo, expected_source_head)?;
    }

    // A deleted workspace leaves its hidden Git metadata beside the Run root.
    // Never revive that stale index/HEAD for a newly materialized slot.
    if !destination_exists && !path.is_symlink() {
        remove_private_git(path)?;
    } else if private_slot_layout(path) && !has_private_git(path) {
        // An interrupted allocation or `git init` can leave incomplete hidden
        // Git metadata (for example only `workspace-layout-v4` or an unborn
        // repository) beside an existing slot directory. Preserve the v4 layout
        // guard, then clear the incomplete metadata before re-initializing.
        if let Some(metadata) = private_git_dir(path) {
            if metadata.join("HEAD").exists() && !metadata.join("workspace-layout-v4").is_file() {
                return Err(
                    "Unsupported slot metadata; create a new Run (existing workspace retained)"
                        .into(),
                );
            }
            remove_private_git(path)?;
        }
    }
    fs::create_dir_all(path).map_err(|error| error.to_string())?;
    canonical_workspace_path(path)?;

    // Determine the source Git location (either standard repository or shadow repo).
    // Acquire `shadow_use_lock` before `host_ref_lock` to preserve the strict lock order.
    let shadow_lock = shadow_use_lock(&shadow_repo_dir(&canonical_repo)?)?;
    let _shadow_guard = shadow_lock.read().map_err(|error| error.to_string())?;
    let lock = host_ref_lock(&canonical_repo)?;
    let guard = lock.lock().map_err(|error| error.to_string())?;
    let source_git_path = if is_standard_git(&canonical_repo) {
        ensure_graph_metadata(&canonical_repo)?
    } else {
        shadow_repo_if_exists(&canonical_repo)?
            .ok_or_else(|| missing_shadow_error(&canonical_repo))?
    };
    let pin = format!("refs/pi-n/heads/{base}");
    repository_git(&canonical_repo, &["update-ref", &pin, base])?;
    drop(guard);
    drop(_shadow_guard);
    // Resolve refs in the host repository first, then borrow its object store.
    // An alternate is read-only: node commits and refs remain local until
    // snapshot_node explicitly imports them back into the host repository.
    let source_args = if crate::path_identity::same_path(&source_git_path, &canonical_repo) {
        Vec::new()
    } else {
        vec![
            "--git-dir",
            source_git_path.to_str().ok_or("Invalid shadow path")?,
        ]
    };
    // Graph metadata is never an agent .git, including during composition.
    allocate_private_git(path)?;
    if private_slot_layout(path) {
        if let Some(metadata) = private_git_dir(path) {
            let _lease = SlotGitGuard::acquire(path)?;
            for lock_name in ["index.lock", "HEAD.lock", "config.lock"] {
                let lock_file = metadata.join(lock_name);
                if lock_file.exists() {
                    let _ = fs::remove_file(lock_file);
                }
            }
        }
    }
    let source_git = |args: &[&str]| -> Result<String, String> {
        let mut command = source_args.clone();
        command.extend_from_slice(args);
        git(&canonical_repo, &command)
    };
    let objects = source_git(&[
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "objects",
    ])?;
    let objects = PathBuf::from(objects)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let base_head = source_git(&["rev-parse", &format!("refs/pi-n/heads/{base}")])?;
    // Alternates must use the same object ID format as their source.
    let object_format = source_git(&["rev-parse", "--show-object-format=storage"])
        .unwrap_or_else(|_| "sha1".into());
    match object_format.as_str() {
        "sha1" => {
            git(path, &["init", "-q"])?;
        }
        "sha256" => {
            git(path, &["init", "-q", "--object-format=sha256"])?;
        }
        _ => return Err(format!("Unsupported Git object format: {object_format}").into()),
    }
    // Internal trees contain physical project bytes, not clean-filter output.
    // This applies only to graph Git; the visible project keeps its own rules.
    let graph_metadata = private_git_dir(path).unwrap_or_else(|| path.join(".git"));
    raw_checkout_attributes(&graph_metadata)?;
    // Native agent Bash/Git must also handle the deeper AppData checkouts.
    #[cfg(windows)]
    git(path, &["config", "core.longpaths", "true"])?;
    #[cfg(target_os = "macos")]
    git(path, &["config", "core.precomposeunicode", "false"])?;
    // A source with its own alternates or promisor packs may need additional
    // object databases (or lazy network fetches). Exposing those paths to an
    // agent would bypass the sandbox's narrowly scoped object-store grant.
    // Fall back to an independent fetch for these uncommon repositories.
    let chained_objects = objects.join("info/alternates").is_file()
        || fs::read_dir(objects.join("pack"))
            .map(|entries| {
                entries.filter_map(Result::ok).any(|entry| {
                    entry
                        .path()
                        .extension()
                        .is_some_and(|ext| ext == "promisor")
                })
            })
            .unwrap_or(false);
    let source_url = if chained_objects {
        Some(git_file_url(&source_git_path)?)
    } else {
        None
    };
    if let Some(url) = source_url.as_deref() {
        git(
            path,
            &[
                "fetch",
                "-q",
                "--no-tags",
                "--no-write-fetch-head",
                url,
                &format!("+refs/pi-n/heads/{base}:refs/pi-n/base"),
            ],
        )?;
    } else {
        #[cfg(windows)]
        let objects_for_git = {
            let value = objects.to_str().ok_or("Invalid Git object path")?;
            if let Some(unc) = value.strip_prefix(r"\\?\UNC\") {
                format!(r"\\{unc}")
            } else {
                value.strip_prefix(r"\\?\").unwrap_or(value).to_string()
            }
        };
        #[cfg(not(windows))]
        let objects_for_git = objects
            .to_str()
            .ok_or("Invalid Git object path")?
            .to_string();
        fs::write(
            private_git_dir(path)
                .unwrap_or_else(|| path.join(".git"))
                .join("objects/info/alternates"),
            format!("{objects_for_git}\n"),
        )
        .map_err(|e| e.to_string())?;
        // No fetch or pack copying: pin just the needed refs in this isolated repo.
        git(path, &["update-ref", "refs/pi-n/base", &base_head])?;
    }
    let checkout = |target: &str| -> Result<(), String> {
        // Keep the partial index used to validate cloned leaves private until
        // checkout has installed the full tree. Git helpers re-enter this lease.
        let _checkout_lease = SlotGitGuard::acquire(path)?;
        let private = private_slot_layout(path);
        let indexed = graph_metadata.join("index").is_file();
        let head = if target == "refs/pi-n/base" {
            &base_head
        } else {
            target
        };
        // A new, empty slot may fit via CoW even if a full checkout would
        // not. Materialize only bounded, independent seeds first. Check the
        // remaining Git delta, never a promised saving from a hint file.
        let cold = private
            && !indexed
            && (!destination_exists
                || fs::read_dir(path).is_ok_and(|mut entries| entries.next().is_none()));
        let staged = cold
            .then(|| crate::workspace_view::prime_checkout(&canonical_repo, path, head, true));
        let incremental = indexed || staged.as_ref().is_some_and(|stage| stage.indexed);
        if let Err(error) = check_space(path, target, incremental) {
            if let Some(stage) = staged {
                if stage.indexed {
                    let _ = fs::remove_file(graph_metadata.join("index"));
                }
                stage.discard(path);
            }
            return Err(error);
        }
        // Keep the last complete view valid if the space check rejects reuse.
        if private && prepare_view {
            crate::workspace_view::clear_ready(path)?;
        }
        if private && indexed && crate::workspace_view::is_bound(path) {
            crate::workspace_view::prime_checkout(&canonical_repo, path, head, false);
        }
        let (workers, threshold) = checkout_parallelism();
        git(
            path,
            &[
                "-c", &workers, "-c", threshold, "checkout", "-q", "-f", "-B", "pi-n-node", target,
            ],
        )?;
        Ok(())
    };
    let resolve_parent = |parent: &String| -> Result<String, String> {
        // Commit IDs use immutable pins; named parents require a Run scope.
        let is_head =
            matches!(parent.len(), 40 | 64) && parent.bytes().all(|b| b.is_ascii_hexdigit());
        // Node names are arbitrary labels; refs key on their deterministic id.
        let parent_id = if is_head {
            parent.clone()
        } else {
            crate::compiler::node_id(parent)
        };
        let parent_ref = if is_head {
            format!("refs/pi-n/heads/{parent_id}")
        } else if let Some(id) = run_id {
            format!("refs/pi-n/runs/{id}/nodes/{parent_id}")
        } else {
            return Err("Named parent snapshots require a Run identity".into());
        };
        if let Some(url) = source_url.as_deref() {
            let head_refspec = format!("+{parent_ref}:refs/pi-n/parents/{parent_id}");
            git(
                path,
                &[
                    "fetch",
                    "-q",
                    "--no-tags",
                    "--no-write-fetch-head",
                    url,
                    &head_refspec,
                ],
            )?;
        } else {
            let head = source_git(&["rev-parse", &parent_ref])?;
            git(
                path,
                &[
                    "update-ref",
                    &format!("refs/pi-n/parents/{parent_id}"),
                    &head,
                ],
            )?;
        }
        git(
            path,
            &["rev-parse", &format!("refs/pi-n/parents/{parent_id}")],
        )
    };
    let mut resolved_heads = Vec::new();
    let direct_parent = if parents.len() == 1 {
        match resolve_parent(&parents[0]) {
            Ok(parent_head) => {
                let direct = git(
                    path,
                    &["merge-base", "--is-ancestor", &base_head, &parent_head],
                )
                .is_ok()
                .then(|| parent_head.clone());
                resolved_heads.push(parent_head);
                checkout(direct.as_deref().unwrap_or("refs/pi-n/base"))?;
                direct
            }
            Err(error) => {
                let _ = checkout("refs/pi-n/base");
                return Err(error.into());
            }
        }
    } else {
        checkout("refs/pi-n/base")?;
        for parent in parents {
            resolved_heads.push(resolve_parent(parent)?);
        }
        None
    };
    if private_slot_layout(path) {
        crate::workspace_view::clear_merge_patch_evidence(path)?;
    }
    let mut resolved_merger_heads = Vec::new();
    for incoming in independent_heads(path, &resolved_heads)? {
        if git(path, &["merge-base", "--is-ancestor", &incoming, "HEAD"]).is_ok() {
            continue;
        }
        if let Err(error) = merge_graph_head(path, &incoming) {
            let pending = git(path, &["rev-parse", "--verify", "MERGE_HEAD"]).ok();
            if pending.as_deref() != Some(incoming.as_str())
                || git(path, &["diff", "--name-only", "--diff-filter=U"])?.is_empty()
            {
                return Err(PreparationError::Conflict(format!(
                    "Workspace composition blocked at {}: {error}",
                    path.display()
                )));
            }
            if let Err(merger_error) = resolve() {
                return Err(PreparationError::Conflict(format!("Workspace composition blocked at {}. The conflicted worktree is preserved; retry the node to re-attempt composition.\nMerger: {merger_error}", path.display())));
            }
            if git(path, &["rev-parse", "--verify", "MERGE_HEAD"]).is_ok()
                || !git(path, &["diff", "--name-only", "--diff-filter=U"])?.is_empty()
                || git(path, &["merge-base", "--is-ancestor", &incoming, "HEAD"]).is_err()
                // Managed environment scopes stay untracked by design; only
                // tracked changes mean the Merger left the merge unfinished.
                || !git(path, &["status", "--porcelain", "--untracked-files=no"])?.is_empty()
            {
                return Err(PreparationError::Conflict(format!("Workspace composition blocked at {}. Merger did not finish a clean merge preserving the incoming parent; the worktree is preserved and retrying the node re-attempts composition.", path.display())));
            }
            if let Ok(merged) = git(path, &["rev-parse", "HEAD"]) {
                if crate::workspace_view::has_record(&canonical_repo, &merged) {
                    resolved_merger_heads.push(merged);
                }
            }
        }
    }
    let head = git(path, &["rev-parse", "HEAD"])?;
    if private_slot_layout(path) && !prepare_view {
        return Ok(head);
    }
    if private_slot_layout(path) {
        let fresh_direct_parent = direct_parent.as_deref().filter(|parent_head| {
            !destination_exists
                && base == base_head
                && crate::workspace_view::has_record(&canonical_repo, parent_head)
        });
        let observed = if let Some(parent_head) = fresh_direct_parent {
            crate::workspace_view::prepare(
                &canonical_repo,
                path,
                parent_head,
                &[],
                exclusions,
                true,
            )
        } else {
            let mut views: Vec<String> = resolved_heads
                .into_iter()
                .filter(|parent| crate::workspace_view::has_record(&canonical_repo, parent))
                .collect();
            for merged in resolved_merger_heads {
                if !views.contains(&merged) {
                    views.push(merged);
                }
            }
            for candidate in [&base_head, &head] {
                if crate::workspace_view::has_record(&canonical_repo, candidate)
                    && !views.contains(candidate)
                {
                    views.push(candidate.clone());
                }
            }
            let mut views = independent_heads(path, &views)?;
            let view_base = if views.len() == 1 && views[0] == base_head {
                views.clear();
                base_head.clone()
            } else if views.len() > 1 {
                crate::workspace_view::composition_base(&canonical_repo, &base_head, &views)
                    .unwrap_or_else(|_| base_head.clone())
            } else {
                base_head.clone()
            };
            crate::workspace_view::prepare(
                &canonical_repo,
                path,
                &view_base,
                &views,
                exclusions,
                !destination_exists && parents.is_empty() && base == base_head,
            )
        }
        .map_err(|error| format!("Cannot prepare Graph project view: {error}"))?;
        return crate::workspace_view::seal_prepared_scoped(
            path,
            &canonical_repo,
            exclusions,
            observed,
        )
        .map_err(|error| format!("Cannot seal prepared Graph project view: {error}").into());
    }
    Ok(head)
}

/// Keep only commits not contained in another input, preserving input order.
/// Callers supply resolved commit IDs, not movable refs. Use actual Git history
/// rather than graph reachability: an agent may have rewritten its history.
pub(crate) fn independent_heads(
    repository: &Path,
    heads: &[String],
) -> Result<Vec<String>, String> {
    if heads.len() < 2 {
        return Ok(heads.to_vec());
    }
    let mut args = vec!["merge-base", "--independent"];
    args.extend(heads.iter().map(String::as_str));
    let output = repository_git(repository, &args)?;
    let mut remaining: std::collections::BTreeSet<_> = output.lines().collect();
    let result = heads
        .iter()
        .filter(|head| remaining.remove(head.as_str()))
        .cloned()
        .collect();
    if !remaining.is_empty() {
        return Err("Dependency inputs must be resolved full commit IDs".into());
    }
    Ok(result)
}

/// A graph node must retain its prepared commit so dependency paths carry
/// their upstream filesystem history.
pub fn verify_prepared_ancestor(path: &Path, prepared_head: &str) -> Result<(), String> {
    git(path, &["merge-base", "--is-ancestor", prepared_head, "HEAD"])
        .map(|_| ())
        .map_err(|_| "Node rewrote or discarded its prepared Git history; downstream dependencies cannot safely inherit its result".into())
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
