//! Serialize access to each slot and own its hidden Git metadata and temporary Merger views.
use super::*;

#[derive(Default)]
struct SlotGitLock {
    owner: Mutex<(Option<std::thread::ThreadId>, usize)>,
    changed: std::sync::Condvar,
    views: std::sync::atomic::AtomicUsize,
}
pub(super) struct SlotGitGuard(Arc<SlotGitLock>);
impl SlotGitGuard {
    pub(super) fn acquire(path: &Path) -> Result<Self, String> {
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

/// Host-only graph metadata for a physical slot. Its .git, when present,
/// belongs to the independent native project view, never this graph database.
pub(crate) fn private_slot_layout(path: &Path) -> bool {
    path.parent()
        .and_then(Path::parent)
        .is_some_and(crate::workspace_state::is_managed_worktrees_bucket)
}

/// The Run may reuse a physical directory, never a link to another
/// writer. Hidden slot metadata can survive replacement of the directory.
/// A fresh checkout may not have created any of these components yet.
pub(crate) fn check_private_slot(path: &Path) -> Result<(), String> {
    // Managed slots are <bucket>/<run>/<slot>; the cache parent may
    // itself have a platform-specific alias outside our control.
    let run = path.parent().filter(|_| private_slot_layout(path));
    let bucket = run.and_then(Path::parent);
    for component in [bucket, run, Some(path)].into_iter().flatten() {
        match fs::symlink_metadata(component) {
            Ok(meta) if crate::workspace_symlinks::is_link(&meta) => {
                return Err("Refusing redirected private workspace".into());
            }
            Ok(meta) if !meta.is_dir() => return Err("Private workspace is not a directory".into()),
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("Cannot inspect private workspace: {error}")),
        }
    }
    Ok(())
}

pub(super) fn graph_metadata_name(slot: &str) -> Result<String, String> {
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
    Ok(run.join(".pi-n-git").join(format!(
        "{}.git",
        crate::workspace_state::slot_digest(path)?
    )))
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

const LAYOUT_MARKER: &str = "workspace-layout-v1";
const LAYOUT_CONTENT: &[u8] = b"project-git-separated-v1\n";

fn current_layout(metadata: &Path) -> bool {
    let marker = metadata.join(LAYOUT_MARKER);
    fs::symlink_metadata(&marker).is_ok_and(|info| {
        info.is_file() && !crate::workspace_symlinks::is_link(&info)
            && info.len() == LAYOUT_CONTENT.len() as u64
    }) && fs::read(marker).is_ok_and(|bytes| bytes == LAYOUT_CONTENT)
}

pub(super) fn require_current_layout(metadata: &Path) -> Result<(), String> {
    if !current_layout(metadata) {
        return Err("Unsupported slot metadata; create a new Run (existing workspace retained)".into());
    }
    Ok(())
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
        return current_layout(&metadata) && git_dir_has_head_commit(path, &metadata);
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

pub(super) fn allocate_private_git(path: &Path) -> Result<(), String> {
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
    if target.try_exists().map_err(|e| e.to_string())? {
        return require_current_layout(&target);
    }
    fs::create_dir_all(&target).map_err(|e| e.to_string())?;
    fs::write(target.join(LAYOUT_MARKER), LAYOUT_CONTENT).map_err(|e| e.to_string())?;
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
            require_current_layout(&metadata)?;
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
        if !current_layout(&path) {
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
