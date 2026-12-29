//! Verification of file changes inferred from bash commands.
//!
//! A bash transcript can only say that a command *named* a path (`rm x`,
//! `sed -i … x`, `cat > x`). Whether the path changed is a property of the
//! tree, so these rows are checked against the execution's Git baseline (its
//! `before` snapshot, or the physical checkout's start commit for Direct work).
//! Cold logs without a recorded start commit fall back to the checkout's `HEAD`.
//!
//! - a bash `rm` stays only if Git still sees a difference (a temporary file
//!   that was created and removed, or an ignored cache, leaves no row);
//! - a bash write lead (`bash-candidate`) becomes a row only if Git sees a
//!   tracked difference or a new non-ignored file at that path, with Git's own
//!   status and line counts, so clicking the row always has content;
//! - a directory target expands to the files Git reports below it.
//!
//! Direct Git fallback excludes paths that were already dirty at execution start.
//! Measured counts survive an unresolved lead. A verified net diff can replace
//! them when a delayed operation may have changed the same path again. Without
//! a usable baseline, parsed deletions stay and unverifiable leads are dropped.
//!
//! While an execution runs, rows are verified on every read (bounded, deadlined
//! and briefly cached). Once it settles they are **frozen** exactly once: the
//! verified rows replace the leads durably, so a later `git commit`, checkout or
//! unrelated edit cannot make this conversation's history drift or vanish.

use super::{
    file_diff::{path_baseline, BaselineOutcome, PathBaseline},
    is_candidate, merge_file_item_into_folded, operations, untracked_file_stats, within_deadline,
    FileChangeItem, FileChangeSummary,
};
use crate::model::{Actor, Execution, Snapshot};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

/// Source of a row whose path Git confirmed (or a frozen, final bash row).
/// Counts are absolute against the baseline, like `git` rows, never deltas.
pub(crate) const VERIFIED_SOURCE: &str = "bash-verified";

/// Paths verified per execution per read. A script that names thousands of
/// literals must not turn one poll into thousands of Git pathspecs. Deletions
/// are checked first; leads beyond the limit are dropped, deletions kept.
const MAX_VERIFIED_PATHS: usize = 400;
/// A wedged repository must not hold a file-change read forever.
pub(super) const BASELINE_DEADLINE: Duration = Duration::from_secs(5);
/// Live polls repeat while a tool runs; identical questions share an answer.
const LIVE_CACHE_TTL: Duration = Duration::from_secs(2);
const LIVE_CACHE_ENTRIES: usize = 32;

/// Where and against what one execution's bash rows are verified.
#[derive(Clone, Debug)]
pub struct VerifyTarget {
    owner: Option<Actor>,
    pub execution_id: String,
    pub root: PathBuf,
    /// The execution's baseline commit; empty for Serial/source-direct work.
    pub before: String,
    direct_baseline: Option<super::DirectBaseline>,
    pub after: Option<String>,
}

impl VerifyTarget {
    fn can_verify(&self, path: &str) -> bool {
        self.direct_baseline.as_ref().is_none_or(|base| base.can_verify(path))
    }

    fn can_verify_item(&self, item: &FileChangeItem) -> bool {
        // A single execution baseline cannot disprove another execution's observations.
        (!operations::is_partial(item) || item.execution_ids.len() <= 1)
            && self.can_verify(&item.path)
            && item.old_path.as_deref().is_none_or(|old| self.can_verify(old))
    }
}

pub(super) fn target_for(run: &str, exec: &Execution, repository: &Path) -> VerifyTarget {
    let worktree = PathBuf::from(&exec.worktree);
    let direct_baseline = exec.before.is_empty().then(|| super::direct_baseline(run, &exec.id)).flatten();
    VerifyTarget {
        owner: Some(exec.actor()),
        execution_id: exec.id.clone(),
        root: if !exec.worktree.is_empty() && worktree.exists() {
            worktree
        } else {
            repository.to_path_buf()
        },
        before: exec.before.clone(),
        direct_baseline,
        after: exec.after.clone().filter(|sha| !sha.is_empty()),
    }
}

fn fallback_target(repository: &Path) -> VerifyTarget {
    VerifyTarget {
        owner: None,
        execution_id: String::new(),
        root: repository.to_path_buf(),
        before: String::new(),
        direct_baseline: None,
        after: None,
    }
}

/// Rows that are still a bash claim rather than Git-confirmed or frozen.
pub(super) fn is_unverified(item: &FileChangeItem) -> bool {
    is_candidate(item)
        || operations::is_partial(item)
        || super::review_source(item).is_some()
        || (matches!(item.source.as_deref(), Some("bash" | "bash-delta"))
            && item.status == "deleted"
            && item.old_path.is_none())
}

fn covers(target: &str, path: &str, icase: bool) -> bool {
    // Fold Unicode on macOS even on case-sensitive volumes; `icase` only adds
    // case folding, while the helper is a no-op on case-sensitive POSIX hosts.
    let target = crate::path_identity::fold_relative_path(target, icase);
    let path = crate::path_identity::fold_relative_path(path, icase);
    path == target
        || path
            .strip_prefix(&target)
            .is_some_and(|rest| rest.starts_with('/'))
}

/// Merge key for bash rows. On Windows a lead spelling (`readme.md`) and Git's
/// canonical spelling (`README.md`) name one file; fold the key so they share a
/// row while the stored item keeps its display spelling.
fn fold_key(path: &str, fold: bool) -> String {
    // Always normalize Unicode on macOS; `fold` only controls case folding.
    crate::path_identity::fold_relative_path(path, fold)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    /// A running execution: answer now, never persist the answer.
    Live,
    /// A settled execution: the answer is final; transient Git failure aborts.
    Freeze,
}

/// Backoff window after a baseline Git probe times out, avoiding piling up
/// threads and Git subprocesses on a slow or wedged repository.
const TIMEOUT_BACKOFF: Duration = Duration::from_secs(15);

type LiveKey = (PathBuf, String, Option<String>, Vec<String>, Option<String>);
type LiveEntries = Vec<(Instant, LiveKey, PathBaseline)>;
static LIVE: OnceLock<Mutex<LiveEntries>> = OnceLock::new();
static IN_FLIGHT_OR_BACKOFF: OnceLock<Mutex<HashMap<LiveKey, Instant>>> = OnceLock::new();

fn live_cached(key: &LiveKey) -> Option<PathBaseline> {
    let mut entries = LIVE.get_or_init(Default::default).lock().ok()?;
    entries.retain(|(at, _, _)| at.elapsed() < LIVE_CACHE_TTL);
    entries
        .iter()
        .find(|(_, cached, _)| cached == key)
        .map(|(_, _, baseline)| baseline.clone())
}

fn live_store(key: LiveKey, baseline: PathBaseline) {
    let Ok(mut entries) = LIVE.get_or_init(Default::default).lock() else {
        return;
    };
    entries.retain(|(at, _, _)| at.elapsed() < LIVE_CACHE_TTL);
    if entries.len() >= LIVE_CACHE_ENTRIES {
        entries.remove(0);
    }
    entries.push((Instant::now(), key, baseline));
}

