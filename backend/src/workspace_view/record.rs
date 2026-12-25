//! Verify and publish immutable project-view evidence under a Git reference.

use super::{
    equality, inspect_scoped_with_stats, inspect_source_scoped_with_stats, is_bound, mark_ready_at,
    normalization,
    project_git::{copy_project_repositories, copy_recorded_repositories},
    Entry, SourceError, SourceInspection, View,
};
#[cfg(test)]
use super::{SourceStatSnapshot, VIEW_SCHEMA};
use crate::workspace;
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

pub(super) fn record_path(repository: &Path, head: &str) -> Result<PathBuf, String> {
    if !matches!(head.len(), 40 | 64) || !head.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Invalid workspace-view code reference".into());
    }
    Ok(workspace::shadow_repo_dir(repository)?
        .join("agent-views")
        .join(head))
}
/// Versioned checksum/equality projection including ACLs and all project path names.
pub(super) fn normalized_bytes(view: &View) -> Result<Vec<u8>, String> {
    normalization::bytes(view)
}

#[cfg(test)]
pub(super) fn legacy_normalized_bytes(view: &View) -> Result<Vec<u8>, String> {
    encode_normalized_value(serde_json::to_value(view).map_err(|e| e.to_string())?)
}

#[cfg(test)]
pub(super) fn encode_normalized_value(mut value: serde_json::Value) -> Result<Vec<u8>, String> {
    fn remove_git_volatile(value: &mut serde_json::Value) {
        if let serde_json::Value::Object(map) = value {
            let schema = map.get("schema").and_then(serde_json::Value::as_u64);
            if let Some(entries) = map.get_mut("git_entries").and_then(|v| v.as_object_mut()) {
                entries.remove("index");
                if schema >= Some(VIEW_SCHEMA as u64) {
                    entries.remove("config");
                    entries.remove("config.worktree");
                }
            }
            if let Some(repos) = map.get_mut("repositories").and_then(|v| v.as_object_mut()) {
                for repo in repos.values_mut() {
                    remove_git_volatile(repo);
                }
            }
        }
    }
    remove_git_volatile(&mut value);
    serde_json::to_vec(&value).map_err(|e| e.to_string())
}

/// Bind the checksum to this immutable borrow, not to a path or cached scan.
/// Validation and persistence can share it without normalizing a large view
/// twice; the borrow prevents the evidence from changing before it is saved.
pub(super) struct ViewRecord<'a> {
    view: &'a View,
    pub(super) identity: String,
}
impl<'a> ViewRecord<'a> {
    pub(super) fn new(view: &'a View) -> Result<Self, String> {
        Ok(Self {
            view,
            identity: node_view_identity(view)?,
        })
    }
    fn save(&self, path: &Path) -> Result<(), String> {
        let bytes = serde_json::to_vec(self.view).map_err(|e| e.to_string())?;
        fs::write(path.join("view.json"), bytes).map_err(|e| e.to_string())?;
        fs::write(path.join("checksum"), &self.identity).map_err(|e| e.to_string())
    }
}
pub(super) fn save(path: &Path, view: &View) -> Result<(), String> {
    ViewRecord::new(view)?.save(path)
}
/// Return all recorded symlink descriptors from the immutable `agent-views/<head>/view.json`
/// record when present, preserving `project_absolute` and Windows `Kind::Junction`
/// metadata that Git's raw `120000` blob cannot carry.
pub(crate) fn recorded_links(
    source: &Path,
    head: &str,
) -> BTreeMap<String, crate::workspace_symlinks::Link> {
    let Ok(record) = record_path(source, head) else {
        return BTreeMap::new();
    };
    let Ok(view) = load(&record) else {
        return BTreeMap::new();
    };
    view.entries
        .into_iter()
        .filter_map(|(name, entry)| match entry {
            Entry::Link { target, .. } => Some((name, target)),
            _ => None,
        })
        .collect()
}

pub(super) fn load(path: &Path) -> Result<View, String> {
    let bytes = fs::read(path.join("view.json")).map_err(|e| format!("Missing complete project-view evidence: {e}; start a new Run (existing workspace retained)"))?;
    let expected = fs::read_to_string(path.join("checksum")).map_err(|e| e.to_string())?;
    let mut view: View = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    view.validate_schema()?;
    if git2::Oid::hash_object(git2::ObjectType::Blob, &normalized_bytes(&view)?)
        .map_err(|e| e.to_string())?
        .to_string()
        != expected
    {
        return Err("Damaged project-view evidence; refusing a partial reconstruction".into());
    }
    for key in view.entries.keys() {
        if !Path::new(key)
            .components()
            .all(|part| matches!(part, std::path::Component::Normal(_)))
            || Path::new(key)
                .components()
                .any(|part| part.as_os_str() == ".git")
        {
            return Err("Unsafe project-view entry".into());
        }
    }
    view.strip_system_managed();
    Ok(view)
}

