//! A project Git view is not the graph repository. Immutable view records bind
//! project metadata and the user's Git state to the same internal code commit.
//! Project bytes remain Git blobs; no live-source copy is used on a retry/fork.
#[cfg(target_os = "macos")]
use crate::path_safety::real_child_path;
use crate::{graph_merge::ResolutionError, source_error::SourceError, workspace};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
};

mod checkout;
mod composition;
mod equality;
mod file_scan;
mod normalization;
mod project_git;
mod record;
mod runtime_inputs;
mod sha256_stage;
mod snapshot_recovery;

#[cfg(test)]
use composition::{metadata_materialized, view_unobservable};
pub(crate) use checkout::{checkout_savings, prime_checkout, MIN_BYTES as LARGE_FILE_BYTES};
pub(crate) use composition::{prepare, seal_composed_view};
#[cfg(all(test, target_os = "macos"))]
use project_git::copy_git;
#[cfg(all(test, unix))]
use project_git::git_roots;
#[cfg(test)]
use project_git::{inspect_git, nested_record};
use project_git::{
    git_ignored_entry, host_canonical, inspect_git_with_stats, name_of, nested_git_exclusions,
    nested_repository_views, set_source_keys, validate_git_bindings,
};
#[cfg(test)]
pub(crate) use record::capture_source_with_view;
#[cfg(test)]
use record::{encode_normalized_value, legacy_normalized_bytes, normalized_bytes, save};
use record::{capture_node_view, load, node_view_identity, record_path, ViewRecord};
pub(crate) use record::{
    capture_source, capture_source_scoped, capture_source_with_inspection, has_record,
    record_matches, recorded_links, source_record_changed, view_identity,
};
pub(crate) use runtime_inputs::verify_native_inputs;
pub(crate) use snapshot_recovery::recover_snapshot_readiness;

const VIEW_SCHEMA: u32 = 1;

#[cfg(test)]
#[path = "workspace_view/scan_bench.rs"]
mod scan_bench;
#[cfg(test)]
mod storage_probe;

#[cfg(all(test, any(windows, target_os = "macos")))]
mod acl_tests;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Entry {
    Directory {
        mode: u32,
        extra: crate::workspace_metadata::Extra,
    },
    File {
        mode: u32,
        blob: String,
        extra: crate::workspace_metadata::Extra,
    },
    Special {
        special: String,
        mode: u32,
        device: u64,
        extra: crate::workspace_metadata::Extra,
    },
    Link {
        target: crate::workspace_symlinks::Link,
        extra: crate::workspace_metadata::Extra,
    },
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct View {
    schema: u32,
    source: String,
    root_mode: u32,
    root_extra: crate::workspace_metadata::Extra,
    entries: BTreeMap<String, Entry>,
    hardlinks: crate::workspace_links::Topology,
    repositories: BTreeMap<String, View>,
    #[serde(deserialize_with = "Option::deserialize")]
    git_entries: Option<BTreeMap<String, Entry>>,
    git_file: bool,
    #[serde(deserialize_with = "Option::deserialize")]
    git_file_metadata: Option<(u32, crate::workspace_metadata::Extra)>,
    git_link: bool,
    #[serde(deserialize_with = "Option::deserialize")]
    git_link_metadata: Option<(u32, crate::workspace_metadata::Extra)>,
    git_config: Vec<(String, String)>,
    git_files: BTreeMap<String, (String, bool)>,
    git_global: Vec<u8>,
}

// View equality follows the versioned checksum projection. Current views bind
// native ACLs and all project paths, excluding only the Git-index stat cache.
impl PartialEq for View {
    fn eq(&self, other: &Self) -> bool {
        equality::equal(self, other)
    }
}
impl Eq for View {}

fn strip_entry_system_managed(entry: &mut Entry) {
    match entry {
        Entry::Directory { extra, .. }
        | Entry::File { extra, .. }
        | Entry::Special { extra, .. }
        | Entry::Link { extra, .. } => extra.strip_system_managed(),
    }
}

impl View {
    fn validate_schema(&self) -> Result<(), String> {
        if self.schema != VIEW_SCHEMA {
            return Err("Unsupported project-view schema".into());
        }
        for repository in self.repositories.values() {
            repository.validate_schema()?;
        }
        Ok(())
    }

    /// Host-managed metadata never becomes portable project ownership.
    fn strip_system_managed(&mut self) {
        self.root_extra.strip_system_managed();
        if let Some(entries) = self.git_entries.as_mut() {
            entries.retain(|path, _| !workspace::is_host_metadata_path(Path::new(path)));
        }
        for entry in self.entries.values_mut().chain(
            self.git_entries
                .iter_mut()
                .flat_map(|entries| entries.values_mut()),
        ) {
            strip_entry_system_managed(entry);
        }
        for extra in [&mut self.git_file_metadata, &mut self.git_link_metadata]
            .into_iter()
            .flatten()
            .map(|(_, extra)| extra)
        {
            extra.strip_system_managed();
        }
        for repository in self.repositories.values_mut() {
            repository.strip_system_managed();
        }
    }
}

fn mode(metadata: &fs::Metadata) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o7777
    }
    #[cfg(windows)]
    {
        u32::from(metadata.permissions().readonly())
    }
}
fn set_mode(path: &Path, value: u32) -> Result<(), String> {
    #[cfg(unix)]
    let permissions = {
        use std::os::unix::fs::PermissionsExt;
        fs::Permissions::from_mode(value)
    };
    #[cfg(windows)]
    let permissions = {
        let mut permissions = fs::metadata(path).map_err(|e| e.to_string())?.permissions();
        permissions.set_readonly(value != 0);
        permissions
    };
    fs::set_permissions(path, permissions).map_err(|e| e.to_string())
}
fn restore_entry(path: &Path, entry: &Entry) -> Result<(), String> {
    match entry {
        Entry::File { mode, extra, .. } | Entry::Directory { mode, extra } => {
            crate::workspace_metadata::restore_with_mode(path, extra, *mode)?;
        }
        Entry::Link { extra, .. } => crate::workspace_metadata::restore(path, extra)?,
        Entry::Special { mode, extra, .. } => {
            crate::workspace_metadata::restore_with_mode(path, extra, *mode)?
        }
    }
    Ok(())
}

fn name(path: &Path) -> Result<String, String> {
    let value = path
        .to_str()
        .ok_or("Project paths must be UTF-8; refusing an incomplete workspace")?;
    Ok(if cfg!(windows) {
        value.replace('\\', "/")
    } else {
        value.into()
    })
}
#[cfg(unix)]
type StatCutoff = (i64, i64);
#[cfg(not(unix))]
type StatCutoff = ();

/// Ephemeral per-file stat signature used only during the two-pass source
/// verification inside a single snapshot capture. Never persisted to `view.json`.
#[cfg(unix)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileStatKey {
    dev: u64,
    ino: u64,
    size: u64,
    mode: u32,
    nlink: u64,
    uid: u32,
    gid: u32,
    mtime: i64,
    mtime_nsec: i64,
    ctime: i64,
    ctime_nsec: i64,
    #[cfg(target_os = "macos")]
    flags: u32,
}

#[cfg(unix)]
impl FileStatKey {
    /// Files modified/changed within this window before the initial scan start
    /// are never cached (racy-clean guard), so rapid edits in the same
    /// filesystem timestamp tick always re-hash and re-capture metadata.
    const SAFE_STAT_AGE: std::time::Duration = std::time::Duration::from_secs(2);

    fn safe_cutoff(scan_started: std::time::SystemTime) -> Option<StatCutoff> {
        let cutoff = scan_started.checked_sub(Self::SAFE_STAT_AGE)?;
        let elapsed = cutoff.duration_since(std::time::UNIX_EPOCH).ok()?;
        Some((
            i64::try_from(elapsed.as_secs()).ok()?,
            i64::from(elapsed.subsec_nanos()),
        ))
    }

    fn from_metadata(metadata: &fs::Metadata) -> Self {
        use std::os::unix::fs::MetadataExt;
        Self {
            dev: metadata.dev(),
            ino: metadata.ino(),
            size: metadata.size(),
            mode: metadata.mode(),
            nlink: metadata.nlink(),
            uid: metadata.uid(),
            gid: metadata.gid(),
            mtime: metadata.mtime(),
            mtime_nsec: metadata.mtime_nsec(),
            ctime: metadata.ctime(),
            ctime_nsec: metadata.ctime_nsec(),
            #[cfg(target_os = "macos")]
            flags: {
                use std::os::macos::fs::MetadataExt as MacMetadataExt;
                metadata.st_flags()
            },
        }
    }

    fn cacheable(metadata: &fs::Metadata, cutoff: StatCutoff) -> Option<Self> {
        let key = Self::from_metadata(metadata);
        if (key.mtime, key.mtime_nsec) < cutoff && (key.ctime, key.ctime_nsec) < cutoff {
            Some(key)
        } else {
            None
        }
    }
}

// Windows creation/write times can survive an equal-length rewrite, and file
// attributes do not cover ACLs or named streams. Re-read the complete entry.
#[cfg(not(unix))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileStatKey;

#[cfg(not(unix))]
impl FileStatKey {
    fn safe_cutoff(_scan_started: std::time::SystemTime) -> Option<StatCutoff> {
        None
    }

    fn from_metadata(_metadata: &fs::Metadata) -> Self {
        Self
    }

    fn cacheable(_metadata: &fs::Metadata, _cutoff: StatCutoff) -> Option<Self> {
        None
    }
}

#[derive(Clone, Debug, Default)]
struct SourceStatSnapshot {
    large_files: Vec<String>,
    entries: BTreeMap<String, FileStatKey>,
    git_entries: BTreeMap<String, FileStatKey>,
    repositories: BTreeMap<String, SourceStatSnapshot>,
}

/// Source view paired with ephemeral stat signatures from its initial scan so
/// post-copy verification can skip re-hashing unchanged old files.
pub(crate) struct SourceInspection {
    pub(crate) view: View,
    stats: SourceStatSnapshot,
}

/// Content identity of a project file. Small files are read once and hashed in
/// memory: libgit2's file stream re-opens the path and hashes small files about
/// six times slower, and every scan touches the whole project. Large files keep
/// the streaming path so a big artifact never lands in a buffer.
const IN_MEMORY_HASH_LIMIT: u64 = 8 * 1024 * 1024;

fn snapshot_changed_error(path: &str, disappeared: bool) -> SourceError {
    let detail = if disappeared { " disappeared" } else { "" };
    SourceError::Changed(format!(
        "Project changed while binding its byte snapshot ({path}{detail}); retry preparation"
    ))
}

fn map_snapshot_io_error(error: std::io::Error, path: &str) -> SourceError {
    if error.kind() == std::io::ErrorKind::NotFound {
        snapshot_changed_error(path, true)
    } else {
        format!("{path}: {error}").into()
    }
}

fn file_blob(display_name: &str, path: &Path, len: u64) -> Result<git2::Oid, SourceError> {
    if len <= IN_MEMORY_HASH_LIMIT {
        let bytes = fs::read(path).map_err(|e| map_snapshot_io_error(e, display_name))?;
        return git2::Oid::hash_object(git2::ObjectType::Blob, &bytes)
            .map_err(|e| e.to_string().into());
    }
    git2::Oid::hash_file(git2::ObjectType::Blob, path).map_err(|e| {
        if e.code() == git2::ErrorCode::NotFound
            || fs::symlink_metadata(path)
                .is_err_and(|io_err| io_err.kind() == std::io::ErrorKind::NotFound)
        {
            snapshot_changed_error(display_name, true)
        } else {
            format!("{display_name}: {e}").into()
        }
    })
}

