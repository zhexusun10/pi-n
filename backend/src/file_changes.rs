//! Authoritative file-change tracking across Git snapshots, live working trees,
//! and execution/planning tool-call transcripts (`write`, `edit`, `bash`).

use crate::model::{Execution, Snapshot};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileChangeItem {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    /// "added" | "modified" | "deleted" | "renamed"
    pub status: String,
    #[serde(default)]
    pub additions: usize,
    #[serde(default)]
    pub deletions: usize,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_running: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub nodes: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub execution_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// Deterministic revision of the file's changed content (Git OIDs, working
    /// tree content fingerprint, or transcript edit hash) so UI diff caches
    /// invalidate when content changes with identical line counts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_version: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileChangeSummary {
    /// Some tool effects or net counts could not be established.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub incomplete: bool,
    pub files: Vec<FileChangeItem>,
    pub total_files: usize,
    pub added_count: usize,
    pub modified_count: usize,
    pub deleted_count: usize,
    pub renamed_count: usize,
    pub total_additions: usize,
    pub total_deletions: usize,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_running: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_file_path: Option<String>,
}

impl FileChangeSummary {
    pub fn is_empty(&self) -> bool {
        !self.incomplete
            && self.files.is_empty()
            && !self.is_running
            && self.active_file_path.is_none()
    }

    fn with_incomplete(mut self, incomplete: bool) -> Self {
        self.incomplete = incomplete;
        self
    }

    pub fn from_files(
        files: Vec<FileChangeItem>,
        is_running: bool,
        active_file_path: Option<String>,
    ) -> Self {
        let mut added_count = 0;
        let mut modified_count = 0;
        let mut deleted_count = 0;
        let mut renamed_count = 0;
        let mut total_additions = 0;
        let mut total_deletions = 0;
        for item in &files {
            match item.status.as_str() {
                "added" => added_count += 1,
                "deleted" => deleted_count += 1,
                "renamed" => renamed_count += 1,
                _ => modified_count += 1,
            }
            total_additions += item.additions;
            total_deletions += item.deletions;
        }
        let total_files = files.len();
        Self {
            incomplete: false,
            files,
            total_files,
            added_count,
            modified_count,
            deleted_count,
            renamed_count,
            total_additions,
            total_deletions,
            is_running,
            active_file_path,
        }
    }
}

#[derive(Default)]
struct LogCacheState {
    revision: u64,
    /// A successful cold parse, including an empty result, at this log cursor.
    scanned: Option<(usize, bool)>,
}

type CacheToken = (u64, u64, u64);

/// Captured together with the authoritative Snapshot while its Run is locked.
/// A reader must not attach a freshly sampled cache token to an older snapshot.
pub(crate) struct WarmFence {
    run_id: String,
    logs: HashMap<String, CacheToken>,
    planning: Option<(String, CacheToken)>,
}

type RunEntryKey = (String, String);

/// Group entries by Run so capture and eviction never traverse another Run's rows.
struct RunEntries<V>(HashMap<String, HashMap<String, V>>);

impl<V> Default for RunEntries<V> {
    fn default() -> Self {
        Self(HashMap::new())
    }
}

impl<V> RunEntries<V> {
    fn for_run(&self, run: &str) -> Option<&HashMap<String, V>> {
        self.0.get(run)
    }

    fn get(&self, (run, id): &RunEntryKey) -> Option<&V> {
        self.for_run(run)?.get(id)
    }

    fn get_mut(&mut self, (run, id): &RunEntryKey) -> Option<&mut V> {
        self.0.get_mut(run)?.get_mut(id)
    }

    fn contains_key(&self, key: &RunEntryKey) -> bool {
        self.get(key).is_some()
    }

    fn entry(&mut self, (run, id): RunEntryKey) -> std::collections::hash_map::Entry<'_, String, V> {
        self.0.entry(run).or_default().entry(id)
    }

    fn insert(&mut self, (run, id): RunEntryKey, value: V) {
        self.0.entry(run).or_default().insert(id, value);
    }

    fn remove(&mut self, (run, id): &RunEntryKey) -> Option<V> {
        let entries = self.0.get_mut(run)?;
        let removed = entries.remove(id);
        if entries.is_empty() {
            self.remove_run(run);
        }
        removed
    }

    fn remove_run(&mut self, run: &str) {
        self.0.remove(run);
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum WorkspaceWriterKey {
    Execution { run: String, id: String },
    Planning { run: String, id: String },
    Publication { run: String },
}

impl WorkspaceWriterKey {
    fn run_id(&self) -> &str {
        match self {
            Self::Execution { run, .. }
            | Self::Planning { run, .. }
            | Self::Publication { run } => run,
        }
    }
}

struct ActiveWorkspaceWriter {
    root: PathBuf,
    excluded: Option<PathBuf>,
    shared: bool,
}

fn normalized_writer_root(path: &str) -> Option<PathBuf> {
    if path.is_empty() {
        return None;
    }
    let key = crate::path_identity::path_key(Path::new(path));
    (!key.is_empty()).then(|| PathBuf::from(key))
}

fn normalized_writer_excluded(root: &Path, data_root: Option<&Path>) -> Option<PathBuf> {
    let key = crate::path_identity::path_key(data_root?);
    if key.is_empty() {
        return None;
    }
    let excluded = PathBuf::from(key);
    (excluded.starts_with(root) && excluded != root).then_some(excluded)
}

fn writers_overlap(left: &ActiveWorkspaceWriter, right: &ActiveWorkspaceWriter) -> bool {
    let left_in_right = left.root.starts_with(&right.root)
        && right
            .excluded
            .as_deref()
            .is_none_or(|excluded| !left.root.starts_with(excluded));
    let right_in_left = right.root.starts_with(&left.root)
        && left
            .excluded
            .as_deref()
            .is_none_or(|excluded| !right.root.starts_with(excluded));
    left_in_right || right_in_left
}

#[derive(Default)]
struct FileChangesCache {
    /// Invalidation fences cold readers that are parsing outside the Run lock.
    epoch: u64,
    run_epochs: HashMap<String, u64>,
    planning_revisions: RunEntries<u64>,
    log_state: RunEntries<LogCacheState>,
    /// Keyed by `(run_id, execution_id)` -> log-derived summary
    log_changes: RunEntries<FileChangeSummary>,
    /// Keyed by `(run_id, execution_id)` -> git-derived summary
    git_changes: RunEntries<FileChangeSummary>,
    /// Keyed by `run_id` -> publication git diff summary (`base..publication.head`)
    publication_changes: HashMap<String, FileChangeSummary>,
    /// Keyed by `(run_id, planning_id)` -> planner log-derived summary
    planning_changes: RunEntries<FileChangeSummary>,
    /// Verified bash rows of settled executions, applied over their log rows on
    /// every read and save. A settled execution's bash claims are checked once;
    /// later commits or unrelated edits must not change its recorded history.
    frozen: RunEntries<bash_verify::FrozenRows>,
    /// Live incremental parse state for streaming execution logs.
    live: RunEntries<LiveEntry>,
    /// Same, for streaming Planner turns (writes before any node runs).
    planning_live: RunEntries<LiveEntry>,
    /// Physical Git state captured before source-direct executions run.
    direct_baselines: RunEntries<DirectBaseline>,
    direct_previews: RunEntries<Arc<direct_preview::Previews>>,
    direct_snapshot_starts: RunEntries<direct_snapshot::Start>,
    direct_snapshots: RunEntries<Arc<direct_snapshot::Report>>,
    /// Active Pi^n writers per canonical physical directory across all Runs.
    /// Overlapping writers taint in-flight whole-workspace Direct snapshots so
    /// concurrent runs fall back to per-tool evidence instead of mixing diffs.
    active_workspace_writers: HashMap<WorkspaceWriterKey, ActiveWorkspaceWriter>,
    /// Runs whose durable sidecar is already loaded into this cache. The
    /// sidecar can be tens of MiB, so it is parsed once per process rather
    /// than on every warm call, and bounded by LRU eviction of clean runs.
    hydrated_runs: std::collections::HashSet<String>,
    /// Executions whose sidecar summary already merged their log and Git parts.
    /// Without this the warm path would re-run an expensive Git diff for every
    /// settled execution on each cold access.
    hydrated_executions: RunEntries<()>,
    access_clock: u64,
    last_accessed: HashMap<String, u64>,
    mutation_seq: HashMap<String, u64>,
    /// Writer updates wait for a successful save; a display warm cannot make
    /// them evictable after a failed save or while a save is in flight.
    dirty_runs: HashSet<String>,
    /// First-read Bash verification depends on the live source. Retry its save on warm reads.
    pending_frozen_saves: HashSet<String>,
    /// Saved or read-derived Runs, subject to the live-accumulator check.
    evictable_runs: HashSet<String>,
}

const MAX_CLEAN_HYDRATED_RUNS: usize = 16;

impl FileChangesCache {
    fn log_token(&self, key: &RunEntryKey) -> CacheToken {
        let (epoch, run_epoch) = self.run_generation(&key.0);
        (
            epoch,
            run_epoch,
            self.log_state.get(key).map_or(0, |state| state.revision),
        )
    }

    /// Combine snapshot rows with tool evidence for paths outside its coverage.
    fn execution_log_view(&self, key: &RunEntryKey) -> Option<FileChangeSummary> {
        let snapshot = self.direct_snapshots.get(key);
        if let Some(report) = snapshot.filter(|report| report.is_complete()) {
            return Some(report.summary.clone());
        }
        let fallback = self.log_changes.get(key).map(|log| match self.frozen.get(key) {
            Some(frozen) => bash_verify::apply_frozen(log, &frozen.rows, frozen.fold),
            None => log.clone(),
        });
        match (snapshot, fallback) {
            (Some(report), Some(log)) => Some(merge_summaries([
                report.summary.clone(), report.keep_uncovered(log),
            ], false)),
            (Some(report), None) => Some(report.summary.clone()),
            (None, log) => log,
        }
    }

    fn planning_token(&self, key: &RunEntryKey) -> CacheToken {
        let (epoch, run_epoch) = self.run_generation(&key.0);
        (
            epoch,
            run_epoch,
            self.planning_revisions.get(key).copied().unwrap_or(0),
        )
    }

    fn touch_run(&mut self, run_id: &str) {
        if run_id.is_empty() {
            return;
        }
        self.access_clock = self.access_clock.wrapping_add(1);
        self.last_accessed
            .insert(run_id.to_string(), self.access_clock);
    }

    // Rebuilt rows also fence a save in flight, but never clear writer dirtiness.
    fn note_rebuild(&mut self, run_id: &str) {
        if run_id.is_empty() {
            return;
        }
        let seq = self.mutation_seq.entry(run_id.to_string()).or_default();
        *seq = seq.wrapping_add(1);
        self.evictable_runs.remove(run_id);
        self.touch_run(run_id);
    }

    fn note_mutation(&mut self, run_id: &str) {
        self.note_rebuild(run_id);
        if !self.dirty_runs.contains(run_id) {
            self.dirty_runs.insert(run_id.to_string());
        }
    }

    fn begin_workspace_writer(
        &mut self,
        key: WorkspaceWriterKey,
        root: PathBuf,
        excluded: Option<PathBuf>,
    ) -> bool {
        let (previously_shared, previous_excluded) = self
            .active_workspace_writers
            .get(&key)
            .map(|existing| {
                let keep_excluded = if existing.root == root {
                    existing.excluded.clone()
                } else {
                    None
                };
                (existing.shared, keep_excluded)
            })
            .unwrap_or((false, None));
        let mut entry = ActiveWorkspaceWriter {
            root,
            excluded: excluded.or(previous_excluded),
            shared: previously_shared,
        };
        let mut tainted_executions = Vec::new();
        for (other_key, other) in &mut self.active_workspace_writers {
            if other_key == &key {
                continue;
            }
            if writers_overlap(&entry, other) {
                entry.shared = true;
                other.shared = true;
                if let WorkspaceWriterKey::Execution { run, id } = other_key {
                    tainted_executions.push((run.clone(), id.clone()));
                }
            }
        }
        if entry.shared {
            if let WorkspaceWriterKey::Execution { run, id } = &key {
                tainted_executions.push((run.clone(), id.clone()));
            }
        }
        for exec_key in tainted_executions {
            self.direct_snapshot_starts.remove(&exec_key);
        }
        let exclusive = !entry.shared;
        self.evictable_runs.remove(key.run_id());
        self.active_workspace_writers.insert(key, entry);
        exclusive
    }

    fn end_workspace_writer(&mut self, key: &WorkspaceWriterKey) {
        self.active_workspace_writers.remove(key);
    }

    fn clear_planning_writers_for_run(&mut self, run_id: &str) {
        self.active_workspace_writers.retain(|key, _| {
            !matches!(key, WorkspaceWriterKey::Planning { run, .. } if run == run_id)
        });
    }

    fn is_exclusive_execution_writer(&self, run: &str, id: &str) -> bool {
        self.active_workspace_writers
            .get(&WorkspaceWriterKey::Execution {
                run: run.to_owned(),
                id: id.to_owned(),
            })
            .is_some_and(|writer| !writer.shared)
    }

    fn has_live_entries(&self, run_id: &str) -> bool {
        self.live.for_run(run_id).is_some()
            || self.planning_live.for_run(run_id).is_some()
            || self.direct_snapshot_starts.for_run(run_id).is_some()
            || self
                .active_workspace_writers
                .keys()
                .any(|key| key.run_id() == run_id)
    }

    fn run_generation(&self, run_id: &str) -> (u64, u64) {
        (self.epoch, self.run_epochs.get(run_id).copied().unwrap_or(0))
    }

    fn evict_run(&mut self, run_id: &str) {
        let epoch = self.run_epochs.entry(run_id.to_string()).or_default();
        *epoch = epoch.wrapping_add(1);
        self.planning_revisions.remove_run(run_id);
        self.log_state.remove_run(run_id);
        self.log_changes.remove_run(run_id);
        self.frozen.remove_run(run_id);
        self.git_changes.remove_run(run_id);
        self.publication_changes.remove(run_id);
        self.planning_changes.remove_run(run_id);
        self.live.remove_run(run_id);
        self.direct_baselines.remove_run(run_id);
        self.direct_previews.remove_run(run_id);
        self.direct_snapshot_starts.remove_run(run_id);
        self.direct_snapshots.remove_run(run_id);
        self.active_workspace_writers
            .retain(|key, _| key.run_id() != run_id);
        self.planning_live.remove_run(run_id);
        self.hydrated_runs.remove(run_id);
        self.hydrated_executions.remove_run(run_id);
        self.last_accessed.remove(run_id);
        self.mutation_seq.remove(run_id);
        self.dirty_runs.remove(run_id);
        self.pending_frozen_saves.remove(run_id);
        self.evictable_runs.remove(run_id);
    }

    fn mark_persisted_if_unchanged(
        &mut self,
        run_id: &str,
        captured_seq: u64,
        captured_generation: (u64, u64),
        created_sidecar: bool,
    ) {
        if self.run_generation(run_id) == captured_generation
            && self.mutation_seq.get(run_id).copied().unwrap_or(0) == captured_seq
        {
            self.pending_frozen_saves.remove(run_id);
            if self.has_live_entries(run_id) {
                return;
            }
            if created_sidecar {
                self.hydrated_runs.insert(run_id.to_string());
            }
            self.dirty_runs.remove(run_id);
            self.allow_eviction_if_clean(run_id);
        }
    }

    fn allow_eviction_if_clean(&mut self, run_id: &str) {
        self.touch_run(run_id);
        if self.dirty_runs.contains(run_id) || self.has_live_entries(run_id) {
            return;
        }
        // Only one Run becomes evictable at a time. Mutations (including
        // installing a live accumulator) remove it from this set first.
        self.evictable_runs.insert(run_id.to_string());
        if self.evictable_runs.len() > MAX_CLEAN_HYDRATED_RUNS {
            let oldest = self
                .evictable_runs
                .iter()
                .filter(|id| id.as_str() != run_id)
                .min_by_key(|id| self.last_accessed.get(*id).copied().unwrap_or(0))
                .cloned();
            if let Some(oldest) = oldest {
                self.evict_run(&oldest);
            }
        }
    }

    fn planning_changed(&mut self, key: &RunEntryKey) {
        let revision = self.planning_revisions.entry(key.clone()).or_default();
        *revision = revision.wrapping_add(1);
        self.note_mutation(&key.0);
    }

    fn log_revised(&mut self, key: &RunEntryKey) -> &mut LogCacheState {
        let state = self.log_state.entry(key.clone()).or_default();
        state.revision = state.revision.wrapping_add(1);
        state
    }

    fn log_changed(&mut self, key: &RunEntryKey) {
        self.log_revised(key).scanned = None;
        self.note_mutation(&key.0);
    }
}

static CACHE: OnceLock<Mutex<FileChangesCache>> = OnceLock::new();

fn cache() -> &'static Mutex<FileChangesCache> {
    CACHE.get_or_init(|| Mutex::new(FileChangesCache::default()))
}