fn baseline_for(target: &VerifyTarget, paths: &[String], mode: Mode) -> BaselineOutcome {
    let key: LiveKey = (
        target.root.clone(),
        target.before.clone(),
        target.after.clone(),
        paths.to_vec(),
        target.direct_baseline.as_ref().map(|baseline| baseline.head.clone()),
    );
    if mode == Mode::Live {
        if let Some(baseline) = live_cached(&key) {
            return BaselineOutcome::Ready(baseline);
        }
        // Deduplicate concurrent polls and apply backoff after a timeout.
        if let Ok(mut guard) = IN_FLIGHT_OR_BACKOFF.get_or_init(Default::default).lock() {
            let now = Instant::now();
            guard.retain(|_, until| *until > now);
            if guard.contains_key(&key) {
                return BaselineOutcome::Failed;
            }
            guard.insert(key.clone(), now + BASELINE_DEADLINE + Duration::from_secs(1));
        }
    }
    let owned = key.clone();
    let timed_result = within_deadline(BASELINE_DEADLINE, move || {
        path_baseline(&owned.0, &owned.1, owned.2.as_deref(), &owned.3, owned.4.as_deref())
    });
    if mode == Mode::Live {
        if let Ok(mut guard) = IN_FLIGHT_OR_BACKOFF.get_or_init(Default::default).lock() {
            if timed_result.is_none() {
                guard.insert(key.clone(), Instant::now() + TIMEOUT_BACKOFF);
            } else {
                guard.remove(&key);
            }
        }
    }
    let outcome = timed_result.unwrap_or(BaselineOutcome::Failed);
    if mode == Mode::Live {
        if let BaselineOutcome::Ready(baseline) = &outcome {
            live_store(key, baseline.clone());
        }
    }
    outcome
}

/// Unresolved Direct rows can use baseline totals when verified. Other precise
/// rows keep their counts and gain provenance.
fn overlay_rows(kept: &mut BTreeMap<String, FileChangeItem>, rows: Vec<FileChangeItem>, fold: bool) {
    for row in rows {
        match kept.get_mut(&fold_key(&row.path, fold)) {
            Some(existing) if super::review_source(existing).is_some()
                && existing.execution_ids == row.execution_ids => {
                *existing = row;
            }
            Some(existing) => {
                for node in row.owners {
                    if !existing.owners.contains(&node) {
                        existing.owners.push(node);
                    }
                }
                for id in row.execution_ids {
                    if !existing.execution_ids.contains(&id) {
                        existing.execution_ids.push(id);
                    }
                }
                existing.is_running |= row.is_running;
                if existing.content_version.is_none() {
                    existing.content_version = row.content_version;
                }
            }
            None => {
                kept.insert(fold_key(&row.path, fold), row);
            }
        }
    }
    for item in kept.values_mut() {
        if let Some(source) = super::review_source(item) {
            item.source = Some(source.to_owned());
        }
    }
}

fn verify_inner(
    summary: FileChangeSummary,
    targets: &[VerifyTarget],
    fallback: &VerifyTarget,
    mode: Mode,
) -> Option<FileChangeSummary> {
    let FileChangeSummary {
        files,
        incomplete,
        is_running,
        active_file_path,
        ..
    } = summary;

    let fold = submission_fold(targets, fallback);
    let target_of = |item: &FileChangeItem| -> usize {
        item.execution_ids
            .iter()
            .find_map(|id| targets.iter().position(|target| {
                &target.execution_id == id
                    && target.owner.as_ref().is_some_and(|owner| item.owners.contains(owner))
            }))
            .unwrap_or(targets.len())
    };
    let target_at = |index: usize| targets.get(index).unwrap_or(fallback);

    let mut deletions: HashMap<usize, Vec<String>> = HashMap::new();
    let mut leads: HashMap<usize, Vec<String>> = HashMap::new();
    for item in files.iter().filter(|item| is_unverified(item)) {
        let index = target_of(item);
        if !target_at(index).can_verify_item(item) {
            continue;
        }
        let bucket = if item.status != "deleted" {
            &mut leads
        } else {
            &mut deletions
        };
        bucket.entry(index).or_default().push(item.path.clone());
    }
    let indexes: HashSet<usize> = deletions.keys().chain(leads.keys()).copied().collect();
    let mut checked: HashMap<usize, HashSet<String>> = HashMap::new();
    let mut baselines: HashMap<usize, BaselineOutcome> = HashMap::new();
    for index in indexes {
        let mut first = deletions.remove(&index).unwrap_or_default();
        let mut second = leads.remove(&index).unwrap_or_default();
        first.sort();
        second.sort();
        let mut seen = HashSet::new();
        let mut ordered: Vec<String> = first
            .into_iter()
            .chain(second)
            .filter(|path| seen.insert(path.clone()))
            .collect();
        ordered.truncate(MAX_VERIFIED_PATHS);
        let outcome = baseline_for(target_at(index), &ordered, mode);
        if mode == Mode::Freeze && matches!(outcome, BaselineOutcome::Failed) {
            return None;
        }
        checked.insert(index, ordered.into_iter().collect());
        baselines.insert(index, outcome);
    }

    let mut kept: BTreeMap<String, FileChangeItem> = BTreeMap::new();
    let mut verified: Vec<FileChangeItem> = Vec::new();
    for item in files {
        if !is_unverified(&item) {
            merge_file_item_into_folded(&mut kept, item, fold);
            continue;
        }
        if super::review_source(&item).is_some() {
            kept.insert(fold_key(&item.path, fold), item.clone());
        }
        let index = target_of(&item);
        let target = target_at(index);
        let icase = crate::path_identity::case_insensitive_volume(&target.root);
        let can_verify = |path: &str| target.can_verify(path);
        let eligible = target.can_verify_item(&item);
        let baseline = match baselines.get(&index) {
            Some(BaselineOutcome::Ready(baseline))
                if eligible && checked
                    .get(&index)
                    .is_some_and(|paths| paths.contains(&item.path)) =>
            {
                Some(baseline)
            }
            _ => None,
        };
        let Some(baseline) = baseline else {
            // Keep observed partial writes even on initially dirty paths. For
            // parsed deletions only eligible paths can supply a fallback.
            if operations::is_partial(&item)
                || (eligible && !is_candidate(&item) && super::review_source(&item).is_none())
            {
                let mut item = item;
                if mode == Mode::Freeze {
                    item.source = Some(VERIFIED_SOURCE.into());
                } else if operations::is_partial(&item) {
                    item.source = Some(operations::SOURCE.into());
                }
                merge_file_item_into_folded(&mut kept, item, fold);
            }
            continue;
        };
        // A failed move can name a pre-existing untracked destination. Only
        // attribute that side when Git also confirms removal at the source.
        if item.source.as_deref() == Some("bash-move-target") && !item.old_path.as_ref().is_some_and(|old| {
            baseline.changes.iter().any(|(path, change)| can_verify(path) && covers(old, path, icase) && change.status == "deleted")
        }) {
            continue;
        }
        let running = item.is_running && mode == Mode::Live;
        for (path, change) in baseline
            .changes
            .iter()
            .filter(|(path, change)| can_verify(path) && covers(&item.path, path, icase) && match item.source.as_deref() {
                Some("bash-delete-candidate") => change.status == "deleted",
                Some("bash-move-target") => change.status != "deleted",
                _ => true,
            })
        {
            let mut row = change.clone();
            row.path = path.clone();
            row.source = Some(VERIFIED_SOURCE.into());
            row.owners = item.owners.clone();
            row.execution_ids = item.execution_ids.clone();
            row.is_running = running;
            verified.push(row);
        }
        if item.source.as_deref() == Some("bash-delete-candidate") {
            continue;
        }
        for path in baseline
            .untracked
            .iter()
            .filter(|path| can_verify(path) && covers(&item.path, path, icase) && !baseline.changes.contains_key(*path))
        {
            let (additions, content_version) =
                match untracked_file_stats(&target.root.join(path)) {
                    Some((lines, version)) => (lines.unwrap_or(0), Some(version)),
                    None => (0, None),
                };
            verified.push(FileChangeItem {
                path: path.clone(),
                old_path: None,
                status: "added".into(),
                additions,
                deletions: 0,
                is_running: running,
                owners: item.owners.clone(),
                execution_ids: item.execution_ids.clone(),
                source: Some(VERIFIED_SOURCE.into()),
                content_version,
            });
        }
    }
    overlay_rows(&mut kept, verified, fold);
    let active = active_file_path.filter(|path| kept.contains_key(&fold_key(path, fold)));
    let running = (is_running && active.is_some()) || kept.values().any(|item| item.is_running);
    Some(
        FileChangeSummary::from_files(kept.into_values().collect(), running, active)
            .with_incomplete(incomplete),
    )
}