fn scan(
    root: &Path,
    relative: &Path,
    entries: &mut BTreeMap<String, Entry>,
    git: bool,
) -> Result<(), String> {
    scan_with_stats(root, relative, entries, git, None, None, None)
}

fn scan_with_stats(
    root: &Path,
    relative: &Path,
    entries: &mut BTreeMap<String, Entry>,
    git: bool,
    reuse: Option<(&BTreeMap<String, Entry>, &BTreeMap<String, FileStatKey>)>,
    record_cutoff: Option<StatCutoff>,
    out_stats: Option<&mut BTreeMap<String, FileStatKey>>,
) -> Result<(), String> {
    scan_with_stats_and_git_exclusions(
        root,
        relative,
        entries,
        git,
        &[],
        reuse,
        record_cutoff,
        out_stats,
    )
    .map_err(SourceError::into_message)
}

#[allow(clippy::too_many_arguments)]
fn scan_with_stats_and_git_exclusions(
    root: &Path,
    relative: &Path,
    entries: &mut BTreeMap<String, Entry>,
    git: bool,
    git_exclusions: &[String],
    reuse: Option<(&BTreeMap<String, Entry>, &BTreeMap<String, FileStatKey>)>,
    record_cutoff: Option<StatCutoff>,
    out_stats: Option<&mut BTreeMap<String, FileStatKey>>,
) -> Result<(), SourceError> {
    // Git metadata is scanned verbatim (apart from volatile lock files,
    // macOS host metadata, and submodule gitdirs already captured as nested
    // repositories), not through project collection rules. Its walk never
    // consults tracked paths.
    let tracked = if git {
        Default::default()
    } else {
        workspace::project_tracked_paths(root)
    };
    scan_scoped_with_stats(
        root,
        relative,
        entries,
        git,
        root,
        if git { git_exclusions } else { &[] },
        &tracked,
        reuse,
        record_cutoff,
        out_stats,
    )
}
/// A regular file observed by the directory walk whose content identity is
/// computed afterwards. Hashing and supplemental metadata dominate a project
/// scan, so they are the only work spread over threads; directories, links and
/// special entries stay on the walking thread and keep their ordering.
struct PendingFile {
    name: String,
    absolute: PathBuf,
    metadata: fs::Metadata,
}

fn scan_scoped(
    root: &Path,
    relative: &Path,
    entries: &mut BTreeMap<String, Entry>,
    git: bool,
    owner: &Path,
    exclusions: &[String],
    tracked: &std::collections::BTreeSet<String>,
) -> Result<(), String> {
    scan_scoped_with_stats(
        root, relative, entries, git, owner, exclusions, tracked, None, None, None,
    )
    .map_err(SourceError::into_message)
}

#[allow(clippy::too_many_arguments)]
fn scan_scoped_with_stats(
    root: &Path,
    relative: &Path,
    entries: &mut BTreeMap<String, Entry>,
    git: bool,
    owner: &Path,
    exclusions: &[String],
    tracked: &std::collections::BTreeSet<String>,
    reuse: Option<(&BTreeMap<String, Entry>, &BTreeMap<String, FileStatKey>)>,
    record_cutoff: Option<StatCutoff>,
    out_stats: Option<&mut BTreeMap<String, FileStatKey>>,
) -> Result<(), SourceError> {
    let mut files = Vec::new();
    let tracked_index = workspace::TrackedPathIndex::new(root, tracked);
    walk_scoped_with_nested(
        root,
        relative,
        entries,
        &mut files,
        git,
        owner,
        exclusions,
        &tracked_index,
        None,
        false,
    )?;
    if let (Some(cutoff), Some(stats)) = (record_cutoff, out_stats) {
        for file in &files {
            if let Some(key) = FileStatKey::cacheable(&file.metadata, cutoff) {
                stats.insert(file.name.clone(), key);
            }
        }
    }
    let reuse = reuse.filter(|(_, stats)| !stats.is_empty());
    let files = if let Some((prior_entries, prior_stats)) = reuse {
        let mut to_hash = Vec::new();
        for file in files {
            if prior_stats
                .get(&file.name)
                .is_some_and(|saved| *saved == FileStatKey::from_metadata(&file.metadata))
            {
                if let Some(cached @ Entry::File { .. }) = prior_entries.get(&file.name) {
                    entries.insert(file.name, cached.clone());
                    continue;
                }
            }
            to_hash.push(file);
        }
        to_hash
    } else {
        files
    };
    fill_file_entries(entries, files)
}

fn scan_tree_only(
    root: &Path,
    entries: &mut BTreeMap<String, Entry>,
    exclusions: &[String],
    tracked: &std::collections::BTreeSet<String>,
) -> Result<(), SourceError> {
    let mut files = Vec::new();
    let tracked_index = workspace::TrackedPathIndex::new(root, tracked);
    walk_scoped_with_nested(
        root,
        Path::new(""),
        entries,
        &mut files,
        false,
        root,
        exclusions,
        &tracked_index,
        None,
        true,
    )?;
    fill_file_entries_tree_only(entries, files)
}

#[allow(clippy::too_many_arguments)]
fn scan_scoped_with_links(
    root: &Path,
    relative: &Path,
    entries: &mut BTreeMap<String, Entry>,
    git: bool,
    owner: &Path,
    exclusions: &[String],
    tracked: &std::collections::BTreeSet<String>,
    nested_git: Option<&mut std::collections::BTreeSet<String>>,
) -> Result<crate::workspace_links::Topology, String> {
    scan_scoped_with_links_and_stats(
        root, relative, entries, git, owner, exclusions, tracked, nested_git, None, None, None,
    )
    .map_err(SourceError::into_message)
}

#[allow(clippy::too_many_arguments)]
fn scan_scoped_with_links_and_stats(
    root: &Path,
    relative: &Path,
    entries: &mut BTreeMap<String, Entry>,
    git: bool,
    owner: &Path,
    exclusions: &[String],
    tracked: &std::collections::BTreeSet<String>,
    nested_git: Option<&mut std::collections::BTreeSet<String>>,
    reuse: Option<(&BTreeMap<String, Entry>, &BTreeMap<String, FileStatKey>)>,
    record_cutoff: Option<StatCutoff>,
    out_stats: Option<&mut SourceStatSnapshot>,
) -> Result<crate::workspace_links::Topology, SourceError> {
    let mut files = Vec::new();
    let tracked_index = workspace::TrackedPathIndex::new(root, tracked);
    walk_scoped_with_nested(
        root,
        relative,
        entries,
        &mut files,
        git,
        owner,
        exclusions,
        &tracked_index,
        nested_git,
        false,
    )?;
    if let Some(stats) = out_stats {
        for file in &files {
            // Collect hints during the existing walk, including on Windows
            // where stat reuse itself is disabled. Never skip a content scan.
            if file.metadata.len() >= checkout::MIN_BYTES {
                stats.large_files.push(file.name.clone());
            }
            if let Some(key) =
                record_cutoff.and_then(|cutoff| FileStatKey::cacheable(&file.metadata, cutoff))
            {
                stats.entries.insert(file.name.clone(), key);
            }
        }
    }
    let mut identities = BTreeMap::new();
    let files = if let Some((prior_entries, prior_stats)) =
        reuse.filter(|(_, stats)| !stats.is_empty())
    {
        let mut to_hash = Vec::new();
        for file in files {
            if prior_stats
                .get(&file.name)
                .is_some_and(|saved| *saved == FileStatKey::from_metadata(&file.metadata))
            {
                if let Some(cached @ Entry::File { .. }) = prior_entries.get(&file.name) {
                    let identity =
                        crate::workspace_metadata::file_identity(&file.absolute, &file.metadata)?;
                    entries.insert(file.name.clone(), cached.clone());
                    identities.insert(file.name, identity);
                    continue;
                }
            }
            to_hash.push(file);
        }
        to_hash
    } else {
        files
    };
    fill_file_entries_with_links_into(entries, &mut identities, files)?;
    crate::workspace_links::capture_from_identities(
        identities
            .into_iter()
            .filter(|(name, _)| matches!(entries.get(name), Some(Entry::File { .. }))),
    )
}

/// Identity of one regular file: bytes and the supplemental metadata a project
/// view records for it.
fn file_entry(display_name: &str, absolute: &Path, metadata: &fs::Metadata) -> Result<Entry, SourceError> {
    Ok(Entry::File {
        mode: mode(metadata),
        blob: file_blob(display_name, absolute, metadata.len())?.to_string(),
        extra: crate::workspace_metadata::capture(absolute, metadata)?,
    })
}

/// Lightweight file observation for tree-only operations (`live_tree_scoped`)
/// that never inspect or persist supplemental OS metadata (ACLs/xattrs/flags).
fn file_tree_entry(
    display_name: &str,
    absolute: &Path,
    metadata: &fs::Metadata,
) -> Result<Entry, SourceError> {
    Ok(Entry::File {
        mode: mode(metadata),
        blob: file_blob(display_name, absolute, metadata.len())?.to_string(),
        extra: crate::workspace_metadata::Extra::default(),
    })
}

fn file_entry_with_identity(
    display_name: &str,
    absolute: &Path,
    metadata: &fs::Metadata,
) -> Result<(Entry, (u128, u64)), SourceError> {
    let blob = file_blob(display_name, absolute, metadata.len())?.to_string();
    let (extra, identity) = crate::workspace_metadata::capture_with_identity(absolute, metadata)?;
    Ok((
        Entry::File {
            mode: mode(metadata),
            blob,
            extra,
        },
        identity,
    ))
}

/// Resolve deferred regular files into entries. Files are independent, so a
/// large project is hashed on a few threads; insertion stays deterministic
/// because the resulting map is ordered by path.
fn fill_file_entries(
    entries: &mut BTreeMap<String, Entry>,
    files: Vec<PendingFile>,
) -> Result<(), SourceError> {
    const PARALLEL_THRESHOLD: usize = 256;
    let threads = std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(1)
        .min(4);
    if threads <= 1 || files.len() < PARALLEL_THRESHOLD {
        for file in files {
            let entry = file_entry(&file.name, &file.absolute, &file.metadata)?;
            entries.insert(file.name, entry);
        }
        return Ok(());
    }
    file_scan::fill(entries, files, threads)
}

fn fill_file_entries_tree_only(
    entries: &mut BTreeMap<String, Entry>,
    files: Vec<PendingFile>,
) -> Result<(), SourceError> {
    const PARALLEL_THRESHOLD: usize = 256;
    let threads = std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(1)
        .min(4);
    if threads <= 1 || files.len() < PARALLEL_THRESHOLD {
        for file in files {
            let entry = file_tree_entry(&file.name, &file.absolute, &file.metadata)?;
            entries.insert(file.name, entry);
        }
        return Ok(());
    }
    file_scan::fill_tree_only(entries, files, threads)
}

