//! Best-effort snapshots of file contents for source-direct review.
use super::{cache, direct_preview, file_diff, operations, within_deadline, FileChangeSummary};
use crate::model::{Actor, Execution};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
    time::{Duration, Instant},
};

pub(super) const SOURCE: &str = "workspace-snapshot";
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_FILES: usize = 4_096;
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_BYTES: usize = 16 * 1024 * 1024;

pub(super) struct Start {
    root: PathBuf,
    excluded: Option<PathBuf>,
    objects: git2::Repository,
    capture: Capture,
}

struct Capture {
    tree: git2::Oid,
    coverage: Coverage,
    ignored: BTreeSet<String>,
}

// The private index and both trees live in memory during execution review.
// Only the derived summary and bounded patches enter the history sidecar.
fn snapshot_objects() -> Option<git2::Repository> {
    let odb = git2::Odb::new().ok()?;
    odb.add_new_mempack_backend(1).ok()?;
    git2::Repository::from_odb(odb).ok()
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Coverage {
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    skipped: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    first_unobserved: Option<String>,
}

impl Coverage {
    fn is_complete(&self) -> bool {
        self.skipped.is_empty() && self.first_unobserved.is_none()
    }

    fn covers(&self, path: &str) -> bool {
        self.first_unobserved
            .as_deref()
            .is_none_or(|limit| path < limit)
            && !has_path_or_ancestor(&self.skipped, path)
    }

    fn intersect(mut self, other: Self) -> Self {
        self.first_unobserved = self
            .first_unobserved
            .into_iter()
            .chain(other.first_unobserved)
            .min();
        self.skipped.extend(other.skipped);
        if let Some(limit) = &self.first_unobserved {
            self.skipped.retain(|path| path < limit);
        }
        self
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Report {
    pub summary: FileChangeSummary,
    pub previews: direct_preview::Previews,
    #[serde(default, skip_serializing_if = "Coverage::is_complete")]
    coverage: Coverage,
}

impl Report {
    pub(super) fn is_complete(&self) -> bool {
        self.coverage.is_complete()
    }

    pub(super) fn covers(&self, path: &str) -> bool {
        self.coverage.covers(path)
    }

    pub(super) fn keep_uncovered(&self, log: FileChangeSummary) -> FileChangeSummary {
        let files = log
            .files
            .into_iter()
            .filter(|row| {
                !self.covers(&row.path)
                    && row.old_path.as_deref().is_none_or(|old| !self.covers(old))
            })
            .collect();
        FileChangeSummary::from_files(files, false, None).with_incomplete(log.incomplete)
    }
}

fn has_path_or_ancestor(paths: &BTreeSet<String>, path: &str) -> bool {
    !paths.is_empty()
        && Path::new(path)
            .ancestors()
            .filter_map(Path::to_str)
            .any(|ancestor| paths.contains(ancestor))
}

fn list_paths(root: &Path, args: &[&str], deadline: Instant) -> Option<String> {
    let mut command = Command::new(crate::native::trusted_git().ok()?);
    crate::native::clear_git_environment(&mut command);
    command
        .current_dir(crate::native::host_path(root))
        .args([
            "--no-optional-locks",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.precomposeunicode=false",
            "ls-files",
            "-z",
            "--others",
            "--exclude-standard",
        ])
        .args(args)
        .args(["--", "."]);
    let names =
        crate::environment::controlled_probe_output_with_limit(command, deadline, 4 * 1024 * 1024)
            .ok()?;
    String::from_utf8(names).ok()
}

fn capture(
    objects: &git2::Repository,
    root: &Path,
    excluded: Option<&Path>,
    deadline: Instant,
) -> Option<Capture> {
    // Git applies the effective ignore rules, including rules above the scope.
    let (names, ignored) = std::thread::scope(|scope| {
        let ignored = std::thread::Builder::new()
            .spawn_scoped(scope, || list_paths(root, &["--ignored"], deadline));
        let names = list_paths(root, &["-t", "--cached"], deadline);
        let ignored = match ignored {
            Ok(worker) => worker.join().ok().flatten(),
            Err(_) => list_paths(root, &["--ignored"], deadline),
        };
        Some((names?, ignored?))
    })?;
    let mut ignored: BTreeSet<_> = ignored
        .split_terminator('\0')
        .map(|path| path.trim_end_matches('/').to_owned())
        .collect();
    let mut candidates = BTreeMap::<&str, bool>::new();
    for entry in names.split_terminator('\0') {
        if Instant::now() >= deadline {
            return None;
        }
        let (tag, name) = entry.split_once(' ')?;
        let path = Path::new(name);
        // Git's index spelling can differ from the excluded on-disk directory.
        if excluded.is_some_and(|dir| crate::workspace::scope_contains_at(root, path, dir))
            || crate::path_identity::is_runtime_metadata_path(path)
        {
            continue;
        }
        // Staging can make a filtered file visible without changing its
        // contents. Treat it like a Git-ignored path, not a missing file.
        if tag == "?"
            && (crate::workspace::is_generated_artifact(path)
                || crate::workspace::is_host_metadata_path(path))
        {
            ignored.insert(name.to_owned());
            continue;
        }
        // Git can list paths that the current filesystem cannot represent.
        // Windows colons can address alternate data streams.
        let unsupported = tag == "M" || (cfg!(windows) && name.contains(':'));
        *candidates.entry(name).or_default() |= unsupported;
    }
    #[cfg(target_os = "macos")]
    let aliases = crate::workspace::macos_git_aliases(
        root,
        candidates.keys().copied().take_while(|_| Instant::now() < deadline),
    );
    #[cfg(target_os = "macos")]
    for (&alias, &disk) in &aliases {
        // An unmerged index name must still prevent sampling through its alias.
        if candidates.remove(alias) == Some(true) {
            candidates.insert(disk, true);
        }
    }
    let mut capture = sample_candidates(objects, root, candidates, deadline, MAX_FILES, MAX_BYTES)?;
    #[cfg(target_os = "macos")]
    for (alias, disk) in aliases {
        // Skipping the file must leave tool-log fallback available in either spelling.
        if !capture.coverage.covers(disk) {
            capture.coverage.skipped.insert(alias.to_owned());
        }
    }
    capture.ignored = ignored;
    Some(capture)
}

// Reserve a whole file's allowance before handing out each path in sorted
// order. Unused bytes go straight back to the pool. Near the limit the caller
// samples the remaining suffix serially with the exact leftover budget.
fn prefetch_samples(
    root: &Path,
    paths: &[(&str, bool)],
    deadline: Instant,
    budget: &mut usize,
) -> Option<Vec<Option<super::OperationFileSnapshot>>> {
    let lanes = std::thread::available_parallelism().map_or(1, |n| n.get().min(4));
    let limit = MAX_FILE_BYTES as usize;
    if paths.len() < 128 || lanes < 2 || *budget < 2 * limit {
        return Some(Vec::new());
    }
    let queue = std::sync::Mutex::new((paths.iter().enumerate(), *budget));
    let read = || {
        let mut results = Vec::new();
        while Instant::now() < deadline {
            let (index, &(path, unsupported)) = {
                let mut next = queue.lock().unwrap();
                if next.1 < limit { break; }
                let Some(item) = next.0.next() else { break };
                next.1 -= limit;
                item
            };
            let mut remaining = limit;
            let sample = if unsupported { None } else {
                operations::probe_with_limit(root, path, &mut remaining, MAX_FILE_BYTES)
            };
            queue.lock().unwrap().1 += remaining;
            results.push((index, sample));
        }
        results
    };
    let mut results = std::thread::scope(|scope| {
        let workers: Vec<_> = (1..lanes).filter_map(|_| {
            std::thread::Builder::new().spawn_scoped(scope, read).ok()
        }).collect();
        let mut results = read();
        for worker in workers { results.extend(worker.join().ok()?); }
        Some(results)
    })?;
    if Instant::now() >= deadline { return None; }
    *budget = queue.into_inner().ok()?.1;
    results.sort_unstable_by_key(|(index, _)| *index);
    Some(results.into_iter().map(|(_, sample)| sample).collect())
}

fn sample_candidates(
    objects: &git2::Repository,
    root: &Path,
    candidates: BTreeMap<&str, bool>,
    deadline: Instant,
    file_limit: usize,
    mut budget: usize,
) -> Option<Capture> {
    let mut coverage = Coverage::default();
    let mut index = git2::Index::new().ok()?;
    let odb = objects.odb().ok()?;
    let paths: Vec<_> = candidates.into_iter().take(file_limit.saturating_add(1)).collect();
    let samples = prefetch_samples(root, &paths[..paths.len().min(file_limit)], deadline, &mut budget)?;
    let mut samples = samples.into_iter();
    for (position, (path, unsupported)) in paths.into_iter().enumerate() {
        if Instant::now() >= deadline {
            return None;
        }
        if position >= file_limit {
            coverage.first_unobserved = Some(path.to_owned());
            break;
        }
        let sample = if let Some(prefetched) = samples.next() {
            prefetched
        } else if unsupported {
            None
        } else {
            operations::probe_with_limit(root, path, &mut budget, MAX_FILE_BYTES)
        };
        match sample {
            Some(sample) if !sample.exists => continue,
            Some(sample) => {
                let id = git2::Oid::from_str(sample.fingerprint.as_deref()?).ok()?;
                if !odb.exists(id) {
                    odb.write(git2::ObjectType::Blob, &sample.bytes?).ok()?;
                }
                index
                    .add(&git2::IndexEntry {
                        ctime: git2::IndexTime::new(0, 0),
                        mtime: git2::IndexTime::new(0, 0),
                        dev: 0,
                        ino: 0,
                        mode: 0o100644,
                        uid: 0,
                        gid: 0,
                        file_size: sample.file_len? as u32,
                        id,
                        flags: 0,
                        flags_extended: 0,
                        path: path.as_bytes().to_vec(),
                    })
                    .ok()?;
            }
            None => {
                coverage.skipped.insert(path.to_owned());
            }
        }
    }
    let tree = index.write_tree_to(objects).ok()?;
    Some(Capture {
        tree,
        coverage,
        ignored: BTreeSet::new(),
    })
}

pub(super) fn start(run: &str, exec: &Execution, repository: &str, data_root: Option<&Path>) {
    if run.is_empty()
        || exec.id.is_empty()
        || !exec.before.is_empty()
        || !super::should_track_operation_snapshots(&exec.worktree, repository)
    {
        return;
    }
    let key = (run.to_owned(), exec.id.clone());
    let Some(writer_root) = super::normalized_writer_root(repository) else {
        return;
    };
    let writer_excluded = super::normalized_writer_excluded(&writer_root, data_root);
    let generation = {
        let Ok(mut guard) = cache().lock() else {
            return;
        };
        if guard.direct_snapshot_starts.contains_key(&key)
            || guard.direct_snapshots.contains_key(&key)
        {
            return;
        }
        let exclusive = guard.begin_workspace_writer(
            super::WorkspaceWriterKey::Execution {
                run: run.to_owned(),
                id: exec.id.clone(),
            },
            writer_root,
            writer_excluded,
        );
        if !exclusive {
            return;
        }
        guard.run_generation(run)
    };
    let root = PathBuf::from(repository);
    let data_root = data_root.map(Path::to_path_buf);
    let deadline = Instant::now() + CAPTURE_TIMEOUT;
    let Some(Some(start)) = within_deadline(CAPTURE_TIMEOUT, move || {
        let root = root.canonicalize().ok()?;
        // list_paths uses the physical checkout only, never the shadow index.
        if !file_diff::may_discover_git(&root) {
            return None;
        }
        let excluded = data_root
            .and_then(|path| path.canonicalize().ok())
            .and_then(|path| path.strip_prefix(&root).ok().map(Path::to_path_buf));
        if excluded.as_deref() == Some(Path::new("")) {
            return None;
        }
        let objects = snapshot_objects()?;
        let capture = capture(&objects, &root, excluded.as_deref(), deadline)?;
        Some(Start {
            root,
            excluded,
            objects,
            capture,
        })
    }) else {
        return;
    };
    if let Ok(mut guard) = cache().lock() {
        if guard.run_generation(run) == generation
            && guard.is_exclusive_execution_writer(run, &exec.id)
        {
            guard.direct_snapshot_starts.insert(key, start);
        }
    }
}

pub(super) fn settle(run: &str, exec: &Execution) -> bool {
    let key = (run.to_owned(), exec.id.clone());
    let (start, generation, renames, paths) = {
        let Ok(mut guard) = cache().lock() else {
            return false;
        };
        if let Some(report) = guard.direct_snapshots.get(&key) {
            return report.is_complete();
        }
        if !guard.is_exclusive_execution_writer(run, &exec.id) {
            guard.direct_snapshot_starts.remove(&key);
            return false;
        }
        let Some(start) = guard.direct_snapshot_starts.remove(&key) else {
            return false;
        };
        let rows = guard
            .log_changes
            .get(&key)
            .into_iter()
            .flat_map(|log| &log.files);
        let paths = rows.clone().flat_map(|row| {
            let linked = operations::is_linked(row);
            std::iter::once(&row.path).chain(row.old_path.iter())
                .map(move |path| (path.clone(), linked))
        }).collect::<Vec<_>>();
        let renames = rows
            .filter(|row| {
                row.status == "renamed" && row.source.as_deref() == Some(operations::SOURCE)
            })
            .filter_map(|row| Some((row.path.clone(), row.old_path.clone()?)))
            .collect::<BTreeMap<_, _>>();
        (start, guard.run_generation(run), renames, paths)
    };
    let exec_id = exec.id.clone();
    let owner = exec.actor();
    let deadline = Instant::now() + CAPTURE_TIMEOUT;
    let Some(Some(report)) = within_deadline(CAPTURE_TIMEOUT, move || {
        let mut after = capture(
            &start.objects,
            &start.root,
            start.excluded.as_deref(),
            deadline,
        )?;
        // Git lists an ignored nested checkout as one opaque directory.
        // The parent snapshot cannot disprove tool edits beneath it. Measured
        // edits also retain ownership if the checkout disappeared mid-run.
        for (path, linked) in paths {
            if linked || Path::new(&path).parent().and_then(Path::to_str).is_some_and(|dir| {
                has_path_or_ancestor(&start.capture.ignored, dir)
                    || has_path_or_ancestor(&after.ignored, dir)
            }) {
                after.coverage.skipped.insert(path);
            }
        }
        compare(
            &start.objects,
            start.capture,
            after,
            renames,
            Some(&owner),
            &exec_id,
            deadline,
        )
    }) else {
        return false;
    };
    let Ok(mut guard) = cache().lock() else {
        return false;
    };
    if guard.run_generation(run) != generation
        || !guard.is_exclusive_execution_writer(run, &exec.id)
    {
        return false;
    }
    let complete = report.is_complete();
    guard.direct_snapshots.insert(key, Arc::new(report));
    guard.note_mutation(run);
    complete
}

fn compare(
    objects: &git2::Repository,
    before: Capture,
    after: Capture,
    mut renames: BTreeMap<String, String>,
    owner: Option<&Actor>,
    execution: &str,
    deadline: Instant,
) -> Option<Report> {
    let mut coverage = before.coverage.intersect(after.coverage);
    let old_tree = objects.find_tree(before.tree).ok()?;
    let new_tree = objects.find_tree(after.tree).ok()?;
    let diff = objects
        .diff_tree_to_tree(Some(&old_tree), Some(&new_tree), None)
        .ok()?;
    let mut changes = BTreeMap::new();
    for delta in diff.deltas() {
        if Instant::now() >= deadline {
            return None;
        }
        let old = delta.old_file();
        let new = delta.new_file();
        let path = std::str::from_utf8(new.path_bytes().or_else(|| old.path_bytes())?).ok()?;
        if !coverage.covers(path) {
            continue;
        }
        // Exclusion on one side means that side's contents are unknown.
        if (!old.exists() && has_path_or_ancestor(&before.ignored, path))
            || (!new.exists() && has_path_or_ancestor(&after.ignored, path))
        {
            coverage.skipped.insert(path.to_owned());
            continue;
        }
        changes.insert(
            path,
            (
                old.exists().then(|| old.id()),
                new.exists().then(|| new.id()),
            ),
        );
    }
    renames.retain(|path, old| {
        coverage.covers(path)
            && coverage.covers(old)
            && matches!(changes.get(path.as_str()), Some((None, Some(_))))
            && matches!(changes.get(old.as_str()), Some((Some(_), None)))
    });
    let renamed_sources: BTreeSet<_> = renames.values().map(String::as_str).collect();
    let mut rows = Vec::new();
    let mut previews = BTreeMap::new();
    let mut patch_budget = direct_preview::MAX_BYTES;
    for (path, &(old, new)) in &changes {
        if Instant::now() >= deadline {
            return None;
        }
        if renamed_sources.contains(path) || !coverage.covers(path) {
            continue;
        }
        let old_path = renames.get(*path);
        let old = old_path.map_or(old, |old| changes[old.as_str()].0);
        let status = match (old_path, old, new) {
            (Some(_), _, _) => "renamed",
            (_, None, _) => "added",
            (_, _, None) => "deleted",
            _ => "modified",
        };
        let old_blob = old.map(|id| objects.find_blob(id)).transpose().ok()?;
        let new_blob = new.map(|id| objects.find_blob(id)).transpose().ok()?;
        let (counts, mut patch) = file_diff::operation_preview(
            old_blob
                .as_ref()
                .map(git2::Blob::content)
                .unwrap_or_default(),
            new_blob
                .as_ref()
                .map(git2::Blob::content)
                .unwrap_or_default(),
        );
        patch.old_path = old_path.cloned();
        let mut row = super::path_change_item(
            (*path).to_owned(),
            old_path.cloned(),
            status,
            owner,
            execution,
        );
        row.source = Some(SOURCE.into());
        (row.additions, row.deletions) = counts;
        row.content_version = Some(format!(
            "snapshot:{}:{}",
            old.map(|id| id.to_string()).unwrap_or_default(),
            new.map(|id| id.to_string()).unwrap_or_default(),
        ));
        rows.push(row);
        if let Some(patch) = operations::bounded_patch(patch, &mut patch_budget) {
            previews.insert((*path).to_owned(), patch);
        }
    }
    Some(Report {
        summary: FileChangeSummary::from_files(rows, false, None)
            .with_incomplete(!coverage.is_complete()),
        previews,
        coverage,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_direct_snapshot_excludes_git_aliases_of_the_data_directory() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let excluded = Path::new("Cafe\u{301}");
        crate::workspace::git(root, &["init", "-q"]).unwrap();
        fs::create_dir(root.join(excluded)).unwrap();
        fs::write(root.join(excluded).join("private.txt"), "private").unwrap();
        fs::write(root.join("Café.txt"), "project").unwrap();
        crate::workspace::git(root, &["-c", "core.precomposeunicode=true", "add", "-f", "."])
            .unwrap();

        let objects = snapshot_objects().unwrap();
        let capture = capture(&objects, root, Some(excluded), Instant::now() + CAPTURE_TIMEOUT)
            .unwrap();
        let tree = objects.find_tree(capture.tree).unwrap();
        assert!(tree.get_name("Café.txt").is_some());
        assert_eq!(tree.len(), 1, "the index spelling must not expose the data directory");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_direct_snapshot_counts_a_decomposed_tracked_file_once() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let disk = "Cafe\u{301}.txt";
        crate::workspace::git(root, &["init", "-q"]).unwrap();
        fs::write(root.join(disk), "before\n").unwrap();
        crate::workspace::git(root, &["-c", "core.precomposeunicode=true", "add", "-f", "."])
            .unwrap();
        assert_eq!(crate::workspace::git(root, &["ls-files", "-z"]).unwrap(), "Café.txt\0");
        let objects = snapshot_objects().unwrap();
        let deadline = Instant::now() + CAPTURE_TIMEOUT;
        let before = capture(&objects, root, None, deadline).unwrap();
        fs::write(root.join(disk), "after\n").unwrap();
        let after = capture(&objects, root, None, deadline).unwrap();
        let report = compare(&objects, before, after, BTreeMap::new(), None, "exec", deadline)
            .unwrap();
        assert_eq!(report.summary.files.len(), 1);
        assert_eq!(report.summary.files[0].path, disk);
        assert_eq!(report.summary.total_additions, 1);
        assert_eq!(report.summary.total_deletions, 1);

        fs::File::create(root.join(disk)).unwrap().set_len(MAX_FILE_BYTES + 1).unwrap();
        let skipped = capture(&objects, root, None, deadline).unwrap();
        assert!(!skipped.coverage.covers(disk));
        assert!(!skipped.coverage.covers("Café.txt"));
    }

    #[test]
    fn direct_snapshot_keeps_covered_changes_and_falls_back_for_skipped_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let data = tempfile::tempdir().unwrap();
        crate::workspace::git(root, &["init", "-q"]).unwrap();
        let run = uuid::Uuid::new_v4().to_string();
        let work = root.to_str().unwrap();
        let mut exec: Execution = serde_json::from_value(serde_json::json!({
            "id":"exec", "node":"task", "revision":1, "attempt":1, "sessionId":"s",
            "startedAt":1, "worktree":work, "before":"", "status":"running"
        }))
        .unwrap();
        let make_large = |path| {
            fs::File::create(root.join(path))
                .unwrap()
                .set_len(MAX_FILE_BYTES + 1)
                .unwrap();
        };
        make_large("shrinks.txt");
        fs::write(root.join("grows.txt"), "before\n").unwrap();
        fs::write(root.join("noop.txt"), "unchanged\n").unwrap();
        start(&run, &exec, work, None);
        fs::write(root.join("shrinks.txt"), "after\n").unwrap();
        make_large("grows.txt");
        fs::write(root.join("opaque.txt"), "script output\n").unwrap();
        // The tool log can name both a skipped file and an unchanged one.
        let log = concat!(
            "{\"type\":\"tool_execution_end\",\"toolName\":\"write\",\"toolCallId\":\"shrink\",\"args\":{\"path\":\"shrinks.txt\",\"content\":\"after\\n\"}}\n",
            "{\"type\":\"tool_execution_end\",\"toolName\":\"write\",\"toolCallId\":\"noop\",\"args\":{\"path\":\"noop.txt\",\"content\":\"unchanged\\n\"}}\n",
        );
        super::super::update_from_log_chunk(&run, &exec.id, Some(&Actor::Task("task".into())), work, work, log, true);
        exec.status = "completed".into();
        super::super::settle_execution(&run, &exec, work);
        super::super::persist_run(data.path(), &run).unwrap();
        super::super::invalidate_run(&run);
        super::super::hydrate_run(data.path(), &run).unwrap();

        let summary = super::super::get_cached_execution_changes(&run, &exec).unwrap();
        assert!(summary.incomplete);
        let rows: Vec<_> = summary
            .files
            .iter()
            .map(|row| (row.path.as_str(), row.source.as_deref()))
            .collect();
        assert_eq!(
            rows,
            [("opaque.txt", Some(SOURCE)), ("shrinks.txt", Some("write"))]
        );

        let lookup =
            |path| direct_preview::lookup(&run, [exec.id.as_str()].into_iter(), path);
        assert!(
            matches!(lookup("opaque.txt").remove(&exec.id), Some(direct_preview::SavedPreview::Patch(patch)) if patch.lines.iter().any(|line| line.text == "script output"))
        );
        assert!(matches!(
            lookup("noop.txt").remove(&exec.id),
            Some(direct_preview::SavedPreview::Unchanged)
        ));
        assert!(lookup("shrinks.txt").is_empty());
        assert!(lookup("grows.txt").is_empty());
        super::super::invalidate_run(&run);
    }

    #[test]
    fn direct_snapshot_does_not_treat_inherited_ignore_changes_as_file_changes() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path();
        let root = repo.join("app");
        fs::create_dir_all(root.join("hidden")).unwrap();
        crate::workspace::git(repo, &["init", "-q"]).unwrap();
        fs::write(repo.join(".gitignore"), "app/hidden/\n").unwrap();
        fs::write(root.join("hidden/data.txt"), "previously ignored\n").unwrap();
        fs::write(root.join("visible.txt"), "previously visible\n").unwrap();
        fs::write(root.join("staged.txt"), "staged\n").unwrap();
        crate::workspace::git(repo, &["add", "--", "app/staged.txt"]).unwrap();
        let index_path = repo.join(".git/index");
        let user_index = fs::read(&index_path).unwrap();
        let objects = snapshot_objects().unwrap();
        let deadline = Instant::now() + CAPTURE_TIMEOUT;
        let before = capture(&objects, &root, None, deadline).unwrap();
        fs::write(repo.join(".gitignore"), "app/visible.txt\n").unwrap();
        fs::write(root.join("new.txt"), "new\n").unwrap();
        let after = capture(&objects, &root, None, deadline).unwrap();
        let report = compare(
            &objects,
            before,
            after,
            BTreeMap::new(),
            Some(&Actor::Task("task".into())),
            "exec",
            deadline,
        )
        .unwrap();

        assert!(report.summary.incomplete);
        assert_eq!(fs::read(&index_path).unwrap(), user_index);
        assert!(!report.covers("hidden/data.txt"));
        assert!(!report.covers("visible.txt"));
        assert_eq!(
            report
                .summary
                .files
                .iter()
                .map(|row| row.path.as_str())
                .collect::<Vec<_>>(),
            ["new.txt"]
        );
    }

    #[test]
    fn direct_snapshot_does_not_report_index_only_changes_to_generated_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        crate::workspace::git(root, &["init", "-q"]).unwrap();
        for name in ["stage.tsbuildinfo", "unstage.tsbuildinfo", "tracked.tsbuildinfo"] {
            fs::write(root.join(name), "before\n").unwrap();
        }
        crate::workspace::git(
            root,
            &["add", "-f", "--", "unstage.tsbuildinfo", "tracked.tsbuildinfo"],
        )
        .unwrap();
        let objects = snapshot_objects().unwrap();
        let deadline = Instant::now() + CAPTURE_TIMEOUT;
        let before = capture(&objects, root, None, deadline).unwrap();
        crate::workspace::git(root, &["rm", "--cached", "--", "unstage.tsbuildinfo"]).unwrap();
        crate::workspace::git(root, &["add", "-f", "--", "stage.tsbuildinfo"]).unwrap();
        fs::write(root.join("tracked.tsbuildinfo"), "after\n").unwrap();
        let after = capture(&objects, root, None, deadline).unwrap();
        let report = compare(&objects, before, after, BTreeMap::new(), None, "exec", deadline).unwrap();
        let paths: Vec<_> = report.summary.files.iter().map(|row| row.path.as_str()).collect();
        assert_eq!(paths, ["tracked.tsbuildinfo"]);
        assert!(!report.covers("stage.tsbuildinfo"));
        assert!(!report.covers("unstage.tsbuildinfo"));
    }

    #[test]
    fn direct_snapshot_parallel_prefix_preserves_sorted_budget_and_coverage() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let paths: Vec<_> = (0..135).map(|i| format!("{i:03}.txt")).collect();
        let candidates = paths.iter().enumerate().map(|(i, name)| {
            let bytes = match i {
                0 | 1 => MAX_FILE_BYTES as usize,
                3 => 8,
                _ => 1,
            };
            fs::write(root.join(name), vec![b'x'; bytes]).unwrap();
            (name.as_str(), i == 2)
        }).collect();
        let objects = snapshot_objects().unwrap();
        let snapshot = sample_candidates(&objects, root, candidates,
            Instant::now() + Duration::from_secs(10), 130, 2 * MAX_FILE_BYTES as usize + 2).unwrap();
        for (i, path) in paths.iter().enumerate() {
            assert_eq!(snapshot.coverage.covers(path), matches!(i, 0 | 1 | 4 | 5), "{path}");
        }
        assert_eq!(snapshot.coverage.first_unobserved.as_deref(), Some("130.txt"));
    }

    #[test]
    fn direct_snapshot_intersects_file_count_and_content_budgets() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let deadline = Instant::now() + CAPTURE_TIMEOUT;
        for (path, contents) in [
            ("a.txt", "first"),
            ("b.txt", "old"),
            ("c.txt", "old"),
            ("z.txt", "old"),
        ] {
            fs::write(root.join(path), contents).unwrap();
        }
        let objects = snapshot_objects().unwrap();
        let before = sample_candidates(
            &objects,
            root,
            BTreeMap::from([
                ("a.txt", false),
                ("b.txt", false),
                ("c.txt", false),
                ("z.txt", false),
            ]),
            deadline,
            3,
            6,
        )
        .unwrap();
        fs::remove_file(root.join("a.txt")).unwrap();
        fs::write(root.join("b.txt"), "new").unwrap();
        fs::write(root.join("c.txt"), "new").unwrap();
        fs::write(root.join("z.txt"), "new").unwrap();
        let after = sample_candidates(
            &objects,
            root,
            BTreeMap::from([("b.txt", false), ("c.txt", false), ("z.txt", false)]),
            deadline,
            3,
            9,
        )
        .unwrap();
        let report = compare(
            &objects,
            before,
            after,
            BTreeMap::new(),
            Some(&Actor::Task("task".into())),
            "exec",
            deadline,
        )
        .unwrap();
        // Later samples of unobserved files cannot turn into false additions.
        assert!(report.summary.incomplete);
        assert_eq!(report.summary.files.len(), 1);
        assert_eq!(report.summary.files[0].path, "a.txt");
        assert_eq!(report.summary.files[0].status, "deleted");
        assert!(report.covers("a.txt"));
        assert!(!report.covers("b.txt"));
        assert!(!report.covers("b.txt/child"));
        assert!(!report.covers("z.txt"));
    }

    #[test]
    fn direct_snapshot_is_tainted_by_overlapping_planner_turn_in_same_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        crate::workspace::git(root, &["init", "-q"]).unwrap();
        let work = root.to_str().unwrap();
        let run = uuid::Uuid::new_v4().to_string();
        let planner_run = uuid::Uuid::new_v4().to_string();
        let mut exec: Execution = serde_json::from_value(serde_json::json!({
            "id":"exec", "node":"task", "revision":1, "attempt":1, "sessionId":"s",
            "startedAt":1, "worktree":work, "before":"", "status":"running"
        }))
        .unwrap();

        start(&run, &exec, work, None);
        // A concurrent Planner turn in a subdirectory of the same workspace taints `exec`.
        let sub = root.join("nested");
        fs::create_dir(&sub).unwrap();
        super::super::record_planning_writer_start(
            &planner_run,
            "plan-1",
            sub.to_str().unwrap(),
            None,
        );
        fs::write(sub.join("planner-edit.txt"), "from planner\n").unwrap();
        super::super::record_planning_writer_end(&planner_run, "plan-1");

        exec.status = "completed".into();
        super::super::settle_execution(&run, &exec, work);
        assert!(
            super::super::get_cached_execution_changes(&run, &exec).is_none(),
            "planner writes in an overlapping workspace must not leak via direct snapshot"
        );
        // `reset_planning` before launching Pi must keep the active planning writer registered.
        let run2 = uuid::Uuid::new_v4().to_string();
        let mut exec2 = exec.clone();
        exec2.id = "exec-2".into();
        exec2.status = "running".into();
        super::super::record_planning_writer_start(&planner_run, "plan-2", work, None);
        super::super::reset_planning(&planner_run, "plan-2");
        start(&run2, &exec2, work, None);
        fs::write(root.join("planner-edit-2.txt"), "from planner 2\n").unwrap();
        super::super::record_planning_writer_end(&planner_run, "plan-2");
        exec2.status = "completed".into();
        super::super::settle_execution(&run2, &exec2, work);
        assert!(
            super::super::get_cached_execution_changes(&run2, &exec2).is_none(),
            "reset_planning must not clear an active planning writer before run_pi starts"
        );
        super::super::invalidate_run(&run);
        super::super::invalidate_run(&run2);
        super::super::invalidate_run(&planner_run);
    }
}