/// Revisions advance before a live writer publishes its next summary and again
/// when that summary becomes visible. Eviction gets a separate generation.
pub(crate) fn query_revision(run: &str) -> (u64, u64, u64) {
    let guard = cache().lock().unwrap_or_else(|error| error.into_inner());
    let (epoch, generation) = guard.run_generation(run);
    (
        epoch,
        generation,
        guard.mutation_seq.get(run).copied().unwrap_or_default(),
    )
}

pub fn invalidate_run(run_id: &str) {
    if let Ok(mut guard) = cache().lock() {
        guard.evict_run(run_id);
    }
}

pub fn clear_all() {
    if let Ok(mut guard) = cache().lock() {
        *guard = FileChangesCache {
            epoch: guard.epoch.wrapping_add(1),
            ..Default::default()
        };
    }
}

// Stored tool events can describe Windows workspaces on a different host.
// Select separator rules from the workspace, since a POSIX filename can
// contain literal backslashes anywhere in the name.
fn windows_workspace(root: &str) -> bool {
    cfg!(windows)
        || root.starts_with(r"\\")
        || root.starts_with("//")
        || (root.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
            && root.as_bytes().get(1) == Some(&b':'))
}

fn normalize_slashes(input: &str, windows: bool) -> String {
    if !windows {
        return input.to_owned();
    }
    let mut s = input.replace('\\', "/");
    // Strip Windows extended-length prefix (preserving UNC `//server/share`).
    if s.get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("//?/unc/"))
    {
        s = format!("//{}", &s[8..]);
    } else if let Some(rest) = s.strip_prefix("//?/") {
        s = rest.to_string();
    }
    while s.ends_with('/') && s.len() > 1 {
        s.pop();
    }
    s
}

fn strip_root_prefix(path: &str, root: &str) -> Option<String> {
    if root.is_empty() {
        return None;
    }
    let root = normalize_slashes(root, windows_workspace(root));
    let norm_root = root.trim_end_matches('/');
    if norm_root.is_empty() {
        return path.strip_prefix('/').map(str::to_owned);
    }
    if path == norm_root {
        return Some(String::new());
    }
    if let Some(rest) = path.strip_prefix(norm_root).and_then(|rest| rest.strip_prefix('/')) {
        return Some(rest.to_owned());
    }
    if norm_root.starts_with('/') && !path.starts_with('/') {
        return None;
    }
    let insensitive = crate::path_identity::case_insensitive_volume(Path::new(norm_root));
    if insensitive {
        let path_lower = path.to_lowercase();
        let root_lower = norm_root.to_lowercase();
        if path_lower == root_lower {
            return Some(String::new());
        }
        let prefix = format!("{root_lower}/");
        if path_lower.starts_with(&prefix) {
            // Case conversion can expand or shrink UTF-8 (İ, K). The
            // comparison's byte offset is not an offset into the original.
            // Slashes are unchanged, so locate the same boundary there.
            let root_slashes = norm_root.bytes().filter(|byte| *byte == b'/').count();
            let (boundary, _) = path.match_indices('/').nth(root_slashes)?;
            return Some(path[boundary + 1..].to_string());
        }
    }
    #[cfg(target_os = "macos")]
    if Path::new(path).is_absolute() && Path::new(norm_root).is_absolute() {
        let candidate = Path::new(path);
        let root = Path::new(norm_root);
        let mut candidate_parts = candidate.components();
        let mut matched_lexically = true;
        for expected in root.components() {
            let Some(actual) = candidate_parts.next() else {
                matched_lexically = false;
                break;
            };
            if actual != expected
                && crate::path_identity::macos_fold_component(
                    &actual.as_os_str().to_string_lossy(),
                    insensitive,
                ) != crate::path_identity::macos_fold_component(
                    &expected.as_os_str().to_string_lossy(),
                    insensitive,
                )
            {
                matched_lexically = false;
                break;
            }
        }
        if matched_lexically {
            return Some(candidate_parts.as_path().to_string_lossy().into_owned());
        }
        // Check outermost-first so missing leaves are not statted and inner
        // symlinks pointing back to `root` cannot swallow part of the relative path.
        let ancestors: Vec<_> = candidate.ancestors().collect();
        for ancestor in ancestors.into_iter().rev() {
            if ancestor == Path::new("/") {
                continue;
            }
            if crate::path_identity::same_path(ancestor, root) {
                return candidate
                    .strip_prefix(ancestor)
                    .ok()
                    .map(|relative| relative.to_string_lossy().into_owned());
            }
        }
    }
    None
}

/// Normalize a raw path from a tool call or Git output into a clean workspace-relative path.
pub fn normalize_workspace_path(raw: &str, worktree: &str, repository: &str) -> Option<String> {
    let windows = windows_workspace(worktree) || windows_workspace(repository);
    let raw = if windows {
        raw.strip_prefix('"').and_then(|path| path.strip_suffix('"')).unwrap_or(raw)
    } else {
        raw
    };
    let mut cleaned = normalize_slashes(raw, windows);
    if cleaned.is_empty() {
        return None;
    }

    for root in [worktree, repository] {
        if let Some(rel) = strip_root_prefix(&cleaned, root) {
            cleaned = rel;
            break;
        }
    }

    // Also strip `.pi-n-worktrees/<run>/<slot>/` if embedded in an absolute path
    if let Some(idx) = cleaned.find(".pi-n-worktrees/") {
        let after = &cleaned[idx + ".pi-n-worktrees/".len()..];
        let mut parts = after.splitn(3, '/');
        let _run = parts.next();
        let _slot = parts.next();
        if let Some(rest) = parts.next() {
            cleaned = rest.to_string();
        }
    }

    while let Some(rest) = cleaned.strip_prefix("./") {
        cleaned = rest.to_string();
    }
    // An absolute path that did not match a workspace root is external, not
    // a relative project path. Check Windows drive-relative paths on Unix too.
    if cleaned.starts_with('/')
        || cleaned.contains(":/")
        || cleaned.as_bytes().get(1) == Some(&b':')
    {
        return None;
    }
    let mut parts = Vec::new();
    for part in cleaned.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            _ => parts.push(part),
        }
    }
    let cleaned = parts.join("/");
    if cleaned.is_empty() {
        return None;
    }
    if crate::path_identity::is_runtime_metadata_path(Path::new(&cleaned)) {
        return None;
    }
    let leaf = cleaned.rsplit('/').next().unwrap_or(&cleaned);
    if leaf.eq_ignore_ascii_case(".DS_Store")
        || leaf.starts_with("._")
        || cleaned == ".git"
        || cleaned.starts_with(".git/")
    {
        return None;
    }
    Some(cleaned)
}

/// Count transcript edit fragments with the same line comparison as measured files.
pub fn count_line_changes(old_text: &str, new_text: &str) -> (usize, usize) {
    if old_text.is_empty() {
        return (new_text.lines().count(), 0);
    }
    if new_text.is_empty() {
        return (0, old_text.lines().count());
    }
    file_diff::operation_diff(old_text.as_bytes(), new_text.as_bytes(), None)
}

/// Strip `.`/`..` components without touching the filesystem, so a deleted
/// target still resolves to the directory a shell would have used.
fn normalize_lexically(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut parts: Vec<Component> = Vec::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => match parts.last() {
                Some(Component::Normal(_)) => {
                    parts.pop();
                }
                Some(Component::RootDir) | Some(Component::Prefix(_)) => {}
                _ => parts.push(component),
            },
            other => parts.push(other),
        }
    }
    let mut normalized = PathBuf::new();
    for part in parts {
        normalized.push(part.as_os_str());
    }
    normalized
}

fn unresolved_shell_word(word: &str) -> bool {
    word.is_empty()
        || word.starts_with('~')
        || word.chars().any(|character| {
            matches!(
                character,
                '$' | '`' | '*' | '?' | '[' | ']' | '{' | '}' | '<' | '>' | '|' | '&'
            )
        })
}

/// Resolve a path from a parsed shell command against that command's current
/// directory. A relative `rm`/`mv` target runs in the shell's `cd` directory,
/// which may be outside the workspace; only targets that land inside the
/// workspace may appear in the change list.
fn resolve_bash_path(
    word: &str,
    cwd: Option<&Path>,
    worktree: &str,
    repository: &str,
) -> Option<String> {
    resolve_bash_workspace_path(word, cwd, worktree, repository).filter(|path| !path.is_empty())
}

/// Resolve a path within either workspace root. An empty relative path denotes
/// the root itself, which is valid when looking up the parent of a glob.
fn resolve_bash_workspace_path(
    word: &str,
    cwd: Option<&Path>,
    worktree: &str,
    repository: &str,
) -> Option<String> {
    let candidate = resolve_shell_target(word, cwd)?;
    let candidate = normalize_slashes(&candidate.to_string_lossy(), cfg!(windows));
    for root in [worktree, repository] {
        if root.is_empty() {
            continue;
        }
        if let Some(mut rel) = strip_root_prefix(&candidate, root) {
            while let Some(rest) = rel.strip_prefix("./") {
                rel = rest.to_string();
            }
            rel = rel.trim_start_matches('/').to_string();
            if rel == "." || rel == ".." || rel.starts_with("../") {
                return None;
            }
            if crate::path_identity::is_runtime_metadata_path(Path::new(&rel)) {
                return None;
            }
            let leaf = rel.rsplit('/').next().unwrap_or(&rel);
            if leaf.eq_ignore_ascii_case(".DS_Store")
                || leaf.starts_with("._")
                || rel == ".git"
                || rel.starts_with(".git/")
            {
                return None;
            }
            return Some(rel);
        }
    }
    None
}

fn resolve_shell_target(word: &str, cwd: Option<&Path>) -> Option<PathBuf> {
    if unresolved_shell_word(word) {
        return None;
    }
    let target = Path::new(word);
    #[cfg(windows)]
    let msys = crate::native::msys_drive_path(word);
    #[cfg(windows)]
    let target = msys.as_deref().unwrap_or(target);
    let resolved = if target.is_absolute() || target.has_root() {
        target.to_path_buf()
    } else {
        cwd?.join(target)
    };
    Some(normalize_lexically(&resolved))
}

fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