fn fill_file_entries_with_links_into(
    entries: &mut BTreeMap<String, Entry>,
    identities: &mut BTreeMap<String, (u128, u64)>,
    files: Vec<PendingFile>,
) -> Result<(), SourceError> {
    const PARALLEL_THRESHOLD: usize = 256;
    const MAX_WORKERS: usize = if cfg!(any(windows, target_os = "macos")) {
        8
    } else {
        4
    };
    let threads = std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(1)
        .min(MAX_WORKERS);
    if threads <= 1 || files.len() < PARALLEL_THRESHOLD {
        for file in files {
            let (entry, identity) =
                file_entry_with_identity(&file.name, &file.absolute, &file.metadata)?;
            entries.insert(file.name.clone(), entry);
            identities.insert(file.name, identity);
        }
        return Ok(());
    }
    file_scan::fill_with_identities(entries, identities, files, threads)
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn walk_scoped(
    root: &Path,
    relative: &Path,
    entries: &mut BTreeMap<String, Entry>,
    files: &mut Vec<PendingFile>,
    git: bool,
    owner: &Path,
    exclusions: &[String],
    tracked: &std::collections::BTreeSet<String>,
) -> Result<(), SourceError> {
    let tracked_index = workspace::TrackedPathIndex::new(root, tracked);
    walk_scoped_with_nested(
        root,
        relative,
        entries,
        files,
        git,
        owner,
        exclusions,
        &tracked_index,
        None,
        false,
    )
}

pub(crate) fn is_git_entry_name(root: &Path, name: &std::ffi::OsStr) -> bool {
    if name == ".git" {
        return true;
    }
    if name.len() != 4 || !name.to_string_lossy().eq_ignore_ascii_case(".git") {
        return false;
    }
    cfg!(windows)
        || (cfg!(target_os = "macos") && crate::path_identity::case_insensitive_volume(root))
}

#[allow(clippy::too_many_arguments)]
fn walk_scoped_with_nested(
    root: &Path,
    relative: &Path,
    entries: &mut BTreeMap<String, Entry>,
    files: &mut Vec<PendingFile>,
    git: bool,
    owner: &Path,
    exclusions: &[String],
    tracked: &workspace::TrackedPathIndex<'_>,
    mut nested_git: Option<&mut std::collections::BTreeSet<String>>,
    tree_only: bool,
) -> Result<(), SourceError> {
    for item in fs::read_dir(root.join(relative)).map_err(|e| e.to_string())? {
        let item = item.map_err(|e| e.to_string())?;
        let path = relative.join(item.file_name());
        if !git && is_git_entry_name(root, &item.file_name()) {
            if !relative.as_os_str().is_empty() {
                if let Some(nested) = nested_git.as_deref_mut() {
                    nested.insert(name(relative)?);
                }
            }
            continue;
        }
        // Excluded scopes (managed environments/caches) and untracked generated
        // artifacts are not part of the project view, so a scoped capture never
        // inspects their contents.
        if !git && workspace::collection_excluded_with_index(root, &path, tracked, exclusions) {
            continue;
        }
        // Lock files, macOS host metadata, and nested submodule gitdirs already
        // owned by `view.repositories` are excluded from the parent `.git` copy.
        if git
            && (git_ignored_entry(&path)
                || exclusions
                    .iter()
                    .any(|scope| workspace::scope_contains_at(root, &path, Path::new(scope)))
                || relative.as_os_str().is_empty()
                    && matches!(
                        item.file_name().to_str(),
                        Some("worktrees" | "commondir" | "gitdir")
                    ))
        {
            continue;
        }
        let absolute = root.join(&path);
        let display_path = path.to_string_lossy().replace('\\', "/");
        let metadata = fs::symlink_metadata(&absolute)
            .map_err(|e| map_snapshot_io_error(e, &display_path))?;
        if metadata.is_file() && !crate::workspace_symlinks::is_link(&metadata) {
            files.push(PendingFile {
                name: name(&path)?,
                absolute,
                metadata,
            });
            continue;
        }
        if tree_only {
            if crate::workspace_symlinks::is_link(&metadata) {
                entries.insert(
                    name(&path)?,
                    Entry::Link {
                        target: crate::workspace_symlinks::capture(owner, &absolute, &metadata)?,
                        extra: crate::workspace_metadata::Extra::default(),
                    },
                );
            } else if metadata.is_dir() {
                walk_scoped_with_nested(
                    root,
                    &path,
                    entries,
                    files,
                    git,
                    owner,
                    exclusions,
                    tracked,
                    nested_git.as_deref_mut(),
                    true,
                )?;
            } else if let Some((special, _)) = special_entry(&metadata) {
                if special == "socket" {
                    return Err(format!("Workspace capability gap: live Unix socket {} cannot be reconstructed as an equivalent endpoint; remove it from the source before preparing a workspace", absolute.display()).into());
                }
            } else {
                return Err(format!(
                    "Workspace capability gap: special project entry {}",
                    absolute.display()
                ).into());
            }
            continue;
        }
        let extra = crate::workspace_metadata::capture(&absolute, &metadata)?;
        let entry = if crate::workspace_symlinks::is_link(&metadata) {
            Entry::Link {
                target: crate::workspace_symlinks::capture(owner, &absolute, &metadata)?,
                extra,
            }
        } else if let Some((special, device)) = special_entry(&metadata) {
            if special == "socket" {
                return Err(format!("Workspace capability gap: live Unix socket {} cannot be reconstructed as an equivalent endpoint; remove it from the source before preparing a workspace", absolute.display()).into());
            }
            Entry::Special {
                special: special.into(),
                mode: mode(&metadata),
                device,
                extra,
            }
        } else if metadata.is_dir() {
            walk_scoped_with_nested(
                root,
                &path,
                entries,
                files,
                git,
                owner,
                exclusions,
                tracked,
                nested_git.as_deref_mut(),
                false,
            )?;
            Entry::Directory {
                mode: mode(&metadata),
                extra,
            }
        } else {
            return Err(format!(
                "Workspace capability gap: special project entry {}",
                absolute.display()
            ).into());
        };
        entries.insert(name(&path)?, entry);
    }
    Ok(())
}
fn special_entry(_metadata: &fs::Metadata) -> Option<(&'static str, u64)> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{FileTypeExt, MetadataExt};
        let kind = _metadata.file_type();
        if kind.is_fifo() {
            Some(("fifo", 0))
        } else if kind.is_char_device() {
            Some(("character", _metadata.rdev()))
        } else if kind.is_block_device() {
            Some(("block", _metadata.rdev()))
        } else if kind.is_socket() {
            Some(("socket", 0))
        } else {
            None
        }
    }
    #[cfg(not(unix))]
    {
        None
    }
}

fn create_special(path: &Path, special: &str, mode: u32, device: u64) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let value =
            std::ffi::CString::new(path.as_os_str().as_bytes()).map_err(|e| e.to_string())?;
        let result = match special {
            "fifo" => unsafe { libc::mkfifo(value.as_ptr(), mode as libc::mode_t) },
            "character" => unsafe {
                libc::mknod(
                    value.as_ptr(),
                    (libc::S_IFCHR | mode as libc::mode_t) as libc::mode_t,
                    device as libc::dev_t,
                )
            },
            "block" => unsafe {
                libc::mknod(
                    value.as_ptr(),
                    (libc::S_IFBLK | mode as libc::mode_t) as libc::mode_t,
                    device as libc::dev_t,
                )
            },
            other => return Err(format!("Unknown special project entry type: {other}")),
        };
        if result != 0 {
            return Err(format!(
                "Native filesystem/privileges cannot reconstruct special project entry {} ({special}): {}",
                path.display(),
                std::io::Error::last_os_error()
            ));
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = (path, special, mode, device);
        Err("Special project entries are unavailable on this host filesystem".into())
    }
}
#[cfg(target_os = "macos")]
fn collect_untracked_host_metadata(
    root: &Path,
    dir: &Path,
    tracked: &std::collections::BTreeSet<String>,
    files: &mut Vec<PathBuf>,
    dirs: &mut Vec<PathBuf>,
) -> Result<bool, String> {
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let child = entry.path();
        let meta = fs::symlink_metadata(&child).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() {
            return Ok(false);
        }
        if meta.is_dir() {
            if entry.file_name() == ".git" {
                return Ok(false);
            }
            if !collect_untracked_host_metadata(root, &child, tracked, files, dirs)? {
                return Ok(false);
            }
            dirs.push(child);
            continue;
        }
        let rel = child
            .strip_prefix(root)
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        if workspace::is_host_metadata(&rel)
            && !workspace::tracked_path_matches(Some(root), tracked, &rel)
        {
            files.push(child);
        } else {
            return Ok(false);
        }
    }
    Ok(true)
}

#[cfg(target_os = "macos")]
fn remove_empty_or_host_metadata_dir(
    root: &Path,
    path: &Path,
    tracked: &std::collections::BTreeSet<String>,
) -> Result<(), String> {
    match fs::remove_dir(path) {
        Ok(()) => Ok(()),
        Err(original) => {
            if path != root
                && real_child_path(root, path, false)
                    .ok()
                    .flatten()
                    .is_some()
            {
                let mut files = Vec::new();
                let mut dirs = Vec::new();
                if collect_untracked_host_metadata(root, path, tracked, &mut files, &mut dirs)
                    .unwrap_or(false)
                {
                    for file in files {
                        if let Ok(meta) = fs::symlink_metadata(&file) {
                            let _ =
                                crate::workspace_cleanup::clear_macos_immutable_flags(&file, &meta);
                        }
                        fs::remove_file(file).map_err(|e| e.to_string())?;
                    }
                    for subdir in dirs {
                        if let Ok(meta) = fs::symlink_metadata(&subdir) {
                            let _ = crate::workspace_cleanup::clear_macos_immutable_flags(
                                &subdir, &meta,
                            );
                        }
                        fs::remove_dir(subdir).map_err(|e| e.to_string())?;
                    }
                    return fs::remove_dir(path).map_err(|e| e.to_string());
                }
            }
            Err(original.to_string())
        }
    }
}

fn remove_entry(
    root: &Path,
    tracked: &std::collections::BTreeSet<String>,
    entry: &Entry,
    path: &Path,
) -> Result<(), String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.to_string()),
    };
    if matches!(entry, Entry::Link { .. }) || crate::workspace_symlinks::is_link(&metadata) {
        return crate::workspace_symlinks::remove(path);
    }
    if metadata.is_dir() {
        #[cfg(target_os = "macos")]
        {
            let _ = crate::workspace_cleanup::clear_macos_immutable_flags(path, &metadata);
            return remove_empty_or_host_metadata_dir(root, path, tracked);
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (root, tracked);
            return fs::remove_dir(path).map_err(|e| e.to_string());
        }
    }
    let _ = (root, tracked);
    #[cfg(windows)]
    let _ = crate::workspace_cleanup::clear_readonly_attribute(path, &metadata);
    #[cfg(target_os = "macos")]
    let _ = crate::workspace_cleanup::clear_macos_immutable_flags(path, &metadata);
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

fn inspect(source: &Path) -> Result<View, String> {
    inspect_scoped(source, source, &[])
}

fn inspect_scoped(source: &Path, owner: &Path, exclusions: &[String]) -> Result<View, String> {
    inspect_scoped_with_stats(source, owner, exclusions, None, None)
        .map(|(view, _)| view)
        .map_err(SourceError::into_message)
}