/// Read-time check for a running execution (and any not yet frozen row).
pub fn verify_bash_changes(
    summary: FileChangeSummary,
    targets: &[VerifyTarget],
    fallback: &VerifyTarget,
) -> FileChangeSummary {
    if !summary.files.iter().any(is_unverified) {
        return summary;
    }
    verify_inner(summary.clone(), targets, fallback, Mode::Live).unwrap_or(summary)
}

/// Verify a Run/execution summary against each execution's own baseline.
/// Called per read, outside the Run mutex, on the already-merged rows.
pub fn verify_snapshot_changes(summary: FileChangeSummary, state: &Snapshot) -> FileChangeSummary {
    if !summary.files.iter().any(is_unverified) {
        return summary;
    }
    let repository = state.repository().map(PathBuf::from).unwrap_or_default();
    let targets: Vec<VerifyTarget> = state.attempts()
        .map(|exec| target_for(&state.run_id, exec, &repository))
        .collect();
    verify_bash_changes(summary, &targets, &fallback_target(&repository))
}

/// Verified rows kept for a settled execution together with the path-folding
/// policy of the volume they were captured on.
pub(super) struct FrozenRows {
    pub(super) fold: bool,
    pub(super) rows: Vec<FileChangeItem>,
}

fn submission_fold(targets: &[VerifyTarget], fallback: &VerifyTarget) -> bool {
    targets
        .iter()
        .chain(std::iter::once(fallback))
        .any(|target| target.direct_baseline.as_ref().map_or_else(
            || crate::path_identity::case_insensitive_volume(&target.root), |base| base.fold,
        ))
}

/// The log rows of a settled execution with its frozen verification applied.
pub(super) fn apply_frozen(
    log: &FileChangeSummary,
    frozen: &[FileChangeItem],
    fold: bool,
) -> FileChangeSummary {
    let mut kept = BTreeMap::new();
    for item in log.files.iter().filter(|item| !is_unverified(item) || super::review_source(item).is_some()) {
        merge_file_item_into_folded(&mut kept, item.clone(), fold);
    }
    overlay_rows(&mut kept, frozen.to_vec(), fold);
    let active = log
        .active_file_path
        .clone()
        .filter(|path| kept.contains_key(&fold_key(path, fold)));
    FileChangeSummary::from_files(
        kept.into_values().collect(),
        log.is_running && active.is_some(),
        active,
    )
    .with_incomplete(log.incomplete)
}

