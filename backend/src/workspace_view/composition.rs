//! Reconcile recorded project views and materialize or seal the composed result.

use super::{
    assemble_view, assemble_view_with_repositories, binding, clear_ready, create_special, is_bound,
    mark_ready, mode, name, remove_entry, restore_entry, save_ready_exclusions, scan_scoped,
    scan_scoped_with_links, set_mode, special_entry, validate_bound, Entry, View, VIEW_SCHEMA,
};
use super::{
    project_git::{
        compose_project_history, ensure_project_git, inspect_git, name_of, prepare_repositories,
        set_source_keys,
    },
    record::{capture_node_view, load, record_path, ViewRecord},
};
use crate::{path_safety::real_child_path, workspace};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

fn metadata_only(entry: &Entry) -> Entry {
    match entry {
        Entry::File { mode, extra, .. } => Entry::File {
            mode: *mode,
            extra: extra.clone(),
            blob: String::new(),
        },
        Entry::Link { target, extra } => Entry::Link {
            extra: extra.clone(),
            target: target.metadata(),
        },
        entry => entry.clone(),
    }
}
fn kind(entry: &Entry) -> u8 {
    match entry {
        Entry::File { .. } => 0,
        Entry::Directory { .. } => 1,
        Entry::Link { .. } => 2,
        Entry::Special { .. } => 3,
    }
}
fn choose_metadata(
    base: Option<&Entry>,
    inputs: &[Option<&Entry>],
    name: &str,
) -> Result<Option<Entry>, String> {
    let base = base.map(metadata_only);
    let mut changes = Vec::new();
    for entry in inputs {
        let entry = entry.map(metadata_only);
        if entry != base && !changes.contains(&entry) {
            changes.push(entry);
        }
    }
    if changes.len() > 1 {
        return Err(format!("Project metadata composition conflict at {name}; refusing to discard an input's permissions, streams or directory state"));
    }
    Ok(changes.pop().unwrap_or(base))
}
/// True when the already-scanned entry carries exactly the metadata a
/// `restore_entry` call would materialize for `expected` (kind, mode and full
/// metadata including the Windows security descriptor). `expected` metadata for
/// written files and created directories is captured from disk, so this is the
/// common case; composed metadata from recorded views still triggers a restore.
pub(super) fn metadata_materialized(current: Option<&Entry>, expected: &Entry) -> bool {
    let Some(current) = current else {
        return false;
    };
    match (current, expected) {
        (
            Entry::File {
                mode: a, extra: ae, ..
            },
            Entry::File {
                mode: b, extra: be, ..
            },
        )
        | (Entry::Directory { mode: a, extra: ae }, Entry::Directory { mode: b, extra: be }) => {
            a == b && ae.identical(be)
        }
        (Entry::Link { extra: ae, .. }, Entry::Link { extra: be, .. }) => ae.identical(be),
        (
            Entry::Special {
                mode: a, extra: ae, ..
            },
            Entry::Special {
                mode: b, extra: be, ..
            },
        ) => a == b && ae.identical(be),
        _ => false,
    }
}

/// Pre-indexed alias lookup for a `BTreeMap<String, Entry>` so macOS/Windows
/// case/Unicode alias lookups run in O(1) instead of O(N) per entry.
struct EntryAliasIndex<'a> {
    entries: &'a BTreeMap<String, Entry>,
    #[cfg(any(target_os = "macos", windows))]
    case_insensitive: bool,
    #[cfg(any(target_os = "macos", windows))]
    by_folded: std::collections::HashMap<String, Vec<(&'a String, &'a Entry)>>,
}

impl<'a> EntryAliasIndex<'a> {
    fn new(entries: &'a BTreeMap<String, Entry>, case_insensitive: bool) -> Self {
        #[cfg(any(target_os = "macos", windows))]
        let by_folded = {
            let mut map: std::collections::HashMap<String, Vec<(&'a String, &'a Entry)>> =
                std::collections::HashMap::with_capacity(entries.len());
            for (key, entry) in entries {
                let folded = crate::path_identity::fold_relative_path(key, case_insensitive);
                map.entry(folded).or_default().push((key, entry));
            }
            map
        };
        #[cfg(not(any(target_os = "macos", windows)))]
        let _ = case_insensitive;
        Self {
            entries,
            #[cfg(any(target_os = "macos", windows))]
            case_insensitive,
            #[cfg(any(target_os = "macos", windows))]
            by_folded,
        }
    }

    fn key_entry(&self, name: &str, expected_kind: Option<u8>) -> Option<(&'a String, &'a Entry)> {
        if let Some((key, exact)) = self.entries.get_key_value(name) {
            return expected_kind
                .is_none_or(|wanted| kind(exact) == wanted)
                .then_some((key, exact));
        }
        #[cfg(any(target_os = "macos", windows))]
        {
            if cfg!(target_os = "macos") && !self.case_insensitive && name.is_ascii() {
                return None;
            }
            let folded = crate::path_identity::fold_relative_path(name, self.case_insensitive);
            let matches = self.by_folded.get(&folded)?;
            if matches.len() != 1 {
                return None;
            }
            let (key, entry) = matches[0];
            expected_kind
                .is_none_or(|wanted| kind(entry) == wanted)
                .then_some((key, entry))
        }
        #[cfg(not(any(target_os = "macos", windows)))]
        {
            let _ = expected_kind;
            None
        }
    }

    fn entry(&self, name: &str, expected_kind: Option<u8>) -> Option<&'a Entry> {
        self.key_entry(name, expected_kind).map(|(_, entry)| entry)
    }
}

struct FoldedPathSet {
    exact: std::collections::HashSet<String>,
    #[cfg(any(target_os = "macos", windows))]
    case_insensitive: bool,
    #[cfg(any(target_os = "macos", windows))]
    folded: std::collections::HashMap<String, String>,
}

impl FoldedPathSet {
    fn new(case_insensitive: bool) -> Self {
        #[cfg(not(any(target_os = "macos", windows)))]
        let _ = case_insensitive;
        Self {
            exact: std::collections::HashSet::new(),
            #[cfg(any(target_os = "macos", windows))]
            case_insensitive,
            #[cfg(any(target_os = "macos", windows))]
            folded: std::collections::HashMap::new(),
        }
    }

    fn insert(&mut self, value: String) {
        #[cfg(any(target_os = "macos", windows))]
        {
            let folded = crate::path_identity::fold_relative_path(&value, self.case_insensitive);
            self.folded.entry(folded).or_insert_with(|| value.clone());
        }
        self.exact.insert(value);
    }

    fn contains_alias(&self, name: &str) -> bool {
        if self.exact.contains(name) {
            return true;
        }
        #[cfg(any(target_os = "macos", windows))]
        {
            if cfg!(target_os = "macos") && !self.case_insensitive && name.is_ascii() {
                return false;
            }
            let folded = crate::path_identity::fold_relative_path(name, self.case_insensitive);
            self.folded.contains_key(&folded)
        }
        #[cfg(not(any(target_os = "macos", windows)))]
        false
    }