fn inspect_scoped_with_stats(
    source: &Path,
    owner: &Path,
    exclusions: &[String],
    reuse: Option<(&View, &SourceStatSnapshot)>,
    record_cutoff: Option<StatCutoff>,
) -> Result<(View, SourceStatSnapshot), SourceError> {
    let source = host_canonical(source)?;
    let data = workspace::data_root();
    if data.exists() && workspace::scope_contains(&data, &source) {
        return Err("Runtime data is inside the source project; configure an external PI_N_DATA_DIR before preparing an equivalent workspace".into());
    }
    let mut entries = BTreeMap::new();
    let mut nested_git = std::collections::BTreeSet::new();
    let tracked = workspace::project_tracked_paths(&source);
    let mut stats = SourceStatSnapshot::default();
    let hardlinks = scan_scoped_with_links_and_stats(
        &source,
        Path::new(""),
        &mut entries,
        false,
        owner,
        exclusions,
        &tracked,
        Some(&mut nested_git),
        reuse.map(|(view, saved)| (&view.entries, &saved.entries)),
        record_cutoff,
        reuse.is_none().then_some(&mut stats),
    )?;
    let mut repositories = BTreeMap::new();
    for relative in nested_git {
        if !matches!(entries.get(&relative), Some(Entry::Directory { .. })) {
            continue;
        }
        if repositories
            .keys()
            .any(|parent: &String| Path::new(&relative).starts_with(parent))
        {
            continue;
        }
        let child_reuse = reuse.and_then(|(view, saved)| {
            view.repositories
                .get(&relative)
                .zip(saved.repositories.get(&relative))
        });
        let (child_view, child_stats) = inspect_scoped_with_stats(
            &source.join(&relative),
            owner,
            exclusions,
            child_reuse,
            record_cutoff,
        )?;
        repositories.insert(relative.clone(), child_view);
        if record_cutoff.is_some() {
            stats.repositories.insert(relative, child_stats);
        }
    }
    let excluded_git_dirs =
        nested_git_exclusions(&source, repositories.keys().map(String::as_str))?;
    let git_reuse = reuse.and_then(|(view, saved)| {
        view.git_entries
            .as_ref()
            .map(|git_entries| (git_entries, &saved.git_entries))
    });
    let (git_entries, git_file, git_link, git_config, git_files, git_global) =
        inspect_git_with_stats(
            &source,
            &excluded_git_dirs,
            git_reuse,
            record_cutoff,
            record_cutoff.is_some().then_some(&mut stats.git_entries),
        )?;
    let root = fs::symlink_metadata(&source).map_err(|e| e.to_string())?;
    let git_file_metadata = if git_file {
        let file = source.join(".git");
        let metadata = fs::symlink_metadata(&file).map_err(|e| e.to_string())?;
        Some((
            mode(&metadata),
            crate::workspace_metadata::capture(&file, &metadata)?,
        ))
    } else {
        None
    };
    let git_link_metadata = if git_link {
        let file = source.join(".git");
        let metadata = fs::symlink_metadata(&file).map_err(|e| e.to_string())?;
        Some((
            mode(&metadata),
            crate::workspace_metadata::capture(&file, &metadata)?,
        ))
    } else {
        None
    };
    Ok((
        View {
            schema: VIEW_SCHEMA,
            source: crate::path_identity::path_key(&source),
            root_mode: mode(&root),
            root_extra: crate::workspace_metadata::capture(&source, &root)?,
            entries,
            hardlinks,
            repositories,
            git_entries,
            git_file,
            git_file_metadata,
            git_link,
            git_link_metadata,
            git_config,
            git_files,
            git_global,
        },
        stats,
    ))
}
/// Resolve a path to its host canonical spelling so macOS case/Unicode variants
/// do not make equal directory references fail exact path comparisons.
/// Raw capture avoids clean/smudge/EOL filters changing the physical baseline.
/// The index belongs to graph Git, never the source or visible project Git.
#[cfg(test)]
pub(crate) fn stage_project(path: &Path, metadata: &Path) -> Result<String, SourceError> {
    stage_project_scoped(path, metadata, &[])
}

pub(crate) fn stage_project_scoped(
    path: &Path,
    metadata: &Path,
    exclusions: &[String],
) -> Result<String, SourceError> {
    let mut entries = BTreeMap::new();
    let tracked = workspace::project_tracked_paths(path);
    scan_tree_only(path, &mut entries, exclusions, &tracked)?;
    stage_project_entries_inner(path, metadata, &entries, true, None)
}

/// Compute the live project tree without inspecting supplemental OS metadata
/// (ACLs/xattrs/flags) and, for SHA-1 repositories, without mutating the shadow
/// index on disk or spawning `git read-tree`/`git write-tree`.
pub(crate) fn live_tree_scoped(
    path: &Path,
    metadata: &Path,
    exclusions: &[String],
    old_head: Option<&str>,
) -> Result<String, SourceError> {
    let mut entries = BTreeMap::new();
    let tracked = workspace::project_tracked_paths(path);
    scan_tree_only(path, &mut entries, exclusions, &tracked)?;
    stage_project_entries_inner(path, metadata, &entries, false, old_head)
}

/// Stage using the fresh observation already inspected for this source snapshot,
/// avoiding a redundant full-tree scan.
pub(crate) fn stage_project_with_view(
    path: &Path,
    metadata: &Path,
    view: &View,
) -> Result<String, SourceError> {
    stage_project_entries_inner(path, metadata, &view.entries, true, None)
}

/// Consume a fresh observation of this single-writer workspace. This is not a
/// cache: the caller discards it after staging, and node completion still makes
/// its independent post-import inspection before recording the result view.
fn stage_project_entries(
    path: &Path,
    metadata: &Path,
    entries: &BTreeMap<String, Entry>,
) -> Result<String, String> {
    stage_project_entries_inner(path, metadata, entries, true, None)
        .map_err(SourceError::into_message)
}

fn stage_project_entries_inner(
    path: &Path,
    metadata: &Path,
    entries: &BTreeMap<String, Entry>,
    update_index: bool,
    old_head: Option<&str>,
) -> Result<String, SourceError> {
    // macOS host bookkeeping is not project output. Match the exact same
    // project-Git tracking boundary used by `walk_scoped_with_nested`, so a
    // newly staged (uncommitted) `.DS_Store` in the project `.git` stays
    // consistent between `view.json` and the graph Git tree.
    let macos_tracked = if cfg!(target_os = "macos")
        && entries.keys().any(|name| workspace::is_host_metadata(name))
    {
        Some(workspace::project_tracked_paths(path))
    } else {
        None
    };
    let macos_tracked_index = macos_tracked
        .as_ref()
        .map(|tracked| workspace::TrackedPathIndex::new(path, tracked));
    let repository = match git2::Repository::open(metadata) {
        Ok(repo)
            if repo
                .config()
                .and_then(|cfg| cfg.get_string("extensions.objectformat"))
                .ok()
                .as_deref()
                != Some("sha256") =>
        {
            repo
        }
        result => {
            let format = workspace::git(
                path,
                &[
                    "--git-dir",
                    metadata.to_str().ok_or("Invalid graph Git")?,
                    "rev-parse",
                    "--show-object-format=storage",
                ],
            )?;
            // libgit2 can refuse a deep private database even when Git for
            // Windows can access it. Use the checked CLI importer only for
            // this slot's writable index, never a read-only source probe.
            let long_slot = cfg!(windows)
                && update_index
                && format == "sha1"
                && result.as_ref().is_err_and(|e| {
                    e.class() == git2::ErrorClass::Filesystem
                        && e.message().starts_with("path too long:")
                })
                && workspace::private_git_dir(path).as_deref() == Some(metadata);
            if format == "sha256" || long_slot {
                #[cfg(windows)]
                if let Some(head) = old_head {
                    workspace::git(
                        path,
                        &[
                            "--git-dir",
                            metadata.to_str().ok_or("Invalid graph Git")?,
                            "--work-tree",
                            path.to_str().ok_or("Invalid project root")?,
                            "read-tree",
                            head,
                        ],
                    )?;
                }
                let mut filtered = entries.clone();
                if let Some(tracked) = &macos_tracked_index {
                    filtered.retain(|name, _| {
                        !workspace::is_host_metadata(name) || tracked.matches(name)
                    });
                }
                sha256_stage::stage_cli(path, metadata, filtered, long_slot)?;
                return workspace::git(
                    path,
                    &[
                        "--git-dir",
                        metadata.to_str().ok_or("Invalid graph Git")?,
                        "--work-tree",
                        path.to_str().ok_or("Invalid project root")?,
                        "write-tree",
                    ],
                )
                .map_err(Into::into);
            }
            result.map_err(|e| e.to_string())?
        }
    };
    // Keep Git's index instead of duplicating every path/mode in another tree.
    // Only Windows needs an old mode (its filesystem has no executable bit).
    // When `old_head` is supplied (`live_tree_scoped`), inspect that commit's
    // tree directly instead of mutating the shadow index on disk.
    let old_tree = if cfg!(windows) {
        old_head
            .map(|head| {
                let oid = git2::Oid::from_str(head).map_err(|e| e.to_string())?;
                repository
                    .find_commit(oid)
                    .and_then(|commit| commit.tree())
                    .map_err(|e| e.to_string())
            })
            .transpose()?
    } else {
        None
    };
    let old_index = if update_index || (cfg!(windows) && old_tree.is_none()) {
        Some(repository.index().map_err(|e| e.to_string())?)
    } else {
        None
    };
    let mut index = git2::Index::new().map_err(|e| e.to_string())?;
    // Reuse the database handle throughout this staging pass. Entries came
    // from this capture's fresh byte scan, never a prior execution's cache;
    // stored objects still have their type and size checked below.
    let odb = repository.odb().map_err(|e| e.to_string())?;
    let mut checkout_bytes = 0u64;
    let mut verified_existing: BTreeMap<git2::Oid, u64> = BTreeMap::new();
    let mut missing_small: BTreeMap<git2::Oid, (String, PathBuf, u64, Vec<(String, PathBuf)>)> =
        BTreeMap::new();
    for (name, entry) in entries {
        if let Some(tracked) = &macos_tracked_index {
            if workspace::is_host_metadata(name) && !tracked.matches(name) {
                continue;
            }
        }
        let (oid, mode) = match entry {
            Entry::Directory { .. } => continue,
            Entry::Special { .. } => continue,
            Entry::File { mode, blob, .. } => {
                // `scan` already hashed these bytes. Reuse that object id and
                // only read the file when the object is not yet stored, instead
                // of reading and hashing every project file twice on each
                // snapshot. A stored object is re-checked by size so a truncated
                // or grown file is still refused; the slot is single-writer, so a
                // same-size rewrite cannot race the binding scan.
                let oid = git2::Oid::from_str(blob).map_err(|e| e.to_string())?;
                let file = path.join(name);
                let len = fs::metadata(&file)
                    .map_err(|e| map_snapshot_io_error(e, name))?
                    .len();
                checkout_bytes = checkout_bytes.saturating_add(len);
                if let Some(&expected_size) = verified_existing.get(&oid) {
                    if expected_size != len {
                        return Err(snapshot_changed_error(name, false));
                    }
                } else if let Some((_, _, expected_size, duplicates)) = missing_small.get_mut(&oid)
                {
                    if *expected_size != len {
                        return Err(snapshot_changed_error(name, false));
                    }
                    duplicates.push((name.clone(), file));
                } else if odb.exists(oid) {
                    let (size, kind) = odb.read_header(oid).map_err(|e| e.to_string())?;
                    if kind != git2::ObjectType::Blob || size as u64 != len {
                        return Err(snapshot_changed_error(name, false));
                    }
                    verified_existing.insert(oid, size as u64);
                } else if len <= 8 * 1024 * 1024 {
                    missing_small.insert(oid, (name.clone(), file, len, Vec::new()));
                } else {
                    let file_host = crate::native::host_path(&file);
                    let stored = workspace::git(
                        path,
                        &[
                            "--git-dir",
                            metadata.to_str().ok_or("Invalid graph metadata path")?,
                            "hash-object",
                            "-w",
                            "--no-filters",
                            "--",
                            file_host.to_str().ok_or("Invalid file path")?,
                        ],
                    )?;
                    let stored = git2::Oid::from_str(&stored).map_err(|e| e.to_string())?;
                    if stored != oid {
                        return Err(snapshot_changed_error(name, false));
                    }
                    verified_existing.insert(oid, len);
                }
                let executable = if cfg!(unix) {
                    mode & 0o111 != 0
                } else if let Some(tree) = &old_tree {
                    tree.get_path(Path::new(name))
                        .is_ok_and(|entry| entry.filemode() == 0o100755)
                } else if let Some(old_index) = &old_index {
                    old_index
                        .get_path(Path::new(name), 0)
                        .and_then(|entry| {
                            // Preserve the old byte-exact lookup even if libgit2's
                            // ignore-case index finds a differently spelled entry.
                            // Only that uncommon collision needs a linear search.
                            if entry.path == name.as_bytes() {
                                Some(entry)
                            } else {
                                old_index.iter().find(|entry| entry.path == name.as_bytes())
                            }
                        })
                        .is_some_and(|entry| entry.mode == 0o100755)
                } else {
                    false
                };
                (oid, if executable { 0o100755 } else { 0o100644 })
            }
            Entry::Link { target, .. } => {
                checkout_bytes = checkout_bytes.saturating_add(target.value.len() as u64);
                (
                    repository
                        .blob(target.value.as_bytes())
                        .map_err(|e| e.to_string())?,
                    0o120000,
                )
            }
        };
        index
            .add(&git2::IndexEntry {
                ctime: git2::IndexTime::new(0, 0),
                mtime: git2::IndexTime::new(0, 0),
                dev: 0,
                ino: 0,
                mode,
                uid: 0,
                gid: 0,
                file_size: 0,
                id: oid,
                flags: 0,
                flags_extended: 0,
                path: name.as_bytes().to_vec(),
            })
            .map_err(|e| e.to_string())?;
    }
    if !missing_small.is_empty() {
        write_missing_blobs(metadata, &repository, missing_small)?;
    }
    let tree = index
        .write_tree_to(&repository)
        .map_err(|e| e.to_string())?;
    let tree_hex = tree.to_string();
    if update_index {
        workspace::record_checkout_bytes(&tree_hex, checkout_bytes);
        workspace::git(
            path,
            &[
                "--git-dir",
                metadata.to_str().ok_or("Invalid graph metadata path")?,
                "--work-tree",
                path.to_str().ok_or("Invalid project root")?,
                "read-tree",
                &tree_hex,
            ],
        )?;
    }
    Ok(tree_hex)
}

