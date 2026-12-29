use super::{argument, open_file_context, open_file_roots, owner_selected, ApiError, ApiResult, OpenFileContext, Service};
use crate::{
    file_changes::{retained_transcript, Attempt, ChangeHistory, PublishedPath, Writer},
    file_changes::file_diff::{
        commit_file_diff, compute_git_file_diff, compute_head_file_diff, has_working_tree_git,
        path_exists_in_working_tree_head, read_added_file_diff, validate_relative_diff_path,
        FileDiffResult, ParsedFileDiff, PreviewAccumulator, TranscriptDiffAccumulator,
        MAX_DIFF_LINES_PER_FILE,
    },
    model::{Actor, Snapshot},
};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

const MAX_TRANSCRIPT_DIFF_LOG_BYTES: usize = 16 * 1024 * 1024;
const MAX_INLINE_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_MEASURED_RECORD_BYTES: usize = 2 * 1024 * 1024;

#[derive(Clone)]
struct DiffExecution {
    id: String,
    owner: Actor,
    worktree: PathBuf,
    before: String,
    after: Option<String>,
    status: String,
    started_at: u64,
    retained_end: Option<usize>,
    output: String,
    output_bytes: usize,
}

struct FileDiffContext {
    run_id: String,
    history: ChangeHistory,
    base: String,
    repository: PathBuf,
    executions: Vec<DiffExecution>,
    open_file: OpenFileContext,
    store_root: PathBuf,
}

impl Attempt for DiffExecution {
    fn key(&self) -> (&str, u64) {
        (&self.id, self.started_at)
    }
}

impl FileDiffContext {
    fn select(&self, scope: Option<&[String]>, owners: &[Actor]) -> Vec<&DiffExecution> {
        self.history.select(
            self.executions.iter().filter(|exec| owner_selected(owners, &exec.owner)),
            scope,
        )
    }
}

#[cfg(test)]
fn build_diff_context(state: &Snapshot, store_root: PathBuf) -> FileDiffContext {
    scoped_diff_context(state, store_root, None)
}

fn scoped_diff_context(state: &Snapshot, store_root: PathBuf, scope: Option<&[String]>) -> FileDiffContext {
    let history = ChangeHistory::capture(state, scope);
    let repository = state.repository().map(PathBuf::from).unwrap_or_default();
    let has_store_db = store_root.join("events.sqlite").is_file();
    FileDiffContext {
        run_id: state.run_id.clone(),
        base: state.publication_base().to_string(),
        repository,
        executions: state.attempts()
            .map(|exec| {
                let retained_end = history.limit(&exec.id);
                // Neither an immutable commit nor a saved Direct preview is
                // evidence for a *prefix* of the original attempt.
                DiffExecution {
                    id: exec.id.clone(),
                    owner: exec.actor(),
                    worktree: PathBuf::from(&exec.worktree),
                    before: if retained_end.is_none() { exec.before.clone() } else { String::new() },
                    after: exec.after.clone().filter(|_| retained_end.is_none()),
                    status: if retained_end.is_none() { exec.status.clone() } else { "completed".into() },
                    started_at: exec.started_at,
                    retained_end,
                    // Avoid cloning multi-MiB transcripts under the Run mutex when
                    // events.sqlite is available for on-demand transcript fallback.
                    output: if !has_store_db && exec.output.len() <= MAX_INLINE_OUTPUT_BYTES {
                        exec.output.clone()
                    } else {
                        String::new()
                    },
                    output_bytes: exec.output_bytes.max(exec.output.len()),
                }
            })
            .collect(),
        history,
        open_file: open_file_context(state),
        store_root,
    }
}

fn path_exists_in_commit(repo_or_worktree: &Path, commit: &str, path: &str) -> bool {
    if commit.is_empty() || !repo_or_worktree.exists() {
        return false;
    }
    let spec = format!("{commit}:{path}");
    crate::workspace::repository_git(repo_or_worktree, &["cat-file", "-e", &spec])
        .or_else(|_| crate::workspace::git(repo_or_worktree, &["cat-file", "-e", &spec]))
        .is_ok()
}

fn try_execution_diff(
    exec: &DiffExecution,
    repository: &Path,
    path: &str,
    old_path: Option<&str>,
) -> Option<ParsedFileDiff> {
    if exec.before.is_empty() {
        return None;
    }
    let has_after = exec.after.as_deref().is_some_and(|sha| !sha.is_empty());
    if (exec.status == "running" || !has_after) && exec.worktree.exists() {
        if let Some(diff) =
            compute_git_file_diff(&exec.worktree, &exec.before, None, path, old_path)
        {
            return Some(diff);
        }
        if !path_exists_in_commit(&exec.worktree, &exec.before, path) {
            if let Some(added) = read_added_file_diff(&exec.worktree, path) {
                return Some(added);
            }
        }
    }
    if let Some(after) = exec.after.as_deref().filter(|sha| !sha.is_empty()) {
        if exec.worktree.exists() {
            if let Some(diff) =
                compute_git_file_diff(&exec.worktree, &exec.before, Some(after), path, old_path)
            {
                return Some(diff);
            }
        }
        if !repository.as_os_str().is_empty() && repository.exists() {
            if let Some(diff) =
                compute_git_file_diff(repository, &exec.before, Some(after), path, old_path)
            {
                return Some(diff);
            }
        }
    }
    None
}

fn read_execution_transcript(
    store: Option<&crate::store::Store>,
    run_id: &str,
    exec: &DiffExecution,
) -> Option<String> {
    if let Some(end) = exec.retained_end {
        return retained_transcript(store, run_id, &exec.id, end, &exec.output, exec.output_bytes);
    }
    let mut from_store = None;
    if let Some(reader) = store {
        if !run_id.is_empty() {
            let requested = if exec.output_bytes > 0 {
                exec.output_bytes.min(MAX_TRANSCRIPT_DIFF_LOG_BYTES)
            } else {
                MAX_TRANSCRIPT_DIFF_LOG_BYTES
            };
            if let Ok(page) = reader.execution_log_page(run_id, &exec.id, 0, requested) {
                if !page.content.is_empty() {
                    from_store = Some(page.content);
                }
            }
        }
    }
    match from_store {
        Some(stored) if stored.len() >= exec.output.len() => Some(stored),
        _ if !exec.output.is_empty() => Some(exec.output.clone()),
        other => other,
    }
}

fn extract_transcript_diff_for_target(
    context: &FileDiffContext,
    reader: Option<&crate::store::Store>,
    executions: &[&DiffExecution],
    include_planner: bool,
    target_path: &str,
    measured_only: bool,
) -> Option<ParsedFileDiff> {
    let repo_str = context.repository.to_string_lossy();
    let mut acc = if measured_only {
        TranscriptDiffAccumulator::new_running_direct(target_path)
    } else {
        TranscriptDiffAccumulator::new(target_path)
    };

    for (_, writer) in context.history.writers(executions, include_planner) {
        let exec = match writer {
            Writer::Planner(log) => {
                log.feed_diff(&mut acc, &context.store_root, &repo_str, MAX_TRANSCRIPT_DIFF_LOG_BYTES);
                continue;
            }
            Writer::Execution(exec) => exec,
        };
        let Some(jsonl) = read_execution_transcript(reader, &context.run_id, exec) else {
            continue;
        };
        let worktree = exec.worktree.to_string_lossy();
        let include_pending = exec.status == "running" && !measured_only;
        acc.feed_jsonl(&jsonl, &worktree, &repo_str, include_pending);
    }

    if measured_only {
        acc.finish_measured(MAX_DIFF_LINES_PER_FILE)
    } else {
        acc.finish(MAX_DIFF_LINES_PER_FILE)
    }
}

fn transcript_reader(context: &FileDiffContext) -> Option<crate::store::Reader> {
    if !context.store_root.join("events.sqlite").is_file() {
        return None;
    }
    super::history_reader(&context.store_root).ok()
}

fn resolve_transcript_diff(
    context: &FileDiffContext,
    scope: Option<&[String]>,
    owners: &[Actor],
    path: &str,
    old_path: Option<&str>,
) -> Option<ParsedFileDiff> {
    let reader = transcript_reader(context);

    let selected = context.select(scope, owners);
    let try_target = |target: &str| -> Option<ParsedFileDiff> {
        let planner = scope.is_none() && owner_selected(owners, &Actor::Planner);
        extract_transcript_diff_for_target(context, reader.as_deref(), &selected, planner, target, false)
    };

    try_target(path).or_else(|| {
        old_path
            .filter(|old| !old.is_empty() && *old != path)
            .and_then(try_target)
    })
}