fn fnv1a64_extend(mut hash: u64, bytes: &[u8]) -> u64 {
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

fn hash_hex(bytes: &[u8]) -> String {
    format!("{:016x}", fnv1a64(bytes))
}

fn combine_content_versions(left: Option<&str>, right: Option<&str>) -> Option<String> {
    match (left, right) {
        (None, None) => None,
        (Some(a), None) => Some(a.to_string()),
        (None, Some(b)) => Some(b.to_string()),
        (Some(a), Some(b)) => {
            let hash = fnv1a64_extend(fnv1a64_extend(fnv1a64(a.as_bytes()), b"\0"), b.as_bytes());
            Some(format!("m:{hash:016x}"))
        }
    }
}

fn git_blob_oid_hex(bytes: &[u8]) -> String {
    use sha1_checked::{Digest, Sha1};
    let mut hasher = Sha1::new();
    hasher.update(format!("blob {}\0", bytes.len()).as_bytes());
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(40);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

/// Fast deterministic content fingerprint for a live working-tree path.
/// Uses Git's exact blob SHA-1 up to 256 KiB so live and staged summaries match
/// identically when content is unchanged, and falls back to bounded metadata +
/// edge sampling for larger files.
pub(super) fn file_content_fingerprint(path: &Path) -> Option<String> {
    file_fingerprint(path, true)
}

const EDGE_SAMPLE: usize = 8 * 1024;

fn file_fingerprint(path: &Path, include_mtime: bool) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};
    const SMALL_LIMIT: u64 = 256 * 1024;
    let metadata = fs::symlink_metadata(path).ok()?;
    if crate::workspace_symlinks::is_link(&metadata) {
        let target = fs::read_link(path).ok()?;
        return Some(git_blob_oid_hex(target.as_os_str().as_encoded_bytes()));
    }
    if !metadata.is_file() {
        return None;
    }
    let len = metadata.len();
    let mut file = fs::File::open(path).ok()?;
    if len <= SMALL_LIMIT {
        let mut bytes = Vec::with_capacity(len as usize);
        (&mut file).take(SMALL_LIMIT + 1).read_to_end(&mut bytes).ok()?;
        if bytes.len() as u64 <= SMALL_LIMIT {
            return Some(git_blob_oid_hex(&bytes));
        }
        let _ = file.seek(SeekFrom::Start(0));
    }
    edge_fingerprint(&mut file, &metadata, include_mtime)
}

fn edge_fingerprint(file: &mut fs::File, metadata: &fs::Metadata, include_mtime: bool) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};
    let len = metadata.len();
    let mut hash = fnv1a64(&len.to_le_bytes());
    if let Some(elapsed) = include_mtime
        .then(|| metadata.modified().ok())
        .flatten()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
    {
        hash = fnv1a64_extend(hash, &elapsed.as_nanos().to_le_bytes());
    }
    let mut buf = [0u8; EDGE_SAMPLE];
    file.read_exact(&mut buf).ok()?;
    hash = fnv1a64_extend(hash, &buf);
    if len > EDGE_SAMPLE as u64 {
        file.seek(SeekFrom::End(-(EDGE_SAMPLE as i64))).ok()?;
        file.read_exact(&mut buf).ok()?;
        hash = fnv1a64_extend(hash, &buf);
    }
    Some(format!("b:{hash:016x}"))
}

pub(super) fn stamp_working_tree_versions(root: &Path, items: &mut BTreeMap<String, FileChangeItem>) {
    for item in items.values_mut() {
        stamp_working_tree_version(root, item);
    }
}

fn stamp_working_tree_version(root: &Path, item: &mut FileChangeItem) {
    if let Some(old_oid) = item.content_version.as_deref()
        .and_then(|version| version.strip_prefix("git-wt:"))
        .and_then(|rest| rest.strip_suffix("..wt"))
    {
        if let Some(fp) = file_content_fingerprint(&root.join(&item.path)) {
            item.content_version = Some(format!("git:{old_oid}..{fp}"));
        }
    }
}

fn path_change_item(
    path: String,
    old_path: Option<String>,
    status: &str,
    node: &str,
    execution_id: &str,
) -> FileChangeItem {
    FileChangeItem {
        path,
        old_path,
        status: status.into(),
        additions: 0,
        deletions: 0,
        is_running: false,
        nodes: if node.is_empty() {
            vec![]
        } else {
            vec![node.into()]
        },
        execution_ids: if execution_id.is_empty() {
            vec![]
        } else {
            vec![execution_id.into()]
        },
        source: Some("bash".into()),
        content_version: None,
    }
}

struct BashChanges {
    items: Vec<FileChangeItem>,
    unresolved_write: bool,
}

fn parse_bash_command_changes(
    command: &str,
    worktree: &str,
    repository: &str,
    node: &str,
    execution_id: &str,
) -> BashChanges {
    let mut items = Vec::new();
    let mut unresolved_write = false;
    let root = if !worktree.is_empty() {
        Some(PathBuf::from(worktree))
    } else if !repository.is_empty() {
        Some(PathBuf::from(repository))
    } else {
        None
    };
    // A Bash call starts at the workspace root. A literal cd normally moves
    // following leads to its target. Across ||, retain both possible paths.
    const MAX_CWD_CANDIDATES: usize = 8;
    let mut cwds = vec![root];
    let mut before_cd = None;
    let mut after_or = false;
    // Accumulate command text executed under the current `cwd` so interpreter
    // write leads (inline `-c`/`-e` scripts or here-documents) resolve against
    // the directory active when the interpreter ran rather than the final `cwd`.
    let mut interpreter_chunk = String::new();
    let flush_interpreter_chunk = |chunk: &mut String,
                                   active_cwds: &[Option<PathBuf>],
                                   items: &mut Vec<FileChangeItem>| {
        if chunk.is_empty() {
            return;
        }
        for raw in bash_candidates::interpreter_leads(chunk) {
            for cwd in active_cwds {
                if let Some(path) = resolve_bash_path(&raw, cwd.as_deref(), worktree, repository) {
                    items.push(candidate_item(path, node, execution_id));
                }
            }
        }
        chunk.clear();
    };
    // Here-document bodies are data for another program, not shell commands.
    let mut heredoc_ends = std::collections::VecDeque::new();
    for line in command.split('\n') {
        if let Some(end) = heredoc_ends.front() {
            if line.trim() == end {
                heredoc_ends.pop_front();
            } else {
                interpreter_chunk.push_str(line);
                interpreter_chunk.push('\n');
            }
            continue;
        }
        let (stages, heredocs) = bash_candidates::scan_line(line);
        heredoc_ends.extend(heredocs);
        for stage in stages {
            let skipped = if std::mem::replace(&mut after_or, stage.ends_with_or) {
                flush_interpreter_chunk(&mut interpreter_chunk, &cwds, &mut items);
                // A failed cd stays in its starting directory. The success
                // branch skips this stage and can still reach the next one.
                Some(match before_cd.take() {
                    Some(inputs) => std::mem::replace(&mut cwds, inputs),
                    None => cwds.clone(),
                })
            } else {
                before_cd = None;
                None
            };
            let tokens = &stage.words;
            // A subshell may separate the opening parenthesis from its first word.
            let start = tokens
                .iter()
                .position(|word| word != "(")
                .unwrap_or(tokens.len());
            let (command_token, args) = tokens[start..]
                .split_first()
                .map_or(("", &[][..]), |(program, args)| {
                    (program.trim_start_matches('('), args)
                });
            let (cmd, args_slice) = if command_token == "git" {
                args.split_first()
                    .map_or((command_token, args), |(cmd, args)| (cmd.as_str(), args))
            } else {
                (command_token, args)
            };
            let operands = bash_candidates::stage_targets(&tokens[start..]);
            for cwd in &cwds {
                let mut write_path = |word: &str| {
                    let path = resolve_bash_path(word, cwd.as_deref(), worktree, repository);
                    unresolved_write |= path.is_none();
                    path
                };
                let targets = stage.outputs.iter().map(String::as_str)
                    .chain(operands.iter().copied());
                for raw in targets {
                    if let Some(path) = write_path(raw) {
                        items.push(candidate_item(path, node, execution_id));
                    }
                }
                match cmd {
                    "rm" | "unlink" | "del" | "Remove-Item" => {
                        for arg in bash_candidates::operands(args_slice) {
                            if let Some(path) = write_path(arg) {
                                items.push(path_change_item(path, None, "deleted", node, execution_id));
                            }
                        }
                    }
                    "mv" => {
                        let mut operands = bash_candidates::operands(args_slice);
                        match (operands.next(), operands.next(), operands.next()) {
                            (Some(source), Some(dest), None) => {
                                if let (Some(old_path), Some(new_path)) = (write_path(source), write_path(dest)) {
                                    items.push(path_change_item(new_path, Some(old_path), "renamed", node, execution_id));
                                }
                            }
                            _ => unresolved_write = true,
                        }
                    }
                    _ => {}
                }
            }
            if matches!(cmd, "cd" | "pushd") {
                flush_interpreter_chunk(&mut interpreter_chunk, &cwds, &mut items);
                let arg = args_slice.iter().find(|arg| !arg.starts_with('-'));
                let mut next = Vec::new();
                for cwd in &cwds {
                    let target = arg.and_then(|arg| resolve_shell_target(arg, cwd.as_deref()));
                    if !next.contains(&target) {
                        next.push(target);
                    }
                }
                before_cd = Some(std::mem::replace(&mut cwds, next));
            } else {
                interpreter_chunk.push_str(stage.text);
                interpreter_chunk.push('\n');
            }
            // Copy/move flags can pick a different destination or create a backup.
            unresolved_write |= matches!(cmd, "cp" | "mv")
                && args_slice
                    .iter()
                    .take_while(|word| *word != "--")
                    .any(|word| word.starts_with('-'));
            if let Some(skipped) = skipped {
                flush_interpreter_chunk(&mut interpreter_chunk, &cwds, &mut items);
                for cwd in skipped {
                    if !cwds.contains(&cwd) {
                        cwds.push(cwd);
                    }
                }
                if cwds.len() > MAX_CWD_CANDIDATES {
                    cwds = vec![None];
                    unresolved_write = true;
                }
            }
        }
    }
    flush_interpreter_chunk(&mut interpreter_chunk, &cwds, &mut items);
    let version = format!("bash:{}", hash_hex(command.as_bytes()));
    for item in &mut items {
        if item.content_version.is_none() {
            item.content_version = Some(version.clone());
        }
    }
    BashChanges { items, unresolved_write }
}

fn candidate_item(path: String, node: &str, execution_id: &str) -> FileChangeItem {
    let mut item = path_change_item(path, None, "modified", node, execution_id);
    item.source = Some(CANDIDATE_SOURCE.into());
    item
}

fn build_tool_change_items(
    tool_name: &str,
    args: &serde_json::Value,
    known_existing: &HashSet<String>,
    worktree: &str,
    repository: &str,
    node: &str,
    execution_id: &str,
) -> Vec<FileChangeItem> {
    match tool_name {
        "write" => {
            let raw_path = args["path"].as_str().unwrap_or_default();
            let Some(path) = normalize_workspace_path(raw_path, worktree, repository) else {
                return Vec::new();
            };
            let content = args["content"].as_str().unwrap_or_default();
            let (additions, _) = count_line_changes("", content);
            let status = if known_existing.contains(&path) {
                "modified"
            } else {
                "added"
            };
            vec![FileChangeItem {
                path,
                old_path: None,
                status: status.into(),
                additions,
                deletions: 0,
                is_running: false,
                nodes: if node.is_empty() {
                    vec![]
                } else {
                    vec![node.into()]
                },
                execution_ids: if execution_id.is_empty() {
                    vec![]
                } else {
                    vec![execution_id.into()]
                },
                source: Some("write".into()),
                content_version: Some(format!("write:{}", hash_hex(content.as_bytes()))),
            }]
        }
        "edit" => {
            let raw_path = args["path"].as_str().unwrap_or_default();
            let Some(path) = normalize_workspace_path(raw_path, worktree, repository) else {
                return Vec::new();
            };
            let mut total_add = 0usize;
            let mut total_del = 0usize;
            let mut edit_hash: u64 = 0xcbf2_9ce4_8422_2325;
            if let Some(edits) = args["edits"].as_array() {
                for edit in edits {
                    let old_t = edit["oldText"].as_str().unwrap_or_default();
                    let new_t = edit["newText"].as_str().unwrap_or_default();
                    let (add, del) = count_line_changes(old_t, new_t);
                    total_add += add;
                    total_del += del;
                    edit_hash = fnv1a64_extend(edit_hash, old_t.as_bytes());
                    edit_hash = fnv1a64_extend(edit_hash, b"\0");
                    edit_hash = fnv1a64_extend(edit_hash, new_t.as_bytes());
                    edit_hash = fnv1a64_extend(edit_hash, b"\x1f");
                }
            }
            vec![FileChangeItem {
                path,
                old_path: None,
                status: "modified".into(),
                additions: total_add,
                deletions: total_del,
                is_running: false,
                nodes: if node.is_empty() {
                    vec![]
                } else {
                    vec![node.into()]
                },
                execution_ids: if execution_id.is_empty() {
                    vec![]
                } else {
                    vec![execution_id.into()]
                },
                source: Some("edit".into()),
                content_version: Some(format!("edit:{edit_hash:016x}")),
            }]
        }
        "bash" => {
            let cmd = args["command"].as_str().unwrap_or_default();
            parse_bash_command_changes(cmd, worktree, repository, node, execution_id).items
        }
        _ => Vec::new(),
    }
}

/// Git and verified-bash counts are absolute against a baseline; transcript
/// counts are deltas. Absolute counts replace, never add to, other counts.
fn is_absolute_source(source: Option<&str>) -> bool {
    matches!(source, Some("git" | bash_verify::VERIFIED_SOURCE))
}

fn union_into(target: &mut Vec<String>, extra: Vec<String>) {
    for value in extra {
        if !target.contains(&value) {
            target.push(value);
        }
    }
}