type MissingBlobEntry = (String, PathBuf, u64, Vec<(String, PathBuf)>);

fn write_missing_blobs_fast_import(
    metadata: &Path,
    missing: &BTreeMap<git2::Oid, MissingBlobEntry>,
) -> Result<(), SourceError> {
    use std::io::Write;
    const BATCH_ENTRIES: usize = 512;
    const BATCH_BYTES: usize = 16 * 1024 * 1024;
    let metadata_text = metadata.to_str().ok_or("Invalid graph metadata path")?;
    let args = [
        "--git-dir",
        metadata_text,
        "fast-import",
        "--quiet",
        "--done",
    ];
    let mut input = Vec::new();
    let mut count = 0usize;
    let mut payload = 0usize;
    let flush = |input: &mut Vec<u8>, count: &mut usize, payload: &mut usize| -> Result<(), String> {
        if *count == 0 {
            return Ok(());
        }
        input.extend_from_slice(b"done\n");
        workspace::git_bytes(metadata, &args, None, Some(input))?;
        input.clear();
        *count = 0;
        *payload = 0;
        Ok(())
    };
    for (oid, (rel_name, file, expected_len, duplicates)) in missing {
        let bytes = fs::read(file).map_err(|e| map_snapshot_io_error(e, rel_name))?;
        if bytes.len() as u64 != *expected_len
            || git2::Oid::hash_object(git2::ObjectType::Blob, &bytes)
                .map_err(|e| e.to_string())?
                != *oid
        {
            return Err(snapshot_changed_error(rel_name, false));
        }
        for (dup_name, duplicate) in duplicates {
            let dup_bytes = fs::read(duplicate).map_err(|e| map_snapshot_io_error(e, dup_name))?;
            if dup_bytes.len() as u64 != *expected_len
                || git2::Oid::hash_object(git2::ObjectType::Blob, &dup_bytes)
                    .map_err(|e| e.to_string())?
                    != *oid
            {
                return Err(snapshot_changed_error(dup_name, false));
            }
        }
        if count >= BATCH_ENTRIES || (count > 0 && payload + bytes.len() > BATCH_BYTES) {
            flush(&mut input, &mut count, &mut payload)?;
        }
        write!(&mut input, "blob\ndata {}\n", bytes.len()).map_err(|e| e.to_string())?;
        input.extend_from_slice(&bytes);
        input.push(b'\n');
        count += 1;
        payload += bytes.len();
    }
    flush(&mut input, &mut count, &mut payload).map_err(Into::into)
}

fn write_missing_blobs(
    metadata: &Path,
    repository: &git2::Repository,
    missing: BTreeMap<git2::Oid, MissingBlobEntry>,
) -> Result<(), SourceError> {
    const PACK_IMPORT_THRESHOLD: usize = 512;
    if missing.len() >= PACK_IMPORT_THRESHOLD {
        return write_missing_blobs_fast_import(metadata, &missing);
    }
    const PARALLEL_BLOB_THRESHOLD: usize = 32;
    let threads = std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(1)
        .min(4);
    let write_one = |repo: &git2::Repository,
                     oid: git2::Oid,
                     rel_name: &str,
                     file: &Path,
                     expected_len: u64,
                     duplicates: &[(String, PathBuf)]|
     -> Result<(), SourceError> {
        let bytes = fs::read(file).map_err(|e| map_snapshot_io_error(e, rel_name))?;
        if bytes.len() as u64 != expected_len {
            return Err(snapshot_changed_error(rel_name, false));
        }
        let stored = repo.blob(&bytes).map_err(|e| e.to_string())?;
        if stored != oid {
            return Err(snapshot_changed_error(rel_name, false));
        }
        for (dup_name, duplicate) in duplicates {
            let dup_bytes = fs::read(duplicate).map_err(|e| map_snapshot_io_error(e, dup_name))?;
            if dup_bytes.len() as u64 != expected_len
                || git2::Oid::hash_object(git2::ObjectType::Blob, &dup_bytes)
                    .map_err(|e| e.to_string())?
                    != oid
            {
                return Err(snapshot_changed_error(dup_name, false));
            }
        }
        Ok(())
    };
    if threads <= 1 || missing.len() < PARALLEL_BLOB_THRESHOLD {
        for (oid, (rel_name, file, expected_len, duplicates)) in missing {
            write_one(repository, oid, &rel_name, &file, expected_len, &duplicates)?;
        }
        return Ok(());
    }
    let objects_dir = metadata.join("objects");
    let mut fanouts = std::collections::BTreeSet::new();
    for oid in missing.keys() {
        let hex = oid.to_string();
        fanouts.insert(hex[..2].to_string());
    }
    for prefix in fanouts {
        fs::create_dir_all(objects_dir.join(prefix)).map_err(|e| e.to_string())?;
    }
    let items: Vec<(git2::Oid, String, PathBuf, u64, Vec<(String, PathBuf)>)> = missing
        .into_iter()
        .map(|(oid, (rel_name, file, len, duplicates))| (oid, rel_name, file, len, duplicates))
        .collect();
    let results: Vec<std::sync::OnceLock<Result<(), SourceError>>> = (0..items.len())
        .map(|_| std::sync::OnceLock::new())
        .collect();
    let next = std::sync::atomic::AtomicUsize::new(0);
    std::thread::scope(|scope| {
        let handles: Vec<_> = (0..threads)
            .map(|_| {
                let items = &items;
                let results = &results;
                let next = &next;
                scope.spawn(move || -> Result<(), String> {
                    let repo = git2::Repository::open(metadata).map_err(|e| e.to_string())?;
                    loop {
                        let idx = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        let Some((oid, rel_name, file, expected_len, duplicates)) = items.get(idx)
                        else {
                            break;
                        };
                        let res = write_one(&repo, *oid, rel_name, file, *expected_len, duplicates);
                        let failed = res.is_err();
                        let _ = results[idx].set(res);
                        if failed {
                            break;
                        }
                    }
                    Ok(())
                })
            })
            .collect();
        let mut worker_err = None;
        for handle in handles {
            match handle.join() {
                Ok(Ok(())) => {}
                Ok(Err(err)) if worker_err.is_none() => worker_err = Some(err),
                Ok(Err(_)) => {}
                Err(_) if worker_err.is_none() => {
                    worker_err = Some("Project blob writer panicked".to_string());
                }
                Err(_) => {}
            }
        }
        if let Some(err) = worker_err {
            return Err(err);
        }
        Ok(())
    })?;
    for slot in &results {
        if let Some(Err(error)) = slot.get() {
            return Err(error.clone());
        }
    }
    if results.iter().any(|slot| slot.get().is_none()) {
        return Err("Project blob writer left an unwritten object".into());
    }
    Ok(())
}

/// Inspect the project exactly as a full source snapshot would, so a caller can
/// derive the identity and the recorded view from one scan.
#[cfg(test)]
pub(crate) fn inspect_source_scoped(source: &Path, exclusions: &[String]) -> Result<View, String> {
    inspect_scoped(source, source, exclusions)
}