    fn canonical_alias(&self, name: &str) -> Option<&str> {
        if let Some(exact) = self.exact.get(name) {
            return Some(exact.as_str());
        }
        #[cfg(any(target_os = "macos", windows))]
        {
            if cfg!(target_os = "macos") && !self.case_insensitive && name.is_ascii() {
                return None;
            }
            let folded = crate::path_identity::fold_relative_path(name, self.case_insensitive);
            self.folded.get(&folded).map(String::as_str)
        }
        #[cfg(not(any(target_os = "macos", windows)))]
        None
    }
}

fn choose_alias_spelling_indexed(
    base_index: &EntryAliasIndex<'_>,
    input_indices: &[EntryAliasIndex<'_>],
    name: &str,
    expected_kind: Option<u8>,
) -> Result<String, String> {
    let base_name = base_index
        .key_entry(name, expected_kind)
        .map(|(key, _)| key.as_str());
    let mut changed = Vec::new();
    for index in input_indices {
        if let Some((input_key, _)) = index.key_entry(name, expected_kind) {
            let input_key = input_key.as_str();
            if Some(input_key) != base_name && !changed.contains(&input_key) {
                changed.push(input_key);
            }
        }
    }
    if changed.len() > 1 {
        return Err(format!(
            "Project path spelling composition conflict at {name}; refusing to discard an input's rename"
        ));
    }
    if base_name.is_some()
        && !changed.is_empty()
        && input_indices
            .iter()
            .any(|index| index.key_entry(name, None).is_none())
    {
        return Err(format!(
            "Project path deletion conflicts with rename at {name}; refusing to discard an input's change"
        ));
    }
    Ok(changed.pop().or(base_name).unwrap_or(name).to_string())
}

fn sorted_candidate_names<'a>(
    base_view: &'a View,
    inputs: &'a [(PathBuf, View)],
    wanted_kind: Option<u8>,
) -> Vec<&'a str> {
    let mut seen = std::collections::BTreeSet::new();
    for (name, entry) in base_view
        .entries
        .iter()
        .chain(inputs.iter().flat_map(|(_, view)| view.entries.iter()))
    {
        if wanted_kind.is_none_or(|expected| kind(entry) == expected) {
            seen.insert((Path::new(name).components().count(), name.as_str()));
        }
    }
    seen.into_iter().map(|(_, name)| name).collect()
}

fn resolve_parent_alias_prefix_indexed(name: &str, canonical_dirs: &FoldedPathSet) -> String {
    let mut out = PathBuf::new();
    let mut changed = false;
    let parts: Vec<_> = Path::new(name).components().collect();
    for (index, part) in parts.iter().enumerate() {
        out.push(part.as_os_str());
        if index + 1 < parts.len() {
            if let Ok(prefix) = name_of(&out) {
                if let Some(canonical) = canonical_dirs.canonical_alias(&prefix) {
                    if canonical != prefix {
                        out = PathBuf::from(canonical);
                        changed = true;
                    }
                }
            }
        }
    }
    if changed {
        name_of(&out).unwrap_or_else(|_| name.to_string())
    } else {
        name.to_string()
    }
}