/// Verify a settled execution's bash rows once and keep the answer. A transient
/// Git failure freezes nothing and is retried by the next warm read.
pub(super) fn freeze_execution(run: &str, exec: &Execution, repository: &str) {
    if exec.status == "running" {
        return;
    }
    let key = (run.to_string(), exec.id.clone());
    let (summary, token) = {
        let Ok(guard) = super::cache().lock() else {
            return;
        };
        if guard.frozen.contains_key(&key)
            || guard.direct_snapshots.get(&key).is_some_and(|report| report.is_complete())
        {
            return;
        }
        let Some(log) = guard.log_changes.get(&key) else {
            return;
        };
        if !log.files.iter().any(is_unverified) {
            return;
        }
        (log.clone(), guard.log_token(&key))
    };
    let repository = Path::new(repository);
    let target = target_for(run, exec, repository);
    let fallback = fallback_target(repository);
    let fold = submission_fold(std::slice::from_ref(&target), &fallback);
    let Some(frozen) = verify_inner(
        summary,
        std::slice::from_ref(&target),
        &fallback,
        Mode::Freeze,
    ) else {
        return;
    };
    let rows: Vec<FileChangeItem> = frozen
        .files
        .into_iter()
        .filter(|item| item.source.as_deref() == Some(VERIFIED_SOURCE))
        .collect();
    let Ok(mut guard) = super::cache().lock() else {
        return;
    };
    // A concurrent log write means this answer describes an older parse.
    if guard.log_token(&key) != token || guard.frozen.contains_key(&key) {
        return;
    }
    guard.frozen.insert(key, FrozenRows { fold, rows });
    guard.note_mutation(run);
    guard.pending_frozen_saves.insert(run.to_owned());
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::Path, process::Command};

    fn git(root: &Path, args: &[&str]) {
        let status = Command::new("git")
            .arg("-C")
            .arg(root)
            .args(["-c", "user.name=t", "-c", "user.email=t@t"])
            .args(args)
            .status()
            .unwrap();
        assert!(status.success(), "git {args:?}");
    }

    // `warm_run_changes` silently skips when the shared cache is momentarily
    // busy. Capture a retrying fence first so assertions on warmed entries
    // measure the frozen history, not lock scheduling.
    fn warm_run(state: &crate::model::Snapshot, store: &crate::store::Store, root: &Path) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let fence = loop {
            match crate::file_changes::capture_warm_fence(state, None) {
                Ok(fence) => break fence,
                Err(error) => {
                    assert!(
                        error.contains("retry the read"),
                        "unexpected warm-fence error: {error}"
                    );
                    assert!(
                        std::time::Instant::now() < deadline,
                        "file-change cache stayed busy: {error}"
                    );
                    std::thread::sleep(std::time::Duration::from_millis(1));
                }
            }
        };
        crate::file_changes::warm_scoped_changes(state, store, Some(root), None, &fence).unwrap();
    }

    fn lead(path: &str, status: &str, source: &str) -> FileChangeItem {
        FileChangeItem {
            path: path.into(),
            old_path: None,
            status: status.into(),
            additions: 0,
            deletions: 0,
            is_running: false,
            owners: vec![Actor::Task("task".into())],
            execution_ids: vec!["exec".into()],
            source: Some(source.into()),
            content_version: None,
        }
    }

    fn repo() -> tempfile::TempDir {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        git(root, &["init", "-q"]);
        fs::write(root.join(".gitignore"), "node_modules/\n").unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/tracked.css"), "a\nb\nc\n").unwrap();
        fs::write(root.join("src/untouched.ts"), "x\n").unwrap();
        fs::write(root.join("src/removed.ts"), "one\ntwo\n").unwrap();
        git(root, &["add", "-A"]);
        git(root, &["commit", "-q", "-m", "base"]);
        temp
    }

    fn fallback(root: &Path) -> VerifyTarget {
        // These tests start from a clean checkout. Supply that exact starting
        // point rather than asking verification to look up a later HEAD.
        let mut direct_baseline = super::super::file_diff::working_tree_baseline(root);
        if let Some(base) = &mut direct_baseline {
            base.dirty = Some(HashSet::new());
        }
        VerifyTarget {
            owner: Some(Actor::Task("task".into())),
            execution_id: "exec".into(),
            root: root.to_path_buf(),
            before: String::new(),
            direct_baseline,
            after: None,
        }
    }

    #[test]
    fn a_planner_log_id_cannot_select_the_baseline_or_fingerprint_of_a_task() {
        let source = repo();
        let private = repo();
        let mut target = fallback(private.path());
        target.owner = Some(Actor::Task("planner".into()));
        let original = fallback(source.path());
        let path = "src/tracked.css";
        fs::write(private.path().join(path), "private task write").unwrap();
        let mut state = Snapshot {
            lifecycle: crate::model::RunState::fixture("running", true),
            ..Default::default()
        };
        state.mode.compile_mut().config = Some(crate::model::Config {
            repository: source.path().to_string_lossy().into_owned(),
            ..Default::default()
        });
        let mut task = settled_execution("exec", private.path());
        task.node = "planner".into();
        task.status = "running".into();
        task.completed_at = None;
        state.executions.push(task);

        for (actor, root, changed) in [
            (Actor::Planner, source.path(), false),
            (Actor::Task("planner".into()), private.path(), true),
        ] {
            let mut row = lead(path, "modified", "bash-candidate");
            row.owners = vec![actor];
            let mut summary = FileChangeSummary::from_files(vec![row], true, None);
            super::super::refresh_live_content_versions(&mut summary, &state);
            let expected = super::super::file_content_fingerprint(&root.join(path)).unwrap();
            assert_eq!(summary.files[0].content_version, Some(format!("live:{expected}")));
            let checked = verify_bash_changes(summary, std::slice::from_ref(&target), &original);
            assert_eq!(!checked.files.is_empty(), changed);
        }
    }

    #[test]
    fn an_uncaptured_direct_baseline_never_claims_a_later_checkout_edit() {
        let temp = repo();
        let root = temp.path();
        let run = uuid::Uuid::new_v4().to_string();
        let target = target_for(&run, &settled_execution("exec", root), root);
        fs::write(root.join("src/tracked.css"), "manual edit").unwrap();
        let summary = FileChangeSummary::from_files(
            vec![lead("src/tracked.css", "modified", "bash-candidate")], false, None,
        );
        let checked = verify_bash_changes(summary, &[target], &fallback_target(root));
        assert!(checked.files.is_empty());
    }

    #[test]
    fn temporary_and_ignored_deletions_leave_no_row_but_tracked_ones_keep_content() {
        let temp = repo();
        let root = temp.path();
        fs::remove_file(root.join("src/removed.ts")).unwrap();
        let summary = FileChangeSummary::from_files(
            vec![
                lead("scripts/_shot2.mjs", "deleted", "bash"),
                lead("node_modules/.vite-shot", "deleted", "bash"),
                lead("src/removed.ts", "deleted", "bash"),
            ],
            false,
            None,
        );
        let verified = verify_bash_changes(summary, &[], &fallback(root));
        assert_eq!(verified.total_files, 1, "{:?}", verified.files);
        let row = &verified.files[0];
        assert_eq!(row.path, "src/removed.ts");
        assert_eq!((row.status.as_str(), row.deletions), ("deleted", 2));
        assert_eq!(verified.deleted_count, 1);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn covers_equates_macos_unicode_spellings_without_case_folding() {
        assert!(covers("café.txt", "cafe\u{301}.txt", false));
        assert!(covers("cafe\u{301}.txt/child", "café.txt/child", false));
        assert!(covers("Café.txt", "cafe\u{301}.txt", true));
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn case_mismatched_bash_lead_still_verifies_the_real_deletion() {
        let temp = repo();
        let root = temp.path();
        if !crate::path_identity::case_insensitive_volume(root) {
            return;
        }
        // Git tracks an upper-case name; the bash lead spells it lower-case.
        fs::write(root.join("README.md"), "one\ntwo\n").unwrap();
        git(root, &["add", "README.md"]);
        git(root, &["commit", "-q", "-m", "readme"]);
        // On NTFS the lower-case removal really deletes the tracked file.
        fs::remove_file(root.join("readme.md")).unwrap();
        let summary = FileChangeSummary::from_files(
            vec![lead("readme.md", "deleted", "bash")],
            false,
            None,
        );
        let verified = verify_bash_changes(summary, &[], &fallback(root));
        assert_eq!(verified.total_files, 1, "{:?}", verified.files);
        let row = &verified.files[0];
        // Display keeps Git's canonical spelling, not the lead's.
        assert_eq!(row.path, "README.md");
        assert_eq!((row.status.as_str(), row.deletions), ("deleted", 2));
    }

    #[test]
    fn write_leads_keep_only_paths_that_really_differ_from_the_baseline() {
        let temp = repo();
        let root = temp.path();
        fs::write(root.join("src/tracked.css"), "a\nB\nc\nd\n").unwrap();
        fs::write(root.join("brand-new.md"), "hello\nworld\n").unwrap();
        // Another agent's edit that this command never named stays out.
        fs::write(root.join("src/untouched.ts"), "changed by someone else\n").unwrap();
        fs::create_dir_all(root.join("node_modules")).unwrap();
        fs::write(root.join("node_modules/cache.js"), "ignored\n").unwrap();
        let summary = FileChangeSummary::from_files(
            vec![
                lead("src/tracked.css", "modified", "bash-candidate"),
                lead("brand-new.md", "modified", "bash-candidate"),
                lead("src/read-only.ts", "modified", "bash-candidate"),
                lead("node_modules/cache.js", "modified", "bash-candidate"),
            ],
            false,
            None,
        );
        let verified = verify_bash_changes(summary, &[], &fallback(root));
        let rows: Vec<(&str, &str, usize, usize)> = verified
            .files
            .iter()
            .map(|file| {
                (
                    file.path.as_str(),
                    file.status.as_str(),
                    file.additions,
                    file.deletions,
                )
            })
            .collect();
        assert_eq!(
            rows,
            [
                ("brand-new.md", "added", 2, 0),
                ("src/tracked.css", "modified", 2, 1)
            ]
        );
    }

    #[test]
    fn precise_rows_win_and_directories_expand_to_their_files() {
        let temp = repo();
        let root = temp.path();
        fs::write(root.join("src/tracked.css"), "a\nB\nc\n").unwrap();
        fs::remove_dir_all(root.join("src")).unwrap_or_default();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/tracked.css"), "a\nB\nc\n").unwrap();
        let mut precise = lead("src/tracked.css", "modified", "edit");
        precise.additions = 7;
        precise.deletions = 5;
        let summary = FileChangeSummary::from_files(
            vec![
                precise,
                lead("src/tracked.css", "modified", "bash-candidate"),
                lead("src", "deleted", "bash"),
            ],
            false,
            None,
        );
        let verified = verify_bash_changes(summary, &[], &fallback(root));
        let tracked = verified
            .files
            .iter()
            .find(|file| file.path == "src/tracked.css")
            .unwrap();
        assert_eq!((tracked.additions, tracked.deletions), (7, 5));
        assert!(tracked.source.as_deref() == Some("edit"));
        let removed: Vec<&str> = verified
            .files
            .iter()
            .filter(|file| file.status == "deleted")
            .map(|file| file.path.as_str())
            .collect();
        assert_eq!(removed, ["src/removed.ts", "src/untouched.ts"]);
    }

    #[test]
    fn direct_preview_mtime_only_and_interior_edits_to_large_files() {
        let temp = repo();
        let root = temp.path();
        let work = root.to_str().unwrap();
        let path = root.join("large.txt");
        let mut bytes = vec![b'a'; 600 * 1024];
        fs::write(&path, &bytes).unwrap();
        git(root, &["add", "large.txt"]);
        git(root, &["commit", "-qm", "large input"]);
        let mut acc = super::super::ChangeAccumulator { track_operation_snapshots: true, ..Default::default() };
        for (id, command) in [("touch", "touch large.txt"), ("edit", "sed -i s/a/b/ large.txt")] {
            let log = bash_lines(id, command, 0);
            let (start, end) = log.split_once('\n').unwrap();
            super::super::apply_jsonl(&mut acc, start, Some(&Actor::Task("task".into())), "exec", work, work, true);
            if id == "touch" {
                fs::File::options().write(true).open(&path).unwrap()
                    .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(86400)).unwrap();
            } else {
                bytes[300 * 1024] = b'b';
                fs::write(&path, &bytes).unwrap();
            }
            super::super::apply_jsonl(&mut acc, end, Some(&Actor::Task("task".into())), "exec", work, work, false);
            // Freeze bypasses the live poll TTL between the two commands.
            let summary = verify_inner(super::super::accumulator_summary(&acc), &[], &fallback(root), Mode::Freeze).unwrap();
            if id == "touch" { assert!(summary.files.is_empty()); }
            else { assert_eq!(rows(&summary), [("large.txt".into(), "modified".into(), 1, 1)]); }
        }
    }

    #[test]
    fn background_bash_oversized_output_in_a_plain_folder_keeps_proven_changes() {
        use super::super::{operations, parse_jsonl_file_changes};
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let work = root.to_str().unwrap();
        let mut evidence = operations::ToolEvidence::default();
        for (id, background, size, byte, status) in [
            ("create", true, 600, b'a', Some("added")),
            ("append", false, 610, b'a', Some("modified")),
            ("edge", true, 610, b'b', Some("modified")),
            ("noop", true, 610, b'b', None),
        ] {
            let args = serde_json::json!({"command":"cat source > big.bin", "background":background});
            let start = serde_json::json!({"type":"tool_execution_start", "toolName":"bash",
                "toolCallId":id, "args":args});
            evidence.begin(root, id, "bash", &args);
            fs::write(root.join("big.bin"), vec![byte; size * 1024]).unwrap();
            evidence.finish(root, id);
            assert!(!evidence.take_complete(id));
            let mut end = serde_json::json!({"type":"tool_execution_end", "toolName":"bash",
                "toolCallId":id, "isError":id == "edge", "piNFileCoverageIncomplete":true});
            if let Some(value) = evidence.take(id) {
                end[operations::FIELD] = value;
            }
            let log = format!("{start}\n{end}");
            let parsed = parse_jsonl_file_changes(&log, Some(&Actor::Task("task".into())), "exec", work, work, false);
            let summary = verify_inner(parsed, &[], &fallback(root), Mode::Freeze).unwrap();
            assert!(summary.incomplete);
            if let Some(status) = status {
                assert_eq!(rows(&summary), [("big.bin".into(), status.into(), 0, 0)]);
                assert!(end[operations::FIELD]["big.bin"]["patch"].is_null());
            } else {
                assert!(end.get(operations::FIELD).is_none());
                assert!(summary.files.is_empty());
            }
        }
    }

    #[test]
    fn background_bash_oversized_output_still_uses_git_line_counts() {
        use super::super::{operations, parse_jsonl_file_changes};
        let temp = repo();
        let root = temp.path();
        let work = root.to_str().unwrap();
        let mut evidence = operations::ToolEvidence::default();
        let args = serde_json::json!({"command":"cat source > src/tracked.css", "background":true});
        evidence.begin(root, "job", "bash", &args);
        fs::write(root.join("src/tracked.css"), vec![b'a'; 600 * 1024]).unwrap();
        evidence.finish(root, "job");
        let mut end = serde_json::json!({"type":"tool_execution_end", "toolName":"bash",
            "toolCallId":"job", "piNFileCoverageIncomplete":true});
        end[operations::FIELD] = evidence.take("job").unwrap();
        let parsed = parse_jsonl_file_changes(&end.to_string(), Some(&Actor::Task("task".into())), "exec", work, work, false);
        let summary = verify_inner(parsed, &[], &fallback(root), Mode::Freeze).unwrap();
        assert_eq!(rows(&summary), [("src/tracked.css".into(), "modified".into(), 1, 3)]);
    }

    #[test]
    fn oversized_bash_reversal_uses_only_a_clean_git_baseline() {
        use super::super::{accumulator_summary, apply_jsonl, parse_jsonl_file_changes, ChangeAccumulator};
        for (git, dirty) in [(true, false), (true, true), (false, false)] {
            let temp = if git { repo() } else { tempfile::tempdir().unwrap() };
            let root = temp.path();
            let work = root.to_str().unwrap();
            let path = "src/tracked.css";
            fs::create_dir_all(root.join("src")).unwrap();
            if dirty || !git {
                fs::write(root.join(path), "user edit\n").unwrap();
            }
            let mut target = fallback(root);
            target.direct_baseline = super::super::file_diff::working_tree_baseline(root);
            assert_eq!(target.direct_baseline.is_some(), git);
            let mut evidence = operations::ToolEvidence::default();
            let mut acc = ChangeAccumulator { track_operation_snapshots: true, ..Default::default() };
            let mut log = String::new();
            for (id, bytes) in [("expand", vec![b'a'; 600 * 1024]), ("restore", b"a\nb\nc\n".to_vec())] {
                let args = serde_json::json!({"command":"cat source > src/tracked.css", "background":true});
                let start = serde_json::json!({"type":"tool_execution_start", "toolName":"bash",
                    "toolCallId":id, "args":args});
                apply_jsonl(&mut acc, &start.to_string(), Some(&Actor::Task("task".into())), "exec", work, work, true);
                evidence.begin(root, id, "bash", &args);
                fs::write(root.join(path), bytes).unwrap();
                evidence.finish(root, id);
                let mut end = serde_json::json!({"type":"tool_execution_end", "toolName":"bash",
                    "toolCallId":id, "piNFileCoverageIncomplete":true});
                end[operations::FIELD] = evidence.take(id).unwrap();
                apply_jsonl(&mut acc, &end.to_string(), Some(&Actor::Task("task".into())), "exec", work, work, true);
                log.push_str(&format!("{start}\n{end}\n"));
            }
            let cold = parse_jsonl_file_changes(&log, Some(&Actor::Task("task".into())), "exec", work, work, false);
            for parsed in [cold, accumulator_summary(&acc)] {
                let live = verify_inner(parsed.clone(), &[], &target, Mode::Live).unwrap();
                let frozen = verify_inner(parsed.clone(), &[], &target, Mode::Freeze).unwrap();
                let saved = frozen.files.iter().filter(|row| row.source.as_deref() == Some(VERIFIED_SOURCE))
                    .cloned().collect::<Vec<_>>();
                let replay = apply_frozen(&parsed, &saved, crate::path_identity::case_insensitive_volume(root));
                for view in [live, frozen, replay] {
                    assert!(view.incomplete);
                    if git && !dirty {
                        assert!(view.files.is_empty(), "{:?}", rows(&view));
                    } else {
                        assert_eq!(rows(&view), [(path.into(), "modified".into(), 0, 0)]);
                    }
                }
            }
        }
    }

    #[test]
    fn oversized_bash_then_a_measured_edit_still_uses_the_net_diff() {
        let temp = repo();
        let root = temp.path();
        for track_operation_snapshots in [false, true] {
            let mut acc = super::super::ChangeAccumulator { track_operation_snapshots, ..Default::default() };
            let path = "src/tracked.css";
            for source in [operations::PARTIAL_SOURCE, operations::SOURCE] {
                super::super::merge_operation_item(&mut acc, lead(path, "modified", source));
            }
            let parsed = acc.into_settled_summary();
            let frozen = verify_inner(parsed.clone(), &[], &fallback(root), Mode::Freeze).unwrap();
            assert!(frozen.files.is_empty());
            // One execution's baseline cannot establish the net change across two.
            let mut merged = parsed;
            merged.files[0].execution_ids.push("other".into());
            let frozen = verify_inner(merged, &[], &fallback(root), Mode::Freeze).unwrap();
            assert_eq!(rows(&frozen), [(path.into(), "modified".into(), 0, 0)]);
        }
    }

    #[test]
    fn changing_snapshot_budget_does_not_report_an_untouched_file() {
        let temp = repo();
        let root = temp.path();
        let work = root.to_str().unwrap();
        let bytes = vec![b'x'; 512 * 1024];
        for name in ["a.txt", "b.txt", "c.txt", "d.txt", "untouched.txt"] {
            fs::write(root.join(name), &bytes).unwrap();
        }
        git(root, &["add", "*.txt"]);
        git(root, &["commit", "-qm", "formatter inputs"]);
        let mut acc = super::super::ChangeAccumulator {
            track_operation_snapshots: true,
            ..Default::default()
        };
        let log = bash_lines("fmt", "prettier --write a.txt b.txt c.txt d.txt untouched.txt", 0);
        let (start, end) = log.split_once('\n').unwrap();
        super::super::apply_jsonl(&mut acc, start, Some(&Actor::Task("task".into())), "exec", work, work, true);
        fs::write(root.join("a.txt"), "").unwrap();
        super::super::apply_jsonl(&mut acc, end, Some(&Actor::Task("task".into())), "exec", work, work, false);
        let summary = verify_bash_changes(super::super::accumulator_summary(&acc), &[], &fallback(root));
        assert_eq!(rows(&summary), [("a.txt".into(), "modified".into(), 0, 1)]);
    }

    #[test]
    fn live_formatter_directory_lead_expands_changed_children() {
        let temp = repo();
        let root = temp.path();
        let work = root.to_str().unwrap();
        let mut acc = super::super::ChangeAccumulator {
            track_operation_snapshots: true,
            ..Default::default()
        };
        let start = r#"{"type":"tool_execution_start","toolCallId":"f","toolName":"bash","args":{"command":"prettier --write src"}}"#;
        let end = r#"{"type":"tool_execution_end","toolCallId":"f","isError":false}"#;
        super::super::apply_jsonl(&mut acc, start, Some(&Actor::Task("task".into())), "exec", work, work, true);
        fs::write(root.join("src/tracked.css"), "a\nB\nc\n").unwrap();
        super::super::apply_jsonl(&mut acc, end, Some(&Actor::Task("task".into())), "exec", work, work, false);
        let summary = verify_bash_changes(super::super::accumulator_summary(&acc), &[], &fallback(root));
        assert_eq!((summary.total_files, summary.total_additions, summary.total_deletions), (1, 1, 1));
        assert_eq!(summary.files[0].path, "src/tracked.css");
    }

    #[test]
    fn late_bash_start_verifies_writes_and_deletions_against_the_baseline() {
        let temp = repo();
        let root = temp.path();
        let work = root.to_str().unwrap();
        let run = uuid::Uuid::new_v4().to_string();
        super::super::record_execution_start(&run, &settled_execution("exec", root), work);
        // The append has already happened when the writer consumes the start.
        fs::write(root.join("src/tracked.css"), "a\nb\nc\nd\n").unwrap();
        fs::remove_file(root.join("src/removed.ts")).unwrap();
        let log = bash_lines("a", "echo d >> src/tracked.css && rm -f src/removed.ts scratch.tmp && touch src/untouched.ts", 0);
        let (start, end) = log.split_once('\n').unwrap();
        for chunk in [start, end] {
            super::super::update_from_log_chunk(&run, "exec", Some(&Actor::Task("task".into())), work, work, chunk, true);
        }
        super::super::settle(&run, "exec");
        freeze_execution(&run, &settled_execution("exec", root), work);
        super::super::persist_run(root, &run).unwrap();
        let path = super::super::persisted_path(root, &run).unwrap();
        let saved = super::super::read_persisted(&path).unwrap().unwrap();
        assert_eq!(rows(&saved.executions["exec"]), [
            ("src/removed.ts".into(), "deleted".into(), 0, 2),
            ("src/tracked.css".into(), "modified".into(), 1, 0),
        ]);
        super::super::invalidate_run(&run);
    }

    #[test]
    fn direct_preview_counts_measured_and_late_appends_in_either_order() {
        for delayed_first in [true, false] {
            let temp = repo();
            let root = temp.path();
            let work = root.to_str().unwrap();
            let run = uuid::Uuid::new_v4().to_string();
            let mut exec = settled_execution("exec", root);
            exec.status = "running".into();
            super::super::record_execution_start(&run, &exec, work);
            let feed = |chunk: &str| {
                super::super::update_from_log_chunk(&run, "exec", Some(&Actor::Task("task".into())), work, work, chunk, true);
            };
            for (index, (text, contents)) in [("d", "a\nb\nc\nd\n"), ("e", "a\nb\nc\nd\ne\n")].into_iter().enumerate() {
                let log = bash_lines(&index.to_string(), &format!("echo {text} >> src/tracked.css"), 0);
                let (start, end) = log.split_once('\n').unwrap();
                let delayed = (index == 0) == delayed_first;
                if !delayed { feed(start); }
                fs::write(root.join("src/tracked.css"), contents).unwrap();
                if delayed { feed(start); }
                feed(end);
            }
            exec.status = "completed".into();
            super::super::settle_execution(&run, &exec, work);
            let summary = super::super::get_cached_execution_changes(&run, &exec).unwrap();
            assert_eq!(rows(&summary), [("src/tracked.css".into(), "modified".into(), 2, 0)]);
            super::super::invalidate_run(&run);
        }
    }

    #[test]
    fn direct_preview_noop_leaves_initial_user_edits_unclaimed() {
        let temp = repo();
        let root = temp.path();
        let work = root.to_str().unwrap();
        fs::write(root.join("src/tracked.css"), "user edit\n").unwrap();
        fs::create_dir(root.join("user-dir")).unwrap();
        fs::write(root.join("user-dir/untracked.txt"), "user file\n").unwrap();
        let run = uuid::Uuid::new_v4().to_string();
        let mut exec = settled_execution("exec", root);
        exec.status = "running".into();
        super::super::record_execution_start(&run, &exec, work);
        let log = bash_lines("noop", "sed -i s/missing/replacement/ src/tracked.css user-dir/untracked.txt", 0);
        let (start, end) = log.split_once('\n').unwrap();
        for chunk in [start, end] {
            super::super::update_from_log_chunk(&run, "exec", Some(&Actor::Task("task".into())), work, work, chunk, true);
        }
        exec.status = "completed".into();
        super::super::settle_execution(&run, &exec, work);
        assert!(super::super::get_cached_execution_changes(&run, &exec).is_none());
        super::super::invalidate_run(&run);
    }

    #[test]
    fn direct_preview_filters_initial_edits_relative_to_a_git_subdirectory() {
        let temp = repo();
        let repo = temp.path();
        let root = repo.join(" nested workspace");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("user.txt"), "base\n").unwrap();
        fs::write(root.join("agent.txt"), "base\n").unwrap();
        git(repo, &["add", "."]);
        git(repo, &["commit", "-qm", "nested inputs"]);
        fs::write(root.join("user.txt"), "existing edit\n").unwrap();
        fs::write(root.join("untracked.txt"), "existing file\n").unwrap();

        let work = root.to_str().unwrap();
        let run = uuid::Uuid::new_v4().to_string();
        let mut exec = settled_execution("exec", &root);
        exec.status = "running".into();
        super::super::record_execution_start(&run, &exec, work);
        fs::write(root.join("agent.txt"), "base\nnew line\n").unwrap();
        let log = bash_lines("late", "sed -i s/example/replacement/ user.txt untracked.txt agent.txt", 0);
        super::super::update_from_log_chunk(&run, "exec", Some(&Actor::Task("task".into())), work, work, &log, true);
        exec.status = "completed".into();
        super::super::settle_execution(&run, &exec, work);
        let summary = super::super::get_cached_execution_changes(&run, &exec).unwrap();
        assert_eq!(rows(&summary), [("agent.txt".into(), "modified".into(), 1, 0)]);
        super::super::invalidate_run(&run);
    }

    #[test]
    fn batched_direct_bash_changes_survive_commit_before_settlement_and_first_read() {
        let temp = repo();
        let root = temp.path();
        let work = root.to_str().unwrap();
        let run = uuid::Uuid::new_v4().to_string();
        let mut exec = settled_execution("exec", root);
        exec.status = "running".into();
        super::super::record_execution_start(&run, &exec, work);
        let data = tempfile::tempdir().unwrap();
        // A sibling may checkpoint the Run before this execution emits its first tool.
        super::super::persist_run(data.path(), &run).unwrap();
        super::super::invalidate_run(&run);
        super::super::hydrate_run(data.path(), &run).unwrap();
        fs::write(root.join("src/tracked.css"), "a\nB\nc\n").unwrap();
        fs::remove_file(root.join("src/removed.ts")).unwrap();
        git(root, &["commit", "-qam", "agent changes"]);
        let log = bash_lines("batch", "echo B > src/tracked.css; rm src/removed.ts; false", 1);
        super::super::update_from_log_chunk(&run, "exec", Some(&Actor::Task("task".into())), work, work, &log, true);
        exec.status = "completed".into();
        super::super::settle_execution(&run, &exec, work);
        // A later checkout even restores the original bytes before the first read.
        git(root, &["checkout", "HEAD^", "--", "src"]);
        super::super::persist_run(data.path(), &run).unwrap();
        super::super::invalidate_run(&run);
        super::super::hydrate_run(data.path(), &run).unwrap();
        assert_eq!(rows(&super::super::get_cached_execution_changes(&run, &exec).unwrap()), [
            ("src/removed.ts".into(), "deleted".into(), 0, 2),
            ("src/tracked.css".into(), "modified".into(), 1, 1),
        ]);
        super::super::invalidate_run(&run);
    }

    #[test]
    fn failed_moves_and_removals_only_report_matching_changes() {
        let temp = repo();
        let root = temp.path();
        let work = root.to_str().unwrap();
        fs::rename(root.join("src/removed.ts"), root.join("moved.ts")).unwrap();
        fs::write(root.join("src/tracked.css"), "unrelated\n").unwrap();
        fs::write(root.join("unrelated.md"), "already here\n").unwrap();
        let log = bash_lines("partial", "mv src/removed.ts moved.ts; mv missing unrelated.md; false && rm src/tracked.css", 1);
        let parsed = super::super::parse_jsonl_file_changes(&log, Some(&Actor::Task("task".into())), "exec", work, work, false);
        assert_eq!(rows(&verify_bash_changes(parsed, &[], &fallback(root))), [
            ("moved.ts".into(), "added".into(), 2, 0),
            ("src/removed.ts".into(), "deleted".into(), 0, 2),
        ]);
    }

    #[test]
    fn failed_bash_deletion_with_live_samples_in_a_plain_folder() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let work = root.to_str().unwrap();
        let log = bash_lines("partial", "rm old.txt; false", 1);
        let (start, end) = log.split_once('\n').unwrap();
        let mut acc = super::super::ChangeAccumulator { track_operation_snapshots: true, ..Default::default() };
        fs::write(root.join("old.txt"), "old\n").unwrap();
        super::super::apply_jsonl(&mut acc, start, Some(&Actor::Task("task".into())), "exec", work, work, true);
        fs::remove_file(root.join("old.txt")).unwrap();
        super::super::apply_jsonl(&mut acc, end, Some(&Actor::Task("task".into())), "exec", work, work, true);
        assert_eq!(rows(&verify_bash_changes(acc.into_settled_summary(), &[], &fallback(root))), [
            ("old.txt".into(), "deleted".into(), 0, 1),
        ]);
    }

    #[test]
    fn plain_folders_keep_deletions_and_drop_unverifiable_leads() {
        let temp = tempfile::tempdir().unwrap();
        let summary = FileChangeSummary::from_files(
            vec![
                lead("gone.txt", "deleted", "bash"),
                lead("edited.txt", "modified", "bash-candidate"),
            ],
            false,
            None,
        );
        let verified = verify_bash_changes(summary, &[], &fallback(temp.path()));
        let paths: Vec<&str> = verified
            .files
            .iter()
            .map(|file| file.path.as_str())
            .collect();
        assert_eq!(paths, ["gone.txt"]);
    }
    #[test]
    fn bash_only_conversation_shows_real_edits_and_hides_scratch_files() {
        let temp = repo();
        let root = temp.path();
        let work = root.to_string_lossy().to_string();
        // What the agent's shell commands really did to the tree.
        fs::write(root.join("src/tracked.css"), "a\nB\nc\n").unwrap();
        fs::write(root.join("src/untouched.ts"), "someone else\n").unwrap();
        let call = |id: &str, command: &str, exit: i32| {
            let start = serde_json::json!({
                "type": "tool_execution_start", "toolCallId": id, "toolName": "bash",
                "args": { "command": command }
            });
            let end = serde_json::json!({
                "type": "tool_execution_end", "toolCallId": id, "toolName": "bash",
                "isError": exit != 0, "result": { "details": { "exitCode": exit } }
            });
            format!("{start}\n{end}")
        };
        let jsonl = [
            call(
                "t1",
                &format!(
                    "cd {work} && python3 - <<'EOF'\np='src/tracked.css'\ns=open(p).read()\nopen(p,'w').write(s.replace('b','B'))\nrm src/untouched.ts\nEOF\ncat > scripts/_shot2.mjs <<'EOF'\nconsole.log('rm src/removed.ts')\nEOF"
                ),
                0,
            ),
            // The trailing grep exits 1, which used to discard every earlier change.
            call(
                "t2",
                &format!("cd {work} && rm scripts/_shot2.mjs; rm -rf node_modules/.vite-shot; grep -c nothing README.md"),
                1,
            ),
        ]
        .join("\n");
        let parsed =
            super::super::parse_jsonl_file_changes(&jsonl, Some(&Actor::Task("task".into())), "exec", &work, &work, false);
        let verified = verify_bash_changes(parsed, &[], &fallback(root));
        let rows: Vec<(&str, &str)> = verified
            .files
            .iter()
            .map(|file| (file.path.as_str(), file.status.as_str()))
            .collect();
        assert_eq!(
            rows,
            [("src/tracked.css", "modified")],
            "{:?}",
            verified.files
        );
    }

    fn bash_lines(id: &str, command: &str, exit: i32) -> String {
        let start = serde_json::json!({
            "type": "tool_execution_start", "toolCallId": id, "toolName": "bash",
            "args": { "command": command }
        });
        let end = serde_json::json!({
            "type": "tool_execution_end", "toolCallId": id, "toolName": "bash",
            "isError": exit != 0, "result": { "details": { "exitCode": exit } }
        });
        format!("{start}\n{end}\n")
    }

    fn settled_execution(id: &str, root: &Path) -> Execution {
        Execution {
            merger_target: None,
            id: id.into(),
            node: "task".into(),
            revision: 1,
            attempt: 1,
            session_id: id.into(),
            worktree: root.to_string_lossy().into_owned(),
            before: String::new(),
            workspace_lineage: vec![],
            after: None,
            input: None,
            result: None,
            status: "completed".into(),
            output: String::new(),
            output_bytes: 0,
            pid: None,
            started_at: 0,
            completed_at: None,
            metrics: None,
        }
    }

    fn rows(summary: &FileChangeSummary) -> Vec<(String, String, usize, usize)> {
        summary
            .files
            .iter()
            .map(|file| {
                (
                    file.path.clone(),
                    file.status.clone(),
                    file.additions,
                    file.deletions,
                )
            })
            .collect()
    }

    #[test]
    fn leads_beyond_the_cap_are_dropped_but_deletions_stay_verified() {
        let temp = repo();
        let root = temp.path();
        fs::remove_file(root.join("src/removed.ts")).unwrap();
        fs::write(root.join("zz-new.md"), "late\n").unwrap();
        let mut files = vec![lead("src/removed.ts", "deleted", "bash")];
        files.extend(
            (0..MAX_VERIFIED_PATHS + 50)
                .map(|index| lead(&format!("a{index:04}.md"), "modified", "bash-candidate")),
        );
        files.push(lead("zz-new.md", "modified", "bash-candidate"));
        let verified = verify_bash_changes(
            FileChangeSummary::from_files(files, false, None),
            &[],
            &fallback(root),
        );
        let paths: Vec<&str> = verified.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(
            paths,
            ["src/removed.ts"],
            "the lead past the cap is dropped"
        );
    }

    #[test]
    fn a_wedged_call_gives_up_at_the_deadline() {
        let started = Instant::now();
        let slow = within_deadline(Duration::from_millis(50), || {
            std::thread::sleep(Duration::from_millis(1_000));
            1
        });
        assert!(slow.is_none() && started.elapsed() < Duration::from_millis(800));
        assert_eq!(within_deadline(Duration::from_secs(5), || 7), Some(7));
    }

    #[test]
    fn a_failed_git_call_is_not_frozen_and_never_counts_as_unchanged() {
        let temp = repo();
        let root = temp.path();
        let broken = VerifyTarget {
            owner: Some(Actor::Task("task".into())),
            execution_id: "exec".into(),
            root: root.to_path_buf(),
            before: "0123456789abcdef0123456789abcdef01234567".into(),
            direct_baseline: None,
            after: None,
        };
        let summary = || {
            FileChangeSummary::from_files(
                vec![
                    lead("src/removed.ts", "deleted", "bash"),
                    lead("src/tracked.css", "modified", "bash-candidate"),
                ],
                false,
                None,
            )
        };
        assert!(
            verify_inner(summary(), &[broken.clone()], &fallback(root), Mode::Freeze).is_none()
        );
        let live = verify_inner(summary(), &[broken], &fallback(root), Mode::Live).unwrap();
        assert_eq!(
            live.files
                .iter()
                .map(|f| f.path.as_str())
                .collect::<Vec<_>>(),
            ["src/removed.ts"],
            "an unanswered question keeps the deletion and drops the lead"
        );
    }

    #[test]
    fn explicit_snapshots_verify_against_their_own_before_and_after() {
        let temp = repo();
        let root = temp.path();
        let before = crate::workspace::git(root, &["rev-parse", "HEAD"]).unwrap();
        fs::write(root.join("src/tracked.css"), "a\nb\nc\nd\n").unwrap();
        git(root, &["add", "-A"]);
        git(root, &["commit", "-q", "-m", "agent"]);
        let after = crate::workspace::git(root, &["rev-parse", "HEAD"]).unwrap();
        fs::write(root.join("later-user-file.md"), "not in the snapshot\n").unwrap();
        let summary = || {
            FileChangeSummary::from_files(
                vec![
                    lead("src/tracked.css", "modified", "bash-candidate"),
                    lead("later-user-file.md", "modified", "bash-candidate"),
                ],
                false,
                None,
            )
        };
        let settled = VerifyTarget {
            owner: Some(Actor::Task("task".into())),
            execution_id: "exec".into(),
            root: root.to_path_buf(),
            before: before.clone(),
            direct_baseline: None,
            after: Some(after),
        };
        let verified = verify_bash_changes(summary(), &[settled], &fallback(root));
        assert_eq!(
            rows(&verified),
            [("src/tracked.css".into(), "modified".into(), 1, 0)]
        );
        let running = VerifyTarget {
            owner: Some(Actor::Task("task".into())),
            execution_id: "exec".into(),
            root: root.to_path_buf(),
            before,
            direct_baseline: None,
            after: None,
        };
        let live = verify_bash_changes(summary(), &[running], &fallback(root));
        assert_eq!(
            rows(&live),
            [
                ("later-user-file.md".into(), "added".into(), 1, 0),
                ("src/tracked.css".into(), "modified".into(), 1, 0)
            ]
        );
    }

    #[test]
    fn frozen_bash_history_survives_a_later_commit_and_a_restart() {
        let temp = repo();
        let root = temp.path();
        let work = root.to_string_lossy().to_string();
        let run = "frozen-bash-run";
        let execution = settled_execution("exec", root);
        crate::file_changes::invalidate_run(run);
        crate::file_changes::record_execution_start(run, &execution, &work);
        fs::write(root.join("src/tracked.css"), "a\nB\nc\n").unwrap();
        fs::write(root.join("brand-new.md"), "hi\n").unwrap();
        fs::remove_file(root.join("src/removed.ts")).unwrap();
        let command = format!(
            "cd {work} && sed -i 's/b/B/' src/tracked.css && echo hi > brand-new.md && rm src/removed.ts && rm scratch.tmp"
        );
        crate::file_changes::update_from_log_text(
            run,
            "exec",
            Some(&Actor::Task("task".into())),
            &work,
            &work,
            &bash_lines("t1", &command, 0),
            false,
            true,
        );
        let data = tempfile::tempdir().unwrap();
        let store = crate::store::Store::open(&data.path().join("events.sqlite")).unwrap();
        crate::file_changes::persist_run(data.path(), run).unwrap();
        crate::file_changes::invalidate_run(run);
        let state = crate::model::Snapshot {
            run_id: run.into(),
            executions: vec![execution.clone()],
            ..Default::default()
        };
        let blocked = data.path().join("file-changes").join(run).join("changes.json.tmp");
        fs::create_dir(&blocked).unwrap();
        warm_run(&state, &store, data.path());

        // The user commits everything while the first verified save is blocked.
        git(root, &["add", "-A"]);
        git(root, &["commit", "-q", "-m", "user commit"]);
        let frozen = crate::file_changes::get_cached_execution_changes(run, &execution).unwrap();
        let expected = vec![
            ("brand-new.md".to_string(), "added".to_string(), 1, 0),
            ("src/removed.ts".to_string(), "deleted".to_string(), 0, 2),
            ("src/tracked.css".to_string(), "modified".to_string(), 1, 1),
        ];
        assert_eq!(rows(&frozen), expected);
        assert!(frozen
            .files
            .iter()
            .all(|file| file.source.as_deref() == Some(VERIFIED_SOURCE)));

        fs::remove_dir(blocked).unwrap();
        warm_run(&state, &store, data.path());
        // A retry saves the original observation, even though HEAD now matches the tree.
        crate::file_changes::invalidate_run(run);
        crate::file_changes::hydrate_run(data.path(), run).unwrap();
        let restored = crate::file_changes::get_cached_execution_changes(run, &execution).unwrap();
        assert_eq!(rows(&restored), expected);
        crate::file_changes::invalidate_run(run);
    }

    #[test]
    fn verifies_paths_relative_to_subdirectories_and_shadow_repositories() {
        // Subdirectory of a standard Git repository: `--relative` must keep
        // paths relative to that subdirectory, not the Git toplevel.
        let temp = repo();
        let subdir = temp.path().join("src");
        fs::write(subdir.join("tracked.css"), "a\nB\nc\n").unwrap();
        fs::remove_file(subdir.join("removed.ts")).unwrap();
        let sub_summary = FileChangeSummary::from_files(
            vec![
                lead("tracked.css", "modified", "bash-candidate"),
                lead("removed.ts", "deleted", "bash"),
                lead("scratch.tmp", "deleted", "bash"),
            ],
            false,
            None,
        );
        let verified_sub = verify_bash_changes(sub_summary, &[], &fallback(&subdir));
        assert_eq!(
            rows(&verified_sub),
            [
                ("removed.ts".into(), "deleted".into(), 0, 2),
                ("tracked.css".into(), "modified".into(), 1, 1),
            ]
        );

        // Plain folder with a materialized shadow repository.
        let plain_temp = tempfile::tempdir().unwrap();
        let plain = plain_temp.path().join("plain");
        fs::create_dir_all(&plain).unwrap();
        fs::write(plain.join("a.txt"), "old\n").unwrap();
        fs::write(plain.join("b.txt"), "bye\n").unwrap();
        let _shadow_head = crate::workspace::snapshot_repository(&plain).unwrap();
        fs::write(plain.join("a.txt"), "new\n").unwrap();
        fs::remove_file(plain.join("b.txt")).unwrap();
        fs::write(plain.join("c.txt"), "added\n").unwrap();
        let plain_summary = FileChangeSummary::from_files(
            vec![
                lead("a.txt", "modified", "bash-candidate"),
                lead("b.txt", "deleted", "bash"),
                lead("c.txt", "modified", "bash-candidate"),
                lead("scratch.tmp", "deleted", "bash"),
            ],
            false,
            None,
        );
        let verified_plain = verify_bash_changes(plain_summary, &[], &fallback(&plain));
        assert_eq!(
            rows(&verified_plain),
            [
                ("a.txt".into(), "modified".into(), 1, 1),
                ("b.txt".into(), "deleted".into(), 0, 1),
                ("c.txt".into(), "added".into(), 1, 0),
            ]
        );
    }
}