/// Inspect the project and retain ephemeral stat signatures from the initial
/// scan so post-copy consistency verification can skip re-hashing unchanged old
/// files.
pub(crate) fn inspect_source_scoped_with_stats(
    source: &Path,
    exclusions: &[String],
) -> Result<SourceInspection, SourceError> {
    let cutoff = FileStatKey::safe_cutoff(std::time::SystemTime::now());
    let (view, stats) = inspect_scoped_with_stats(source, source, exclusions, None, cutoff)?;
    Ok(SourceInspection { view, stats })
}
/// Source edits and terminal heads can diverge after a node forks. Compare their
/// supplemental metadata against their recorded common ancestor; otherwise a
/// node that never saw a new source directory looks like it deleted it.
pub(crate) fn composition_base(
    source: &Path,
    base: &str,
    parents: &[String],
) -> Result<String, String> {
    let mut heads = vec![base];
    for parent in parents {
        if !heads.contains(&parent.as_str()) {
            heads.push(parent);
        }
    }
    if heads.len() < 2 {
        return Ok(base.into());
    }
    let mut args = vec!["merge-base", "--octopus", "--all"];
    args.extend(heads);
    let common = workspace::repository_git(source, &args)?;
    let mut candidates = common.lines();
    if let (Some(head), None) = (candidates.next(), candidates.next()) {
        if has_record(source, head) {
            return Ok(head.into());
        }
    }
    Err("Missing or ambiguous common project-view evidence; refusing to discard source or node metadata during publication".into())
}
fn binding(path: &Path) -> Result<PathBuf, String> {
    Ok(crate::workspace_state::root(path)?.join("project-view"))
}
pub(crate) fn is_bound(path: &Path) -> bool {
    binding(path).is_ok_and(|file| {
        fs::symlink_metadata(file).is_ok_and(|metadata| {
            metadata.is_file() && !crate::workspace_symlinks::is_link(&metadata)
        })
    })
}
pub(crate) fn owner(path: &Path) -> Option<&Path> {
    path.ancestors().find(|path| is_bound(path))
}
pub(crate) fn validate_bound(path: &Path, source: &Path) -> Result<(), String> {
    let binding = binding(path)?;
    let root = crate::workspace_state::root(path)?;
    let missing = "Private workspace has no source-equivalent view; start a new Run (existing workspace retained)";
    // A missing process root leaves a workspace just as unbound as a missing
    // binding file. Report it as such instead of an unrelated OS path error.
    crate::path_safety::real_child_path(&root, &binding, true)
        .map_err(|_| missing.to_string())?
        .ok_or_else(|| missing.to_string())?;
    let bytes = fs::read(binding).map_err(|_| missing.to_string())?;
    let key = crate::path_identity::path_key(source);
    if bytes != key.as_bytes() {
        return Err("Private workspace project binding changed".into());
    }
    Ok(())
}
fn ready(path: &Path) -> Result<PathBuf, String> {
    Ok(crate::workspace_state::root(path)?.join("project-ready"))
}
pub(crate) fn clear_ready(path: &Path) -> Result<(), String> {
    let file = ready(path)?;
    if file.exists() {
        fs::remove_file(&file).map_err(|e| e.to_string())?;
    }
    Ok(())
}
fn mark_ready(path: &Path) -> Result<(), String> {
    mark_ready_at(path, &workspace::git(path, &["rev-parse", "HEAD"])?)
}
fn mark_ready_at(path: &Path, head: &str) -> Result<(), String> {
    use std::io::Write;
    if workspace::git(path, &["rev-parse", "HEAD"])? != head {
        return Err("Workspace HEAD changed before its complete-view gate was published".into());
    }
    let file = ready(path)?;
    let root = crate::workspace_state::root(path)?;
    crate::path_safety::real_child_path(&root, &file, true)?;
    // A stopped write must leave either the old complete gate or the new one,
    // never a truncated marker that loses the previous preparation evidence.
    let pending = file.with_extension(format!("pending-{}", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut output = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&pending)
            .map_err(|e| e.to_string())?;
        output
            .write_all(head.as_bytes())
            .map_err(|e| e.to_string())?;
        output.sync_all().map_err(|e| e.to_string())?;
        drop(output);
        crate::path_identity::replace_file(&pending, &file).map_err(|e| e.to_string())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&pending);
    }
    result
}
fn read_ready(path: &Path, source: &Path) -> Result<String, String> {
    validate_bound(path, source)?;
    crate::workspace::private_git_dir(path)
        .ok_or("Private project view is missing its graph Git metadata; retry preparation")?;
    let file = ready(path)?;
    let root = crate::workspace_state::root(path)?;
    crate::path_safety::real_child_path(&root, &file, true)?
        .ok_or("Private project preparation did not pass its complete-view gate")?;
    fs::read_to_string(file)
        .map_err(|_| "Private project preparation did not pass its complete-view gate".into())
}
pub(crate) fn validate_ready(path: &Path, source: &Path) -> Result<(), String> {
    if read_ready(path, source)? != workspace::git(path, &["rev-parse", "HEAD"])? {
        return Err("Project view preparation is incomplete for the current graph input".into());
    }
    validate_git_bindings(path)
}
fn save_ready_exclusions(path: &Path, exclusions: &[String]) -> Result<(), String> {
    let Ok(root) = crate::workspace_state::root(path) else {
        return Ok(());
    };
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let file = root.join("project-exclusions");
    crate::path_safety::real_child_path(&root, &file, true)?;
    let bytes = serde_json::to_vec(exclusions).map_err(|e| e.to_string())?;
    let pending = file.with_extension(format!("pending-{}", uuid::Uuid::new_v4()));
    let result = fs::write(&pending, &bytes)
        .and_then(|()| crate::path_identity::replace_file(&pending, &file))
        .map_err(|e| e.to_string());
    if result.is_err() {
        let _ = fs::remove_file(&pending);
    }
    result
}

fn load_ready_exclusions(path: &Path) -> Vec<String> {
    let Ok(root) = crate::workspace_state::root(path) else {
        return Vec::new();
    };
    let file = root.join("project-exclusions");
    let Ok(Some(real)) = crate::path_safety::real_child_path(&root, &file, true) else {
        return Vec::new();
    };
    fs::read(real)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Vec<String>>(&bytes).ok())
        .unwrap_or_default()
}

/// Build a project view from an observation the caller just verified instead of
/// immediately rescanning the same unchanged workspace.
fn assemble_view(
    path: &Path,
    source: &Path,
    entries: &BTreeMap<String, Entry>,
    hardlinks: &crate::workspace_links::Topology,
) -> Result<View, String> {
    assemble_view_with_repositories(path, source, entries, hardlinks, &BTreeMap::new(), &[])
}

fn assemble_view_with_repositories(
    path: &Path,
    source: &Path,
    entries: &BTreeMap<String, Entry>,
    hardlinks: &crate::workspace_links::Topology,
    nested_templates: &BTreeMap<String, View>,
    exclusions: &[String],
) -> Result<View, String> {
    let mut repositories = BTreeMap::new();
    for (relative, child_template) in nested_templates {
        if !child_template.hardlinks.is_empty() {
            return Err("Nested hardlinks require full inspection".into());
        }
        let child_path = path.join(relative);
        let prefix = format!("{relative}/");
        let child_tracked = workspace::project_tracked_paths(&child_path);
        let child_tracked_index = workspace::TrackedPathIndex::new(&child_path, &child_tracked);
        let mut child_entries = BTreeMap::new();
        for (key, entry) in entries {
            let Some(stripped) = key.strip_prefix(&prefix) else {
                continue;
            };
            if workspace::collection_excluded_with_index_hint(
                &child_path,
                Path::new(stripped),
                &child_tracked_index,
                exclusions,
                Some(matches!(entry, Entry::Directory { .. })),
            ) {
                continue;
            }
            child_entries.insert(stripped.to_string(), entry.clone());
        }
        // Parent and child repositories have independent `.gitignore` and
        // tracked-path sets (for example a parent ignoring `target/` while a
        // submodule tracks or keeps files under `sub/target/`). Fall back to
        // full inspection whenever slicing the parent's entries diverges from
        // the recorded nested repository entries.
        if child_entries.len() != child_template.entries.len()
            || !child_entries.keys().eq(child_template.entries.keys())
        {
            return Err("Nested repository entries require full inspection".into());
        }
        let child_view = assemble_view_with_repositories(
            &child_path,
            &source.join(relative),
            &child_entries,
            &crate::workspace_links::Topology::default(),
            &child_template.repositories,
            exclusions,
        )?;
        repositories.insert(relative.clone(), child_view);
    }
    let excluded_git_dirs =
        nested_git_exclusions(path, repositories.keys().map(String::as_str))?;
    let (git_entries, git_file, git_link, git_config, git_files, git_global) =
        inspect_git_with_stats(path, &excluded_git_dirs, None, None, None)
            .map_err(SourceError::into_message)?;
    let root = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    let git_file_metadata = if git_file {
        let file = path.join(".git");
        let metadata = fs::symlink_metadata(&file).map_err(|e| e.to_string())?;
        Some((
            mode(&metadata),
            crate::workspace_metadata::capture(&file, &metadata)?,
        ))
    } else {
        None
    };
    let git_link_metadata = if git_link {
        let file = path.join(".git");
        let metadata = fs::symlink_metadata(&file).map_err(|e| e.to_string())?;
        Some((
            mode(&metadata),
            crate::workspace_metadata::capture(&file, &metadata)?,
        ))
    } else {
        None
    };
    let mut view = View {
        schema: VIEW_SCHEMA,
        source: crate::path_identity::path_key(path),
        root_mode: mode(&root),
        root_extra: crate::workspace_metadata::capture(path, &root)?,
        entries: entries.clone(),
        hardlinks: hardlinks.clone(),
        repositories,
        git_entries,
        git_file,
        git_file_metadata,
        git_link,
        git_link_metadata,
        git_config,
        git_files,
        git_global,
    };
    set_source_keys(&mut view, source);
    Ok(view)
}

fn node_view(
    path: &Path,
    source: &Path,
    exclusions: &[String],
) -> Result<Option<(View, Option<PathBuf>)>, String> {
    Ok(node_view_with_stats(path, source, exclusions, None, false)?
        .map(|(view, inherited, _)| (view, inherited)))
}

fn node_view_with_stats(
    path: &Path,
    source: &Path,
    exclusions: &[String],
    reuse: Option<&SourceInspection>,
    capture_stats: bool,
) -> Result<Option<(View, Option<PathBuf>, Option<SourceStatSnapshot>)>, String> {
    if is_bound(path) {
        validate_bound(path, source)?;
        if path.join(".git").exists()
            && !workspace::git(path, &["diff", "--name-only", "--diff-filter=U"])?.is_empty()
        {
            return Err("Unresolved project Git conflicts remain".into());
        }
        let cutoff = capture_stats
            .then(|| FileStatKey::safe_cutoff(std::time::SystemTime::now()))
            .flatten();
        let (mut view, stats) = inspect_scoped_with_stats(
            path,
            path,
            exclusions,
            reuse.map(|previous| (&previous.view, &previous.stats)),
            cutoff,
        )
        .map_err(SourceError::into_message)?;
        set_source_keys(&mut view, source);
        return Ok(Some((view, None, capture_stats.then_some(stats))));
    }
    // Host-only public API/fixture checkouts have graph Git, not agent Git.
    // Carry the recorded source project Git, never that internal database.
    let base = match workspace::git(path, &["rev-parse", "refs/pi-n/base"]) {
        Ok(base) => base,
        Err(_) => return Ok(None),
    };
    if !has_record(source, &base) {
        return Ok(None);
    }
    let record = record_path(source, &base)?;
    let mut view = load(&record)?;
    view.entries.clear();
    let tracked = workspace::project_tracked_paths(path);
    view.hardlinks = scan_scoped_with_links(
        path,
        Path::new(""),
        &mut view.entries,
        false,
        path,
        exclusions,
        &tracked,
        None,
    )?;
    // Do not reuse nested repository evidence recorded from another state:
    // a host-only/fixture checkout can still advance its nested worktrees.
    view.repositories = nested_repository_views(path)?;
    set_source_keys(&mut view, source);
    Ok(Some((view, Some(record), None)))
}