/// Older Runs stored the original checkout in the immutable source view,
/// not in the publication receipt. Never substitute the current checkout or
/// the shadow's own HEAD. The captured HEAD must match the recorded blob.
pub(crate) fn recorded_source_branch(source: &Path, head: &str) -> Result<Option<String>, String> {
    let record = record_path(source, head)?;
    let shadow = workspace::shadow_repo_dir(source)?;
    let checked = |name: &str| {
        crate::path_safety::real_child_path(&shadow, &record.join(name), true)?
            .ok_or_else(|| format!("Missing source snapshot {name}"))
    };
    checked("view.json")?;
    checked("checksum")?;
    let view = load(&record)?;
    if view.source != crate::path_identity::path_key(source) {
        return Err("Source snapshot belongs to a different project".into());
    }
    let Some(entries) = view.git_entries else { return Ok(None) };
    let Some(Entry::File { blob, .. }) = entries.get("HEAD") else {
        return Err("Missing Git HEAD in source snapshot".into());
    };
    let bytes = fs::read(checked("git/HEAD")?).map_err(|e| e.to_string())?;
    if git2::Oid::hash_object(git2::ObjectType::Blob, &bytes)
        .map_err(|e| e.to_string())?.to_string() != *blob
    {
        return Err("Damaged Git HEAD in source snapshot".into());
    }
    let value = std::str::from_utf8(&bytes).map_err(|e| e.to_string())?.trim_end_matches(['\r', '\n']);
    if let Some(reference) = value.strip_prefix("ref: ") {
        if reference.starts_with("refs/") && git2::Reference::is_valid_name(reference) {
            return Ok(Some(reference.into()));
        }
    } else if matches!(value.len(), 40 | 64) && value.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Ok(Some(value.into()));
    }
    Err("Invalid Git HEAD in source snapshot".into())
}

pub(crate) fn has_record(source: &Path, head: &str) -> bool {
    record_path(source, head).is_ok_and(|path| path.join("view.json").is_file())
}

/// A Git tree can stay unchanged while project metadata or empty directories
/// change. Never reuse an existing code reference for a different source view.
pub(crate) fn source_record_changed(
    source: &Path,
    head: &str,
    view: &View,
) -> Result<bool, String> {
    if !has_record(source, head) {
        return Ok(false);
    }
    Ok(load(&record_path(source, head)?)? != *view)
}

/// Identity of an already inspected source view. The raw serialized view is the
/// snapshot identity; recorded node views compare normalized bytes instead.
pub(crate) fn view_identity(view: &View) -> Result<String, String> {
    let bytes = serde_json::to_vec(view).map_err(|e| e.to_string())?;
    Ok(git2::Oid::hash_object(git2::ObjectType::Blob, &bytes)
        .map_err(|e| e.to_string())?
        .to_string())
}
pub(crate) fn capture_source(source: &Path, head: &str, identity: &str) -> Result<(), SourceError> {
    capture_source_view(source, head, identity, &[], None)
}
/// Capture evidence from a view the caller already inspected for this snapshot,
/// so recording a snapshot does not rescan the whole source tree.
#[cfg(test)]
pub(crate) fn capture_source_with_view(
    source: &Path,
    head: &str,
    identity: &str,
    exclusions: &[String],
    view: View,
) -> Result<(), SourceError> {
    capture_source_view(
        source,
        head,
        identity,
        exclusions,
        Some(SourceInspection {
            view,
            stats: SourceStatSnapshot::default(),
        }),
    )
}
/// Capture evidence from a previously inspected source view and its stat
/// signatures, avoiding full-project re-hashing during post-copy verification.
pub(crate) fn capture_source_with_inspection(
    source: &Path,
    head: &str,
    identity: &str,
    exclusions: &[String],
    inspected: SourceInspection,
) -> Result<(), SourceError> {
    capture_source_view(source, head, identity, exclusions, Some(inspected))
}
/// Capture a source view that omits managed environment/cache scopes, so a
/// scoped snapshot (files-only publication) still has reconstructable evidence
/// without inspecting excluded contents.
pub(crate) fn capture_source_scoped(
    source: &Path,
    head: &str,
    exclusions: &[String],
) -> Result<(), SourceError> {
    capture_source_view(source, head, "", exclusions, None)
}
struct PendingDirGuard(Option<PathBuf>);
impl PendingDirGuard {
    fn new(path: PathBuf) -> Self {
        Self(Some(path))
    }
    fn disarm(&mut self) {
        self.0 = None;
    }
}
impl Drop for PendingDirGuard {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = crate::workspace_cleanup::remove_tree(&path);
        }
    }
}