/// A lead never overrides a precise record, and a precise record replaces a
/// lead. Provenance is unioned either way.
fn merge_candidate_item(existing: &mut FileChangeItem, incoming: FileChangeItem) {
    let nodes = incoming.nodes.clone();
    let ids = incoming.execution_ids.clone();
    let running = incoming.is_running;
    if is_candidate(&incoming) {
        if existing.status == "deleted" && incoming.status != "deleted" {
            // A later write may recreate the file. Verify the full path again.
            existing.status = "modified".into();
            existing.old_path = incoming.old_path;
            existing.additions = 0;
            existing.deletions = 0;
            existing.source = incoming.source;
        }
    } else {
        let old_nodes = std::mem::take(&mut existing.nodes);
        let old_ids = std::mem::take(&mut existing.execution_ids);
        *existing = incoming;
        union_into(&mut existing.nodes, old_nodes);
        union_into(&mut existing.execution_ids, old_ids);
    }
    existing.is_running |= running;
    union_into(&mut existing.nodes, nodes);
    union_into(&mut existing.execution_ids, ids);
}

fn merge_file_item_into(map: &mut BTreeMap<String, FileChangeItem>, incoming: FileChangeItem) {
    merge_file_item_into_folded(map, incoming, false);
}

/// Merge `incoming` into `map`. When `fold` is set (case-insensitive volumes),
/// path keys are case-folded so a bash lead spelling and Git's canonical
/// spelling share one row; the stored item keeps its display spelling.
pub(super) fn merge_file_item_into_folded(
    map: &mut BTreeMap<String, FileChangeItem>,
    incoming: FileChangeItem,
    fold: bool,
) {
    // Normalize even when case folding is off: macOS volumes still equate
    // Unicode NFD/NFC spellings, and fold_relative_path is a no-op elsewhere.
    let key = |path: &str| crate::path_identity::fold_relative_path(path, fold);
    if let Some(old_path) = &incoming.old_path {
        if incoming.status == "renamed" {
            map.remove(&key(old_path));
        }
    }
    let incoming_key = key(&incoming.path);
    if let Some(existing) = map.get_mut(&incoming_key) {
        if is_candidate(&incoming) || is_candidate(existing) {
            merge_candidate_item(existing, incoming);
            return;
        }
        let next_status = match (existing.status.as_str(), incoming.status.as_str()) {
            ("added", "modified") => "added",
            ("added", "deleted") => "deleted",
            ("deleted", "added") | ("deleted", "modified") => "modified",
            (_, "deleted") => "deleted",
            (_, "renamed") => "renamed",
            _ => existing.status.as_str(),
        };
        existing.status = next_status.to_string();
        if incoming.old_path.is_some() {
            existing.old_path = incoming.old_path;
        }
        if is_absolute_source(incoming.source.as_deref()) {
            existing.additions = incoming.additions;
            existing.deletions = incoming.deletions;
            existing.source = incoming.source;
            if incoming.content_version.is_some() {
                existing.content_version = incoming.content_version;
            }
        } else if !is_absolute_source(existing.source.as_deref()) {
            if incoming.source.as_deref() == Some("write") {
                existing.additions = incoming.additions;
                existing.deletions = incoming.deletions;
                existing.content_version = incoming.content_version;
            } else {
                existing.additions += incoming.additions;
                existing.deletions += incoming.deletions;
                existing.content_version = combine_content_versions(
                    existing.content_version.as_deref(),
                    incoming.content_version.as_deref(),
                );
            }
            if incoming.source.is_some() {
                existing.source = incoming.source;
            }
        }
        existing.is_running |= incoming.is_running;
        for n in incoming.nodes {
            if !existing.nodes.contains(&n) {
                existing.nodes.push(n);
            }
        }
        for id in incoming.execution_ids {
            if !existing.execution_ids.contains(&id) {
                existing.execution_ids.push(id);
            }
        }
    } else {
        map.insert(incoming_key, incoming);
    }
}

/// Keep live command probes bounded. Large commands fall back to the existing
/// path-baseline verifier instead of retaining unbounded file contents.
const MAX_OPERATION_SNAPSHOT_PATHS: usize = 64;
const MAX_OPERATION_SNAPSHOT_BYTES: usize = 2 * 1024 * 1024;
const MAX_OPERATION_SNAPSHOT_FILE_BYTES: u64 = 512 * 1024;

#[derive(Clone, Debug)]
struct OperationFileSnapshot {
    exists: bool,
    file_len: Option<u64>,
    fingerprint: Option<String>,
    bytes: Option<Vec<u8>>,
}

#[derive(Clone, Debug)]
struct PendingTool {
    bash_key: Option<u64>,
    items: Vec<FileChangeItem>,
    before: Option<HashMap<String, OperationFileSnapshot>>,
}

#[derive(Default, Clone)]
struct ChangeAccumulator {
    known_existing: HashSet<String>,
    settled_ids: HashSet<String>,
    pending: HashMap<String, PendingTool>,
    #[cfg(test)]
    bash_scans: usize,
    pending_reads: HashMap<String, String>,
    committed: BTreeMap<String, FileChangeItem>,
    // A cumulative observation can replace only its own uninterrupted history.
    measured_from: HashMap<String, String>,
    incomplete: bool,
    process_alive: bool,
    /// Live output has tool start/end boundaries. Cold transcript parsing does
    /// not, so it must retain the baseline-verification fallback instead.
    track_operation_snapshots: bool,
}

/// Only writers for this stream acquire the accumulator lock. Readers and
/// sidecar saves use the last published summary under the cache lock.
struct LiveEntry {
    writer: Arc<Mutex<ChangeAccumulator>>,
    /// Present only when pending tools overlay the published summary.
    settled: Option<FileChangeSummary>,
}

impl From<ChangeAccumulator> for LiveEntry {
    fn from(acc: ChangeAccumulator) -> Self {
        Self {
            settled: acc.pending_overlay_base(),
            writer: Arc::new(Mutex::new(acc)),
        }
    }
}

impl ChangeAccumulator {
    fn pending_overlay_base(&self) -> Option<FileChangeSummary> {
        (self.process_alive && self.pending.values().any(|tool| !tool.items.is_empty())).then(|| {
            FileChangeSummary::from_files(self.committed.values().cloned().collect(), false, None)
                .with_incomplete(self.incomplete)
        })
    }

    #[cfg(test)]
    fn into_settled_summary(self) -> FileChangeSummary {
        FileChangeSummary::from_files(self.committed.into_values().collect(), false, None)
    }
}

fn operation_snapshot_root(worktree: &str, repository: &str) -> Option<PathBuf> {
    if !worktree.is_empty() && Path::new(worktree).exists() {
        Some(PathBuf::from(worktree))
    } else if !repository.is_empty() {
        Some(PathBuf::from(repository))
    } else {
        None
    }
}

fn should_track_operation_snapshots(worktree: &str, repository: &str) -> bool {
    !worktree.is_empty()
        && !repository.is_empty()
        && Path::new(worktree).is_dir()
        && Path::new(repository).is_dir()
        && crate::path_identity::same_path(Path::new(worktree), Path::new(repository))
}

fn capture_operation_snapshot(root: &Path, path: &str, budget: &mut usize) -> OperationFileSnapshot {
    let full_path = root.join(path);
    let Ok(metadata) = fs::symlink_metadata(&full_path) else {
        return OperationFileSnapshot {
            exists: false,
            file_len: None,
            fingerprint: None,
            bytes: Some(Vec::new()),
        };
    };
    if !metadata.is_file() || crate::workspace_symlinks::is_link(&metadata) {
        return OperationFileSnapshot {
            exists: true,
            file_len: None,
            fingerprint: None,
            bytes: None,
        };
    }
    let limit = MAX_OPERATION_SNAPSHOT_FILE_BYTES.min(*budget as u64);
    if metadata.len() <= limit {
        use std::io::Read;
        let mut bytes = Vec::with_capacity(metadata.len() as usize);
        let read = fs::File::open(&full_path)
            .and_then(|file| file.take(limit + 1).read_to_end(&mut bytes));
        if read.is_ok() && bytes.len() as u64 <= limit {
            *budget -= bytes.len();
            return OperationFileSnapshot {
                exists: true,
                file_len: Some(bytes.len() as u64),
                fingerprint: Some(git_blob_oid_hex(&bytes)),
                bytes: Some(bytes),
            };
        }
    }
    OperationFileSnapshot {
        exists: true,
        file_len: Some(metadata.len()),
        // A timestamp can invalidate a display cache, but only sampled bytes
        // and length provide evidence of a command-local content change.
        fingerprint: file_fingerprint(&full_path, false),
        bytes: None,
    }
}

fn capture_pending_snapshots(
    items: &[FileChangeItem],
    worktree: &str,
    repository: &str,
) -> HashMap<String, OperationFileSnapshot> {
    let Some(root) = operation_snapshot_root(worktree, repository) else {
        return HashMap::new();
    };
    let mut snapshots = HashMap::new();
    let mut budget = MAX_OPERATION_SNAPSHOT_BYTES;
    for item in items
        .iter()
        .filter(|item| operation_snapshot_item(item))
        .take(MAX_OPERATION_SNAPSHOT_PATHS)
    {
        if snapshots.contains_key(&item.path) {
            continue;
        }
        snapshots.insert(
            item.path.clone(),
            capture_operation_snapshot(&root, &item.path, &mut budget),
        );
    }
    snapshots
}

fn operation_snapshot_changed(
    before: &OperationFileSnapshot,
    after: &OperationFileSnapshot,
) -> bool {
    if before.exists != after.exists || before.file_len != after.file_len {
        return true;
    }
    // Earlier files can grow or shrink between samples, changing the budget
    // left for this path. Compare exact Git OIDs or two edge fingerprints.
    match (&before.fingerprint, &after.fingerprint) {
        (Some(a), Some(b)) => a.starts_with("b:") == b.starts_with("b:") && a != b,
        _ => false,
    }
}

fn materialize_operation_item(
    mut item: FileChangeItem,
    before: &OperationFileSnapshot,
    after: &OperationFileSnapshot,
    counts: Option<(usize, usize)>,
) -> FileChangeItem {
    item.status = match (before.exists, after.exists) {
        (false, true) => "added",
        (true, false) => "deleted",
        _ => "modified",
    }
    .into();
    item.old_path = None;
    if let Some(counts) = counts {
        (item.additions, item.deletions) = counts;
        if item.source.as_deref() == Some("write") {
            // Transcript-only writes describe the whole document. Measured
            // writes carry a delta through both live and persisted merges.
            item.source = Some("write-delta".into());
        }
    }
    if is_candidate(&item) {
        // Command-local counts accumulate. VERIFIED_SOURCE is reserved for
        // Git baseline totals, which replace previous counts during a merge.
        item.source = Some("bash".into());
    }
    item.content_version = after
        .fingerprint
        .as_ref()
        .map(|fingerprint| format!("operation:{fingerprint}"));
    item.is_running = false;
    item
}

fn materialize_pending_tool(
    pending: PendingTool,
    worktree: &str,
    repository: &str,
    track_operation_snapshots: bool,
    failed: bool,
) -> Vec<FileChangeItem> {
    let Some(snapshots) = pending.before.filter(|s| !s.is_empty()) else {
        return pending.items;
    };
    if !track_operation_snapshots {
        return pending.items;
    }
    let Some(root) = operation_snapshot_root(worktree, repository) else {
        return pending.items;
    };
    let mut budget = MAX_OPERATION_SNAPSHOT_BYTES;
    let mut measured = HashSet::new();
    let mut result = Vec::new();
    for item in pending.items {
        let Some(before) = snapshots.get(&item.path) else {
            result.push(item);
            continue;
        };
        if !operation_snapshot_item(&item)
            || (failed && matches!(item.source.as_deref(), Some("write" | "edit")))
        {
            result.push(item);
            continue;
        }
        // Multiple redirects or a formatter and a redirect can name the same
        // file. Both snapshots cover the whole call, so count its delta once.
        if !measured.insert(item.path.clone()) {
            continue;
        }
        let after = capture_operation_snapshot(&root, &item.path, &mut budget);
        // Let baseline verification expand directory leads to their files,
        // including newly created or removed directories.
        if (before.exists && before.file_len.is_none()) || (after.exists && after.file_len.is_none()) {
            result.push(item);
        } else if operation_snapshot_changed(before, &after) {
            if !failed || item.status != "deleted" || !after.exists {
                let counts = before
                    .bytes
                    .as_deref()
                    .zip(after.bytes.as_deref())
                    .map(|(old, new)| file_diff::operation_diff(old, new, None));
                let mut measured = materialize_operation_item(item, before, &after, counts);
                if failed {
                    measured.source = Some("bash-delta".into());
                }
                result.push(measured);
            }
        } else if is_candidate(&item)
            || matches!(item.source.as_deref(), Some("write" | "edit"))
            || (item.status == "deleted" && !after.exists)
            || (before.file_len.is_some() && before.bytes.is_none() && after.bytes.is_none())
        {
            // Both samples can arrive after a write or removal. Keep Bash claims for
            // baseline verification and direct tools' transcript evidence.
            result.push(item);
        }
    }
    result
}

/// Source of a path that a bash command *may* have written (`sed -i`,
/// redirects, formatters, interpreter scripts). It is a lead, never proof: the
/// read-time check in `bash_verify` keeps it only when the working tree really
/// differs from the baseline, so another agent's or the user's edits to files
/// this command never named cannot be attributed to it.
pub(crate) const CANDIDATE_SOURCE: &str = "bash-candidate";

fn is_candidate(item: &FileChangeItem) -> bool {
    matches!(item.source.as_deref(), Some(CANDIDATE_SOURCE | "bash-delete-candidate" | "bash-move-target"))
}

fn operation_snapshot_item(item: &FileChangeItem) -> bool {
    is_candidate(item)
        || matches!(item.source.as_deref(), Some("write" | "edit"))
        || (item.source.as_deref() == Some("bash")
            && item.status == "deleted"
            && item.old_path.is_none())
}

/// Precise rows and unresolved Direct leads can share a path. Keep the
/// precise counts as a fallback until Git can verify the complete span.
const REVIEW_SOURCE_PREFIX: &str = "bash-review:";

fn review_source(item: &FileChangeItem) -> Option<&str> {
    item.source.as_deref()?.strip_prefix(REVIEW_SOURCE_PREFIX)
}