/// Continue a split record from the prefix without rereading any log bytes.
/// Measured events are self-contained, so they can be read in bounded pages.
fn read_measured_diff_tail(
    reader: &crate::store::Store,
    context: &FileDiffContext,
    exec: &DiffExecution,
    acc: &mut TranscriptDiffAccumulator,
    mut offset: usize,
    mut line: Option<String>,
) -> bool {
    const PAGE_BYTES: usize = 256 * 1024;
    let worktree = exec.worktree.to_string_lossy();
    let repository = context.repository.to_string_lossy();
    while offset < exec.output_bytes {
        let limit = PAGE_BYTES.min(exec.output_bytes - offset);
        let page = match reader.execution_log_page(&context.run_id, &exec.id, offset, limit) {
            Ok(page) if page.next_offset > offset => page,
            _ => return false,
        };
        for fragment in page.content.split_inclusive('\n') {
            if let Some(buffer) = &mut line {
                if buffer.len() + fragment.len() <= MAX_MEASURED_RECORD_BYTES {
                    buffer.push_str(fragment);
                } else {
                    line = None;
                }
            }
            if fragment.ends_with('\n') {
                if let Some(buffer) = &mut line {
                    acc.feed_measured_line(buffer, &worktree, &repository);
                    buffer.clear();
                } else {
                    line = Some(String::new());
                }
            }
        }
        offset = page.next_offset;
        if page.complete {
            break;
        }
    }
    if let Some(line) = line {
        acc.feed_measured_line(&line, &worktree, &repository);
    }
    offset >= exec.output_bytes
}

fn read_long_direct_diff(
    context: &FileDiffContext,
    reader: &crate::store::Store,
    exec: &DiffExecution,
    path: &str,
) -> Option<ParsedFileDiff> {
    let prefix = read_execution_transcript(Some(reader), &context.run_id, exec)?;
    let end = prefix.rfind('\n').map_or(0, |newline| newline + 1);
    let offset = prefix.len();
    let trailing_line = (offset - end <= MAX_MEASURED_RECORD_BYTES).then(|| prefix[end..].to_owned());
    let running = exec.status == "running";
    let mut acc = if running {
        TranscriptDiffAccumulator::new_running_direct(path)
    } else {
        TranscriptDiffAccumulator::new(path)
    };
    // Pending calls in the prefix may settle in the tail. Only settled
    // content can contribute to this execution's recorded preview.
    acc.feed_jsonl(
        &prefix[..end], &exec.worktree.to_string_lossy(), &context.repository.to_string_lossy(), false,
    );
    drop(prefix);
    let complete = read_measured_diff_tail(reader, context, exec, &mut acc, offset, trailing_line);
    let patch = if running {
        acc.finish_measured(MAX_DIFF_LINES_PER_FILE)
    } else {
        acc.finish(MAX_DIFF_LINES_PER_FILE)
    };
    if complete {
        return patch;
    }
    Some(match patch {
        Some(patch) => ParsedFileDiff {
            partial: true,
            ..patch
        },
        None => ParsedFileDiff::unavailable(),
    })
}

fn recorded_direct_diff(
    context: &FileDiffContext,
    executions: &[&DiffExecution],
    include_planner: bool,
    path: &str,
    old_path: Option<&str>,
) -> Option<ParsedFileDiff> {
    use crate::file_changes::direct_preview::{self, SavedPreview};

    if !executions.iter().any(|exec| exec.before.is_empty()) {
        return None;
    }
    let running = executions.iter().any(|exec| exec.status == "running");
    let settled_ids = executions
        .iter()
        .filter(|exec| exec.retained_end.is_none() && exec.status != "running" && exec.before.is_empty())
        .map(|exec| exec.id.as_str());
    let mut saved = direct_preview::lookup(&context.run_id, settled_ids, path);
    let needs_log = executions
        .iter()
        .any(|exec| matches!(saved.get(&exec.id), None | Some(SavedPreview::Missing)));
    let reader = needs_log.then(|| transcript_reader(context)).flatten();
    let mut previews = PreviewAccumulator::default();
    let mut all_unchanged = !executions.is_empty();
    // Shared Graph workers also use Direct previews. Fold adjacent raw
    // transcripts together, but keep each measured/saved patch authoritative
    // for its execution. A scoped read must never admit a Planner log.
    let mixed = include_planner && !context.history.planner.is_empty()
        || executions.iter().any(|exec| exec.retained_end.is_some());
    let repo = context.repository.to_string_lossy();
    let mut raw = TranscriptDiffAccumulator::new(path);
    let flush = |raw: &mut TranscriptDiffAccumulator, previews: &mut PreviewAccumulator| {
        let segment = std::mem::replace(raw, TranscriptDiffAccumulator::new(path));
        previews.push_transcript(segment, MAX_DIFF_LINES_PER_FILE);
    };
    for (_, writer) in context.history.writers(executions, include_planner) {
        let exec = match writer {
            Writer::Planner(log) => {
                log.feed_diff(&mut raw, &context.store_root, &repo, MAX_TRANSCRIPT_DIFF_LOG_BYTES);
                continue;
            }
            Writer::Execution(exec) => exec,
        };
        let saved_preview = saved.remove(&exec.id);
        all_unchanged &= matches!(saved_preview, Some(SavedPreview::Unchanged));
        if mixed {
            if saved_preview.is_none() && exec.before.is_empty() && exec.status != "running"
                && (exec.retained_end.is_some() || exec.output_bytes <= MAX_TRANSCRIPT_DIFF_LOG_BYTES)
                && old_path.is_none()
            {
                if let Some(jsonl) = read_execution_transcript(reader.as_deref(), &context.run_id, exec) {
                    raw.feed_jsonl(&jsonl, &exec.worktree.to_string_lossy(), &repo, false);
                }
                continue;
            }
            flush(&mut raw, &mut previews);
        }
        match saved_preview {
            Some(SavedPreview::Patch(patch)) => {
                previews.push(patch, MAX_DIFF_LINES_PER_FILE);
                continue;
            }
            Some(SavedPreview::Unchanged) => continue,
            Some(SavedPreview::Missing) => previews.push(ParsedFileDiff::unavailable(), MAX_DIFF_LINES_PER_FILE),
            None => {}
        }
        if let Some(diff) = try_execution_diff(exec, &context.repository, path, old_path) {
            previews.push_snapshot(diff, MAX_DIFF_LINES_PER_FILE);
            continue;
        }
        let for_target = |target| {
            if exec.retained_end.is_none() && exec.before.is_empty()
                && exec.output_bytes > MAX_TRANSCRIPT_DIFF_LOG_BYTES
            {
                if let Some(reader) = &reader {
                    return read_long_direct_diff(context, reader, exec, target);
                }
            }
            extract_transcript_diff_for_target(
                context, reader.as_deref(), &[exec], false, target, exec.status == "running",
            )
        };
        let preview = for_target(path).or_else(|| old_path.filter(|old| *old != path).and_then(for_target));
        if let Some(preview) = preview {
            previews.push(preview, MAX_DIFF_LINES_PER_FILE);
        }
    }
    if mixed {
        flush(&mut raw, &mut previews);
    }
    previews
        .finish()
        .or_else(|| all_unchanged.then(ParsedFileDiff::default))
        .or_else(|| (!running).then(ParsedFileDiff::unavailable))
}