fn reject_undeliverable_special_changes(
    path: &Path,
    source: &Path,
    observed: &View,
    observed_identity: &str,
) -> Result<Option<(String, bool)>, String> {
    if !is_bound(path) {
        return Ok(None);
    }
    let Ok(base) = workspace::git(path, &["rev-parse", "refs/pi-n/base"]) else {
        return Ok(None);
    };
    if !has_record(source, &base) {
        return Ok(None);
    }
    let record = record_path(source, &base)?;
    let metadata = fs::symlink_metadata(&record).map_err(|e| e.to_string())?;
    if !metadata.is_dir() || crate::workspace_symlinks::is_link(&metadata) {
        return Err("Invalid project-view record directory".into());
    }
    let recorded = load(&record)?;
    let is_special = |(_, entry): &(&String, &Entry)| matches!(entry, Entry::Special { .. });
    if !recorded
        .entries
        .iter()
        .filter(is_special)
        .eq(observed.entries.iter().filter(is_special))
    {
        return Err("Task changed special project entries (named pipe/device); files-only publication cannot deliver them, so this result is refused explicitly instead of dropping entries".into());
    }
    // This validation belongs only to this snapshot operation. Most nodes still
    // have their prepared base as HEAD; reuse the comparison while the slot is
    // leased instead of loading and normalizing that large record again.
    Ok(Some((
        base,
        node_view_identity(&recorded)? == observed_identity,
    )))
}

pub(crate) fn seal_prepared_scoped(
    path: &Path,
    source: &Path,
    exclusions: &[String],
    observed: Option<View>,
) -> Result<String, String> {
    let head = workspace::git(path, &["rev-parse", "HEAD"])?;
    // One inspection serves both the identity and the recorded view; the
    // worktree is unchanged by the bookkeeping below. A caller that just
    // verified this workspace hands its observation over instead of paying for
    // a second scan of the same tree.
    let observed = match observed {
        Some(view) => {
            validate_bound(path, source)?;
            if path.join(".git").exists()
                && !workspace::git(path, &["diff", "--name-only", "--diff-filter=U"])?.is_empty()
            {
                return Err("Unresolved project Git conflicts remain".into());
            }
            Some((view, None))
        }
        None => node_view(path, source, exclusions)?,
    };
    let Some((view, inherited)) = observed else {
        return Ok(head);
    };
    let record = ViewRecord::new(&view)?;
    if is_bound(path) {
        save_ready_exclusions(path, exclusions)?;
    }
    if record_matches(source, &head, &record.identity)? {
        // Reusing immutable evidence still has to finish this slot's local
        // gate (a previous process may have stopped after publishing the view).
        if is_bound(path) {
            mark_ready_at(path, &head)?;
        }
        // Native Git index stat caches do not distinguish equivalent views;
        // ACLs do. Do not require byte-identical index evidence on reuse.
        return Ok(head);
    }
    if !has_record(source, &head) {
        // A composed publication head has no view record yet. Record the
        // current view for that head instead of manufacturing a per-entry
        // commit, so every entry of one publication keeps the same code
        // reference (`code_ref == head == workspace HEAD`).
        capture_node_view(path, source, &head, record, inherited.as_deref(), true, &[])?;
        return Ok(head);
    }
    workspace::git(
        path,
        &[
            "commit",
            "--allow-empty",
            "-m",
            &format!("snapshot\n\nworkspace-view:{}", record.identity),
        ],
    )?;
    // The binding commit moved HEAD and a recorded view embeds the project Git
    // metadata, so inspect the new head instead of reusing the earlier view.
    let head = workspace::git(path, &["rev-parse", "HEAD"])?;
    capture_node_scoped(path, source, &head, exclusions, None)?;
    Ok(head)
}

#[cfg(test)]
pub(crate) fn verify_result(path: &Path, source: &Path, head: &str) -> Result<(), String> {
    verify_result_scoped(path, source, head, &[])
}

/// Remove untracked generated artifacts from the caller-owned comparison view.
/// Both verification views are freshly read and disposable, so filter in place
/// rather than deep-cloning the whole tree again at every nested repository.
/// No persisted evidence or shared/cached view is modified.
#[cfg(test)]
fn strip_generated(view: &mut View, tracked: &std::collections::BTreeSet<String>) {
    strip_generated_at(view, tracked, None);
}

fn strip_generated_at(
    view: &mut View,
    tracked: &std::collections::BTreeSet<String>,
    root: Option<&Path>,
) {
    let tracked_index = root.map(|r| workspace::TrackedPathIndex::new(r, tracked));
    let keep = |name: &str, is_dir_hint: Option<bool>| {
        let path = Path::new(name);
        let ignored_target = tracked_index
            .as_ref()
            .is_some_and(|index| index.is_ignored_target(path, is_dir_hint));
        if !crate::workspace::is_generated_artifact(path) && !ignored_target {
            return true;
        }
        if let Some(index) = &tracked_index {
            index.matches(name) || index.has_tracked_generated_descendant(name)
        } else {
            crate::workspace::tracked_path_matches(root, tracked, name)
        }
    };
    view.entries
        .retain(|name, entry| keep(name, Some(matches!(entry, Entry::Directory { .. }))));
    view.hardlinks.retain(|name| keep(name, Some(false)));
    view.repositories.retain(|name, nested| {
        if !keep(name, Some(true)) {
            return false;
        }
        strip_generated_at(nested, tracked, root);
        true
    });
}

pub(crate) fn verify_result_scoped(
    path: &Path,
    source: &Path,
    head: &str,
    exclusions: &[String],
) -> Result<(), String> {
    if !is_bound(path) || !has_record(source, head) {
        // Without recorded evidence there is nothing to compare against; a
        // stale or reclaimed head must not block a rebaseline.
        return Ok(());
    }
    let (mut current, _) =
        node_view(path, source, exclusions)?.ok_or("Missing current project view")?;
    let mut recorded = load(&record_path(source, head)?)?;
    let tracked = workspace::project_tracked_paths(path);
    strip_generated_at(&mut current, &tracked, Some(path));
    strip_generated_at(&mut recorded, &tracked, Some(path));
    if current != recorded {
        return Err("Completed project/Git metadata changed outside its recorded execution".into());
    }
    Ok(())
}

pub(crate) fn preparation_guard(path: &Path, exclusions: &[String]) -> Result<String, String> {
    // Only recorded, root-qualified managed W scopes may change during E
    // restoration. All ordinary project/Git metadata stays in this guard.
    let view = if exclusions.is_empty() {
        inspect(path)?
    } else {
        inspect_scoped(path, path, exclusions)?
    };
    let bytes = serde_json::to_vec(&view).map_err(|e| e.to_string())?;
    Ok(git2::Oid::hash_object(git2::ObjectType::Blob, &bytes)
        .map_err(|e| e.to_string())?
        .to_string())
}

/// Staging evidence retained only until this leased snapshot finishes. The base
/// comparison is already checksum-validated; a different HEAD still reads its
/// own record. No observation survives into another snapshot attempt.
pub(crate) struct StagedNodeSnapshot {
    pub(crate) identity: Option<String>,
    base_match: Option<(String, bool)>,
    pub(crate) reuse: Option<SourceInspection>,
}

impl StagedNodeSnapshot {
    pub(crate) fn record_matches(&self, source: &Path, head: &str) -> Result<bool, String> {
        if let Some((base, matches)) = &self.base_match {
            if base == head {
                return Ok(*matches);
            }
        }
        match self.identity.as_deref() {
            Some(identity) => record_matches(source, head, identity),
            None => Ok(true),
        }
    }
}

#[cfg(test)]
pub(crate) fn stage_node_snapshot(
    path: &Path,
    source: &Path,
    exclusions: &[String],
) -> Result<Option<String>, String> {
    Ok(stage_node_snapshot_with_record(path, source, exclusions)?.identity)
}

/// Inspect and stage one node snapshot while the caller holds its slot lease.
/// Unscoped staging uses the project entries just inspected for identity;
/// managed scopes retain the scoped Git collector. Post-import capture still
/// makes its independent fresh inspection.
pub(crate) fn stage_node_snapshot_with_record(
    path: &Path,
    source: &Path,
    exclusions: &[String],
) -> Result<StagedNodeSnapshot, String> {
    let observed = match node_view_with_stats(path, source, exclusions, None, true)? {
        Some((view, _, stats)) => {
            let identity = node_view_identity(&view)?;
            let base_match = reject_undeliverable_special_changes(path, source, &view, &identity)?;
            Some((identity, view, stats, base_match))
        }
        None => None,
    };
    let Some((identity, view, stats, base_match)) = observed else {
        workspace::stage_scoped_local(path, exclusions)?;
        return Ok(StagedNodeSnapshot {
            identity: None,
            base_match: None,
            reuse: None,
        });
    };
    let metadata = workspace::private_git_dir(path).unwrap_or_else(|| path.join(".git"));
    stage_project_entries(path, &metadata, &view.entries)?;
    let reuse = stats.map(|stats| SourceInspection { view, stats });
    Ok(StagedNodeSnapshot {
        identity: Some(identity),
        base_match,
        reuse,
    })
}

#[cfg(test)]
pub(crate) fn node_identity_scoped(
    path: &Path,
    source: &Path,
    exclusions: &[String],
) -> Result<Option<String>, String> {
    node_view(path, source, exclusions)?
        .map(|(view, _)| node_view_identity(&view))
        .transpose()
}
/// Recheck the private node slot (`path`), not the live source directory.
/// `source` identifies the binding and immutable evidence store; edits to its
/// working files or native Git state must not invalidate a node's handoff.
pub(crate) fn capture_node_scoped(
    path: &Path,
    source: &Path,
    head: &str,
    exclusions: &[String],
    staged_identity: Option<&str>,
) -> Result<(), String> {
    capture_node_scoped_with_reuse(path, source, head, exclusions, staged_identity, None)
}

pub(crate) fn capture_node_scoped_with_reuse(
    path: &Path,
    source: &Path,
    head: &str,
    exclusions: &[String],
    staged_identity: Option<&str>,
    reuse: Option<&SourceInspection>,
) -> Result<(), String> {
    let Some((view, inherited, _)) = node_view_with_stats(path, source, exclusions, reuse, false)?
    else {
        return if staged_identity.is_some() {
            Err(
                "Node workspace view disappeared between staging and capture; retry snapshot"
                    .into(),
            )
        } else {
            Ok(())
        };
    };
    let record = ViewRecord::new(&view)?;
    // A fresh scan alone is not verification: a new record could otherwise
    // bind changed bytes/metadata to the already-staged (older) Git tree.
    if staged_identity.is_some_and(|identity| identity != record.identity) {
        return Err("Node workspace changed between staging and capture; retry snapshot".into());
    }
    let large_files = reuse.map_or(&[][..], |input| input.stats.large_files.as_slice());
    capture_node_view(
        path,
        source,
        head,
        record,
        inherited.as_deref(),
        true,
        large_files,
    )
}

// Keep the existing on-disk tuple readable for retained merges, but never
// treat a different modification time alone as a conflict resolution.
type MergeInput = BTreeMap<String, (Option<String>, Option<u128>)>;

fn conflict_content(path: &Path) -> Result<Option<String>, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if crate::workspace_symlinks::is_link(&metadata) => {
            name_of(&fs::read_link(path).map_err(|e| e.to_string())?).map(Some)
        }
        Ok(metadata) if metadata.is_file() => git2::Oid::hash_file(git2::ObjectType::Blob, path)
            .map(|oid| Some(oid.to_string()))
            .map_err(|e| e.to_string()),
        // A Merger may resolve a file conflict by replacing the path with a
        // directory (e.g. splitting a module into `foo/index.ts`). Use a
        // NUL-prefixed sentinel that cannot collide with an OID or link target.
        Ok(metadata) if metadata.is_dir() => Ok(Some("\0dir".into())),
        Ok(_) => Err("Conflict path is not a file/link".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

pub(crate) fn merge_input_paths(path: &Path) -> Result<Vec<String>, String> {
    if !is_bound(path) {
        return Ok(Vec::new());
    }
    let proof = crate::workspace_state::process_root(path)?.join(".merge-input.json");
    let bytes = match fs::read(proof) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("Cannot read project conflict evidence: {e}")),
    };
    let before: MergeInput = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    Ok(before.into_keys().collect())
}