fn merge_operation_item(acc: &mut ChangeAccumulator, item: FileChangeItem) {
    acc.measured_from.remove(&item.path);
    if let Some(old) = &item.old_path {
        acc.measured_from.remove(old);
    }
    // A later delta in this execution cannot resolve a gap in the net change.
    if acc.committed.get(&item.path).is_some_and(operations::is_partial) {
        let path = item.path.clone();
        merge_file_item_into(&mut acc.committed, item);
        if let Some(merged) = acc.committed.get_mut(&path) {
            merged.source = Some(operations::PARTIAL_SOURCE.into());
        }
        return;
    }
    if !acc.track_operation_snapshots || operations::is_partial(&item) {
        merge_file_item_into(&mut acc.committed, item);
        return;
    }
    let existing = acc.committed.get_mut(&item.path);
    if let Some(existing) = existing {
        if is_candidate(&item) && !is_candidate(existing) {
            let source = existing.source.as_deref();
            if let Some(source) = source.filter(|_| review_source(existing).is_none()) {
                existing.source = Some(format!("{REVIEW_SOURCE_PREFIX}{source}"));
            }
            return;
        }
        let needs_review =
            !is_candidate(&item) && (is_candidate(existing) || review_source(existing).is_some());
        if needs_review {
            let path = item.path.clone();
            if let Some(source) = review_source(existing) {
                existing.source = Some(source.to_owned());
            }
            merge_file_item_into(&mut acc.committed, item);
            if let Some(merged) = acc.committed.get_mut(&path) {
                if let Some(source) = merged.source.as_ref().filter(|_| review_source(merged).is_none()) {
                    merged.source = Some(format!("{REVIEW_SOURCE_PREFIX}{source}"));
                }
            }
            return;
        }
    }
    merge_file_item_into(&mut acc.committed, item);
}

/// Commit a settled tool call. A failed call contributes nothing except
/// unverified leads: a trailing `grep -c` that exits 1 must not hide an earlier
/// `sed -i` that succeeded, and the lead is verified against the tree anyway.
fn commit_items(acc: &mut ChangeAccumulator, items: Vec<FileChangeItem>, failed: bool) {
    for mut item in items {
        if failed && item.source.as_deref() == Some("bash") {
            // Git checks both ends separately. A failed mv is not evidence
            // that the destination exists or that the source disappeared.
            if let Some(old) = item.old_path.take() {
                let mut removed = item.clone();
                removed.path = old.clone();
                removed.status = "deleted".into();
                removed.source = Some("bash-delete-candidate".into());
                merge_operation_item(acc, removed);
                item.old_path = Some(old);
                item.source = Some("bash-move-target".into());
                item.status = "added".into();
            } else if item.status == "deleted" {
                item.source = Some("bash-delete-candidate".into());
            }
        }
        let candidate = is_candidate(&item);
        if failed
            && !candidate
            && review_source(&item) != Some(operations::SOURCE)
            && !matches!(
                item.source.as_deref(),
                Some("bash-delta" | operations::SOURCE | operations::PARTIAL_SOURCE)
            )
        {
            continue;
        }
        if !candidate {
            acc.known_existing.insert(item.path.clone());
        }
        merge_operation_item(acc, item);
    }
}

/// Incremental parser state: callers feed whole transcripts or just the bytes
/// appended since the previous call without re-reading earlier output.
fn apply_jsonl(
    acc: &mut ChangeAccumulator,
    jsonl: &str,
    node: &str,
    execution_id: &str,
    worktree: &str,
    repository: &str,
    is_execution_running: bool,
) {
    use serde_json::Value;

    let remember = |acc: &mut ChangeAccumulator, id: &Value, name: &Value, args: &Value| {
        let Some(id) = id.as_str().filter(|id| !id.is_empty()) else { return };
        if acc.settled_ids.contains(id) {
            return;
        }
        let tool = name.as_str().unwrap_or_default();
        if tool == "read" {
            if let Some(path) = args["path"].as_str()
                .and_then(|p| normalize_workspace_path(p, worktree, repository))
            {
                acc.pending_reads.insert(id.to_owned(), path);
            }
            return;
        }

        // Pi repeats one command across assistant, start and progress records.
        // Keep only a fingerprint until settlement, including scans with no paths.
        // Absent progress arguments must not erase a previously observed command.
        let bash_key = if tool == "bash" {
            use std::hash::{DefaultHasher, Hash, Hasher};
            let Some(command) = args["command"].as_str() else { return };
            let mut hash = DefaultHasher::new();
            (command, worktree, repository, node, execution_id).hash(&mut hash);
            let key = hash.finish();
            if acc.pending.get(id).is_some_and(|p| p.bash_key == Some(key)) {
                return;
            }
            #[cfg(test)]
            { acc.bash_scans += 1; }
            Some(key)
        } else {
            None
        };
        let items = build_tool_change_items(
            tool, args, &acc.known_existing, worktree, repository, node, execution_id,
        );
        if bash_key.is_none() && items.is_empty() {
            return;
        }
        if let Some(pending) = acc.pending.get_mut(id) {
            // A revised command can target different files, or the same file
            // after intervening edits. Sample it again at the batch boundary.
            if pending.bash_key != bash_key {
                pending.before = None;
            }
            pending.items = items;
            pending.bash_key = bash_key;
        } else {
            acc.pending.insert(id.to_owned(), PendingTool { bash_key, items, before: None });
        }
    };

    for raw_line in jsonl.lines() {
        let line = raw_line.trim();
        if line.is_empty() || (!line.contains("\"tool") && !line.contains("\"pi_n_process")) {
            continue;
        }
        let Ok(event) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let Some(event_type) = event["type"].as_str() else {
            continue;
        };
        if operations::is_background_receipt(&event) {
            continue;
        }

        match event_type {
            "tool_execution_start" | "tool_execution_update" => {
                remember(acc, &event["toolCallId"], &event["toolName"], &event["args"]);
            }
            "tool_execution_end" => {
                let id = event["toolCallId"].as_str().unwrap_or_default();
                if !id.is_empty() && acc.settled_ids.contains(id) {
                    continue;
                }
                if event["toolName"] == "bash" && event["args"]["command"].is_string() {
                    remember(acc, &event["toolCallId"], &event["toolName"], &event["args"]);
                }
                if !id.is_empty() {
                    acc.settled_ids.insert(id.to_string());
                }
                let is_error = operations::operation_failed(&event);
                if let Some(read_path) = acc.pending_reads.remove(id) {
                    if !is_error {
                        acc.known_existing.insert(read_path);
                    }
                }
                let observations = operations::read_summary(&event);
                let mut items = if let Some(mut pending) = acc.pending.remove(id) {
                    // Confirmed observations, including no-ops, supersede the
                    // asynchronous samples and command-text leads for their paths.
                    pending
                        .items
                        .retain(|item| !observations.contains_key(&item.path));
                    // Explicitly incomplete coverage can mean two overlapping
                    // writers. Never turn those omitted paths back into precise
                    // deltas using a delayed sample. Keep the baseline leads.
                    materialize_pending_tool(
                        pending,
                        worktree,
                        repository,
                        acc.track_operation_snapshots && event[operations::INCOMPLETE] != true,
                        is_error,
                    )
                } else {
                    build_tool_change_items(
                        event["toolName"].as_str().unwrap_or_default(),
                        &event["args"],
                        &acc.known_existing,
                        worktree,
                        repository,
                        node,
                        execution_id,
                    )
                };
                items.retain(|item| !observations.contains_key(&item.path));
                commit_items(acc, items, is_error);
                acc.incomplete |= event[operations::INCOMPLETE] == true;
                for (path, change) in observations {
                    let Some(change) = change else { continue };
                    if let Some(net) = change.net {
                        if acc.measured_from.get(&path) == Some(&net.first) {
                            acc.committed.remove(&path);
                            if let Some(item) = net.item {
                                acc.committed.insert(
                                    path,
                                    operations::attach_owners(item, node, execution_id),
                                );
                            }
                            continue;
                        }
                    }
                    let first = !acc.committed.contains_key(&path)
                        && !acc.measured_from.contains_key(&path);
                    acc.incomplete |= !first;
                    let item = operations::attach_owners(change.item, node, execution_id);
                    commit_items(acc, vec![item], is_error);
                    if first {
                        acc.measured_from.insert(path, id.to_owned());
                    }
                }
            }
            // A streamed toolcall_end is only a proposal. Extensions can
            // remove or replace it before dispatch, leaving no terminal event.
            // The final assistant message still previews calls before execution.
            "message" | "message_end" => {
                let msg = &event["message"];
                if msg["role"] == "assistant" {
                    if let Some(parts) = msg["content"].as_array() {
                        for part in parts {
                            if part["type"] == "toolCall" {
                                remember(acc, &part["id"], &part["name"], &part["arguments"]);
                            }
                        }
                    }
                } else if msg["role"] == "toolResult" {
                    let id = msg["toolCallId"].as_str().unwrap_or_default();
                    if !id.is_empty() && acc.settled_ids.contains(id) {
                        continue;
                    }
                    if !id.is_empty() {
                        acc.settled_ids.insert(id.to_string());
                    }
                    let is_error = msg["isError"] == true;
                    if let Some(read_path) = acc.pending_reads.remove(id) {
                        if !is_error {
                            acc.known_existing.insert(read_path);
                        }
                    }
                    if let Some(pending) = acc.pending.remove(id) {
                        let items = materialize_pending_tool(
                            pending,
                            worktree,
                            repository,
                            acc.track_operation_snapshots,
                            is_error,
                        );
                        commit_items(acc, items, is_error);
                    }
                }
            }
            "pi_n_process_exited" | "pi_n_process_started" => {
                // A crash can omit the exit marker. Pending snapshots and
                // commands belong to one process, even across model turns.
                acc.process_alive = event_type == "pi_n_process_started" && is_execution_running;
                acc.pending.clear();
                acc.pending_reads.clear();
            }
            _ => {}
        }
    }
    // The writer can flush start and completion together. Only outstanding
    // calls can still supply a useful before-sample at this batch boundary.
    if acc.track_operation_snapshots {
        for pending in acc.pending.values_mut().filter(|p| !p.items.is_empty()) {
            pending.before.get_or_insert_with(|| {
                capture_pending_snapshots(&pending.items, worktree, repository)
            });
        }
    }
}

fn accumulator_summary(acc: &ChangeAccumulator) -> FileChangeSummary {
    // In-flight tool calls stay pending in the accumulator; only this view
    // marks them running so a later tool result can settle them normally.
    let mut files = acc.committed.clone();
    let mut active_file_path = None;
    if acc.process_alive {
        for items in acc.pending.values() {
            for mut item in items.items.clone() {
                item.is_running = true;
                active_file_path = Some(item.path.clone());
                merge_file_item_into(&mut files, item);
            }
        }
    }
    let is_running = acc.process_alive && active_file_path.is_some();
    FileChangeSummary::from_files(files.into_values().collect(), is_running, active_file_path)
        .with_incomplete(acc.incomplete)
}

pub fn parse_jsonl_file_changes(
    jsonl: &str,
    node: &str,
    execution_id: &str,
    worktree: &str,
    repository: &str,
    is_execution_running: bool,
) -> FileChangeSummary {
    let mut acc = ChangeAccumulator {
        process_alive: is_execution_running,
        ..Default::default()
    };
    apply_jsonl(
        &mut acc,
        jsonl,
        node,
        execution_id,
        worktree,
        repository,
        is_execution_running,
    );
    accumulator_summary(&acc)
}

/// Run `work` on a helper thread with a dedicated `process_control` owner so
/// any child Git subprocess is terminated if `deadline` elapses. Shared by
/// bash verification, direct snapshots, previews and local review reads.
pub(super) fn within_deadline<T: Send + 'static>(
    deadline: std::time::Duration,
    work: impl FnOnce() -> T + Send + 'static,
) -> Option<T> {
    let owner = format!("file-changes:{}", uuid::Uuid::new_v4());
    let worker_owner = owner.clone();
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::Builder::new()
        .name("file-change-git".into())
        .spawn(move || {
            let result = crate::process_control::with_owner(&worker_owner, work);
            crate::process_control::clear_owner_stop(&worker_owner);
            let _ = sender.send(result);
        })
        .ok()?;
    match receiver.recv_timeout(deadline) {
        Ok(value) => Some(value),
        Err(_) => {
            let _ = crate::process_control::stop_owner(&owner);
            None
        }
    }
}

mod committed;
pub(crate) use committed::on_committed;
mod bash_candidates;
mod bash_removals;
mod bash_verify;
pub(crate) mod direct_preview;
mod direct_snapshot;
pub mod file_diff;
mod git_diff;
pub(crate) mod local;
pub(crate) mod operations;
mod projection;
pub(crate) use projection::rank_summary_files;
pub use projection::{cap_summary_files, filter_display_ignored, refresh_live_content_versions, MAX_DISPLAYED_FILE_CHANGES};

pub use bash_verify::{verify_bash_changes, verify_snapshot_changes, VerifyTarget};

const ZERO_SHA1_OID: &str = "0000000000000000000000000000000000000000";