fn choose_directory_entry_indexed(
    base_index: &EntryAliasIndex<'_>,
    input_indices: &[EntryAliasIndex<'_>],
    name: &str,
) -> Result<Option<(String, Entry)>, String> {
    let base = base_index.entry(name, Some(1));
    let candidates: Vec<_> = input_indices
        .iter()
        .map(|index| index.entry(name, Some(1)))
        .collect();
    let metadata = choose_metadata(base, &candidates, name)?;
    let chosen_name = choose_alias_spelling_indexed(base_index, input_indices, name, Some(1))?;
    Ok(metadata.map(|entry| (chosen_name, entry)))
}

#[cfg(any(target_os = "macos", windows))]
fn reconcile_tree_aliases(
    root: &Path,
    targets: &std::collections::BTreeSet<String>,
    actual: &mut BTreeMap<String, Entry>,
    materialized: &mut std::collections::BTreeSet<String>,
    case_insensitive: bool,
) -> Result<(), String> {
    let mut ordered: Vec<(usize, String)> = targets
        .iter()
        .map(|entry| (Path::new(entry).components().count(), entry.clone()))
        .collect();
    ordered.sort();
    let mut by_folded: std::collections::HashMap<String, Vec<String>> =
        std::collections::HashMap::with_capacity(actual.len());
    for candidate in actual.keys() {
        let folded = crate::path_identity::fold_relative_path(candidate, case_insensitive);
        by_folded.entry(folded).or_default().push(candidate.clone());
    }
    for (_, wanted) in ordered {
        if actual.contains_key(&wanted) {
            continue;
        }
        let wanted_parent = Path::new(&wanted).parent();
        let wanted_depth = Path::new(&wanted).components().count();
        let folded_wanted = crate::path_identity::fold_relative_path(&wanted, case_insensitive);
        let Some(candidates) = by_folded.get(&folded_wanted) else {
            continue;
        };
        let mut alias: Option<String> = None;
        let mut ambiguous = false;
        for candidate in candidates {
            if Path::new(candidate).components().count() != wanted_depth {
                continue;
            }
            if Path::new(candidate).parent() == wanted_parent {
                if alias.is_some() {
                    ambiguous = true;
                    break;
                }
                alias = Some(candidate.clone());
            }
        }
        if ambiguous {
            continue;
        }
        let Some(alias_key) = alias else {
            continue;
        };
        if targets.contains(&alias_key) {
            continue;
        }
        if let Some(parent) = wanted_parent.filter(|p| !p.as_os_str().is_empty()) {
            real_child_path(root, &root.join(parent), false)?;
            let parent_path = root.join(parent);
            if let Ok(meta) = fs::metadata(&parent_path) {
                #[cfg(target_os = "macos")]
                if crate::workspace_cleanup::clear_macos_immutable_flags(&parent_path, &meta)
                    .is_ok()
                {
                    materialized.insert(name_of(parent)?);
                }
                if meta.permissions().readonly() || (cfg!(unix) && mode(&meta) & 0o200 == 0) {
                    set_mode(
                        &parent_path,
                        if cfg!(unix) { mode(&meta) | 0o700 } else { 0 },
                    )?;
                    materialized.insert(name_of(parent)?);
                }
            }
        }
        let from = root.join(&alias_key);
        #[cfg(target_os = "macos")]
        if let Ok(meta) = fs::symlink_metadata(&from) {
            if crate::workspace_cleanup::clear_macos_immutable_flags(&from, &meta).is_ok() {
                materialized.insert(wanted.clone());
            }
        }
        let to = root.join(&wanted);
        let mut hop = to.parent().unwrap_or(root).join(format!(
            ".pi-n-rename-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        while fs::symlink_metadata(&hop).is_ok() {
            hop = to.parent().unwrap_or(root).join(format!(
                ".pi-n-rename-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4()
            ));
        }
        // Two-step rename forces APFS (especially case-sensitive APFS on NFD<->NFC)
        // and HFS+/Windows filesystems to update the stored directory entry spelling.
        crate::path_identity::replace_file(&from, &hop).map_err(|e| {
            format!("Cannot normalize project path spelling from {alias_key} to {wanted}: {e}")
        })?;
        if let Err(e) = crate::path_identity::replace_file(&hop, &to) {
            let _ = crate::path_identity::replace_file(&hop, &from);
            return Err(format!(
                "Cannot normalize project path spelling from {alias_key} to {wanted}: {e}"
            ));
        }
        let prefix = format!("{alias_key}/");
        let mut updated = BTreeMap::new();
        let old = std::mem::take(actual);
        for (key, value) in old {
            if key == alias_key {
                updated.insert(wanted.clone(), value);
            } else if let Some(rest) = key.strip_prefix(&prefix) {
                updated.insert(format!("{wanted}/{rest}"), value);
            } else {
                updated.insert(key, value);
            }
        }
        *actual = updated;
        by_folded.clear();
        for candidate in actual.keys() {
            let folded = crate::path_identity::fold_relative_path(candidate, case_insensitive);
            by_folded.entry(folded).or_default().push(candidate.clone());
        }
    }
    Ok(())
}

/// True when nothing below `relative` can appear in a project view: only
/// generated artifacts (agent caches such as `__pycache__` or `.pytest_cache`),
/// untracked host metadata, and directories that are themselves unobservable
/// remain. A slot reused from an earlier execution keeps such ignored
/// leftovers because graph `checkout -f` only rewrites tracked files, so their
/// enclosing directory is the one entry the scan records and no composed view can
/// ever carry.
pub(super) fn view_unobservable(
    root: &Path,
    relative: &Path,
    tracked: &workspace::TrackedPathIndex<'_>,
) -> Result<bool, String> {
    for item in fs::read_dir(root.join(relative)).map_err(|e| e.to_string())? {
        let item = item.map_err(|e| e.to_string())?;
        let child = relative.join(item.file_name());
        let child_name = name(&child)?;
        let reserved_or_generated = workspace::is_generated_artifact(&child)
            || workspace::is_reserved_pi_n_runtime_path(&child)
            || tracked.is_ignored_target(&child, None);
        let host_meta = workspace::is_host_metadata(&child_name);
        if (reserved_or_generated || host_meta)
            && !tracked.matches(&child_name)
            && !(reserved_or_generated && tracked.has_tracked_generated_descendant(&child_name))
        {
            continue;
        }
        let metadata = fs::symlink_metadata(root.join(&child)).map_err(|e| e.to_string())?;
        if !metadata.is_dir() || crate::workspace_symlinks::is_link(&metadata) {
            return Ok(false);
        }
        if !view_unobservable(root, &child, tracked)? {
            return Ok(false);
        }
    }
    Ok(true)
}
/// Serialize only the files referenced by `topology.aliases` (typically 0 or a
/// handful), instead of JSON-encoding every regular file in the repository.
fn hardlink_signatures(
    expected: &BTreeMap<String, Entry>,
    topology: &crate::workspace_links::Topology,
) -> Result<BTreeMap<String, String>, String> {
    let mut signatures = BTreeMap::new();
    for name in topology.aliased_paths() {
        if signatures.contains_key(name) {
            continue;
        }
        if let Some(entry @ Entry::File { .. }) = expected.get(name) {
            signatures.insert(
                name.to_string(),
                serde_json::to_string(entry).map_err(|e| e.to_string())?,
            );
        }
    }
    Ok(signatures)
}

/// Restore freshly checked-out entries. Regular-file/link/special leaves are
/// independent when no hardlinks share an inode, so large trees restore them in
/// parallel before restoring directories bottom-up (preserving read-only dirs).
fn restore_fresh_entries(
    path: &Path,
    expected: &BTreeMap<String, Entry>,
    no_hardlinks: bool,
) -> Result<(), String> {
    const PARALLEL_RESTORE_THRESHOLD: usize = 256;
    let threads = std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(1)
        .min(4);
    if !no_hardlinks || threads <= 1 || expected.len() < PARALLEL_RESTORE_THRESHOLD {
        for (name, entry) in expected.iter().rev() {
            restore_entry(&path.join(name), entry)
                .map_err(|error| format!("Cannot restore project metadata for {name}: {error}"))?;
        }
        return Ok(());
    }
    let mut leaves: Vec<(&String, &Entry)> = Vec::new();
    let mut dirs: Vec<(&String, &Entry)> = Vec::new();
    for (name, entry) in expected.iter().rev() {
        if matches!(entry, Entry::Directory { .. }) {
            dirs.push((name, entry));
        } else {
            leaves.push((name, entry));
        }
    }
    if leaves.len() < PARALLEL_RESTORE_THRESHOLD {
        for (name, entry) in leaves {
            restore_entry(&path.join(name), entry)
                .map_err(|error| format!("Cannot restore project metadata for {name}: {error}"))?;
        }
    } else {
        let errors: Vec<std::sync::OnceLock<Result<(), String>>> = (0..leaves.len())
            .map(|_| std::sync::OnceLock::new())
            .collect();
        let next = std::sync::atomic::AtomicUsize::new(0);
        std::thread::scope(|scope| {
            let handles: Vec<_> = (0..threads)
                .map(|_| {
                    let leaves = &leaves;
                    let errors = &errors;
                    let next = &next;
                    scope.spawn(move || loop {
                        let idx = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        let Some((name, entry)) = leaves.get(idx) else {
                            break;
                        };
                        let res = restore_entry(&path.join(name), entry).map_err(|error| {
                            format!("Cannot restore project metadata for {name}: {error}")
                        });
                        let failed = res.is_err();
                        let _ = errors[idx].set(res);
                        if failed {
                            break;
                        }
                    })
                })
                .collect();
            let mut panicked = false;
            for handle in handles {
                if handle.join().is_err() {
                    panicked = true;
                }
            }
            if panicked {
                Err("Project metadata restore worker failed".to_string())
            } else {
                Ok(())
            }
        })?;
        for slot in &errors {
            if let Some(Err(error)) = slot.get() {
                return Err(error.clone());
            }
        }
        if errors.iter().any(|slot| slot.get().is_none()) {
            return Err("Project metadata restore worker left an entry unfinished".into());
        }
    }
    for (name, entry) in dirs {
        restore_entry(&path.join(name), entry)
            .map_err(|error| format!("Cannot restore project metadata for {name}: {error}"))?;
    }
    Ok(())
}

/// Read a Git blob in-process via libgit2 for SHA-1 repositories, avoiding
/// spawning one `git cat-file` subprocess per symlink or changed file.
fn read_blob_fast(
    odb: Option<&git2::Odb<'_>>,
    cwd: &Path,
    git_dir: Option<&Path>,
    oid: &str,
) -> Result<Vec<u8>, String> {
    if oid.len() == 40 {
        if let Some(odb) = odb {
            if let Ok(id) = git2::Oid::from_str(oid) {
                if let Ok(object) = odb.read(id) {
                    return Ok(object.data().to_vec());
                }
            }
        }
    }
    if let Some(dir) = git_dir {
        workspace::git_bytes(
            cwd,
            &[
                "--git-dir",
                dir.to_str().ok_or("Invalid Git metadata path")?,
                "cat-file",
                "blob",
                oid,
            ],
            None,
            None,
        )
    } else {
        workspace::git_bytes(cwd, &["cat-file", "blob", oid], None, None)
    }
}

/// Finish a brand-new base checkout from the already validated immutable view.
/// Git has just materialized the exact recorded tree into an empty private slot,
/// so hashing every regular file again only repeats the checkout proof. Native
/// metadata, links, hardlinks and nested repositories still need reconstruction.
fn prepare_fresh_base_checkout(
    source: &Path,
    path: &Path,
    record: &Path,
    view: &View,
    exclusions: &[String],
) -> Result<Option<View>, String> {
    let tracked = workspace::project_tracked_paths(path);
    let tracked_index = workspace::TrackedPathIndex::new(path, &tracked);
    for (name, entry) in view.entries.iter().rev() {
        let is_dir = matches!(entry, Entry::Directory { .. });
        if workspace::collection_excluded_with_index_hint(
            path,
            Path::new(name),
            &tracked_index,
            exclusions,
            Some(is_dir),
        ) {
            let target = path.join(name);
            if fs::symlink_metadata(&target).is_ok() {
                remove_entry(path, &tracked, entry, &target)?;
            }
        }
    }
    let expected: BTreeMap<_, _> = view
        .entries
        .iter()
        .filter(|(name, entry)| {
            !workspace::collection_excluded_with_index_hint(
                path,
                Path::new(name),
                &tracked_index,
                exclusions,
                Some(matches!(entry, Entry::Directory { .. })),
            )
        })
        .map(|(name, entry)| (name.clone(), entry.clone()))
        .collect();
    for (name, entry) in &expected {
        if let Entry::Link { target, .. } = entry {
            let target_path = path.join(name);
            // Git has already created this recorded leaf link. materialize checks
            // its real parent and safely replaces the leaf; real_child_path would
            // reject the valid symlink before it can be rebound into the workspace.
            crate::workspace_symlinks::materialize(path, &target_path, target)?;
        }
    }
    for (name, entry) in &expected {
        let target = path.join(name);
        match entry {
            Entry::Directory { .. } => {
                real_child_path(path, &target, false)?;
                fs::create_dir_all(&target).map_err(|e| e.to_string())?;
            }
            Entry::Special {
                special,
                mode: special_mode,
                device,
                ..
            } => {
                real_child_path(path, &target, true)?;
                let same = fs::symlink_metadata(&target)
                    .ok()
                    .and_then(|metadata| special_entry(&metadata))
                    .is_some_and(|(kind, value)| kind == special && value == *device);
                if !same {
                    if fs::symlink_metadata(&target).is_ok() {
                        remove_entry(path, &tracked, entry, &target)?;
                    }
                    create_special(&target, special, *special_mode, *device)?;
                }
            }
            Entry::File { .. } | Entry::Link { .. } => {}
        }
    }
    let (topology, signatures) = if view.hardlinks.is_empty() {
        (crate::workspace_links::Topology::default(), BTreeMap::new())
    } else {
        let files: std::collections::BTreeSet<String> = expected
            .iter()
            .filter(|(_, entry)| matches!(entry, Entry::File { .. }))
            .map(|(name, _)| name.clone())
            .collect();
        let topology = crate::workspace_links::compose(&view.hardlinks, &[], &files)?;
        let signatures = hardlink_signatures(&expected, &topology)?;
        (topology, signatures)
    };
    crate::workspace_links::restore(path, &topology, &signatures)?;
    restore_fresh_entries(path, &expected, topology.is_empty())?;
    let root = Entry::Directory {
        mode: view.root_mode,
        extra: view.root_extra.clone(),
    };
    restore_entry(path, &root)?;
    prepare_repositories(path, path, record, view, &[])?;
    let observed = assemble_view_with_repositories(
        path,
        source,
        &expected,
        &topology,
        &view.repositories,
        exclusions,
    )
    .ok();
    save_ready_exclusions(path, exclusions)?;
    mark_ready(path)?;
    Ok(observed)
}

/// Only project blobs and real user Git cross this boundary. The final recursive
/// comparison is a launch gate, not filtered tool output or an ignore policy.
/// Returns the verified project view of the prepared workspace when it could be
/// assembled from the comparison this pass already performed, so the caller's
/// seal does not rescan the same unchanged tree. `None` means the caller must
/// inspect the workspace itself (nested repositories need their own passes).
pub(crate) fn prepare(
    source: &Path,
    path: &Path,
    base: &str,
    parents: &[String],
    exclusions: &[String],
    fresh_base_checkout: bool,
) -> Result<Option<View>, String> {
    let base_view = load(&record_path(source, base)?)?;
    let mut inputs = Vec::new();
    for head in parents {
        let record = record_path(source, head)?;
        // A parent whose evidence was reclaimed (for example a stale snapshot
        // commit that only existed in a deleted shadow) has no project view to
        // compose and must not block the rebaseline; the base already carries
        // its published content.
        if !record.join("view.json").is_file() {
            continue;
        }
        inputs.push((record.clone(), load(&record)?));
    }
    let (record, view) = inputs
        .last()
        .cloned()
        .unwrap_or((record_path(source, base)?, base_view.clone()));
    if view.source != crate::path_identity::path_key(source)
        || inputs
            .iter()
            .any(|(_, view)| view.source != base_view.source)
    {
        return Err("Project view belongs to another source".into());
    }
    if inputs
        .iter()
        .any(|(_, input)| input.git_entries.is_some() != view.git_entries.is_some())
    {
        return Err("Conflicting inherited Git creation/deletion; refusing to silently choose a project view".into());
    }
    if !is_bound(path) {
        if path.join(".git").exists() {
            return Err("Refusing to replace an existing project Git view".into());
        }
        crate::workspace_state::prepare(path)?;
        fs::write(binding(path)?, &view.source).map_err(|e| e.to_string())?;
    } else {
        validate_bound(path, source)?;
    }
    clear_ready(path)?;
    ensure_project_git(path, path, &record, &view)?;
    compose_project_history(path, &inputs)?;
    if view.git_entries.is_some() && base_view.git_entries.is_some() {
        let indices: Vec<_> = inputs
            .iter()
            .map(|(record, _)| record.join("git"))
            .collect();
        crate::workspace_git_index::compose(
            path,
            &record_path(source, base)?.join("git"),
            &indices,
            &record.join("git"),
        )?;
    }
    if fresh_base_checkout {
        return prepare_fresh_base_checkout(source, path, &record, &base_view, exclusions)
            .map_err(|error| format!("Cannot prepare fresh Graph base checkout: {error}"));
    }
    let conflict = workspace::git(path, &["rev-parse", "--verify", "MERGE_HEAD"]).is_ok();
    let tracked = workspace::project_tracked_paths(path);
    let mut actual = BTreeMap::new();
    scan_scoped(
        path,
        Path::new(""),
        &mut actual,
        false,
        path,
        exclusions,
        &tracked,
    )?;
    let mut expected = BTreeMap::new();
    // Entries this pass writes, links or recreates get fresh OS metadata that
    // the scan above could not observe (for example writing clears a read-only
    // bit, and a recreated special/link starts from inherited metadata). Their
    // pre-change scan entry is not proof a restore is unnecessary, so they are
    // excluded from the skip below and always materialized.
    let volume_case_insensitive = if cfg!(target_os = "macos") {
        crate::path_identity::case_insensitive_volume(path)
    } else {
        cfg!(windows)
    };
    let tracked_index = workspace::TrackedPathIndex::new(path, &tracked);
    let base_index = EntryAliasIndex::new(&base_view.entries, volume_case_insensitive);
    let input_indices: Vec<EntryAliasIndex<'_>> = inputs
        .iter()
        .map(|(_, view)| EntryAliasIndex::new(&view.entries, volume_case_insensitive))
        .collect();
    let graph_repo = workspace::private_git_dir(path)
        .and_then(|dir| git2::Repository::open(dir).ok())
        .or_else(|| git2::Repository::open(path).ok());
    let graph_odb = graph_repo.as_ref().and_then(|repo| repo.odb().ok());
    let mut materialized = std::collections::BTreeSet::new();
    if conflict {
        // Conflict marker bytes are task composition state, not HEAD bytes.
        expected.extend(
            actual
                .iter()
                .filter(|(_, entry)| !matches!(entry, Entry::Directory { .. }))
                .map(|(name, entry)| (name.clone(), entry.clone())),
        );
    } else {
        let raw = workspace::git(path, &["ls-tree", "-r", "-z", "HEAD"])?;
        let mut parsed_entries = Vec::new();
        for item in raw.split('\0').filter(|s| !s.is_empty()) {
            let (header, name) = item.split_once('\t').ok_or("Invalid graph tree entry")?;
            let fields: Vec<_> = header.split_whitespace().collect();
            if fields.len() != 3 || fields[1] != "blob" {
                return Err("Workspace capability gap: Gitlink/submodule needs recursive private preparation".into());
            }
            if Path::new(name).components().any(|part| {
                !matches!(part, std::path::Component::Normal(_)) || part.as_os_str() == ".git"
            }) {
                return Err("Unsafe graph project path".into());
            }
            // A recorded tree may still carry generated artifacts from before
            // this policy; skip them here so the comparison matches the scan.
            if workspace::collection_excluded_with_index(
                path,
                Path::new(name),
                &tracked_index,
                exclusions,
            ) {
                continue;
            }
            parsed_entries.push((fields[0], fields[2], name));
        }
        #[cfg(any(target_os = "macos", windows))]
        {
            let mut reconcile_targets = std::collections::BTreeSet::new();
            for &(_, _, entry_name) in &parsed_entries {
                reconcile_targets.insert(entry_name.to_string());
                let mut parent = Path::new(entry_name).parent();
                while let Some(dir) = parent.filter(|dir| !dir.as_os_str().is_empty()) {
                    reconcile_targets.insert(name_of(dir)?);
                    parent = dir.parent();
                }
            }
            reconcile_tree_aliases(
                path,
                &reconcile_targets,
                &mut actual,
                &mut materialized,
                volume_case_insensitive,
            )?;
        }
        for (entry_mode, entry_oid, name) in parsed_entries {
            let target = path.join(name);
            if entry_mode == "120000" {
                let data = read_blob_fast(graph_odb.as_ref(), path, None, entry_oid)?;
                let target_name = String::from_utf8(data).map_err(|_| "Non-UTF-8 project link")?;
                let baseline = base_index.entry(name, Some(2));
                let candidates = input_indices
                    .iter()
                    .map(|index| index.entry(name, Some(2)))
                    .collect::<Vec<_>>();
                let template = choose_metadata(baseline, &candidates, name)?
                    .or_else(|| {
                        actual
                            .get(name)
                            .filter(|entry| matches!(entry, Entry::Link { .. }))
                            .cloned()
                    })
                    .ok_or("Missing recorded native project link metadata")?;
                let Entry::Link { mut target, extra } = template else {
                    return Err("Invalid project link evidence".into());
                };
                target.value = target_name;
                crate::workspace_symlinks::materialize(path, &path.join(name), &target)?;
                materialized.insert(name.to_string());
                expected.insert(name.into(), Entry::Link { target, extra });
            } else {
                // The view's blob identity is the SHA-1 content hash that
                // `scan_scoped` records, so a SHA-1 graph tree's `ls-tree` OID is
                // already that identity: reuse it and skip reading unchanged
                // bytes, which otherwise spawned one `git cat-file` per project
                // file on every preparation pass. A SHA-256 tree reports a
                // different OID, so its bytes are still read and hashed to keep
                // the recorded identity comparable.
                let mut cached = None;
                let blob = if entry_oid.len() == 40 {
                    entry_oid.to_string()
                } else {
                    let data = read_blob_fast(graph_odb.as_ref(), path, None, entry_oid)?;
                    let hash = git2::Oid::hash_object(git2::ObjectType::Blob, &data)
                        .map_err(|e| e.to_string())?
                        .to_string();
                    cached = Some(data);
                    hash
                };
                let unchanged = matches!(actual.get(name), Some(Entry::File { blob: current, .. }) if current == &blob);
                if !unchanged {
                    // Check parent chain first; a recorded directory/link at
                    // `target` itself is safely unlinked below before writing.
                    if let Some(parent) = target.parent().filter(|parent| *parent != path) {
                        real_child_path(path, parent, false)?;
                    }
                    let data = match cached {
                        Some(data) => data,
                        None => read_blob_fast(graph_odb.as_ref(), path, None, entry_oid)?,
                    };
                    if let Some(existing) = actual.get(name) {
                        if !matches!(existing, Entry::File { .. }) {
                            remove_entry(path, &tracked, existing, &target)?;
                        }
                    }
                    real_child_path(path, &target, true)?;
                    if let Ok(metadata) = fs::metadata(&target) {
                        #[cfg(target_os = "macos")]
                        crate::workspace_cleanup::clear_macos_immutable_flags(&target, &metadata)
                            .map_err(|e| e.to_string())?;
                        if metadata.permissions().readonly() {
                            set_mode(
                                &target,
                                if cfg!(unix) {
                                    mode(&metadata) | 0o600
                                } else {
                                    0
                                },
                            )?;
                        }
                    }
                    fs::write(&target, &data).map_err(|e| e.to_string())?;
                    materialized.insert(name.to_string());
                }
                // An unchanged file's bytes and OS metadata are exactly what the
                // scan above already recorded, so reuse that capture instead of
                // re-reading ACLs/extended attributes for every project file.
                // Rewritten entries are re-observed below, and the complete
                // comparison that gates readiness re-reads the whole workspace.
                if unchanged {
                    expected.insert(name.into(), actual[name].clone());
                    continue;
                }
                let metadata = fs::symlink_metadata(&target).map_err(|e| e.to_string())?;
                expected.insert(
                    name.into(),
                    Entry::File {
                        blob,
                        mode: mode(&metadata),
                        extra: crate::workspace_metadata::capture(&target, &metadata)?,
                    },
                );
            }
        }
    }
    let mut directory_names = std::collections::BTreeSet::new();
    let mut expected_aliases = FoldedPathSet::new(volume_case_insensitive);
    for name in expected.keys() {
        expected_aliases.insert(name.clone());
        let mut parent = Path::new(name).parent();
        while let Some(path) = parent.filter(|path| !path.as_os_str().is_empty()) {
            directory_names.insert(name_of(path)?);
            parent = path.parent();
        }
    }
    let mut canonical_dirs = FoldedPathSet::new(volume_case_insensitive);
    for dir in &directory_names {
        canonical_dirs.insert(dir.clone());
    }
    for name in sorted_candidate_names(&base_view, &inputs, Some(1)) {
        // A recorded view may still carry generated-artifact directories from
        // before an exclusion-policy update; skip them here so `expected`
        // matches `scan_scoped_with_links`.
        if workspace::collection_excluded_with_index_hint(
            path,
            Path::new(name),
            &tracked_index,
            exclusions,
            Some(true),
        ) {
            continue;
        }
        if canonical_dirs.contains_alias(name) || expected_aliases.contains_alias(name) {
            continue;
        }
        if let Some((chosen_name, directory)) =
            choose_directory_entry_indexed(&base_index, &input_indices, name)?
        {
            let resolved_name = resolve_parent_alias_prefix_indexed(&chosen_name, &canonical_dirs);
            if workspace::collection_excluded_with_index_hint(
                path,
                Path::new(&resolved_name),
                &tracked_index,
                exclusions,
                Some(true),
            ) {
                continue;
            }
            canonical_dirs.insert(resolved_name.clone());
            expected_aliases.insert(resolved_name.clone());
            expected.entry(resolved_name).or_insert(directory);
        }
    }
    for name in &directory_names {
        if expected.contains_key(name) {
            continue;
        }
        let target = path.join(name);
        real_child_path(path, &target, false)?;
        fs::create_dir_all(&target).map_err(|e| e.to_string())?;
        let metadata = fs::metadata(&target).map_err(|e| e.to_string())?;
        expected_aliases.insert(name.clone());
        expected.insert(
            name.clone(),
            Entry::Directory {
                mode: mode(&metadata),
                extra: crate::workspace_metadata::capture(&target, &metadata)?,
            },
        );
    }
    let special_names: std::collections::BTreeSet<String> = base_view
        .entries
        .iter()
        .chain(inputs.iter().flat_map(|(_, view)| view.entries.iter()))
        .filter(|(_, entry)| matches!(entry, Entry::Special { .. }))
        .map(|(name, _)| name.clone())
        .chain(
            inputs
                .last()
                .into_iter()
                .flat_map(|(_, view)| view.entries.iter())
                .filter(|(name, entry)| {
                    matches!(entry, Entry::Special { .. })
                        && base_index.entry(name, None).is_none()
                })
                .map(|(name, _)| name.clone()),
        )
        .collect();
    for name in special_names {
        if workspace::collection_excluded_with_index(
            path,
            Path::new(&name),
            &tracked_index,
            exclusions,
        ) {
            continue;
        }
        if expected_aliases.contains_alias(&name) || canonical_dirs.contains_alias(&name) {
            continue;
        }
        let values: Vec<Option<Entry>> = input_indices
            .iter()
            .map(|index| index.entry(&name, Some(3)).cloned())
            .collect();
        if values.len() > 1 && values.iter().any(|value| *value != values[0]) {
            return Err(format!(
                "Project special-entry composition conflict at {name}; no task input's file type is discarded"
            ));
        }
        let selected = match values.last() {
            Some(value) => value.clone(),
            None => base_index.entry(&name, Some(3)).cloned(),
        };
        if let Some(entry) = selected {
            let chosen_name =
                choose_alias_spelling_indexed(&base_index, &input_indices, &name, Some(3))?;
            let resolved_name = resolve_parent_alias_prefix_indexed(&chosen_name, &canonical_dirs);
            expected_aliases.insert(resolved_name.clone());
            expected.insert(resolved_name, entry);
        }
    }
    #[cfg(any(target_os = "macos", windows))]
    {
        let mut reconcile_targets = std::collections::BTreeSet::new();
        for entry_name in expected.keys() {
            reconcile_targets.insert(entry_name.clone());
            let mut parent = Path::new(entry_name).parent();
            while let Some(dir) = parent.filter(|dir| !dir.as_os_str().is_empty()) {
                reconcile_targets.insert(name_of(dir)?);
                parent = dir.parent();
            }
        }
        reconcile_tree_aliases(
            path,
            &reconcile_targets,
            &mut actual,
            &mut materialized,
            volume_case_insensitive,
        )?;
    }
    for (name, entry) in &mut expected {
        let wanted_kind = Some(kind(entry));
        let base = base_index.entry(name, wanted_kind);
        let candidates: Vec<_> = input_indices
            .iter()
            .map(|index| index.entry(name, wanted_kind))
            .collect();
        if let Some(metadata) = choose_metadata(base, &candidates, name)? {
            match (entry, metadata) {
                (
                    Entry::File { mode, extra, .. },
                    Entry::File {
                        mode: wanted_mode,
                        extra: wanted_extra,
                        ..
                    },
                )
                | (
                    Entry::Directory { mode, extra },
                    Entry::Directory {
                        mode: wanted_mode,
                        extra: wanted_extra,
                    },
                ) => {
                    *mode = wanted_mode;
                    *extra = wanted_extra;
                }
                (Entry::Link { extra, .. }, Entry::Link { extra: wanted, .. }) => *extra = wanted,
                (
                    Entry::Special { mode, extra, .. },
                    Entry::Special {
                        mode: wanted_mode,
                        extra: wanted_extra,
                        ..
                    },
                ) => {
                    // Keep the selected special entry's type/device; only its
                    // recorded metadata (mode, streams) is composed here.
                    *mode = wanted_mode;
                    *extra = wanted_extra;
                }
                _ => return Err("Project entry type changed during metadata composition".into()),
            }
        }
    }
    for (name, entry) in &expected {
        if matches!(entry, Entry::Directory { .. }) {
            real_child_path(path, &path.join(name), false)?;
            fs::create_dir_all(path.join(name)).map_err(|e| e.to_string())?;
        }
        if let Entry::Special {
            special,
            mode: special_mode,
            device,
            ..
        } = entry
        {
            let target = path.join(name);
            if let Some(parent) = target.parent().filter(|parent| *parent != path) {
                real_child_path(path, parent, false)?;
            }
            let same = fs::symlink_metadata(&target)
                .ok()
                .and_then(|metadata| special_entry(&metadata))
                .is_some_and(|(kind, value)| kind == special && value == *device);
            if !same {
                if fs::symlink_metadata(&target).is_ok() {
                    remove_entry(path, &tracked, entry, &target)?;
                }
                create_special(&target, special, *special_mode, *device)?;
                materialized.insert(name.clone());
            }
        }
    }
    let (topology, signatures) = if base_view.hardlinks.is_empty()
        && inputs.iter().all(|(_, view)| view.hardlinks.is_empty())
    {
        (crate::workspace_links::Topology::default(), BTreeMap::new())
    } else {
        let files: std::collections::BTreeSet<String> = expected
            .iter()
            .filter(|(_, entry)| matches!(entry, Entry::File { .. }))
            .map(|(name, _)| name.clone())
            .collect();
        let link_inputs = inputs
            .iter()
            .map(|(_, view)| &view.hardlinks)
            .collect::<Vec<_>>();
        let topology = crate::workspace_links::compose(&base_view.hardlinks, &link_inputs, &files)?;
        let signatures = hardlink_signatures(&expected, &topology)?;
        (topology, signatures)
    };
    crate::workspace_links::restore(path, &topology, &signatures)?;
    for (name, entry) in expected.iter().rev() {
        // Reuse the metadata captured by the scan above: an entry whose on-disk
        // metadata already matches what `restore` would write needs no ACL/
        // stream/attribute syscalls. Entries this pass rewrote are excluded so a
        // stale scan entry can never hide a needed restore. The complete
        // comparison below still gates readiness, so this only removes redundant
        // work, never verification.
        if !materialized.contains(name) && metadata_materialized(actual.get(name), entry) {
            continue;
        }
        restore_entry(&path.join(name), entry)?;
    }
    let tracked_index = workspace::TrackedPathIndex::new(path, &tracked);
    for (name, entry) in actual.iter().rev() {
        if matches!(entry, Entry::Special { .. }) && !expected.contains_key(name) {
            fs::remove_file(path.join(name)).map_err(|e| {
                format!("Cannot remove superseded special project entry at {name}: {e}")
            })?;
        }
        if matches!(entry, Entry::Directory { .. }) && !expected.contains_key(name) {
            let dir_path = path.join(name);
            let known_deleted = base_index.entry(name, None).is_some()
                || input_indices
                    .iter()
                    .any(|index| index.entry(name, None).is_some());
            if known_deleted {
                match fs::remove_dir(&dir_path) {
                    Ok(()) => {}
                    Err(_) if view_unobservable(path, Path::new(name), &tracked_index)? => {
                        crate::workspace_cleanup::remove_tree(&dir_path).map_err(|e| {
                            format!(
                                "Unrecorded files prevent project directory deletion at {name}: {e}"
                            )
                        })?;
                    }
                    Err(e) => {
                        return Err(format!(
                            "Unrecorded files prevent project directory deletion at {name}: {e}"
                        ));
                    }
                }
            } else if !expected
                .keys()
                .any(|key| workspace::scope_contains_at(path, Path::new(key), Path::new(name)))
                && view_unobservable(path, Path::new(name), &tracked_index)?
            {
                // Nothing this view could ever record is left inside, so the
                // directory is an ignored leftover of a reused slot rather than
                // unrecorded project content. Children are handled first (the
                // scan is iterated in reverse), so a nested leftover that hid
                // live entries was already refused above.
                crate::workspace_cleanup::remove_tree(&dir_path).map_err(|e| {
                    format!("Cannot remove unrecorded project directory at {name}: {e}")
                })?;
            }
        }
    }
    let base_root = Entry::Directory {
        mode: base_view.root_mode,
        extra: base_view.root_extra.clone(),
    };
    let root_inputs: Vec<_> = inputs
        .iter()
        .map(|(_, view)| Entry::Directory {
            mode: view.root_mode,
            extra: view.root_extra.clone(),
        })
        .collect();
    let root_inputs: Vec<_> = root_inputs.iter().map(Some).collect();
    let root = choose_metadata(Some(&base_root), &root_inputs, ".")?
        .ok_or("Missing project root metadata")?;
    restore_entry(path, &root)?;
    let mut verified = BTreeMap::new();
    let verified_links = scan_scoped_with_links(
        path,
        Path::new(""),
        &mut verified,
        false,
        path,
        exclusions,
        &tracked,
        None,
    )?;
    if verified != expected {
        let name = expected
            .keys()
            .chain(verified.keys())
            .find(|name| expected.get(*name) != verified.get(*name))
            .ok_or("Project view comparison could not identify the difference")?;
        let difference = match (expected.get(name), verified.get(name)) {
            (None, Some(_)) => "unexpected entry",
            (Some(_), None) => "missing entry",
            _ => "entry content, type, or metadata differs",
        };
        return Err(format!("Complete project-view comparison failed at {name:?} ({difference}); no agent may see the partially prepared workspace"));
    }
    if verified_links != topology {
        return Err("Complete project-view comparison failed (hardlink topology differs); no agent may see the partially prepared workspace".into());
    }
    prepare_repositories(path, path, &record_path(source, base)?, &base_view, &inputs)?;
    let nested = !base_view.repositories.is_empty()
        || inputs.iter().any(|(_, view)| !view.repositories.is_empty());
    let observed = if nested {
        None
    } else {
        assemble_view(path, source, &verified, &topology).ok()
    };
    save_ready_exclusions(path, exclusions)?;
    mark_ready(path)?;
    Ok(observed)
}

/// Record the composed head's project view without materializing the project
/// files. Publication delivers a tree, so the composed view is the only thing a
/// workspace was needed for besides the merge itself; composing it from the
/// recorded views keeps evidence identical while skipping the checkout, the
/// workspace scans and their verification pass.
///
/// `Ok(None)` means this state needs a real checkout (for example a nested
/// repository, special entry, hardlink, or missing metadata), and the caller
/// falls back to the materialized composition and its complete-view gate.
pub(crate) fn seal_composed_view(
    source: &Path,
    path: &Path,
    base: &str,
    parents: &[String],
    exclusions: &[String],
    head: &str,
) -> Result<Option<View>, String> {
    let base_view = load(&record_path(source, base)?)?;
    let mut inputs = Vec::new();
    for parent in parents {
        let record = record_path(source, parent)?;
        if !record.join("view.json").is_file() {
            continue;
        }
        inputs.push((record.clone(), load(&record)?));
    }
    // Git trees cannot represent special entries or hardlink topology. The
    // materialized path reconstructs and verifies these, including whether
    // hardlinked paths still have compatible bytes and metadata.
    let needs_checkout = |view: &View| {
        !view.repositories.is_empty()
            || !view.hardlinks.is_empty()
            || view
                .entries
                .values()
                .any(|entry| matches!(entry, Entry::Special { .. }))
    };
    if needs_checkout(&base_view) || inputs.iter().any(|(_, view)| needs_checkout(view)) {
        return Ok(None);
    }
    let (record, view) = inputs
        .last()
        .cloned()
        .unwrap_or((record_path(source, base)?, base_view.clone()));
    if view.source != crate::path_identity::path_key(source)
        || inputs
            .iter()
            .any(|(_, input)| input.source != base_view.source)
    {
        return Err("Project view belongs to another source".into());
    }
    if inputs
        .iter()
        .any(|(_, input)| input.git_entries.is_some() != view.git_entries.is_some())
    {
        return Err("Conflicting inherited Git creation/deletion; refusing to silently choose a project view".into());
    }
    if !is_bound(path) {
        if path.join(".git").exists() {
            return Err("Refusing to replace an existing project Git view".into());
        }
        crate::workspace_state::prepare(path)?;
        fs::write(binding(path)?, &view.source).map_err(|e| e.to_string())?;
    } else {
        validate_bound(path, source)?;
    }
    clear_ready(path)?;
    ensure_project_git(path, path, &record, &view)?;
    compose_project_history(path, &inputs)?;
    if view.git_entries.is_some() && base_view.git_entries.is_some() {
        let indices: Vec<_> = inputs
            .iter()
            .map(|(record, _)| record.join("git"))
            .collect();
        crate::workspace_git_index::compose(
            path,
            &record_path(source, base)?.join("git"),
            &indices,
            &record.join("git"),
        )?;
    }
    let tracked = workspace::project_tracked_paths(path);
    // The composed tree lives in the internal result commit, not in the visible
    // project history this workspace only mirrors.
    let volume_case_insensitive = if cfg!(target_os = "macos") {
        crate::path_identity::case_insensitive_volume(source)
    } else {
        cfg!(windows)
    };
    let tracked_index = workspace::TrackedPathIndex::new(path, &tracked);
    let base_index = EntryAliasIndex::new(&base_view.entries, volume_case_insensitive);
    let input_indices: Vec<EntryAliasIndex<'_>> = inputs
        .iter()
        .map(|(_, view)| EntryAliasIndex::new(&view.entries, volume_case_insensitive))
        .collect();
    let shadow_path = workspace::shadow_repo_if_exists(source)?;
    let shadow_repo = shadow_path
        .as_deref()
        .and_then(|dir| git2::Repository::open(dir).ok());
    let shadow_odb = shadow_repo.as_ref().and_then(|repo| repo.odb().ok());
    let listed = workspace::repository_git(source, &["ls-tree", "-r", "-z", head])?;
    let mut entries: BTreeMap<String, Entry> = BTreeMap::new();
    for item in listed.split('\0').filter(|item| !item.is_empty()) {
        let (header, name) = item.split_once('\t').ok_or("Invalid graph tree entry")?;
        let fields: Vec<_> = header.split_whitespace().collect();
        if fields.len() != 3 {
            return Err("Invalid graph tree entry".into());
        }
        if fields[1] != "blob" {
            return Ok(None);
        }
        if Path::new(name).components().any(|part| {
            !matches!(part, std::path::Component::Normal(_)) || part.as_os_str() == ".git"
        }) {
            return Err("Unsafe graph project path".into());
        }
        if workspace::collection_excluded_with_index_hint(
            path,
            Path::new(name),
            &tracked_index,
            exclusions,
            Some(false),
        ) {
            continue;
        }
        if fields[2].len() != 40 {
            // A SHA-256 tree reports a storage id that is not the content hash
            // this view records; materialize instead of reading every blob.
            return Ok(None);
        }
        if fields[0] == "120000" {
            let shadow = shadow_path
                .as_deref()
                .ok_or("Missing internal repository for composed project link")?;
            let data = read_blob_fast(shadow_odb.as_ref(), source, Some(shadow), fields[2])?;
            // Link targets are raw blob bytes, not line-oriented Git output:
            // whitespace (including a trailing newline) is significant.
            let target_name = String::from_utf8(data).map_err(|_| "Non-UTF-8 project link")?;
            let baseline = base_index.entry(name, Some(2));
            let candidates = input_indices
                .iter()
                .map(|index| index.entry(name, Some(2)))
                .collect::<Vec<_>>();
            let Some(template) = choose_metadata(baseline, &candidates, name)? else {
                return Ok(None);
            };
            let Entry::Link { mut target, extra } = template else {
                return Ok(None);
            };
            target.value = target_name;
            entries.insert(name.into(), Entry::Link { target, extra });
            continue;
        }
        if !matches!(fields[0], "100644" | "100755") {
            return Ok(None);
        }
        // Metadata is composed independently of content, exactly as in the
        // materialized path. In particular, a changed blob must not lose its
        // permissions/xattrs, and divergent metadata changes must fail closed.
        let baseline = base_index.entry(name, Some(0));
        let candidates = input_indices
            .iter()
            .map(|index| index.entry(name, Some(0)))
            .collect::<Vec<_>>();
        let Some(Entry::File { mode, extra, .. }) = choose_metadata(baseline, &candidates, name)?
        else {
            // Without recorded metadata only a real checkout can establish it.
            return Ok(None);
        };
        entries.insert(
            name.into(),
            Entry::File {
                blob: fields[2].to_string(),
                mode,
                extra,
            },
        );
    }
    let mut directories = std::collections::BTreeSet::new();
    let mut entry_aliases = FoldedPathSet::new(volume_case_insensitive);
    for name in entries.keys() {
        entry_aliases.insert(name.clone());
        let mut parent = Path::new(name).parent();
        while let Some(path) = parent.filter(|path| !path.as_os_str().is_empty()) {
            directories.insert(name_of(path)?);
            parent = path.parent();
        }
    }
    let mut folded_keys = std::collections::HashSet::with_capacity(entries.len() + directories.len());
    for key in entries.keys().chain(directories.iter()) {
        let folded = crate::path_identity::fold_relative_path(key, volume_case_insensitive);
        if !folded_keys.insert(folded) {
            return Ok(None);
        }
    }
    // Git omits empty directories. Compose every recorded directory, not just
    // the ancestors of files present in the result tree.
    let mut canonical_dirs = FoldedPathSet::new(volume_case_insensitive);
    for dir in &directories {
        canonical_dirs.insert(dir.clone());
    }
    let mut recorded_directories = std::collections::BTreeSet::new();
    for name in sorted_candidate_names(&base_view, &inputs, Some(1)) {
        if workspace::collection_excluded_with_index_hint(
            path,
            Path::new(name),
            &tracked_index,
            exclusions,
            Some(true),
        ) {
            continue;
        }
        if !canonical_dirs.contains_alias(name) && !entry_aliases.contains_alias(name) {
            let chosen_name =
                choose_alias_spelling_indexed(&base_index, &input_indices, name, Some(1))?;
            let resolved_name = resolve_parent_alias_prefix_indexed(&chosen_name, &canonical_dirs);
            if workspace::collection_excluded_with_index_hint(
                path,
                Path::new(&resolved_name),
                &tracked_index,
                exclusions,
                Some(true),
            ) {
                continue;
            }
            canonical_dirs.insert(resolved_name.clone());
            recorded_directories.insert(resolved_name);
        }
    }
    for name in directories.union(&recorded_directories) {
        if entry_aliases.contains_alias(name) {
            continue;
        }
        let baseline = base_index.entry(name, Some(1));
        let candidates = input_indices
            .iter()
            .map(|index| index.entry(name, Some(1)))
            .collect::<Vec<_>>();
        match choose_metadata(baseline, &candidates, name)? {
            Some(directory @ Entry::Directory { .. }) => {
                entry_aliases.insert(name.clone());
                entries.insert(name.clone(), directory);
            }
            Some(_) => return Err("Project entry type changed during metadata composition".into()),
            None if directories.contains(name) => {
                // A synthetic parent has no recorded mode/ACL; let the actual
                // checkout determine and verify its filesystem metadata.
                return Ok(None);
            }
            None => {}
        }
    }
    let hardlinks = crate::workspace_links::Topology::default();
    let base_root = Entry::Directory {
        mode: base_view.root_mode,
        extra: base_view.root_extra.clone(),
    };
    let root_inputs: Vec<_> = inputs
        .iter()
        .map(|(_, view)| Entry::Directory {
            mode: view.root_mode,
            extra: view.root_extra.clone(),
        })
        .collect();
    let root_inputs: Vec<_> = root_inputs.iter().map(Some).collect();
    let root = choose_metadata(Some(&base_root), &root_inputs, ".")?
        .ok_or("Missing project root metadata")?;
    let (root_mode, root_extra) = match root {
        Entry::Directory { mode, extra } => (mode, extra),
        _ => return Err("Invalid project root metadata".into()),
    };
    let (git_entries, git_file, git_link, git_config, git_files, git_global) = inspect_git(path)?;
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
    let mut composed = View {
        schema: VIEW_SCHEMA,
        source: crate::path_identity::path_key(path),
        root_mode,
        root_extra,
        entries,
        hardlinks,
        repositories: BTreeMap::new(),
        git_entries,
        git_file,
        git_file_metadata,
        git_link,
        git_link_metadata,
        git_config,
        git_files,
        git_global,
    };
    set_source_keys(&mut composed, source);
    capture_node_view(
        path,
        source,
        head,
        ViewRecord::new(&composed)?,
        None,
        false,
        &[],
    )?;
    Ok(Some(composed))
}