// This private ref keeps the original input tree alive after Git removes its
// pending-merge state. It is never imported into the user's source Git.
const MERGE_PATCH_BASE_REF: &str = "refs/pi-n/merge-patch-base";

pub(crate) fn merge_patch_base(path: &Path) -> Result<Option<String>, String> {
    let tree = workspace::git(
        path,
        &["for-each-ref", "--format=%(objectname)", MERGE_PATCH_BASE_REF],
    )?;
    Ok((!tree.is_empty()).then_some(tree))
}

pub(crate) fn clear_merge_patch_evidence(path: &Path) -> Result<(), String> {
    if workspace::has_private_git(path) {
        workspace::git(path, &["update-ref", "-d", MERGE_PATCH_BASE_REF])?;
    }
    if is_bound(path) {
        let proof = crate::workspace_state::process_root(path)?.join(".merge-input.json");
        match fs::remove_file(proof) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("Cannot clear project conflict evidence: {e}")),
        }
    }
    Ok(())
}

fn pin_merge_patch_base(path: &Path, process_root: &Path) -> Result<(), String> {
    use std::ops::Bound::{Included, Unbounded};

    // Stage 0 contains the exact auto-merged Git result, including files
    // composed from both parents. Use stage 2 (ours) on unresolved paths so
    // the synthetic conflict-marker bytes do not become the patch baseline.
    let staged = workspace::git(path, &["ls-files", "--stage", "-z"])?;
    let mut merged = BTreeMap::new();
    let mut ours = Vec::new();
    for entry in staged.split_terminator('\0') {
        let (header, name) = entry.split_once('\t').ok_or("Invalid merge index entry")?;
        let (mode, rest) = header.split_once(' ').ok_or("Invalid merge index mode")?;
        let (oid, stage) = rest.split_once(' ').ok_or("Invalid merge index stage")?;
        match stage {
            "0" => {
                merged.insert(name, (mode, oid));
            }
            "2" => ours.push((name, (mode, oid))),
            "1" | "3" => {}
            _ => return Err("Unexpected merge index stage".into()),
        }
    }
    for (name, entry) in ours {
        // A file/directory conflict must not replace an auto-merged entry
        // with an incompatible path from stage 2 in this scratch tree.
        let prefix = format!("{name}/");
        if name.match_indices('/').any(|(i, _)| merged.contains_key(&name[..i]))
            || merged
                .range::<str, _>((Included(prefix.as_str()), Unbounded))
                .next()
                .is_some_and(|(name, _)| name.starts_with(&prefix))
        {
            continue;
        }
        merged.entry(name).or_insert(entry);
    }
    let mut input = Vec::new();
    for (name, (mode, oid)) in merged {
        crate::workspace_git_index::append_index_info(&mut input, mode, oid, name);
    }
    let scratch = tempfile::Builder::new()
        .prefix("merge-patch-")
        .tempdir_in(process_root)
        .map_err(|error| error.to_string())?;
    let index = scratch.path().join("index");
    workspace::git_bytes(
        path,
        &["update-index", "-z", "--index-info"],
        Some(&index),
        Some(&input),
    )?;
    let tree = workspace::git_bytes(path, &["write-tree"], Some(&index), None)?;
    let tree = std::str::from_utf8(&tree).map_err(|error| error.to_string())?;
    workspace::git(path, &["update-ref", MERGE_PATCH_BASE_REF, tree.trim()])?;
    Ok(())
}

#[cfg(test)]
pub(crate) fn import_resolution(path: &Path) -> Result<(), ResolutionError> {
    import_resolution_scoped(path, &[])
}
pub(crate) fn import_resolution_scoped(
    path: &Path,
    exclusions: &[String],
) -> Result<(), ResolutionError> {
    accept_resolution_checked(path, false, exclusions)
}
pub(crate) fn accept_resolution_scoped(
    path: &Path,
    explicit: bool,
    exclusions: &[String],
) -> Result<(), String> {
    accept_resolution_checked(path, explicit, exclusions).map_err(|error| error.to_string())
}
fn accept_resolution_checked(
    path: &Path,
    explicit: bool,
    exclusions: &[String],
) -> Result<(), ResolutionError> {
    if !is_bound(path) {
        return Ok(());
    }
    // The Merger targets graph Git even for a plain source without .git.
    // Inspect that index before backend staging could erase unresolved entries.
    let unmerged = workspace::git(path, &["diff", "--name-only", "--diff-filter=U", "-z"])?;
    let project_git = path.join(".git").exists();
    let pending = workspace::git(path, &["rev-parse", "--verify", "MERGE_HEAD"]).is_ok();
    if !unmerged.is_empty() && !pending {
        return Err(ResolutionError::Repair(format!(
            "Merger left unresolved project conflicts: {}",
            unmerged.trim_end_matches('\0').replace('\0', ", ")
        )));
    }
    let checked_paths = if pending && !explicit {
        validate_merge_input(path, project_git, &unmerged)?
    } else {
        Vec::new()
    };
    let metadata = workspace::private_git_dir(path).ok_or("Missing private graph Git")?;
    stage_project_scoped(path, &metadata, exclusions).map_err(SourceError::into_message)?;
    // Also reject explicitly staged markers or a mere touch of the original
    // conflict. Limit this check to the actual conflict paths, not unrelated
    // inherited files (which may legitimately contain fixture markers).
    if !checked_paths.is_empty() {
        if let Some(diagnostic) = workspace::check_staged_patch(path, &checked_paths)? {
            return Err(ResolutionError::Repair(format!(
                "Resolved project files failed patch check:\n{diagnostic}"
            )));
        }
    }
    Ok(())
}

fn validate_merge_input(
    path: &Path,
    project_git: bool,
    unmerged: &str,
) -> Result<Vec<String>, ResolutionError> {
    let proof = crate::workspace_state::process_root(path)?.join(".merge-input.json");
    let evidence = match fs::read(proof) {
        Ok(bytes) => bytes,
        // Git-backed workspaces retained from before fingerprints were
        // recorded there can still resolve explicitly in the graph index.
        Err(e) if project_git && e.kind() == std::io::ErrorKind::NotFound => {
            return if unmerged.is_empty() {
                Ok(Vec::new())
            } else {
                Err(ResolutionError::Repair("Stage the remaining conflict resolutions".into()))
            };
        }
        Err(e) => return Err(format!("Cannot read project conflict evidence: {e}").into()),
    };
    let before: MergeInput = serde_json::from_slice(&evidence).map_err(|e| e.to_string())?;
    let unmerged: BTreeSet<_> = unmerged.split_terminator('\0').collect();
    for name in &unmerged {
        if !before.contains_key(*name) {
            return Err(ResolutionError::Repair(format!("Stage the resolution for {name}")));
        }
    }
    let mut unchanged_staged = Vec::new();
    for (name, (original, _)) in &before {
        if Path::new(name)
            .components()
            .any(|part| !matches!(part, std::path::Component::Normal(_)))
        {
            return Err("Unsafe conflict evidence path".into());
        }
        if conflict_content(&path.join(name))? != *original {
            // A subsequent repair can replace bytes that a failed validation
            // already staged. Do not demand a redundant git add in that case.
            continue;
        }
        if unmerged.contains(name.as_str()) {
            return Err(ResolutionError::Repair(format!(
                "Project conflict {name} has no explicit resolution; edit or delete {name}, or run git add -f -- {name} to keep it unchanged"
            )));
        }
        unchanged_staged.push(name.as_str());
    }
    if !unchanged_staged.is_empty() {
        // Removing conflict stages (e.g. git reset -- <path>) does not prove
        // that unchanged working bytes were resolved. Include untracked files
        // so an index-only removal cannot masquerade as a matching deletion.
        // Bound pathspec arguments for Windows command-line limits.
        let mut start = 0;
        while start < unchanged_staged.len() {
            let mut end = start;
            let mut bytes = 0;
            while end < unchanged_staged.len() {
                let len = 2 * unchanged_staged[end].len() + 3;
                if end > start && bytes + len > 16 * 1024 {
                    break;
                }
                bytes += len;
                end += 1;
            }
            let mut args = vec![
                "--literal-pathspecs", "ls-files", "--modified", "--deleted", "--others", "-z", "--",
            ];
            args.extend_from_slice(&unchanged_staged[start..end]);
            let unstaged = workspace::git(path, &args)?;
            if let Some(name) = unstaged.split_terminator('\0').next() {
                return Err(ResolutionError::Repair(format!(
                    "Project conflict {name} does not match its staged resolution; resolve the working file or stage unchanged content"
                )));
            }
            start = end;
        }
    }
    Ok(before.into_keys().collect())
}

#[cfg(test)]
pub(crate) fn prepare_conflicts(source: &Path, path: &Path) -> Result<(), String> {
    prepare_conflicts_scoped(source, path, &[])
}

pub(crate) fn prepare_conflicts_scoped(
    source: &Path,
    path: &Path,
    exclusions: &[String],
) -> Result<(), String> {
    let base = workspace::git(path, &["rev-parse", "refs/pi-n/base"])?;
    let parents = workspace::git(
        path,
        &[
            "for-each-ref",
            "--format=%(objectname)",
            "refs/pi-n/parents/",
        ],
    )?;
    let parent_heads: Vec<String> = parents
        .lines()
        .filter(|line| !line.is_empty())
        .map(str::to_owned)
        .collect();
    let base = composition_base(source, &base, &parent_heads)?;
    let mut inputs: Vec<String> = parent_heads
        .into_iter()
        .filter(|head| has_record(source, head))
        .collect();
    if let Ok(current) = workspace::git(path, &["rev-parse", "HEAD"]) {
        if has_record(source, &current) && !inputs.contains(&current) {
            inputs.push(current);
        }
    }
    let inputs = workspace::independent_heads(path, &inputs)?;
    prepare(source, path, &base, &inputs, exclusions, false)?;
    // The Merger uses GIT_DIR for the graph index. Mirroring its conflict
    // stages into the independent project index would leave that index
    // unmerged even after the Merger successfully resolved the graph merge.
    let conflicts = workspace::git(path, &["diff", "--name-only", "--diff-filter=U", "-z"])?;
    let before = conflicts
        .split('\0')
        .filter(|name| !name.is_empty())
        .map(|name| Ok((name.to_string(), (conflict_content(&path.join(name))?, None))))
        .collect::<Result<MergeInput, String>>()?;
    let process_root = crate::workspace_state::process_root(path)?;
    if before.is_empty() {
        workspace::git(path, &["update-ref", "-d", MERGE_PATCH_BASE_REF])?;
    } else {
        pin_merge_patch_base(path, &process_root)?;
    }
    fs::write(
        process_root.join(".merge-input.json"),
        serde_json::to_vec(&before).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())
}

#[cfg(test)]
#[path = "workspace_view_tests.rs"]
mod tests;