fn resolve_file_diff(
    context: &FileDiffContext,
    scope: Option<&[String]>,
    owners: &[Actor],
    path: &str,
    old_path: Option<&str>,
    status: Option<&str>,
) -> Result<ParsedFileDiff, String> {
    crate::file_changes::hydrate_run(&context.store_root, &context.run_id)?;
    let unavailable = ParsedFileDiff::unavailable;
    if scope.is_some() {
        let selected = context.select(scope, owners);
        // Prefer live working-tree diff on a running attempt, then the full
        // before..after span across attempts, then individual attempts newest-first.
        if let Some(running) = selected.iter().rev().find(|exec| exec.status == "running") {
            if let Some(diff) = try_execution_diff(running, &context.repository, path, old_path) {
                return Ok(diff);
            }
        }
        if let Some(diff) = recorded_direct_diff(context, &selected, false, path, old_path) {
            return Ok(diff);
        }
        let earliest_before = selected
            .iter()
            .find(|exec| !exec.before.is_empty())
            .map(|exec| exec.before.as_str());
        let latest_after = selected
            .iter()
            .rev()
            .find_map(|exec| exec.after.as_deref().filter(|sha| !sha.is_empty()));
        if let (Some(before), Some(after)) = (earliest_before, latest_after) {
            let preferred_root = selected
                .iter()
                .rev()
                .find(|exec| exec.worktree.exists())
                .map(|exec| exec.worktree.as_path())
                .unwrap_or(context.repository.as_path());
            let immutable = selected.iter().all(|exec| {
                exec.status == "completed" && !exec.before.is_empty()
                    && exec.after.as_deref().is_some_and(|head| !head.is_empty())
            });
            let compare = |root: &Path| {
                if immutable {
                    commit_file_diff(root, before, after, path, old_path)
                } else {
                    compute_git_file_diff(root, before, Some(after), path, old_path)
                }
            };
            if let Some(diff) = compare(preferred_root) {
                return Ok(diff);
            }
            if !crate::path_identity::same_path(preferred_root, &context.repository) {
                if let Some(diff) = compare(&context.repository) {
                    return Ok(diff);
                }
            }
            if immutable {
                return Ok(unavailable());
            }
        }
        for exec in selected.iter().rev() {
            if let Some(diff) = try_execution_diff(exec, &context.repository, path, old_path) {
                return Ok(diff);
            }
        }
    } else {
        let active = context.select(None, owners);
        let include_planner = owner_selected(owners, &Actor::Planner);

        // Compare against the last snapshot that changed this path. A later
        // batch may already include a Planner rewrite in its source base.
        let planner_rewrite_after = |position| {
            if !include_planner || context.history.planner.is_empty() {
                return None;
            }
            let repo = context.repository.to_string_lossy();
            let mut later = TranscriptDiffAccumulator::new(path);
            for log in context.history.plans_after(position) {
                log.feed_diff(&mut later, &context.store_root, &repo, MAX_TRANSCRIPT_DIFF_LOG_BYTES);
            }
            later.replace_snapshot(MAX_DIFF_LINES_PER_FILE)
        };

        // Resolve the most recent publication that covers this path. A later
        // complete document can supersede even a reclaimed snapshot.
        let has_diff = |diff: &ParsedFileDiff| {
            !diff.lines.is_empty() || diff.binary || diff.old_path.is_some()
        };
        let published = context.history.published_path(
            &context.run_id,
            path,
            |span| commit_file_diff(&span.repository, &span.base, &span.head, path, old_path),
            has_diff,
        );
        if let Some(published) = published {
            let (position, missing) = match published {
                PublishedPath::Covered { at, patch } => {
                    return Ok(planner_rewrite_after(at).or(patch).unwrap_or_else(unavailable));
                }
                PublishedPath::Uncertain { at } => (at, true),
                PublishedPath::Unchanged { at } => (at, false),
            };
            if let Some(diff) = planner_rewrite_after(position) {
                return Ok(diff);
            }
            let direct_owners: Vec<&DiffExecution> = active
                .iter()
                .copied()
                .filter(|exec| exec.before.is_empty())
                .collect();
            // Recorded shared-source previews remain usable after reclamation.
            // A private owner, however, may have superseded the transcript.
            if missing && owners.iter().any(|owner| {
                owner != &Actor::Planner && !direct_owners.iter().any(|exec| exec.owner == *owner)
            }) {
                return Ok(unavailable());
            }
            if !direct_owners.is_empty() {
                // Without explicit owners the shared-source executions may be
                // unrelated. Do not replay a pre-publication Planner write
                // merely because some other file has a saved Direct preview.
                let use_planner = include_planner && (!missing || !owners.is_empty());
                if let Some(diff) = recorded_direct_diff(context, &direct_owners, use_planner, path, old_path) {
                    if has_diff(&diff) {
                        return Ok(diff);
                    }
                    if diff.snapshot_unavailable {
                        return Ok(unavailable());
                    }
                }
            }
            // Planner edits can already be in the first source snapshot.
            // They have no publication delta; use recorded evidence, never live files.
            if owners.contains(&Actor::Planner) {
                if let Some(diff) = resolve_transcript_diff(context, None, owners, path, old_path) {
                    return Ok(diff);
                }
            }
            if missing {
                return Ok(unavailable());
            }
            return Ok(ParsedFileDiff::default());
        }

        // A retained Planner write belongs to the active transcript branch.
        // The checkout can still contain the abandoned suffix or later edits.
        if active.is_empty() && include_planner {
            if let Some(diff) = extract_transcript_diff_for_target(context, None, &[], true, path, false) {
                return Ok(diff);
            }
        }
        if let Some(exec) = active.last().filter(|exec| !exec.before.is_empty()) {
            if let Some(diff) = planner_rewrite_after(context.history.execution(*exec)) {
                return Ok(diff);
            }
        }
        if let Some(diff) = recorded_direct_diff(context, &active, include_planner, path, old_path) {
            return Ok(diff);
        }
        for exec in active.iter().rev() {
            if let Some(diff) = try_execution_diff(exec, &context.repository, path, old_path) {
                return Ok(diff);
            }
        }
    }

    // A discarded suffix can still be present on disk, even when the cut
    // retained no readable attempts at all.
    if scope.is_none() && context.history.edited() {
        return Ok(resolve_transcript_diff(context, scope, owners, path, old_path).unwrap_or_else(unavailable));
    }

    // Live fallback for source-direct runs and planner writes.
    let roots = open_file_roots(&context.open_file, scope, owners).ok();
    if let Some(roots) = &roots {
        for root in roots {
            if !context.base.is_empty() {
                if let Some(diff) =
                    compute_git_file_diff(root, &context.base, None, path, old_path)
                {
                    return Ok(diff);
                }
            }
            if let Some(diff) = compute_head_file_diff(root, path, old_path) {
                return Ok(diff);
            }
        }
        for root in roots {
            if status == Some("added")
                || (has_working_tree_git(root) && !path_exists_in_working_tree_head(root, path))
            {
                if let Some(added) = read_added_file_diff(root, path) {
                    return Ok(added);
                }
            }
        }
    }

    // Reconstruct edits/writes from the execution/planning JSONL transcripts
    // when Git diff is empty or unavailable (serial/source-direct runs whose
    // changes were committed, plain folders, planner writes, or reclaimed slots).
    if let Some(diff) = resolve_transcript_diff(context, scope, owners, path, old_path) {
        return Ok(diff);
    }

    Ok(ParsedFileDiff::default())
}