fn capture_source_view(
    source: &Path,
    head: &str,
    identity: &str,
    exclusions: &[String],
    inspected: Option<SourceInspection>,
) -> Result<(), SourceError> {
    let SourceInspection { view, stats } = match inspected {
        Some(inspected) => inspected,
        None => inspect_source_scoped_with_stats(source, exclusions)?,
    };
    // Source snapshot identity uses raw bytes, not the normalized checksum of
    // a saved view. Keep those contracts separate (including legacy records).
    let observed_identity = view_identity(&view)?;
    if !identity.is_empty() && observed_identity != identity {
        return Err(SourceError::Changed(
            "Source changed while capturing its workspace; retry preparation".into(),
        ));
    }
    let target = record_path(source, head)?;
    if target.exists() {
        if load(&target)? != view {
            return Err("Source view identity changed for an existing code snapshot".into());
        }
        return Ok(());
    }
    fs::create_dir_all(target.parent().ok_or("Missing view store")?).map_err(|e| e.to_string())?;
    let pending = target.with_extension(format!("pending-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&pending).map_err(|e| e.to_string())?;
    let mut pending_guard = PendingDirGuard::new(pending.clone());
    copy_project_repositories(source, &pending, &view)?;
    super::checkout::save_hints(source, &pending, &view, &stats.large_files);
    let (after, _) = inspect_scoped_with_stats(
        source,
        source,
        exclusions,
        Some((&view, &stats)),
        None,
    )?;
    if after != view {
        return Err(SourceError::Changed(match equality::first_diff_detail(&view, &after) {
            Some(detail) => format!(
                "Source changed while copying project Git ({detail}); original data retained, retry preparation"
            ),
            None => "Source changed while copying project Git; original data retained, retry preparation".into(),
        }));
    }
    save(&pending, &view)?;
    if let Err(error) = crate::path_identity::replace_file(&pending, &target) {
        // A concurrent writer may have published the same immutable record first.
        if target.exists() && load(&target).ok().as_ref() == Some(&view) {
            return Ok(());
        } else {
            return Err(format!(
                "Cannot publish project-view record {}: {error}",
                target.display()
            ).into());
        }
    }
    pending_guard.disarm();
    Ok(())
}

/// Recorded-view identity: host-managed metadata that does not change the
/// project is normalized away so equivalent workspaces compare equal.
pub(super) fn node_view_identity(view: &View) -> Result<String, String> {
    let bytes = normalized_bytes(view)?;
    Ok(git2::Oid::hash_object(git2::ObjectType::Blob, &bytes)
        .map_err(|e| e.to_string())?
        .to_string())
}
pub(crate) fn record_matches(source: &Path, head: &str, identity: &str) -> Result<bool, String> {
    let path = record_path(source, head)?;
    match fs::symlink_metadata(&path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.to_string()),
        Ok(metadata) if !metadata.is_dir() || crate::workspace_symlinks::is_link(&metadata) => {
            return Err("Invalid project-view record directory".into());
        }
        Ok(_) => {}
    }
    // A matching checksum file is only a claim: validate its view before
    // reusing the reference. Damaged/partial records must fail, not become
    // 'changed metadata' that a new snapshot silently replaces from live files.
    Ok(node_view_identity(&load(&path)?)? == identity)
}

/// Record an immutable project view that the caller already inspected, avoiding
/// a second scan of the whole workspace for the same state. `launchable` marks a
/// workspace that an agent may enter; a composition that only recorded a view
/// never launches there and has no graph checkout to compare against.
pub(super) fn capture_node_view(
    path: &Path,
    source: &Path,
    head: &str,
    record: ViewRecord<'_>,
    inherited: Option<&Path>,
    launchable: bool,
    large_files: &[String],
) -> Result<(), String> {
    let view = record.view;
    let target = record_path(source, head)?;
    if target.exists() {
        if load(&target)? != *view {
            return Err(
                "Project metadata changed without a new immutable code/view reference".into(),
            );
        }
        // A sibling can win publication of the same commit/view after this
        // slot moved HEAD. Shared evidence does not update this slot's gate.
        if launchable && is_bound(path) {
            mark_ready_at(path, head)?;
        }
        return Ok(());
    }
    fs::create_dir_all(target.parent().ok_or("Missing project view store")?)
        .map_err(|e| e.to_string())?;
    let pending = target.with_extension(format!("pending-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&pending).map_err(|e| e.to_string())?;
    let mut pending_guard = PendingDirGuard::new(pending.clone());
    if let Some(record) = inherited {
        copy_recorded_repositories(record, &pending, view)?;
    } else {
        copy_project_repositories(path, &pending, view).map_err(SourceError::into_message)?;
        super::checkout::save_hints(path, &pending, view, large_files);
    }
    record.save(&pending)?;
    if let Err(error) = crate::path_identity::replace_file(&pending, &target) {
        // A concurrent writer may have published the same immutable record first.
        if target.exists() && load(&target).ok().as_ref() == Some(view) {
            drop(pending_guard);
        } else {
            return Err(format!(
                "Cannot publish project-view record {}: {error}",
                target.display()
            ));
        }
    } else {
        pending_guard.disarm();
    }
    if launchable && is_bound(path) {
        mark_ready_at(path, head)?;
    }
    Ok(())
}