/// Best-effort live counts and content fingerprint before an untracked path has
/// a Git blob. Read link text, never its target, and bound regular-file reads.
pub(super) fn untracked_file_stats(path: &Path) -> Option<(Option<usize>, String)> {
    use std::io::Read;
    const LIMIT: u64 = 256 * 1024;
    let metadata = fs::symlink_metadata(path).ok()?;
    let bytes = if crate::workspace_symlinks::is_link(&metadata) {
        fs::read_link(path)
            .ok()?
            .as_os_str()
            .as_encoded_bytes()
            .to_vec()
    } else {
        if !metadata.is_file() {
            return None;
        }
        if metadata.len() > LIMIT {
            let fp = file_content_fingerprint(path)?;
            return Some((None, format!("git:{ZERO_SHA1_OID}..{fp}")));
        }
        let mut bytes = Vec::new();
        fs::File::open(path)
            .ok()?
            .take(LIMIT + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        bytes
    };
    if bytes.len() as u64 > LIMIT {
        let fp = file_content_fingerprint(path)?;
        return Some((None, format!("git:{ZERO_SHA1_OID}..{fp}")));
    }
    let version = format!("git:{ZERO_SHA1_OID}..{}", git_blob_oid_hex(&bytes));
    // Git's default binary probe examines the first 8,000 bytes. Text does not
    // have to be UTF-8; count byte newlines and a final unterminated line.
    if bytes.iter().take(8000).any(|byte| *byte == 0) {
        return Some((Some(0), version));
    }
    let lines = bytes.iter().filter(|byte| **byte == b'\n').count()
        + usize::from(!bytes.is_empty() && bytes.last() != Some(&b'\n'));
    Some((Some(lines), version))
}

#[cfg(test)]
fn untracked_additions(path: &Path) -> Option<usize> {
    untracked_file_stats(path).and_then(|(lines, _)| lines)
}

/// Read status and line counts from one Git diff between commits or a working
/// tree, so completion does not run comparison/rename detection twice.
pub fn compute_git_changes(
    repo_or_worktree: &Path,
    before: &str,
    after: Option<&str>,
    node: &str,
    execution_id: &str,
) -> Option<FileChangeSummary> {
    compute_git_changes_inner(repo_or_worktree, before, after, node, execution_id, false)
}

fn compute_git_changes_inner(
    repo_or_worktree: &Path,
    before: &str,
    after: Option<&str>,
    node: &str,
    execution_id: &str,
    merger_commit: bool,
) -> Option<FileChangeSummary> {
    if before.is_empty() || !repo_or_worktree.exists() {
        return None;
    }

    let run_git = |args: &[&str]| -> Result<String, String> {
        crate::workspace::repository_git(repo_or_worktree, args)
            .or_else(|_| crate::workspace::git(repo_or_worktree, args))
    };

    let mut diff_args = vec!["diff", "--raw", "--no-abbrev", "--numstat", "-z", "-M", before];
    if let Some(after_sha) = after.filter(|head| !head.is_empty()) {
        if before == after_sha {
            return Some(FileChangeSummary::default());
        }
        diff_args.push(after_sha);
    }
    diff_args.push("--");
    let diff = run_git(&diff_args).ok()?;
    let is_excluded_metadata = |path: &str| {
        let leaf = path.rsplit('/').next().unwrap_or(path);
        leaf.eq_ignore_ascii_case(".DS_Store") || leaf.starts_with("._")
    };
    let mut items_map = git_diff::parse(&diff, node, execution_id)?;
    if after.is_none() {
        stamp_working_tree_versions(repo_or_worktree, &mut items_map);
    }
    let has_generated = items_map.keys().any(|path| {
        let rel = Path::new(path);
        crate::workspace::is_generated_artifact(rel) || crate::workspace::is_under_target_dir(rel)
    });
    let tracked = if has_generated || after.is_none() {
        crate::workspace::project_tracked_paths(repo_or_worktree)
    } else {
        Default::default()
    };
    let tracked_index = crate::workspace::TrackedPathIndex::new(repo_or_worktree, &tracked);
    items_map.retain(|path, _| {
        let rel = Path::new(path);
        !crate::path_identity::is_runtime_metadata_path(rel)
            && path != ".git"
            && !path.starts_with(".git/")
            && !is_excluded_metadata(path)
            && ((!crate::workspace::is_generated_artifact(rel)
                && !tracked_index.is_ignored_target(rel, Some(false)))
                || tracked_index.matches(path))
    });

    // If comparing against live working tree (`after` is None), also collect untracked files.
    // Ignored ordinary project files are force-added to graph snapshots, so they are
    // still reported, including installed dependencies and runnable artifacts.
    // Only rebuildable caches and untracked `.gitignore`-matched `target/` outputs
    // use the collector's artifact pathspec exclusions.
    if after.is_none() {
        let mut untracked =
            run_git(&["ls-files", "--others", "--exclude-standard", "-z"]).unwrap_or_default();
        let mut ignored_args: Vec<String> = [
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "-z",
            "--",
            ".",
        ]
        .iter()
        .map(|arg| (*arg).to_string())
        .collect();
        ignored_args.extend(crate::workspace::generated_artifact_pathspecs());
        ignored_args.extend(crate::workspace::ignored_target_pathspecs(repo_or_worktree));
        let ignored_refs: Vec<&str> = ignored_args.iter().map(String::as_str).collect();
        if let Ok(ignored) = run_git(&ignored_refs) {
            untracked.push_str(&ignored);
        }
        for raw in untracked.split('\0') {
            if raw.is_empty() {
                continue;
            }
            // `ls-files -z` already returns literal, slash-separated Git paths.
            // Keep spaces and Unix backslashes just as the raw diff parser does;
            // transcript/tool-path cleanup would rename these files on display.
            let path = raw.to_string();
            let rel = Path::new(&path);
            if crate::workspace::is_generated_artifact(rel)
                || (tracked_index.is_ignored_target(rel, Some(false))
                    && !tracked_index.matches(&path))
                || crate::path_identity::is_runtime_metadata_path(rel)
                || path == ".git"
                || path.starts_with(".git/")
                || is_excluded_metadata(&path)
            {
                continue;
            }
            if !items_map.contains_key(&path) {
                let full = repo_or_worktree.join(&path);
                let (additions, content_version) = match untracked_file_stats(&full) {
                    Some((lines, version)) => (lines.unwrap_or(0), Some(version)),
                    None => (0, None),
                };
                items_map.insert(
                    path.clone(),
                    FileChangeItem {
                        path,
                        old_path: None,
                        status: "added".into(),
                        additions,
                        deletions: 0,
                        is_running: false,
                        nodes: if node.is_empty() {
                            vec![]
                        } else {
                            vec![node.into()]
                        },
                        execution_ids: if execution_id.is_empty() {
                            vec![]
                        } else {
                            vec![execution_id.into()]
                        },
                        source: Some("git".into()),
                        content_version,
                    },
                );
            }
        }
    }

    if merger_commit {
        if let Some(after_sha) = after.filter(|head| !head.is_empty()) {
            // For a 2-parent merge commit whose first parent is `before`, drop
            // files cleanly inherited unchanged from the incoming second parent
            // (untouched on `before` since merge-base and identical in `after`
            // vs `p2`). Those belong to the incoming node execution, not the
            // Merger; real conflicts (including `--theirs` resolutions) and any
            // Merger edits stay attributed to the Merger.
            if let Ok(line) = run_git(&["rev-list", "--parents", "-n", "1", after_sha]) {
                let mut hashes = line.split_whitespace();
                let _commit = hashes.next();
                let parents: Vec<&str> = hashes.collect();
                if parents.len() == 2 && parents[0] == before {
                    let (p1, p2) = (parents[0], parents[1]);
                    if let (Ok(diff_p2_raw), Ok(mb_raw)) = (
                        run_git(&["diff", "--no-renames", "--name-only", "-z", p2, after_sha, "--"]),
                        run_git(&["merge-base", p1, p2]),
                    ) {
                        let mb = mb_raw.trim();
                        if !mb.is_empty() {
                            if let Ok(changed_p1_raw) =
                                run_git(&["diff", "--no-renames", "--name-only", "-z", mb, p1, "--"])
                            {
                                let diff_from_p2: HashSet<&str> = diff_p2_raw
                                    .split('\0')
                                    .filter(|s| !s.is_empty())
                                    .collect();
                                let changed_on_p1: HashSet<&str> = changed_p1_raw
                                    .split('\0')
                                    .filter(|s| !s.is_empty())
                                    .collect();
                                items_map.retain(|path, item| {
                                    diff_from_p2.contains(path.as_str())
                                        || changed_on_p1.contains(path.as_str())
                                        || item.old_path.as_deref().is_some_and(|old| {
                                            diff_from_p2.contains(old) || changed_on_p1.contains(old)
                                        })
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    Some(FileChangeSummary::from_files(
        items_map.into_values().collect(),
        false,
        None,
    ))
}

pub(crate) fn merge_summaries(
    summaries: impl IntoIterator<Item = FileChangeSummary>,
    is_running: bool,
) -> FileChangeSummary {
    let mut map: BTreeMap<String, FileChangeItem> = BTreeMap::new();
    let mut active_file_path = None;
    let mut any_running = is_running;
    let mut incomplete = false;
    for summary in summaries {
        incomplete |= summary.incomplete;
        any_running |= summary.is_running;
        if summary.active_file_path.is_some() {
            active_file_path = summary.active_file_path;
        }
        for item in summary.files {
            merge_file_item_into(&mut map, item);
        }
    }
    FileChangeSummary::from_files(map.into_values().collect(), any_running, active_file_path)
        .with_incomplete(incomplete)
}

#[allow(clippy::too_many_arguments)]
pub fn update_from_log_text(
    run_id: &str,
    execution_id: &str,
    node: &str,
    worktree: &str,
    repository: &str,
    text: &str,
    is_running: bool,
    replace: bool,
) {
    if run_id.is_empty() || execution_id.is_empty() {
        return;
    }
    if text.is_empty() {
        if replace {
            if let Ok(mut guard) = cache().lock() {
                let key = (run_id.to_string(), execution_id.to_string());
                guard.log_changed(&key);
                guard
                    .log_changes
                    .insert(key.clone(), FileChangeSummary::default());
                guard.live.remove(&key);
            }
        }
        return;
    }
    let mut acc = ChangeAccumulator {
        process_alive: is_running,
        ..Default::default()
    };
    apply_jsonl(
        &mut acc,
        text,
        node,
        execution_id,
        worktree,
        repository,
        is_running,
    );
    let summary = accumulator_summary(&acc);
    let key = (run_id.to_string(), execution_id.to_string());
    if !summary.is_empty() {
        if let Ok(mut guard) = cache().lock() {
            guard.log_changed(&key);
            if replace {
                if is_running {
                    guard.live.insert(key.clone(), acc.into());
                } else {
                    guard.live.remove(&key);
                }
                guard.log_changes.insert(key, summary);
            } else if let Some(existing) = guard.log_changes.get(&key).cloned() {
                let merged = merge_summaries([existing, summary], is_running);
                guard.log_changes.insert(key, merged);
            } else {
                guard.log_changes.insert(key, summary);
            }
        }
    } else if replace {
        if let Ok(mut guard) = cache().lock() {
            guard.log_changed(&key);
            guard
                .log_changes
                .insert(key.clone(), FileChangeSummary::default());
            guard.live.remove(&key);
        }
    } else if !is_running {
        if let Ok(mut guard) = cache().lock() {
            guard.log_changed(&key);
            if let Some(entry) = guard.log_changes.get_mut(&key) {
                entry.is_running = false;
                entry.active_file_path = None;
                for f in &mut entry.files {
                    f.is_running = false;
                }
            }
        }
    }
}

pub(crate) fn record_execution_writer_start(
    run_id: &str,
    execution: &Execution,
    repository: &str,
    data_root: Option<&Path>,
) -> bool {
    if run_id.is_empty() || execution.id.is_empty() {
        return false;
    }
    let raw_root = if execution.worktree.is_empty() {
        repository
    } else {
        execution.worktree.as_str()
    };
    let Some(root) = normalized_writer_root(raw_root) else {
        return false;
    };
    let excluded = normalized_writer_excluded(&root, data_root);
    let Ok(mut guard) = cache().lock() else {
        return false;
    };
    guard.begin_workspace_writer(
        WorkspaceWriterKey::Execution {
            run: run_id.to_owned(),
            id: execution.id.clone(),
        },
        root,
        excluded,
    )
}

pub(crate) fn record_execution_writer_end(run_id: &str, execution_id: &str) {
    if run_id.is_empty() || execution_id.is_empty() {
        return;
    }
    if let Ok(mut guard) = cache().lock() {
        guard.end_workspace_writer(&WorkspaceWriterKey::Execution {
            run: run_id.to_owned(),
            id: execution_id.to_owned(),
        });
    }
}

pub(crate) fn record_planning_writer_start(
    run_id: &str,
    planning_id: &str,
    root: &str,
    data_root: Option<&Path>,
) {
    if run_id.is_empty() || planning_id.is_empty() {
        return;
    }
    let Some(root) = normalized_writer_root(root) else {
        return;
    };
    let excluded = normalized_writer_excluded(&root, data_root);
    if let Ok(mut guard) = cache().lock() {
        guard.begin_workspace_writer(
            WorkspaceWriterKey::Planning {
                run: run_id.to_owned(),
                id: planning_id.to_owned(),
            },
            root,
            excluded,
        );
    }
}

pub(crate) fn record_planning_writer_end(run_id: &str, planning_id: &str) {
    if run_id.is_empty() || planning_id.is_empty() {
        return;
    }
    if let Ok(mut guard) = cache().lock() {
        guard.end_workspace_writer(&WorkspaceWriterKey::Planning {
            run: run_id.to_owned(),
            id: planning_id.to_owned(),
        });
    }
}

pub(crate) fn clear_planning_writers(run_id: &str) {
    if run_id.is_empty() {
        return;
    }
    if let Ok(mut guard) = cache().lock() {
        guard.clear_planning_writers_for_run(run_id);
    }
}

pub(crate) fn record_publication_writer_start(
    run_id: &str,
    repository: &str,
    data_root: Option<&Path>,
) {
    if run_id.is_empty() {
        return;
    }
    let Some(root) = normalized_writer_root(repository) else {
        return;
    };
    let excluded = normalized_writer_excluded(&root, data_root);
    if let Ok(mut guard) = cache().lock() {
        guard.begin_workspace_writer(
            WorkspaceWriterKey::Publication {
                run: run_id.to_owned(),
            },
            root,
            excluded,
        );
    }
}

pub(crate) fn record_publication_writer_end(run_id: &str) {
    if run_id.is_empty() {
        return;
    }
    if let Ok(mut guard) = cache().lock() {
        guard.end_workspace_writer(&WorkspaceWriterKey::Publication {
            run: run_id.to_owned(),
        });
    }
}

pub(crate) type DeferredBaselines = std::collections::BTreeMap<String, ExecutionBaseline>;

pub(crate) struct ExecutionBaseline {
    pub(crate) direct: bool,
}

impl ExecutionBaseline {
    pub(crate) fn capture(self, run: &str, execution: &Execution, repository: &str, root: Option<&Path>) {
        if !self.direct {
            record_execution_start(run, execution, repository);
            return;
        }
        if !execution.before.is_empty() || !should_track_operation_snapshots(&execution.worktree, repository) {
            return;
        }
        // The HEAD/dirty-path probe and the in-memory content snapshot are
        // independent reads. Both must finish before the worker can mutate files.
        std::thread::scope(|scope| {
            let baseline = || record_execution_start(run, execution, repository);
            if std::thread::Builder::new()
                .name("direct-baseline".into())
                .spawn_scoped(scope, baseline)
                .is_err()
            {
                baseline();
            }
            // start rechecks exclusivity: another Run may have joined since Started.
            record_direct_snapshot_start(run, execution, repository, root);
        });
    }
}

/// After Flush all tool evidence is visible. Keep writer ownership until the
/// terminal transaction, but perform the expensive tree comparison off-lock.
pub(crate) fn prepare_terminal_snapshot(run: &str, execution: &Execution) {
    if execution.before.is_empty() {
        direct_snapshot::settle(run, execution);
    }
}

pub(crate) fn record_direct_snapshot_start(
    run_id: &str,
    execution: &Execution,
    repository: &str,
    data_root: Option<&Path>,
) {
    direct_snapshot::start(run_id, execution, repository, data_root);
}

pub(crate) fn record_execution_start(run_id: &str, execution: &Execution, repository: &str) {
    if run_id.is_empty() || execution.id.is_empty() || !execution.before.is_empty()
        || !should_track_operation_snapshots(&execution.worktree, repository)
    {
        return;
    }
    let key = (run_id.to_owned(), execution.id.clone());
    let Ok(guard) = cache().lock() else { return };
    let generation = guard.run_generation(run_id);
    drop(guard);
    let root = PathBuf::from(repository);
    let Some(Some(baseline)) =
        within_deadline(bash_verify::BASELINE_DEADLINE, move || {
            file_diff::working_tree_baseline(&root)
        })
    else {
        return;
    };
    if let Ok(mut guard) = cache().lock() {
        if guard.run_generation(run_id) == generation && !guard.direct_baselines.contains_key(&key) {
            guard.note_mutation(run_id);
            // Keep a running baseline resident even if a sibling saves before
            // the first tool event arrives.
            guard.live.entry(key.clone()).or_insert_with(|| ChangeAccumulator {
                process_alive: true,
                ..Default::default()
            }.into());
            guard.direct_baselines.insert(key, baseline);
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(untagged)]
enum DirectBaseline {
    Captured {
        head: String,
        // Older caches stored the Git-reported spellings unfolded; new captures
        // persist the volume policy explicitly below.
        #[serde(default)]
        fold: bool,
        dirty: Option<HashSet<String>>,
    },
    Legacy(String),
}

impl DirectBaseline {
    fn head(&self) -> &str {
        match self {
            Self::Captured { head, .. } | Self::Legacy(head) => head,
        }
    }

    fn can_verify(&self, path: &str) -> bool {
        match self {
            Self::Captured {
                fold,
                dirty: Some(dirty),
                ..
            } => !Path::new(path)
                .ancestors()
                .filter_map(Path::to_str)
                .any(|ancestor| {
                    dirty.contains(&crate::path_identity::fold_relative_path(ancestor, *fold))
                }),
            Self::Captured { dirty: None, .. } => false,
            Self::Legacy(_) => true,
        }
    }
}

fn direct_baseline(run_id: &str, execution_id: &str) -> Option<DirectBaseline> {
    let guard = cache().lock().ok()?;
    guard.direct_baselines.get(&(run_id.into(), execution_id.into())).cloned()
}

/// Streaming writers feed freshly appended log bytes in order.
pub fn update_from_log_chunk(
    run_id: &str,
    execution_id: &str,
    node: &str,
    worktree: &str,
    repository: &str,
    chunk: &str,
    is_running: bool,
) {
    update_stream((run_id.into(), execution_id.into()), false, is_running, |acc| {
        acc.track_operation_snapshots |= should_track_operation_snapshots(worktree, repository);
        apply_jsonl(acc, chunk, node, execution_id, worktree, repository, is_running);
    });
}

fn update_stream(
    key: RunEntryKey,
    planning: bool,
    running: bool,
    apply: impl FnOnce(&mut ChangeAccumulator),
) {
    let writer = {
        let Ok(mut guard) = cache().lock() else { return };
        if !planning && !running && !guard.live.contains_key(&key) {
            return; // Trailing output after settlement.
        }
        let live = if planning {
            guard.planning_changed(&key);
            guard.planning_changes.entry(key.clone()).or_default();
            &mut guard.planning_live
        } else {
            guard.log_changed(&key);
            guard.log_changes.entry(key.clone()).or_default();
            &mut guard.live
        };
        live.entry(key.clone())
            .or_insert_with(|| ChangeAccumulator { process_alive: running, ..Default::default() }.into())
            .writer.clone()
    };
    let Ok(mut acc) = writer.lock() else { return };
    apply(&mut acc);
    let summary = accumulator_summary(&acc);
    let settled = acc.pending_overlay_base();
    let Ok(mut guard) = cache().lock() else { return };
    let live = if planning { &mut guard.planning_live } else { &mut guard.live };
    let Some(entry) = live.get_mut(&key) else { return };
    if !Arc::ptr_eq(&entry.writer, &writer) {
        return; // Reset, invalidation or replacement won while sampling.
    }
    entry.settled = settled;
    if !running && summary.is_empty() {
        live.remove(&key);
    }
    if planning {
        guard.planning_changed(&key);
        guard.planning_changes.insert(key, summary);
    } else {
        guard.log_changed(&key);
        guard.log_changes.insert(key, summary);
    }
}

/// The streaming store can advance a known empty parse over chunks that have
/// no tool/process records. Growing assistant-only logs need no full reparse.
pub(crate) fn note_read_only_log_append(run: &str, execution: &str, bytes: usize, running: bool) {
    // This is only an optimization hint and can run under SQLite's global
    // writer lock. Contention falls back to a later cold read, never blocks a
    // text stream (or an unrelated Run's event commit) behind a cache reader.
    let Ok(mut guard) = cache().try_lock() else {
        return;
    };
    let key = (run.to_string(), execution.to_string());
    if let Some(state) = guard.log_state.get_mut(&key) {
        if state.scanned.is_some_and(|(previous, _)| previous <= bytes) {
            state.revision = state.revision.wrapping_add(1);
            state.scanned = Some((bytes, running));
        }
    }
}

pub(crate) fn settle_execution(run: &str, exec: &Execution, repository: &str) {
    settle(run, &exec.id);
    let settled_snapshot = exec.before.is_empty() && direct_snapshot::settle(run, exec);
    record_execution_writer_end(run, &exec.id);
    if exec.before.is_empty() && !settled_snapshot {
        bash_verify::freeze_execution(run, exec, repository);
        direct_preview::record(run, exec);
    }
}

/// A terminal event settles every in-flight tool call of that execution.
pub fn settle(run_id: &str, execution_id: &str) {
    if run_id.is_empty() || execution_id.is_empty() {
        return;
    }
    let key = (run_id.to_string(), execution_id.to_string());
    let Ok(mut guard) = cache().lock() else {
        return;
    };
    guard.log_changed(&key);
    if let Some(entry) = guard.live.remove(&key) {
        if let Some(summary) = entry.settled {
            guard.log_changes.insert(key, summary);
        }
    }
}

pub fn reset_planning(run_id: &str, planning_id: &str) {
    if run_id.is_empty() || planning_id.is_empty() {
        return;
    }
    if let Ok(mut guard) = cache().lock() {
        let key = (run_id.to_string(), planning_id.to_string());
        guard.planning_changed(&key);
        guard.live.remove(&key);
        guard.planning_changes.remove(&key);
        guard.planning_live.remove(&key);
    }
}

/// Planner turns stream line by line; keep the same incremental accounting so
/// pre-execution writes appear without re-reading the whole planning log.
pub fn update_planning_from_log_chunk(
    run_id: &str,
    planning_id: &str,
    worktree: &str,
    repository: &str,
    chunk: &str,
) {
    let raw_root = if worktree.is_empty() {
        repository
    } else {
        worktree
    };
    record_planning_writer_start(run_id, planning_id, raw_root, None);
    update_stream((run_id.into(), planning_id.into()), true, true, |acc| {
        acc.track_operation_snapshots |= should_track_operation_snapshots(worktree, repository);
        apply_jsonl(acc, chunk, "planner", planning_id, worktree, repository, true);
    });
}

pub fn settle_planning(run_id: &str, planning_id: &str) {
    if run_id.is_empty() || planning_id.is_empty() {
        return;
    }
    let key = (run_id.to_string(), planning_id.to_string());
    let Ok(mut guard) = cache().lock() else {
        return;
    };
    guard.planning_changed(&key);
    if let Some(entry) = guard.planning_live.remove(&key) {
        if let Some(summary) = entry.settled {
            guard.planning_changes.insert(key, summary);
        }
    }
    guard.end_workspace_writer(&WorkspaceWriterKey::Planning {
        run: run_id.to_owned(),
        id: planning_id.to_owned(),
    });
}

pub fn record_git_commit_changes(
    run_id: &str,
    execution_id: &str,
    node: &str,
    worktree: &Path,
    repository: &Path,
    before: &str,
    after: &str,
) {
    if run_id.is_empty() {
        return;
    }
    if let Some(summary) =
        commit_change_summary(execution_id, node, worktree, repository, before, after, false)
    {
        if let Ok(mut guard) = cache().lock() {
            guard.note_mutation(run_id);
            guard
                .git_changes
                .insert((run_id.to_string(), execution_id.to_string()), summary);
        }
    }
}

fn commit_change_summary(
    execution_id: &str,
    node: &str,
    worktree: &Path,
    repository: &Path,
    before: &str,
    after: &str,
    merger_commit: bool,
) -> Option<FileChangeSummary> {
    if execution_id.is_empty() || before.is_empty() || after.is_empty() {
        return None;
    }
    let target = if worktree.exists() {
        worktree
    } else {
        repository
    };
    // An empty diff is a successful result too, not a reason to rerun Git
    // on every live poll. Failed reads remain uncached and retryable.
    compute_git_changes_inner(target, before, Some(after), node, execution_id, merger_commit)
}

pub(crate) fn persist_publication_changes(
    root: &Path,
    run_id: &str,
    summary: FileChangeSummary,
) -> Result<(), String> {
    {
        let mut guard = cache().lock().map_err(|error| error.to_string())?;
        guard.note_mutation(run_id);
        guard.publication_changes.insert(run_id.to_owned(), summary);
    }
    persist_run(root, run_id)
}

pub fn record_publication_git_changes(run_id: &str, repository: &Path, base: &str, head: &str) {
    if run_id.is_empty() || base.is_empty() || head.is_empty() {
        return;
    }
    if let Some(summary) = compute_git_changes(repository, base, Some(head), "", "") {
        if let Ok(mut guard) = cache().lock() {
            // A slow display read can race a newer publication's authoritative save.
            if guard.publication_changes.contains_key(run_id) {
                return;
            }
            guard.note_rebuild(run_id);
            guard
                .publication_changes
                .insert(run_id.to_string(), summary);
        }
    }
}

pub fn get_cached_execution_changes(
    run_id: &str,
    execution: &Execution,
) -> Option<FileChangeSummary> {
    let guard = cache().lock().ok()?;
    let key = (run_id.to_string(), execution.id.clone());
    let log_part = guard.execution_log_view(&key);
    let git_part = guard.git_changes.get(&key).cloned();
    drop(guard);
    let is_running = execution.status == "running";

    let mut combined = match (log_part, git_part) {
        (Some(l), Some(g)) => merge_summaries([l, g], is_running),
        (Some(l), None) => l,
        (None, Some(g)) => g,
        (None, None) => return None,
    };

    if !is_running {
        combined.is_running = false;
        combined.active_file_path = None;
        for f in &mut combined.files {
            f.is_running = false;
        }
    }
    (!combined.is_empty()).then_some(combined)
}

pub fn get_cached_run_changes(state: &Snapshot) -> Option<FileChangeSummary> {
    if state.run_id.is_empty() {
        return None;
    }
    let guard = cache().lock().ok()?;
    let mut parts = Vec::new();

    let planner = state.planning_id.as_ref().and_then(|id| {
        guard.planning_changes.get(&(state.run_id.clone(), id.clone()))
    });
    let planner_tool_running = planner.is_some_and(|summary| summary.is_running);
    parts.extend(planner.cloned());

    for exec in state.executions.iter().chain(state.mergers.iter()) {
        if state.superseded_execution_ids.contains(&exec.id) {
            continue;
        }
        let key = (state.run_id.clone(), exec.id.clone());
        if let Some(l) = guard.execution_log_view(&key) {
            parts.push(l);
        }
        if let Some(g) = guard.git_changes.get(&key) {
            parts.push(g.clone());
        }
    }

    if let Some(pub_changes) = guard.publication_changes.get(&state.run_id) {
        parts.push(pub_changes.clone());
    }
    // Everything below operates on one owned snapshot. Large Run unions must
    // not keep other Runs' streaming writers behind the global display cache.
    drop(guard);

    if parts.is_empty() {
        return None;
    }
    let any_running = planner_tool_running || state
        .executions
        .iter()
        .chain(state.mergers.iter())
        .any(|e| e.status == "running" && !state.superseded_execution_ids.contains(&e.id));
    let merged = merge_summaries(parts, any_running);
    if !any_running {
        let mut settled = merged;
        settled.is_running = false;
        settled.active_file_path = None;
        for f in &mut settled.files {
            f.is_running = false;
        }
        return (!settled.is_empty()).then_some(settled);
    }
    (!merged.is_empty()).then_some(merged)
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedRunChanges {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    executions: BTreeMap<String, FileChangeSummary>,
    #[serde(default)]
    planning: BTreeMap<String, FileChangeSummary>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    direct_baselines: BTreeMap<String, DirectBaseline>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    direct_previews: BTreeMap<String, direct_preview::Previews>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    direct_snapshots: BTreeMap<String, direct_snapshot::Report>,
    #[serde(default)]
    publication: Option<FileChangeSummary>,
}

/// Derived summaries are a cache, not history. Bump this whenever transcript
/// parsing or artifact-filtering semantics change so an older sidecar cannot
/// keep stale rows authoritative.
const PERSISTED_CHANGES_VERSION: u32 = 8;

fn read_persisted(path: &Path) -> std::io::Result<Option<PersistedRunChanges>> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    Ok(serde_json::from_slice::<PersistedRunChanges>(&bytes)
        .ok()
        .filter(|saved| saved.version == PERSISTED_CHANGES_VERSION))
}

fn safe_run_id(run_id: &str) -> bool {
    !run_id.is_empty()
        && run_id.chars().all(|character| {
            character.is_ascii_alphanumeric() || character == '-' || character == '_'
        })
}

fn persisted_path(root: &Path, run_id: &str) -> Option<PathBuf> {
    safe_run_id(run_id).then(|| root.join("file-changes").join(run_id).join("changes.json"))
}

/// Overlay freshly derived summaries over a durable sidecar. Executions the
/// current session did not touch keep their persisted summary, so a restart
/// that only replayed part of the run cannot drop the rest.
fn merge_persisted_executions(
    mut persisted: PersistedRunChanges,
    per_execution: BTreeMap<String, Vec<FileChangeSummary>>,
) -> PersistedRunChanges {
    for (execution_id, parts) in per_execution {
        // Each cached execution is a complete summary, not a delta. Adding its
        // previous saved copy double-counts edits and retains removed paths.
        persisted
            .executions
            .insert(execution_id, merge_summaries(parts, false));
    }
    persisted
}

mod persistence;
pub(crate) use persistence::{write_lock as sidecar_write_lock, DeferredSidecar};

/// Persist the per-Run sidecar without holding the global display cache over
/// merging or I/O. Standalone callers save inline; online workers can use
/// `DeferredSidecar` to flush before returning to the scheduler.
pub fn persist_run(root: &Path, run_id: &str) -> Result<(), String> {
    persistence::persist(root, run_id)
}

/// Restore a persisted Run before any log replay, so loading a conversation
/// after a restart does not re-read megabytes of execution logs.
pub fn hydrate_run(root: &Path, run_id: &str) {
    let Some(path) = persisted_path(root, run_id) else {
        return;
    };
    let Some(generation_before) = cache().lock().ok().and_then(|mut guard| {
        if guard.hydrated_runs.contains(run_id) {
            guard.touch_run(run_id);
            return None;
        }
        Some(guard.run_generation(run_id))
    }) else {
        return;
    };
    let Ok(Some(saved)) = read_persisted(&path) else {
        return;
    };
    let Ok(mut guard) = cache().lock() else {
        return;
    };
    if guard.run_generation(run_id) != generation_before || guard.hydrated_runs.contains(run_id) {
        return;
    }
    let key_run = run_id.to_string();
    for (id, baseline) in saved.direct_baselines {
        let head = baseline.head();
        if matches!(head.len(), 40 | 64) && head.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            guard
                .direct_baselines
                .entry((key_run.clone(), id))
                .or_insert(baseline);
        }
    }
    for (id, previews) in saved.direct_previews {
        guard
            .direct_previews
            .entry((key_run.clone(), id))
            .or_insert_with(|| Arc::new(previews));
    }
    for (id, report) in saved.direct_snapshots {
        guard
            .direct_snapshots
            .entry((key_run.clone(), id))
            .or_insert_with(|| Arc::new(report));
    }
    for (execution_id, summary) in saved.executions {
        guard
            .hydrated_executions
            .insert((key_run.clone(), execution_id.clone()), ());
        guard
            .log_changes
            .entry((key_run.clone(), execution_id))
            .or_insert(summary);
    }
    for (planning_id, summary) in saved.planning {
        guard
            .planning_changes
            .entry((key_run.clone(), planning_id))
            .or_insert(summary);
    }
    if let Some(publication) = saved.publication {
        guard
            .publication_changes
            .entry(key_run)
            .or_insert(publication);
    }
    guard.hydrated_runs.insert(run_id.to_string());
    guard.allow_eviction_if_clean(run_id);
}

/// The caller holds the selected Run mutex, so these tokens and its Snapshot
/// share the same live-writer boundary. Never wait for the global display cache
/// while holding that mutex; a busy reader can simply retry its API request.
pub(crate) fn capture_warm_fence(
    state: &Snapshot,
    scope: Option<&[String]>,
) -> Result<WarmFence, String> {
    let mut guard = cache()
        .try_lock()
        .map_err(|_| "File-change cache is busy; retry the read".to_string())?;
    guard.touch_run(&state.run_id);
    let logs = state
        .executions
        .iter()
        .chain(&state.mergers)
        .filter(|exec| {
            !state.superseded_execution_ids.contains(&exec.id)
                && scope.is_none_or(|ids| ids.contains(&exec.id))
        })
        .map(|exec| {
            (
                exec.id.clone(),
                guard.log_token(&(state.run_id.clone(), exec.id.clone())),
            )
        })
        .collect();
    let planning = state
        .planning_id
        .as_ref()
        .filter(|_| scope.is_none())
        .map(|id| {
            (
                id.clone(),
                guard.planning_token(&(state.run_id.clone(), id.clone())),
            )
        });
    Ok(WarmFence {
        run_id: state.run_id.clone(),
        logs,
        planning,
    })
}

/// Cold reads can run without Runtime's mutex. The snapshot's original fence
/// rejects writes that won before I/O starts as well as those that win during it.
fn warm_execution_log(
    run: &str,
    exec: &Execution,
    repository: &str,
    token: CacheToken,
    read: impl FnOnce(usize) -> Result<String, String>,
) {
    let bytes = exec.output_bytes.max(exec.output.len());
    if bytes == 0 || bytes > 4 * 1024 * 1024 {
        return;
    }
    let key = (run.to_string(), exec.id.clone());
    let fingerprint = (bytes, exec.status == "running");
    {
        let Ok(guard) = cache().lock() else {
            return;
        };
        if token != guard.log_token(&key)
            || guard
                .direct_snapshots
                .get(&key)
                .is_some_and(|report| report.is_complete())
            || guard.log_changes.contains_key(&key)
            || guard.git_changes.contains_key(&key)
            || guard
                .log_state
                .get(&key)
                .is_some_and(|state| state.scanned == Some(fingerprint))
        {
            return;
        }
    }
    let Ok(text) = read(bytes) else {
        return;
    };
    // Do not cache a partial/truncated read as a complete empty result.
    if text.len() != bytes {
        return;
    }
    let mut acc = ChangeAccumulator {
        process_alive: fingerprint.1,
        ..Default::default()
    };
    apply_jsonl(
        &mut acc,
        &text,
        &exec.node,
        &exec.id,
        &exec.worktree,
        repository,
        fingerprint.1,
    );
    let summary = accumulator_summary(&acc);
    let Ok(mut guard) = cache().lock() else {
        return;
    };
    if token != guard.log_token(&key)
        || guard
            .direct_snapshots
            .get(&key)
            .is_some_and(|report| report.is_complete())
        || guard.log_changes.contains_key(&key)
        || guard.git_changes.contains_key(&key)
    {
        return;
    }
    guard.note_rebuild(run);
    guard.log_revised(&key).scanned = Some(fingerprint);
    if !summary.is_empty() {
        guard.log_changes.insert(key.clone(), summary);
    }
    if fingerprint.1 {
        guard.live.insert(key, acc.into());
    }
}

/// Warm cache for a Run (called on load/history and by the summary endpoint).
pub fn warm_run_changes(state: &Snapshot, store: &crate::store::Store, root: Option<&Path>) {
    if let Ok(fence) = capture_warm_fence(state, None) {
        warm_scoped_changes(state, store, root, None, &fence);
    }
}

pub(crate) fn warm_scoped_changes(
    state: &Snapshot,
    store: &crate::store::Store,
    root: Option<&Path>,
    scope: Option<&[String]>,
    fence: &WarmFence,
) {
    if state.run_id.is_empty() || fence.run_id != state.run_id {
        return;
    }
    if let Some(root) = root {
        hydrate_run(root, &state.run_id);
    }
    let repo_str = state
        .config
        .as_ref()
        .map(|c| c.repository.as_str())
        .unwrap_or_default();
    let repo_path = Path::new(repo_str);

    // Planner writes precede every node snapshot, so a reloaded run re-reads
    // its persisted planner log once (bounded) instead of losing those files.
    if let (None, Some(root), Some(planning_id)) = (scope, root, state.planning_id.as_deref()) {
        let key = (state.run_id.clone(), planning_id.to_string());
        let token = fence
            .planning
            .as_ref()
            .filter(|(id, _)| id == planning_id)
            .map(|(_, token)| *token);
        let token = token.filter(|token| {
            cache().lock().ok().is_some_and(|guard| {
                *token == guard.planning_token(&key)
                    && !guard.planning_changes.contains_key(&key)
                    && !guard.planning_live.contains_key(&key)
            })
        });
        let log = root
            .join("planning")
            .join(planning_id)
            .join("planner.jsonl");
        if token.is_some()
            && std::fs::metadata(&log)
                .ok()
                .is_some_and(|meta| meta.len() <= 4 * 1024 * 1024)
        {
            if let Ok(text) = std::fs::read_to_string(&log) {
                let worktree = state
                    .planning
                    .as_ref()
                    .and_then(|planning| planning.worktree.as_deref())
                    .unwrap_or(repo_str);
                let summary = parse_jsonl_file_changes(
                    &text,
                    "planner",
                    planning_id,
                    worktree,
                    repo_str,
                    false,
                );
                if let Ok(mut guard) = cache().lock() {
                    if token == Some(guard.planning_token(&key))
                        && !guard.planning_live.contains_key(&key)
                        && !guard.planning_changes.contains_key(&key)
                    {
                        // Retain empty Planner results as well. This immutable
                        // planning ID's live parser supersedes them on writes.
                        guard.note_rebuild(&key.0);
                        guard.planning_changes.insert(key, summary);
                    }
                }
            }
        }
    }

    for (is_merger, exec) in state
        .executions
        .iter()
        .map(|exec| (false, exec))
        .chain(state.mergers.iter().map(|exec| (true, exec)))
    {
        if state.superseded_execution_ids.contains(&exec.id)
            || scope.is_some_and(|ids| !ids.contains(&exec.id))
        {
            continue;
        }
        let key = (state.run_id.clone(), exec.id.clone());
        let Some(token) = fence.logs.get(&exec.id).copied() else {
            continue;
        };
        warm_execution_log(&state.run_id, exec, repo_str, token, |bytes| {
            store
                .execution_log_page(&state.run_id, &exec.id, 0, bytes)
                .map(|page| page.content)
        });
        // The first read after settlement records which bash claims Git
        // confirmed; later commits cannot rewrite that history.
        bash_verify::freeze_execution(&state.run_id, exec, repo_str);

        let Some(after) = &exec.after else {
            continue;
        };
        if exec.before.is_empty() || after.is_empty() || repo_str.is_empty() {
            continue;
        }
        let has_git = |guard: &FileChangesCache| {
            guard.git_changes.contains_key(&key) || guard.hydrated_executions.contains_key(&key)
        };
        if cache().lock().ok().is_some_and(|guard| has_git(&guard)) {
            continue;
        }
        if let Some(summary) = commit_change_summary(
            &exec.id,
            &exec.node,
            Path::new(&exec.worktree),
            repo_path,
            &exec.before,
            after,
            is_merger,
        ) {
            if let Ok(mut guard) = cache().lock() {
                if !has_git(&guard) {
                    guard.note_rebuild(&state.run_id);
                    guard.git_changes.insert(key, summary);
                }
            }
        }
    }

    if let (None, Some(pub_state)) = (scope, &state.publication) {
        if let Some(head) = &pub_state.head {
            let pub_base = state.publication_base();
            if !pub_base.is_empty() && !head.is_empty() && !pub_state.repository.is_empty() {
                let has_pub = cache()
                    .lock()
                    .ok()
                    .is_some_and(|g| g.publication_changes.contains_key(&state.run_id));
                if !has_pub {
                    record_publication_git_changes(
                        &state.run_id,
                        Path::new(&pub_state.repository),
                        pub_base,
                        head,
                    );
                }
            }
        }
    }

    if let Some(root) = root {
        if let Err(error) = persistence::save_pending_freeze(root, &state.run_id, store) {
            eprintln!("Cannot save verified Bash history for {}: {error}", state.run_id);
        }
    }

    // Browsing historical Runs stays bounded, but warming one cannot clear
    // pending writer updates that have not made it to the sidecar.
    if let Ok(mut guard) = cache().lock() {
        guard.allow_eviction_if_clean(&state.run_id);
    }
}

#[cfg(test)]
#[path = "file_changes_cache_tests.rs"]
mod cache_tests;

#[cfg(test)]
#[path = "file_changes/persistence_bench.rs"]
mod persistence_bench;

#[cfg(test)]
mod tests;