pub(super) fn get_file_diff(
    body: &serde_json::Value,
    service: &Arc<Service>,
) -> ApiResult<serde_json::Value> {
    let requested_run_id = body
        .get("runId")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_string();
    let raw_path: String = argument(body, "path")?;
    let path = validate_relative_diff_path(&raw_path)?;
    let old_path = body
        .get("oldPath")
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.is_empty())
        .map(validate_relative_diff_path)
        .transpose()?;
    let status = body
        .get("status")
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let execution_id = body
        .get("executionId")
        .and_then(serde_json::Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_string);
    let execution_ids: Option<Vec<String>> = body
        .get("executionIds")
        .filter(|value| !value.is_null())
        .map(|_| argument(body, "executionIds"))
        .transpose()?;
    if execution_id.is_some() && execution_ids.is_some() {
        return Err("Specify executionId or executionIds, not both".into());
    }
    let scope = execution_ids.or_else(|| execution_id.map(|id| vec![id]));
    let owners: Vec<Actor> = body
        .get("owners")
        .filter(|value| !value.is_null())
        .map(|_| argument(body, "owners"))
        .transpose()?
        .unwrap_or_default();

    let context = {
        let (active_context, root) = if let Some(root) =
            super::run_queries::historical_root(service, &requested_run_id)?
        {
            (None, root)
        } else {
            let runtime = service.runtime.lock()?;
            if requested_run_id.is_empty() || runtime.state.run_id == requested_run_id {
                (
                    Some(scoped_diff_context(&runtime.state, runtime.root.clone(), scope.as_deref())),
                    PathBuf::new(),
                )
            } else {
                (None, runtime.root.clone())
            }
        };
        match active_context {
            Some(context) => context,
            None => {
                let store = super::history_reader(&root).map_err(ApiError::internal)?;
                let state = super::run_queries::projection(service, &store, &requested_run_id)?;
                scoped_diff_context(&state, root, scope.as_deref())
            }
        }
    };

    let parsed = resolve_file_diff(
        &context,
        scope.as_deref(),
        &owners,
        &path,
        old_path.as_deref(),
        status.as_deref(),
    )?;

    let result = FileDiffResult {
        snapshot_unavailable: parsed.snapshot_unavailable,
        partial: parsed.partial,
        run_id: context.run_id,
        path,
        old_path: parsed.old_path.or(old_path),
        binary: parsed.binary,
        truncated: parsed.truncated,
        hidden_lines: parsed.hidden_lines,
        lines: parsed.lines,
    };

    serde_json::to_value(result).map_err(ApiError::internal)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::file_changes::{
        file_diff::{self, DiffLineKind},
        operations::{ToolEvidence, FIELD},
    };
    use std::{fs, process::Command};
    use tempfile::TempDir;

    fn direct_state(run: &str, repo: &Path) -> Snapshot {
        Snapshot {
            run_id: run.to_owned(),
            lifecycle: crate::model::RunState::direct_fixture("running"),
            mode: crate::model::RunData::Direct(crate::model::DirectState {
                config: crate::model::DirectConfig {
                    repository: repo.to_string_lossy().into_owned(),
                    model: "test".into(),
                    ..Default::default()
                },
            }),
            nodes: [("task".into(), Default::default())].into(),
            ..Default::default()
        }
    }

    fn git_commit(repo: &Path, file: &str, content: &str, msg: &str) -> String {
        fs::write(repo.join(file), content).unwrap();
        let add = Command::new("git")
            .current_dir(repo)
            .args(["add", file])
            .output()
            .unwrap();
        assert!(add.status.success(), "{:?}", add);
        let commit = Command::new("git")
            .current_dir(repo)
            .args([
                "-c",
                "user.name=Pi^n Test",
                "-c",
                "user.email=test@pi-n.invalid",
                "commit",
                "-m",
                msg,
            ])
            .output()
            .unwrap();
        assert!(commit.status.success(), "{:?}", commit);
        let rev = Command::new("git")
            .current_dir(repo)
            .args(["rev-parse", "HEAD"])
            .output()
            .unwrap();
        assert!(rev.status.success(), "{:?}", rev);
        String::from_utf8_lossy(&rev.stdout).trim().to_string()
    }

    #[test]
    fn direct_preview_preserves_rename_and_the_delta_of_a_following_redirect() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let work = root.to_str().unwrap();
        let source = root.join("before.txt");
        let target = root.join("after.txt");
        fs::write(&source, "base\n").unwrap();
        let args =
            serde_json::json!({ "command": "mv before.txt after.txt; echo second >> after.txt" });
        let mut evidence = ToolEvidence::default();
        evidence.begin(root, "move", "bash", &args);
        fs::rename(&source, &target).unwrap();
        fs::write(&target, "base\nsecond\n").unwrap();
        evidence.finish(root, "move");
        let start = serde_json::json!({ "type":"tool_execution_start", "toolCallId":"move", "toolName":"bash", "args":args });
        let end = serde_json::json!({ "type":"tool_execution_end", "toolCallId":"move", "toolName":"bash", (FIELD):evidence.take("move").unwrap() });
        let log = format!("{start}\n{end}\n");
        let summary =
            crate::file_changes::parse_jsonl_file_changes(&log, Some(&Actor::Task("task".into())), "exec", work, work, false);
        let [row] = summary.files.as_slice() else {
            panic!("{:?}", summary.files)
        };
        assert_eq!(
            (
                row.path.as_str(),
                row.old_path.as_deref(),
                row.status.as_str()
            ),
            ("after.txt", Some("before.txt"), "renamed")
        );
        assert_eq!((row.additions, row.deletions), (1, 0));
        let diff =
            file_diff::compute_transcript_file_diff(&log, "after.txt", work, work, false, 100)
                .unwrap();
        assert_eq!(diff.old_path, row.old_path);
        let added: Vec<_> = diff
            .lines
            .iter()
            .filter(|line| line.kind == file_diff::DiffLineKind::Added)
            .map(|line| line.text.as_str())
            .collect();
        assert_eq!(added, ["second"]);
    }

    #[test]
    fn direct_preview_keeps_committed_and_uncommitted_bash_diffs_after_reopen() {
        let temp = TempDir::new().unwrap();
        let repo = temp.path().join("repo");
        fs::create_dir(&repo).unwrap();
        assert!(Command::new("git").current_dir(&repo).args(["init", "-q"]).status().unwrap().success());
        let work = repo.to_str().unwrap();
        git_commit(&repo, "notes.txt", "initial\n", "baseline");
        git_commit(&repo, "pending.txt", "original\n", "sibling");
        let mut exec: crate::model::Execution = serde_json::from_value(serde_json::json!({
            "id":"direct", "node":"task", "revision":1, "attempt":1, "sessionId":"s",
            "startedAt":1, "worktree":work, "before":"", "status":"running"
        })).unwrap();
        let run = uuid::Uuid::new_v4().to_string();
        crate::file_changes::record_execution_start(&run, &exec, work);
        git_commit(&repo, "notes.txt", "committed\n", "agent commit");
        fs::write(repo.join("pending.txt"), "pending\n").unwrap();
        let log = concat!(r#"{"type":"tool_execution_start","toolCallId":"b","toolName":"bash","args":{"command":"tee notes.txt pending.txt"}}"#, "\n",
            r#"{"type":"tool_execution_end","toolCallId":"b","toolName":"bash","isError":false}"#, "\n");
        crate::file_changes::update_from_log_chunk(&run, &exec.id, Some(&Actor::Task("task".into())), work, work, log, true);
        exec.status = "completed".into();
        crate::file_changes::settle_execution(&run, &exec, work);
        crate::file_changes::persist_run(temp.path(), &run).unwrap();
        crate::file_changes::invalidate_run(&run);
        git_commit(&repo, "notes.txt", "later\n", "later user commit");
        git_commit(&repo, "pending.txt", "pending\n", "user commits agent change");
        fs::write(repo.join("notes.txt"), "unrelated working edit\n").unwrap();
        fs::write(repo.join("pending.txt"), "unrelated pending edit\n").unwrap();
        fs::write(repo.join("unknown.txt"), "unrelated new file\n").unwrap();
        let context = build_diff_context(&Snapshot {
            executions: vec![exec],
            ..direct_state(&run, &repo)
        }, temp.path().into());
        let ids = [String::from("direct")];
        for scope in [None, Some(ids.as_slice())] {
            let diff = resolve_file_diff(&context, scope, &[], "notes.txt", None, Some("modified")).unwrap();
            let added: Vec<_> = diff.lines.iter().filter(|line| line.kind == DiffLineKind::Added).map(|line| line.text.as_str()).collect();
            assert_eq!(added, ["committed"]);
            assert!(diff.lines.iter().any(|line| line.kind == DiffLineKind::Removed && line.text == "initial"));
        }
        let pending = resolve_file_diff(&context, None, &[], "pending.txt", None, Some("modified")).unwrap();
        let added: Vec<_> = pending.lines.iter().filter(|line| line.kind == DiffLineKind::Added).map(|line| line.text.as_str()).collect();
        assert_eq!(added, ["pending"]);
        let missing = resolve_file_diff(&context, None, &[], "unknown.txt", None, Some("added")).unwrap();
        assert!(missing.snapshot_unavailable);
        assert!(missing.lines.is_empty());
        crate::file_changes::invalidate_run(&run);
    }

    #[test]
    fn direct_preview_combines_saved_and_transcript_patches_across_attempts() {
        let temp = TempDir::new().unwrap();
        let repo = temp.path().join("repo");
        fs::create_dir(&repo).unwrap();
        assert!(Command::new("git").current_dir(&repo).args(["init", "-q"]).status().unwrap().success());
        let work = repo.to_str().unwrap();
        git_commit(&repo, "notes.txt", "base\n", "baseline");
        let run = uuid::Uuid::new_v4().to_string();
        let mut executions = Vec::new();
        for (attempt, line) in [(1, "first"), (2, "second"), (3, "third")] {
            let id = format!("exec-{attempt}");
            let mut exec: crate::model::Execution = serde_json::from_value(serde_json::json!({
                "id": id, "node": "task", "revision": 1, "attempt": attempt, "sessionId": "s",
                "startedAt": attempt, "worktree": work, "before": "", "status": "running"
            })).unwrap();
            crate::file_changes::record_execution_start(&run, &exec, work);
            let (tool, args) = if attempt < 3 {
                let contents = fs::read_to_string(repo.join("notes.txt")).unwrap();
                git_commit(&repo, "notes.txt", &format!("{contents}{line}\n"), line);
                ("bash", serde_json::json!({"command": "tee notes.txt"}))
            } else {
                ("edit", serde_json::json!({"path": "notes.txt", "oldText": "second", "newText": "second\nthird"}))
            };
            exec.output = format!("{}\n{}\n", serde_json::json!({
                "type": "tool_execution_start", "toolCallId": "call", "toolName": tool, "args": args,
            }), serde_json::json!({"type": "tool_execution_end", "toolCallId": "call", "isError": false}));
            crate::file_changes::update_from_log_chunk(&run, &id, Some(&Actor::Task("task".into())), work, work, &exec.output, true);
            exec.status = "completed".into();
            crate::file_changes::settle_execution(&run, &exec, work);
            // Every turn starts after its predecessor, but the clock goes backwards.
            exec.started_at = 4 - exec.started_at;
            executions.push(exec);
        }
        crate::file_changes::persist_run(temp.path(), &run).unwrap();
        crate::file_changes::invalidate_run(&run);
        let context = build_diff_context(&Snapshot {
            executions, ..direct_state(&run, &repo)
        }, temp.path().into());
        let selected = ["exec-3".into(), "exec-1".into()];
        for (scope, expected) in [(None, vec!["first", "second", "third"]), (Some(selected.as_slice()), vec!["first", "third"])] {
            let diff = resolve_file_diff(&context, scope, &[], "notes.txt", None, Some("modified")).unwrap();
            let added: Vec<_> = diff.lines.iter().filter(|line| line.kind == DiffLineKind::Added).map(|line| line.text.as_str()).collect();
            assert_eq!(added, expected);
        }
        crate::file_changes::invalidate_run(&run);
    }

    #[test]
    fn direct_review_keeps_edits_in_an_ignored_linked_worktree() {
        use crate::file_changes as changes;
        use serde_json::json;

        let temp = TempDir::new().unwrap();
        let repo = temp.path().join("repo");
        fs::create_dir(&repo).unwrap();
        let git = |args: &[&str]| crate::workspace::git(&repo, args).unwrap();
        git(&["init", "-q"]);
        git_commit(&repo, ".gitignore", ".tmp/\n*.log\n", "ignore scratch files");
        git_commit(&repo, "app.txt", "before\n", "base");
        let run = uuid::Uuid::new_v4().to_string();
        let work = repo.to_str().unwrap();
        let mut exec: crate::model::Execution = serde_json::from_value(json!({
            "id":"exec", "node":"task", "revision":1, "attempt":1, "sessionId":"s",
            "startedAt":1, "worktree":work, "before":"", "status":"running"
        })).unwrap();
        changes::record_direct_snapshot_start(&run, &exec, work, None);
        git(&["worktree", "add", "--detach", ".tmp/ci fix", "HEAD"]);
        let path = ".tmp/ci fix/app.txt";
        let state = direct_state(&run, &repo);
        // A pending tool has a path but no post-execution measurement yet.
        let pending = json!({"type":"tool_execution_start", "toolCallId":"edit",
                             "toolName":"edit", "args":{"path":path}});
        let pending = changes::parse_jsonl_file_changes(
            &pending.to_string(), Some(&Actor::Task("task".into())), &exec.id, work, work, true,
        );
        let pending = changes::filter_display_ignored(pending, &state);
        assert_eq!(pending.active_file_path.as_deref(), Some(path));
        assert_eq!(pending.total_files, 1);

        let mut evidence = ToolEvidence::default();
        for (id, target) in [
            ("edit", path),
            ("new", ".tmp/ci fix/new.txt"),
            ("cache", ".tmp/ci fix/out.log"),
            ("scratch", ".tmp/notes.txt"),
        ] {
            let tool = if id == "edit" { "edit" } else { "write" };
            let args = json!({"path":target,"content":"after\n","edits":[{"oldText":"before","newText":"after"}]});
            evidence.begin(&repo, id, tool, &args);
            fs::write(repo.join(target), "after\n").unwrap();
            evidence.finish(&repo, id);
            let start = json!({"type":"tool_execution_start","toolCallId":id,"toolName":tool,"args":args});
            let end = json!({"type":"tool_execution_end","toolCallId":id,"toolName":tool,(FIELD):evidence.take(id).unwrap()});
            exec.output.push_str(&format!("{start}\n{end}\n"));
        }
        changes::update_from_log_chunk(&run, &exec.id, Some(&Actor::Task("task".into())), work, work, &exec.output, true);
        let check = |exec: &crate::model::Execution| {
            let state = Snapshot {
                executions: vec![exec.clone()],
                ..state.clone()
            };
            let summary = changes::get_cached_run_changes(&state).unwrap_or_default();
            let summary = changes::filter_display_ignored(summary, &state);
            assert_eq!(summary.files.iter().map(|row| row.path.as_str()).collect::<Vec<_>>(),
                       [path, ".tmp/ci fix/new.txt"]);
            assert_eq!((summary.total_files, summary.total_additions, summary.total_deletions), (2, 2, 1));
            assert!(summary.files.iter().all(|row| row.source.as_deref() == Some("operation")));
            let context = build_diff_context(&state, temp.path().into());
            let diff = resolve_file_diff(&context, None, &[], path, None, Some("modified")).unwrap();
            assert!(diff.lines.iter().any(|l| l.kind == DiffLineKind::Removed && l.text == "before"));
            assert!(diff.lines.iter().any(|l| l.kind == DiffLineKind::Added && l.text == "after"));
        };
        check(&exec);
        git(&["worktree", "remove", "--force", ".tmp/ci fix"]);
        exec.status = "completed".into();
        changes::settle_execution(&run, &exec, work);
        changes::persist_run(temp.path(), &run).unwrap();
        changes::invalidate_run(&run);
        changes::hydrate_run(temp.path(), &run).unwrap();
        check(&exec);
        changes::invalidate_run(&run);
    }

    #[test]
    fn direct_snapshot_reviews_opaque_outputs_and_keeps_history_stable() {
        use crate::{file_changes, model::EventKind, store::Store};
        use serde_json::json;

        let workspace = TempDir::new().unwrap();
        let repo = workspace.path();
        let root = repo.join("work");
        fs::create_dir(&root).unwrap();
        assert!(Command::new("git").current_dir(repo).args(["init", "-q"]).status().unwrap().success());
        git_commit(repo, "work/notes.txt", "committed\n", "base");
        git_commit(repo, ".gitignore", "*.log\n", "ignore logs");
        fs::write(root.join("notes.txt"), "user's baseline\n").unwrap();
        fs::write(root.join("untouched.txt"), "preexisting untracked\n").unwrap();
        fs::write(root.join("removed.txt"), "preexisting file\n").unwrap();
        let data = TempDir::new().unwrap();
        let store = Store::open(&data.path().join("events.sqlite")).unwrap();
        let run = uuid::Uuid::new_v4().to_string();
        let mut state = direct_state(&run, &root);
        let execution = serde_json::from_value(json!({
            "id":"exec", "node":"task", "revision":1, "attempt":1, "sessionId":"s",
            "startedAt":1, "worktree":root, "before":"", "status":"running"
        })).unwrap();
        store.append(&mut state, EventKind::Started {
            execution, message_sequences: None, fresh_restart: true,
        }).unwrap();

        git_commit(repo, "work/notes.txt", "script output\n", "script commits a change");
        fs::write(root.join("generated.txt"), "new output\n").unwrap();
        fs::remove_file(root.join("removed.txt")).unwrap();
        fs::write(root.join("cache.log"), "ignored\n").unwrap();
        fs::write(repo.join("outside.txt"), "outside selected directory\n").unwrap();
        let text = concat!(
            "{\"type\":\"tool_execution_start\",\"toolName\":\"bash\",\"toolCallId\":\"tool\",\"args\":{\"command\":\"python generate.py\"}}\n",
            "{\"type\":\"tool_execution_end\",\"toolName\":\"bash\",\"toolCallId\":\"tool\",\"piNFileCoverageIncomplete\":true}\n",
        );
        store.append(&mut state, EventKind::Output { execution_id: "exec".into(), text: text.into() }).unwrap();
        store.append(&mut state, EventKind::Finished {
            execution_id: "exec".into(), head: String::new(), output: String::new(), output_bytes: text.len(), metrics: None,
        }).unwrap();
        file_changes::persist_run(data.path(), &run).unwrap();
        file_changes::invalidate_run(&run);
        fs::write(root.join("notes.txt"), "later user edit\n").unwrap();
        fs::write(repo.join(".gitignore"), "*.txt\n").unwrap();

        file_changes::hydrate_run(data.path(), &run).unwrap();
        let summary = file_changes::get_cached_run_changes(&state).unwrap();
        let summary = file_changes::filter_display_ignored(summary, &state);
        let paths: Vec<_> = summary.files.iter().map(|row| (row.path.as_str(), row.status.as_str())).collect();
        assert_eq!(paths, [("generated.txt", "added"), ("notes.txt", "modified"), ("removed.txt", "deleted")]);
        assert!(!summary.incomplete);
        let context = build_diff_context(&state, data.path().into());
        let diff = |path| resolve_file_diff(&context, None, &[], path, None, None).unwrap();
        let changed = diff("notes.txt");
        assert!(changed.lines.iter().any(|line| line.kind == DiffLineKind::Removed && line.text == "user's baseline"));
        assert!(changed.lines.iter().any(|line| line.kind == DiffLineKind::Added && line.text == "script output"));
        assert!(diff("generated.txt").lines.iter().any(|line| line.kind == DiffLineKind::Added && line.text == "new output"));
        assert!(diff("removed.txt").lines.iter().any(|line| line.kind == DiffLineKind::Removed && line.text == "preexisting file"));
        assert!(diff("untouched.txt").lines.is_empty());
        file_changes::invalidate_run(&run);
    }

    #[test]
    fn direct_snapshot_does_not_replace_shared_graph_tool_evidence() {
        use crate::{file_changes, model::EventKind, store::Store};
        use serde_json::json;

        let dir = TempDir::new().unwrap();
        let root = dir.path().join("repo");
        fs::create_dir(&root).unwrap();
        crate::workspace::git(&root, &["init", "-q"]).unwrap();
        let store = Store::open(&dir.path().join("events.sqlite")).unwrap();
        let run = uuid::Uuid::new_v4().to_string();
        let ids = ["first", "second"];
        let mut state = Snapshot {
            mode: crate::model::CompileState {
                isolated_workspaces: Some(false),
                config: Some(serde_json::from_value(json!({"repository":root, "model":"test"})).unwrap()),
                ..Default::default()
            }.into(),
            run_id: run.clone(),
            lifecycle: crate::model::RunState::fixture("running", true),
            nodes: ids.into_iter().map(|id| (id.into(), Default::default())).collect(),
            ..Default::default()
        };
        for id in ids {
            let execution = serde_json::from_value(json!({
                "id":id, "node":id, "revision":1, "attempt":1, "sessionId":id,
                "startedAt":1, "worktree":root, "before":"", "status":"running"
            })).unwrap();
            store.append(&mut state, EventKind::Started {
                execution, message_sequences: None, fresh_restart: false,
            }).unwrap();
        }
        for id in ids {
            let path = format!("{id}.txt");
            let mut evidence = ToolEvidence::default();
            evidence.begin(&root, id, "write", &json!({"path":path, "content":id}));
            fs::write(root.join(path), id).unwrap();
            evidence.finish(&root, id);
            let tool = json!({"type":"tool_execution_end", "toolName":"write", "toolCallId":id,
                (FIELD):evidence.take(id).unwrap()});
            store.append(&mut state, EventKind::Output {
                execution_id: id.into(), text: format!("{tool}\n"),
            }).unwrap();
        }
        for id in ids {
            store.append(&mut state, EventKind::Finished {
                execution_id: id.into(), head: String::new(), output: String::new(), output_bytes: 0, metrics: None,
            }).unwrap();
        }
        for exec in &state.executions {
            let summary = file_changes::get_cached_execution_changes(&run, exec).unwrap();
            assert_eq!(summary.files.len(), 1);
            assert_eq!(summary.files[0].path, format!("{}.txt", exec.id));
        }
        file_changes::invalidate_run(&run);
    }

    #[test]
    fn direct_snapshot_falls_back_to_tool_evidence_for_overlapping_serial_runs() {
        use crate::{file_changes, model::EventKind, store::Store};
        use serde_json::json;

        let dir = TempDir::new().unwrap();
        let root = dir.path().join("repo");
        fs::create_dir(&root).unwrap();
        crate::workspace::git(&root, &["init", "-q"]).unwrap();
        let data = TempDir::new().unwrap();
        let store = Store::open(&data.path().join("events.sqlite")).unwrap();

        let make_serial = |run_id: &str| direct_state(run_id, &root);
        let make_exec = |id: &str| {
            serde_json::from_value(json!({
                "id":id, "node":"task", "revision":1, "attempt":1, "sessionId":id,
                "startedAt":1, "worktree":root, "before":"", "status":"running"
            }))
            .unwrap()
        };
        let write_with_evidence = |store: &Store, state: &mut Snapshot, exec_id: &str, file: &str, body: &str| {
            let mut evidence = ToolEvidence::default();
            evidence.begin(&root, exec_id, "write", &json!({"path":file, "content":body}));
            fs::write(root.join(file), body).unwrap();
            evidence.finish(&root, exec_id);
            let tool = json!({"type":"tool_execution_end", "toolName":"write", "toolCallId":exec_id,
                (FIELD):evidence.take(exec_id).unwrap()});
            store
                .append(
                    state,
                    EventKind::Output {
                        execution_id: exec_id.into(),
                        text: format!("{tool}\n"),
                    },
                )
                .unwrap();
        };

        let run_a = uuid::Uuid::new_v4().to_string();
        let run_b = uuid::Uuid::new_v4().to_string();
        let mut state_a = make_serial(&run_a);
        let mut state_b = make_serial(&run_b);

        // Run A starts alone and captures a start snapshot; Run B starts before A settles.
        store
            .append(
                &mut state_a,
                EventKind::Started {
                    execution: make_exec("exec-a"),
                    message_sequences: None,
                    fresh_restart: true,
                },
            )
            .unwrap();
        store
            .append(
                &mut state_b,
                EventKind::Started {
                    execution: make_exec("exec-b"),
                    message_sequences: None,
                    fresh_restart: true,
                },
            )
            .unwrap();

        // Run B writes its file and finishes while Run A is still running.
        write_with_evidence(&store, &mut state_b, "exec-b", "from-b.txt", "b content\n");
        store
            .append(
                &mut state_b,
                EventKind::Finished {
                    execution_id: "exec-b".into(),
                    head: String::new(),
                    output: String::new(),
                    output_bytes: 0,
                    metrics: None,
                },
            )
            .unwrap();

        // Run A writes its own file and finishes later.
        write_with_evidence(&store, &mut state_a, "exec-a", "from-a.txt", "a content\n");
        store
            .append(
                &mut state_a,
                EventKind::Finished {
                    execution_id: "exec-a".into(),
                    head: String::new(),
                    output: String::new(),
                    output_bytes: 0,
                    metrics: None,
                },
            )
            .unwrap();

        for (run, state, expected_file, expected_text, foreign_file) in [
            (&run_a, &state_a, "from-a.txt", "a content", "from-b.txt"),
            (&run_b, &state_b, "from-b.txt", "b content", "from-a.txt"),
        ] {
            file_changes::persist_run(data.path(), run).unwrap();
            file_changes::invalidate_run(run);
            file_changes::hydrate_run(data.path(), run).unwrap();
            let summary = file_changes::get_cached_run_changes(state).unwrap();
            let paths: Vec<_> = summary.files.iter().map(|row| row.path.as_str()).collect();
            assert_eq!(paths, [expected_file], "run {run} must not absorb sibling writes");
            let context = build_diff_context(state, data.path().into());
            let own = resolve_file_diff(&context, None, &[], expected_file, None, None).unwrap();
            assert!(
                own.lines
                    .iter()
                    .any(|line| line.kind == DiffLineKind::Added && line.text == expected_text),
                "expected preview for {expected_file}, got {own:?}"
            );
            let foreign = resolve_file_diff(&context, None, &[], foreign_file, None, None).unwrap();
            assert!(foreign.lines.is_empty(), "foreign file {foreign_file} must have no diff");
            file_changes::invalidate_run(run);
        }
    }

    #[test]
    fn direct_snapshot_taints_on_overlapping_publication_but_not_isolated_shadow_worktree() {
        use crate::{file_changes, model::EventKind, store::Store};
        use serde_json::json;

        let dir = TempDir::new().unwrap();
        let root = dir.path().join("repo");
        let data = root.join(".pi-n");
        let shadow = data.join("shadow_repos").join("iso").join("worker");
        fs::create_dir_all(&shadow).unwrap();
        crate::workspace::git(&root, &["init", "-q"]).unwrap();
        let store = Store::open(&data.join("events.sqlite")).unwrap();

        let make_serial = |run_id: &str| direct_state(run_id, &root);

        // 1. An isolated worktree under `.pi-n` does not overlap the direct root.
        let run_solo = uuid::Uuid::new_v4().to_string();
        let run_iso = uuid::Uuid::new_v4().to_string();
        let mut solo = make_serial(&run_solo);
        let mut iso = Snapshot {
            mode: crate::model::CompileState {
                isolated_workspaces: Some(true),
                config: Some(serde_json::from_value(json!({"repository":root, "model":"test"})).unwrap()),
                ..Default::default()
            }.into(),
            run_id: run_iso.clone(),
            lifecycle: crate::model::RunState::fixture("running", true),
            nodes: [("worker".into(), Default::default())].into_iter().collect(),
            ..Default::default()
        };
        store
            .append(
                &mut solo,
                EventKind::Started {
                    execution: serde_json::from_value(json!({
                        "id":"solo", "node":"task", "revision":1, "attempt":1, "sessionId":"solo",
                        "startedAt":1, "worktree":root, "before":"", "status":"running"
                    }))
                    .unwrap(),
                    message_sequences: None,
                    fresh_restart: true,
                },
            )
            .unwrap();
        store
            .append(
                &mut iso,
                EventKind::Started {
                    execution: serde_json::from_value(json!({
                        "id":"iso", "node":"worker", "revision":1, "attempt":1, "sessionId":"iso",
                        "startedAt":1, "worktree":shadow, "before":"deadbeef", "status":"running"
                    }))
                    .unwrap(),
                    message_sequences: None,
                    fresh_restart: false,
                },
            )
            .unwrap();
        fs::write(root.join("opaque.txt"), "solo output\n").unwrap();
        store
            .append(
                &mut iso,
                EventKind::Finished {
                    execution_id: "iso".into(),
                    head: "cafebabe".into(),
                    output: String::new(),
                    output_bytes: 0,
                    metrics: None,
                },
            )
            .unwrap();
        store
            .append(
                &mut solo,
                EventKind::Finished {
                    execution_id: "solo".into(),
                    head: String::new(),
                    output: String::new(),
                    output_bytes: 0,
                    metrics: None,
                },
            )
            .unwrap();
        let solo_summary = file_changes::get_cached_run_changes(&solo).unwrap();
        assert_eq!(
            solo_summary.files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(),
            ["opaque.txt"]
        );

        // 2. A concurrent Publication into the same repository taints the direct snapshot.
        let run_tainted = uuid::Uuid::new_v4().to_string();
        let mut tainted = make_serial(&run_tainted);
        store
            .append(
                &mut tainted,
                EventKind::Started {
                    execution: serde_json::from_value(json!({
                        "id":"tainted", "node":"task", "revision":1, "attempt":1, "sessionId":"tainted",
                        "startedAt":1, "worktree":root, "before":"", "status":"running"
                    }))
                    .unwrap(),
                    message_sequences: None,
                    fresh_restart: true,
                },
            )
            .unwrap();
        store
            .append(
                &mut iso,
                EventKind::PublicationStarted {
                    repository: root.to_string_lossy().into_owned(),
                    heads: vec![],
                },
            )
            .unwrap();
        fs::write(root.join("published.txt"), "from graph publication\n").unwrap();
        store
            .append(
                &mut iso,
                EventKind::PublicationCompleted {
                    head: "cafebabe".into(),
                },
            )
            .unwrap();
        store
            .append(
                &mut tainted,
                EventKind::Finished {
                    execution_id: "tainted".into(),
                    head: String::new(),
                    output: String::new(),
                    output_bytes: 0,
                    metrics: None,
                },
            )
            .unwrap();
        let tainted_summary = file_changes::get_cached_run_changes(&tainted).unwrap_or_default();
        assert!(
            tainted_summary.files.is_empty(),
            "published files must not leak into an overlapping direct execution: {:?}",
            tainted_summary.files
        );

        file_changes::invalidate_run(&run_solo);
        file_changes::invalidate_run(&run_iso);
        file_changes::invalidate_run(&run_tainted);
    }

    #[test]
    fn running_direct_preview_keeps_confirmed_noop_edits_and_revert() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let path = root.join("notes.txt");
        let mut evidence = ToolEvidence::default();
        let mut state = Snapshot {
            executions: vec![serde_json::from_value(serde_json::json!({
                "id":"exec", "node":"task", "revision":1, "attempt":1, "sessionId":"s",
                "startedAt":1, "worktree":root, "before":"", "status":"running"
            })).unwrap()],
            ..direct_state(&uuid::Uuid::new_v4().to_string(), root)
        };
        fs::write(&path, "user's original\n").unwrap();
        for (id, contents) in [
            ("noop", "user's original\n"),
            ("first", "confirmed\n"),
            ("undo", "user's original\n"),
        ] {
            evidence.begin(root, id, "write", &serde_json::json!({"path":"notes.txt"}));
            fs::write(&path, contents).unwrap();
            evidence.finish(root, id);
            let end = serde_json::json!({"type":"tool_execution_end", "toolName":"write",
                "toolCallId":id, (FIELD):evidence.take(id).unwrap()});
            let output = &mut state.executions[0].output;
            output.push_str(&format!("{end}\n"));
            if id == "first" {
                output.push_str(concat!(r#"{"type":"tool_execution_start","toolName":"write","toolCallId":"next","args":{"path":"notes.txt","content":"proposed only"}}"#, "\n"));
            }
            let context = build_diff_context(&state, root.into());
            let diff = resolve_file_diff(&context, None, &[Actor::Task("task".into())], "notes.txt", None, Some("added")).unwrap();
            let added: Vec<_> = diff.lines.iter().filter(|line| line.kind == DiffLineKind::Added)
                .map(|line| line.text.as_str()).collect();
            if id == "first" {
                assert_eq!(added, ["confirmed"]);
                state.executions[0].output.push_str(concat!(r#"{"type":"tool_execution_end","toolName":"write","toolCallId":"next","isError":true}"#, "\n"));
            } else {
                assert!(diff.lines.is_empty() && !diff.snapshot_unavailable, "{diff:?}");
            }
        }
    }

    #[test]
    fn running_direct_preview_recovers_a_later_unsampled_bash_change() {
        use crate::{model::EventKind, store::Store};
        use serde_json::json;

        let dir = TempDir::new().unwrap();
        let root = dir.path();
        assert!(Command::new("git").current_dir(root).args(["init", "-q"]).status().unwrap().success());
        git_commit(root, "notes.txt", "original\n", "base");
        let mut evidence = ToolEvidence::default();
        evidence.begin(root, "noop", "bash", &json!({"command":"touch notes.txt"}));
        evidence.finish(root, "noop");
        let noop = json!({"type":"tool_execution_end", "toolName":"bash", "toolCallId":"noop",
            (FIELD):evidence.take("noop").unwrap()});
        assert!(noop[FIELD].get("notes.txt").unwrap().is_null());

        let args = json!({"command":"printf '%s\\n' > notes.txt"});
        evidence.begin(root, "small", "bash", &args);
        fs::write(root.join("notes.txt"), "confirmed\n").unwrap();
        evidence.finish(root, "small");
        let small = json!({"type":"tool_execution_end", "toolName":"bash", "toolCallId":"small",
            (FIELD):evidence.take("small").unwrap()});
        evidence.begin(root, "large", "bash", &args);
        fs::write(root.join("notes.txt"), "changed\n".repeat(80_000)).unwrap();
        evidence.finish(root, "large");
        let observation = evidence.take("large").unwrap();
        assert_eq!(observation["notes.txt"]["item"]["status"], "modified");
        assert!(observation["notes.txt"]["patch"].is_null());
        let start = json!({"type":"tool_execution_start", "toolName":"bash", "toolCallId":"large", "args":args});
        let legacy = json!({"type":"tool_execution_end", "toolName":"bash", "toolCallId":"large"});
        let end = json!({"type":"tool_execution_end", "toolName":"bash", "toolCallId":"large",
            (FIELD):observation, "piNFileCoverageIncomplete":true});
        let mut state = Snapshot {
            executions: vec![serde_json::from_value(json!({
                "id":"exec", "node":"task", "revision":1, "attempt":1, "sessionId":"s",
                "startedAt":1, "worktree":root, "before":"", "status":"running"
            })).unwrap()],
            ..direct_state(&uuid::Uuid::new_v4().to_string(), root)
        };
        let preview = |state: &Snapshot| {
            let context = build_diff_context(state, root.into());
            resolve_file_diff(&context, None, &[], "notes.txt", None, Some("modified")).unwrap()
        };
        let unrelated = json!({"type":"tool_execution_end", "toolName":"bash", "toolCallId":"other",
            "args":{"command":"tee elsewhere.txt"}});
        state.executions[0].output = format!("{noop}\n{unrelated}\n{start}\n");
        assert!(preview(&state).lines.is_empty());
        let assert_change = |diff: ParsedFileDiff, source: &str| {
            assert!(
                diff.lines.iter().any(|line| line.kind == DiffLineKind::Added && line.text == "changed"),
                "missing change in {source} preview: {diff:?}"
            );
        };
        for result in [&legacy, &end] {
            state.executions[0].output = format!("{noop}\n{unrelated}\n{start}\n{result}\n");
            assert_change(preview(&state), "inline");

            state.executions[0].output = format!("{noop}\n{small}\n{start}\n{result}\n");
            let partial = preview(&state);
            assert!(partial.partial && !partial.snapshot_unavailable);
            assert!(partial.lines.iter().any(|line| {
                line.kind == DiffLineKind::Added && line.text == "confirmed"
            }));
        }

        state.executions[0].output.clear();
        let store = Store::open(&root.join("events.sqlite")).unwrap();
        store.append(&mut state, EventKind::Output {
            execution_id: "exec".into(),
            // Leave the start in the prefix and the result in the paged tail.
            text: format!("{noop}\n{start}\n{}\n{end}\n", "x".repeat(MAX_TRANSCRIPT_DIFF_LOG_BYTES)),
        }).unwrap();
        assert_change(preview(&state), "paged");
    }

    #[test]
    fn direct_preview_marks_missing_patches_across_attempts() {
        let temp = TempDir::new().unwrap();
        let root = temp.path();
        let path = root.join("notes.txt");
        fs::write(&path, "base\n").unwrap();
        let mut evidence = ToolEvidence::default();
        let executions = ["visible\n".to_owned(), format!("{}\n", "x".repeat(70_000))]
            .into_iter().enumerate().map(|(index, contents)| {
                let args = serde_json::json!({ "command":"tee notes.txt" });
                evidence.begin(root, "call", "bash", &args);
                fs::write(&path, contents).unwrap();
                evidence.finish(root, "call");
                let end = serde_json::json!({ "type":"tool_execution_end", "toolCallId":"call", "toolName":"bash", (FIELD):evidence.take("call").unwrap() });
                assert_eq!(end[FIELD]["notes.txt"]["patch"].is_null(), index == 1);
                let mut exec: crate::model::Execution = serde_json::from_value(serde_json::json!({
                    "id":format!("exec-{index}"), "node":"task", "revision":1, "attempt":index + 1, "sessionId":"s",
                    "startedAt":index + 1, "worktree":root, "before":"", "status":"completed"
                })).unwrap();
                exec.output = format!("{end}\n");
                exec
            }).collect();
        let context = build_diff_context(
            &Snapshot {
                executions,
                ..direct_state(&uuid::Uuid::new_v4().to_string(), root)
            },
            root.into(),
        );
        let diff =
            resolve_file_diff(&context, None, &[], "notes.txt", None, Some("modified")).unwrap();
        assert!(diff.partial);
        assert!(!diff.snapshot_unavailable && !diff.truncated);
        assert!(diff
            .lines
            .iter()
            .any(|line| line.kind == DiffLineKind::Added && line.text == "visible"));
        let diff = resolve_file_diff(
            &context,
            Some(&["exec-1".into()]),
            &[],
            "notes.txt",
            None,
            None,
        )
        .unwrap();
        assert!(diff.snapshot_unavailable && !diff.partial);
    }

    #[test]
    fn direct_preview_reads_measured_edits_past_the_transcript_prefix() {
        use crate::{model::EventKind, store::Store};

        let temp = TempDir::new().unwrap();
        let repo = temp.path().join("workspace");
        fs::create_dir(&repo).unwrap();
        let path = repo.join("notes.txt");
        fs::write(&path, "before\n").unwrap();
        let work = repo.to_str().unwrap();
        let run = uuid::Uuid::new_v4().to_string();
        let mut state = Snapshot {
            executions: vec![serde_json::from_value(serde_json::json!({
                "id": "exec", "node": "task", "revision": 1, "attempt": 1, "sessionId": "s",
                "startedAt": 1, "worktree": work, "before": "", "status": "running"
            })).unwrap()],
            ..direct_state(&run, &repo)
        };
        let mut evidence = ToolEvidence::default();
        let mut measured_event = |id: &str, content: &str| {
            evidence.begin(&repo, id, "write", &serde_json::json!({"path": "notes.txt"}));
            fs::write(&path, content).unwrap();
            evidence.finish(&repo, id);
            let mut event = serde_json::json!({"type": "tool_execution_end", "toolCallId": id, "toolName": "write"});
            event[FIELD] = evidence.take(id).unwrap();
            event
        };
        let first = measured_event("first", "intermediate\n");
        let missing = measured_event("missing", &"x".repeat(70_000));
        fs::write(&path, "intermediate\n").unwrap();
        let last = measured_event("last", "after\n");
        let store = Store::open(&temp.path().join("events.sqlite")).unwrap();
        let pending = r#"{"type":"tool_execution_start","toolCallId":"missing","toolName":"write","args":{"path":"notes.txt","content":"draft before page boundary"}}"#;
        let start = format!("{first}\n{pending}\n");
        // Split the measured result at the prefix boundary, then skip an
        // oversized unrelated record in the tail before the final result.
        let text = format!(
            "{start}{}\n{missing}\n{}\n{last}\n",
            "x".repeat(MAX_TRANSCRIPT_DIFF_LOG_BYTES - start.len() - 32),
            "x".repeat(MAX_MEASURED_RECORD_BYTES + 1),
        );
        store
            .append(
                &mut state,
                EventKind::Output {
                    execution_id: "exec".into(),
                    text,
                },
            )
            .unwrap();
        let live = build_diff_context(&state, temp.path().into());
        let live_diff = resolve_file_diff(&live, None, &[], "notes.txt", None, Some("modified")).unwrap();
        let live_added: Vec<_> = live_diff.lines.iter().filter(|line| line.kind == DiffLineKind::Added)
            .map(|line| line.text.as_str()).collect();
        assert_eq!(live_added, ["intermediate", "after"]);
        state.executions[0].status = "completed".into();
        crate::file_changes::settle_execution(&run, &state.executions[0], work);
        crate::file_changes::persist_run(temp.path(), &run).unwrap();
        crate::file_changes::invalidate_run(&run);
        fs::write(&path, "subsequent user edit\n").unwrap();

        let context = build_diff_context(&state, temp.path().into());
        let diff = resolve_file_diff(&context, None, &[], "notes.txt", None, Some("modified")).unwrap();
        assert!(diff.partial && !diff.snapshot_unavailable);
        assert!(diff.lines.iter().any(|line| line.kind == DiffLineKind::Removed && line.text == "before"));
        let added: Vec<_> = diff.lines.iter().filter(|line| line.kind == DiffLineKind::Added).map(|line| line.text.as_str()).collect();
        assert_eq!(added, ["intermediate", "after"]);
        crate::file_changes::invalidate_run(&run);
    }

    #[test]
    fn transcript_selection_does_not_infer_a_writer_from_a_task_name() {
        use crate::model::{Event, EventKind, MergerTarget, PlanningSummary};
        use serde_json::json;

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let write = |name: &str, text: &str| format!(
            "{}\n{}\n",
            json!({"type":"tool_execution_start","toolCallId":name,"toolName":"write",
                "args":{"path":name,"content":text}}),
            json!({"type":"tool_execution_end","toolCallId":name,"toolName":"write","isError":false})
        );
        let plan = root.join("planning").join("turn");
        fs::create_dir_all(&plan).unwrap();
        fs::write(plan.join("planner.jsonl"), format!("{}{}",
            write("shared.rs", "planned"), write("only.rs", "planner only"))).unwrap();
        let mut state = Snapshot {
            lifecycle: crate::model::RunState::fixture("running", true),
            ..Default::default()
        };
        state.events.push(Event {
            sequence: 1, timestamp: 1,
            kind: EventKind::PlannerWorkspaceSelected {
                planning: PlanningSummary { planning_id: "turn".into(), ..Default::default() },
            },
        });
        let mut context = build_diff_context(&state, root.into());
        let actors = [
            (Actor::Task("planner".into()), "literal task"),
            (Actor::Task("merger".into()), "other task"),
            (Actor::Merger(MergerTarget::Publication), "publication"),
            (Actor::Task("merge:build".into()), "third task"),
            (Actor::Merger(MergerTarget::Node("build".into())), "helper"),
        ];
        for (i, (owner, text)) in actors.iter().enumerate() {
            let output = write("shared.rs", text);
            context.executions.push(DiffExecution {
                id: i.to_string(), owner: owner.clone(), output_bytes: output.len(), output,
                worktree: root.into(), before: String::new(), after: None, status: "completed".into(),
                started_at: 2 + i as u64, retained_end: None,
            });
        }
        for (owner, text) in actors.into_iter().chain([(Actor::Planner, "planned")]) {
            let diff = resolve_transcript_diff(&context, None, &[owner], "shared.rs", None).unwrap();
            let lines: Vec<_> = diff.lines.iter().map(|line| line.text.as_str()).collect();
            assert_eq!(lines, ["@@ -0,0 +1,1 @@", text]);
            assert_eq!(diff.lines[1].kind, DiffLineKind::Added);
        }
        let planner = resolve_transcript_diff(&context, None, &[Actor::Planner], "only.rs", None).unwrap();
        assert_eq!(planner.lines[1].text, "planner only");
        let task = [Actor::Task("planner".into())];
        assert!(resolve_transcript_diff(&context, None, &task, "only.rs", None).is_none());
        assert!(resolve_transcript_diff(&context, Some(&["2".into()]), &task, "shared.rs", None).is_none());
    }

    #[test]
    fn resolve_file_diff_sorts_scoped_executions_by_started_at() {
        let dir = TempDir::new().unwrap();
        let repo = dir.path();
        let init = Command::new("git")
            .current_dir(repo)
            .args(["init"])
            .output()
            .unwrap();
        assert!(init.status.success(), "{:?}", init);

        let c0 = git_commit(repo, "app.txt", "line0\n", "c0");
        let c1 = git_commit(repo, "app.txt", "line0\nline1\n", "c1");
        let c2 = git_commit(repo, "app.txt", "line0\nline1\nline2\n", "c2");

        // Deliberately provide executions in reverse chronological order.
        let context = FileDiffContext {
            run_id: "run-1".into(),
            history: ChangeHistory::default(),
            repository: repo.to_path_buf(),
            base: c0.clone(),
            open_file: open_file_context(&Snapshot::default()),
            store_root: repo.to_path_buf(),
            executions: vec![
                DiffExecution {
                    id: "exec-2".into(),
                    owner: Actor::Task("n1".into()),
                    status: "completed".into(),
                    retained_end: None,
                    started_at: 200,
                    before: c1.clone(),
                    after: Some(c2.clone()),
                    worktree: repo.to_path_buf(),
                    output: String::new(),
                    output_bytes: 0,
                },
                DiffExecution {
                    id: "exec-1".into(),
                    owner: Actor::Task("n1".into()),
                    status: "completed".into(),
                    retained_end: None,
                    started_at: 100,
                    before: c0.clone(),
                    after: Some(c1.clone()),
                    worktree: repo.to_path_buf(),
                    output: String::new(),
                    output_bytes: 0,
                },
            ],
        };

        let scope = vec!["exec-2".to_string(), "exec-1".to_string()];
        let diff = resolve_file_diff(&context, Some(&scope), &[], "app.txt", None, None).unwrap();
        let added: Vec<&str> = diff
            .lines
            .iter()
            .filter(|line| line.kind == DiffLineKind::Added)
            .map(|line| line.text.as_str())
            .collect();
        assert_eq!(added, vec!["line1", "line2"]);
    }

    #[test]
    fn read_planner_transcript_rejects_oversized_and_non_regular_files() {
        let dir = TempDir::new().unwrap();
        let planning_dir = dir.path().join("planning").join("plan-1");
        fs::create_dir_all(&planning_dir).unwrap();
        let log = planning_dir.join("planner.jsonl");
        fs::write(&log, "{\"type\":\"message_end\"}\n").unwrap();

        let history = ChangeHistory::for_run(&Snapshot {
            events: vec![crate::model::Event {
                sequence: 1,
                timestamp: 1,
                kind: crate::model::EventKind::PlannerWorkspaceSelected {
                    planning: crate::model::PlanningSummary {
                        planning_id: "plan-1".into(),
                        ..Default::default()
                    },
                },
            }],
            ..Default::default()
        });
        let read = || history.planner[0].read(dir.path(), MAX_TRANSCRIPT_DIFF_LOG_BYTES);
        assert!(read().is_some());

        // Oversized file is rejected without allocating it into memory.
        let file = fs::File::create(&log).unwrap();
        file.set_len((MAX_TRANSCRIPT_DIFF_LOG_BYTES + 1) as u64)
            .unwrap();
        assert!(read().is_none());

        // Symlinked planner transcript is rejected.
        fs::remove_file(&log).unwrap();
        let outside = dir.path().join("outside.jsonl");
        fs::write(&outside, "{\"type\":\"message_end\"}\n").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, &log).unwrap();
            assert!(read().is_none());
        }
    }
}
