//! Unified per-file diff extraction for the Changes panel.
//! Mirrors `pi-gpui`'s read-only diff model (`hunk`, `context`, `added`, `removed`,
//! binary detection, and bounded line rendering) while honoring Pi^n's shadow
//! repositories, isolated worktrees, and path-safety boundaries.

use super::{Coverage, Merge};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Component, Path},
};

/// Lines returned per file; the rest is summarized so huge generated files
/// stay responsive in the browser.
pub const MAX_DIFF_LINES_PER_FILE: usize = 1_500;
/// Untracked/newly added files larger than this are marked binary/unpreviewable
/// without reading megabytes into memory.
pub const MAX_UNTRACKED_DIFF_BYTES: u64 = 512 * 1024;
const NO_FINAL_NEWLINE: &str = "No newline at end of file";
const EMPTY_TREE_SHA1: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const EMPTY_TREE_SHA256: &str = "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321";

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "lowercase")]
pub enum DiffLineKind {
    Hunk,
    Context,
    Added,
    Removed,
    Note,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct FileDiffLine {
    pub kind: DiffLineKind,
    pub text: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct FileDiffResult {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<_>")]
    pub snapshot_unavailable: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<_>")]
    pub partial: bool,
    pub run_id: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub old_path: Option<String>,
    pub binary: bool,
    pub truncated: bool,
    pub hidden_lines: usize,
    pub lines: Vec<FileDiffLine>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ParsedFileDiff {
    pub snapshot_unavailable: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub partial: bool,
    pub old_path: Option<String>,
    pub binary: bool,
    pub truncated: bool,
    pub hidden_lines: usize,
    pub lines: Vec<FileDiffLine>,
}

impl ParsedFileDiff {
    pub(crate) fn unavailable() -> Self {
        Self {
            snapshot_unavailable: true,
            ..Default::default()
        }
    }
}

#[derive(Clone, Debug, Default)]
pub(crate) struct PreviewAccumulator {
    coverage: Option<Coverage>,
    preview: Option<ParsedFileDiff>,
    missing: bool,
}

impl PreviewAccumulator {
    /// A later raw document replaces saved or measured previews too. Keep
    /// the same precedence that supplies the additions/deletions in the list.
    pub(crate) fn push_transcript(&mut self, segment: TranscriptDiffAccumulator, max_lines: usize) {
        let coverage = segment.coverage();
        if let Some(diff) = segment.finish(max_lines) {
            self.push_covered(coverage, diff, max_lines);
        } else if coverage == Coverage::Rewrite {
            self.push_covered(coverage, ParsedFileDiff::default(), max_lines);
        }
    }

    pub(crate) fn push_snapshot(&mut self, patch: ParsedFileDiff, max_lines: usize) {
        self.push_covered(Coverage::Snapshot, patch, max_lines);
    }

    pub(crate) fn push(&mut self, patch: ParsedFileDiff, max_lines: usize) {
        self.push_covered(Coverage::Delta, patch, max_lines);
    }

    fn push_covered(&mut self, next: Coverage, patch: ParsedFileDiff, max_lines: usize) {
        if let Some(previous) = self.coverage {
            match previous.merge(next, false) {
                Merge::Keep => return,
                Merge::Replace => *self = Self::default(),
                Merge::Append => {}
            }
        }
        self.coverage = Some(next);
        self.missing |= patch.snapshot_unavailable || patch.partial;
        if patch.snapshot_unavailable {
            return;
        }
        let target = self.preview.get_or_insert_with(ParsedFileDiff::default);
        if patch.old_path.is_some() {
            target.old_path = patch.old_path;
        }
        target.binary |= patch.binary;
        target.truncated |= patch.truncated;
        target.hidden_lines += patch.hidden_lines;
        let keep = patch
            .lines
            .len()
            .min(max_lines.saturating_sub(target.lines.len()));
        let omitted = patch.lines.len() - keep;
        target.truncated |= omitted != 0;
        target.hidden_lines += omitted;
        target.lines.extend(patch.lines.into_iter().take(keep));
    }

    pub(crate) fn finish(self) -> Option<ParsedFileDiff> {
        match self.preview {
            Some(mut preview) => {
                preview.partial = self.missing;
                preview.binary &= preview.lines.is_empty();
                Some(preview)
            }
            None => self.missing.then(ParsedFileDiff::unavailable),
        }
    }
}

pub fn validate_relative_diff_path(path: &str) -> Result<String, String> {
    if path.is_empty() || path.contains('\0') {
        return Err("必须提供有效的文件路径。".into());
    }
    // The Changes panel passes literal Git or filesystem names, including whitespace.
    #[cfg(windows)]
    let normalized = path.replace('\\', "/");
    #[cfg(not(windows))]
    let normalized = path.to_owned();
    if normalized.starts_with('/') || normalized == ".git" || normalized.starts_with(".git/") {
        return Err("文件路径不合法。".into());
    }
    let rel = Path::new(&normalized);
    if rel.is_absolute() {
        return Err("文件路径不合法。".into());
    }
    for component in rel.components() {
        match component {
            Component::Normal(_) => {}
            Component::CurDir | Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("文件路径包含非法路径片段。".into());
            }
        }
    }
    if crate::path_identity::is_runtime_metadata_path(rel) {
        return Err("不允许读取内部元数据路径。".into());
    }
    Ok(normalized)
}

/// Parse `git diff --no-color --no-ext-diff` output for a single file.
pub fn parse_unified_diff(output: &str, max_lines: usize) -> ParsedFileDiff {
    let mut parsed = ParsedFileDiff::default();
    let mut in_hunk = false;
    let mut saw_header = false;
    let mut is_combined = false;
    let mut combined_cols: usize = 0;

    for line in output.lines() {
        if line.starts_with("diff --git ") {
            saw_header = true;
            in_hunk = false;
            is_combined = false;
            combined_cols = 0;
            continue;
        }
        if line.starts_with("diff --cc ") || line.starts_with("diff --combined ") {
            saw_header = true;
            in_hunk = false;
            is_combined = true;
            combined_cols = 2;
            continue;
        }
        if !saw_header {
            continue;
        }
        if line.starts_with("@@") {
            in_hunk = true;
            if is_combined {
                let at_count = line.bytes().take_while(|byte| *byte == b'@').count();
                combined_cols = at_count.saturating_sub(1).max(2);
            }
            push_bounded_line(&mut parsed, DiffLineKind::Hunk, line, max_lines);
            continue;
        }
        if !in_hunk {
            if let Some(from) = line.strip_prefix("rename from ") {
                parsed.old_path = Some(from.to_string());
            } else if line.starts_with("Binary files ") || line == "GIT binary patch" {
                parsed.binary = true;
            }
            continue;
        }
        if is_combined {
            if line.starts_with('\\') || line.len() < combined_cols {
                continue;
            }
            let prefix = &line.as_bytes()[..combined_cols];
            if !prefix
                .iter()
                .all(|byte| matches!(*byte, b'+' | b'-' | b' '))
            {
                continue;
            }
            let text = &line[combined_cols..];
            let kind = if prefix.iter().all(|byte| *byte == b' ') {
                DiffLineKind::Context
            } else if prefix.contains(&b'+') {
                DiffLineKind::Added
            } else {
                DiffLineKind::Removed
            };
            push_bounded_line(&mut parsed, kind, text, max_lines);
            continue;
        }
        let Some(first) = line.as_bytes().first().copied() else {
            continue;
        };
        let (kind, text) = match first {
            b'+' => (DiffLineKind::Added, &line[1..]),
            b'-' => (DiffLineKind::Removed, &line[1..]),
            b' ' => (DiffLineKind::Context, &line[1..]),
            b'\\' if line.strip_prefix("\\ ") == Some(NO_FINAL_NEWLINE) => {
                (DiffLineKind::Note, NO_FINAL_NEWLINE)
            }
            _ => continue,
        };
        push_bounded_line(&mut parsed, kind, text, max_lines);
    }

    parsed
}

fn push_bounded_line(
    parsed: &mut ParsedFileDiff,
    kind: DiffLineKind,
    text: &str,
    max_lines: usize,
) {
    if parsed.lines.len() < max_lines {
        parsed.lines.push(FileDiffLine {
            kind,
            text: text.to_string(),
        });
    } else {
        parsed.truncated = true;
        parsed.hidden_lines += 1;
    }
}

fn run_snapshot_git(repo_or_worktree: &Path, args: &[&str]) -> Result<String, String> {
    crate::workspace::repository_git(repo_or_worktree, args)
        .or_else(|_| crate::workspace::git(repo_or_worktree, args))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum WorkingTreeGit {
    Direct,
    Shadow,
    None,
}

// Both probes clear GIT_DIR and GIT_WORK_TREE. Without a .git directory,
// gitfile or bare repository marker anywhere above the physical cwd, Git
// cannot discover a checkout. Leave ambiguous paths and permissions to Git.
// Callers must check explicit private/shadow metadata separately.
pub(super) fn may_discover_git(canonical: &Path) -> bool {
    canonical.ancestors().any(|dir| {
        dir.join(".git").try_exists().unwrap_or(true)
            || dir.join("HEAD").try_exists().unwrap_or(true)
    })
}

fn detect_working_tree_git(path: &Path) -> WorkingTreeGit {
    if !path.exists() {
        return WorkingTreeGit::None;
    }
    if path.join(".git").exists() || crate::workspace::private_git_dir(path).is_some() {
        return WorkingTreeGit::Direct;
    }
    if crate::workspace::shadow_repo_if_exists(path)
        .ok()
        .flatten()
        .is_some()
    {
        return WorkingTreeGit::Shadow;
    }
    if path.canonicalize().is_ok_and(|root| !may_discover_git(&root)) {
        return WorkingTreeGit::None;
    }
    if crate::workspace::git(path, &["rev-parse", "--is-inside-work-tree"])
        .is_ok_and(|out| out.trim() == "true")
    {
        return WorkingTreeGit::Direct;
    }
    WorkingTreeGit::None
}

fn run_working_tree_git_mode(
    mode: WorkingTreeGit,
    repo_or_worktree: &Path,
    args: &[&str],
) -> Result<String, String> {
    match mode {
        WorkingTreeGit::Direct => crate::workspace::git(repo_or_worktree, args),
        WorkingTreeGit::Shadow => crate::workspace::repository_git(repo_or_worktree, args),
        WorkingTreeGit::None => Err("Not a Git workspace".into()),
    }
}

fn compute_git_file_diff_with(
    repo_or_worktree: &Path,
    before: &str,
    after: Option<&str>,
    path: &str,
    old_path: Option<&str>,
    keep_empty: bool,
    runner: impl FnOnce(&Path, &[&str]) -> Result<String, String>,
) -> Option<ParsedFileDiff> {
    if before.is_empty() || !repo_or_worktree.exists() {
        return None;
    }
    let after = after.filter(|sha| !sha.is_empty());
    if !keep_empty && after == Some(before) {
        return None;
    }

    let mut args = vec![
        "-c",
        "core.quotePath=false",
        "--literal-pathspecs",
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--find-renames",
        before,
    ];
    if let Some(after_sha) = after {
        args.push(after_sha);
    }
    args.push("--");
    if let Some(old) = old_path.filter(|old| !old.is_empty() && *old != path) {
        args.push(old);
    }
    args.push(path);

    let output = runner(repo_or_worktree, &args).ok()?;
    if output.trim().is_empty() {
        return keep_empty.then(ParsedFileDiff::default);
    }
    let parsed = parse_unified_diff(&output, MAX_DIFF_LINES_PER_FILE);
    if keep_empty || parsed.binary || !parsed.lines.is_empty() || output.contains("rename from ") {
        Some(parsed)
    } else {
        None
    }
}

/// Compute unified diff for `path` (and optional `old_path`) between `before`
/// and optional `after` (or live working tree when `after` is `None`).
pub fn compute_git_file_diff(
    repo_or_worktree: &Path,
    before: &str,
    after: Option<&str>,
    path: &str,
    old_path: Option<&str>,
) -> Option<ParsedFileDiff> {
    compute_git_file_diff_with(
        repo_or_worktree,
        before,
        after,
        path,
        old_path,
        false,
        run_snapshot_git,
    )
}

/// A successful empty comparison is still an authoritative historical answer.
pub(crate) fn commit_file_diff(
    repo: &Path,
    before: &str,
    after: &str,
    path: &str,
    old_path: Option<&str>,
) -> Option<ParsedFileDiff> {
    if after.is_empty() {
        return None;
    }
    compute_git_file_diff_with(repo, before, Some(after), path, old_path, true, run_snapshot_git)
}

/// Whether `repo_or_worktree` has a physical working-tree Git repository
/// (standard `.git`, subdirectory of a Git worktree, private slot Git dir, or
/// existing shadow repository).
pub fn has_working_tree_git(repo_or_worktree: &Path) -> bool {
    detect_working_tree_git(repo_or_worktree) != WorkingTreeGit::None
}

/// Whether `path` exists in the physical working tree's `HEAD` (never an
/// external shadow snapshot on a standard Git repository).
pub fn path_exists_in_working_tree_head(repo_or_worktree: &Path, path: &str) -> bool {
    let mode = detect_working_tree_git(repo_or_worktree);
    if mode == WorkingTreeGit::None {
        return false;
    }
    // `HEAD:./<path>` resolves relative to `repo_or_worktree` even when it is
    // a subdirectory of a Git repository.
    let spec = format!("HEAD:./{path}");
    run_working_tree_git_mode(mode, repo_or_worktree, &["cat-file", "-e", &spec]).is_ok()
}

/// The current commit OID, or the empty tree on an unborn repository.
fn head_base(mode: WorkingTreeGit, repo_or_worktree: &Path) -> Option<String> {
    match run_working_tree_git_mode(
        mode,
        repo_or_worktree,
        &["rev-parse", "--verify", "--quiet", "HEAD"],
    ) {
        Ok(oid) => Some(oid.trim().to_owned()),
        Err(_) => {
            run_working_tree_git_mode(mode, repo_or_worktree, &["rev-parse", "--git-dir"]).ok()?;
            let format = run_working_tree_git_mode(
                mode,
                repo_or_worktree,
                &["rev-parse", "--show-object-format=storage"],
            )
            .unwrap_or_default();
            Some(if format.trim() == "sha256" {
                EMPTY_TREE_SHA256.to_string()
            } else {
                EMPTY_TREE_SHA1.to_string()
            })
        }
    }
}

// One process for the normal checkout case. Porcelain v1 uses checkout-relative
// paths, so split at the last newline and keep literal whitespace in the prefix.
fn checkout_head_and_prefix(root: &Path) -> Option<(String, String)> {
    let bytes = crate::workspace::git_bytes(
        root,
        &["rev-parse", "--show-prefix", "--verify", "--quiet", "HEAD"],
        None,
        None,
    )
    .ok()?;
    let (prefix, head) = std::str::from_utf8(&bytes)
        .ok()?
        .strip_suffix('\n')?
        .rsplit_once('\n')?;
    if !matches!(head.len(), 40 | 64) || !head.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some((head.to_owned(), prefix.to_owned()))
}

pub(super) fn working_tree_baseline(root: &Path) -> Option<super::DirectBaseline> {
    let mode = detect_working_tree_git(root);
    let (head, prefix) = match mode {
        WorkingTreeGit::Direct => match checkout_head_and_prefix(root) {
            Some((head, prefix)) => (head, Some(prefix)),
            None => {
                // Unborn HEAD still has an empty-tree baseline. A failed prefix
                // probe must never make dirty paths appear clean.
                let head = head_base(mode, root)?;
                let prefix = crate::workspace::git_bytes(root, &["rev-parse", "--show-prefix"], None, None)
                    .ok()
                    .and_then(|bytes| String::from_utf8(bytes.strip_suffix(b"\n")?.to_vec()).ok());
                (head, prefix)
            }
        },
        _ => (head_base(mode, root)?, Some(String::new())),
    };
    let fold = crate::path_identity::case_insensitive_volume(root);
    let dirty = (|| {
        let prefix = prefix?;
        let status = run_working_tree_git_mode(
            mode,
            root,
            &[
                "--no-optional-locks",
                "-c",
                "core.fsmonitor=false",
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=all",
                "--no-renames",
                "--",
                ".",
            ],
        ).ok()?;
        let mut dirty = HashSet::new();
        for record in status.split_terminator('\0') {
            let Some(path) = record.get(3..)?.strip_prefix(&prefix) else {
                continue;
            };
            dirty.insert(crate::path_identity::fold_relative_path(path, fold));
            if dirty.len() > 20_000 {
                return None;
            }
        }
        Some(dirty)
    })();
    Some(super::DirectBaseline { head, fold, dirty })
}

pub(super) fn direct_tree_diff(
    root: &Path,
    before: &str,
    path: &str,
    old_path: Option<&str>,
) -> Option<ParsedFileDiff> {
    let mode = detect_working_tree_git(root);
    compute_git_file_diff_with(root, before, None, path, old_path, false, |dir, args| {
        run_working_tree_git_mode(mode, dir, args)
    })
}

/// What Git says about a bounded set of paths relative to a baseline.
#[derive(Clone, Debug)]
pub(super) struct PathBaseline {
    /// Tracked differences keyed by path (no rename detection).
    pub changes: std::collections::BTreeMap<String, super::FileChangeItem>,
    /// Untracked, non-ignored files below the requested paths (live tree only).
    pub untracked: Vec<String>,
}

/// Why a baseline may be missing matters: a workspace without Git will never
/// have one, while a failed Git call is transient and must not be frozen into
/// a durable result.
#[derive(Clone, Debug)]
pub(super) enum BaselineOutcome {
    NoGit,
    Failed,
    Ready(PathBaseline),
}

const BASELINE_PATH_CHUNK: usize = 200;
const BASELINE_UNTRACKED_LIMIT: usize = 2_000;

/// Compare `paths` with the baseline: the execution's `before` snapshot when it
/// has one (to `after`, or the live tree), otherwise the captured Direct
/// baseline. Ignored paths never appear. `None` means no usable Git baseline,
/// which callers must treat as unknown rather than as "unchanged".
pub(super) fn path_baseline(
    root: &Path,
    before: &str,
    after: Option<&str>,
    paths: &[String],
    working_tree_base: Option<&str>,
) -> BaselineOutcome {
    match path_baseline_inner(root, before, after, paths, working_tree_base) {
        Ok(Some(baseline)) => BaselineOutcome::Ready(baseline),
        Ok(None) => BaselineOutcome::NoGit,
        Err(()) => BaselineOutcome::Failed,
    }
}

fn path_baseline_inner(
    root: &Path,
    before: &str,
    after: Option<&str>,
    paths: &[String],
    working_tree_base: Option<&str>,
) -> Result<Option<PathBaseline>, ()> {
    if paths.is_empty() || !root.exists() {
        return Ok(None);
    }
    let after = after.filter(|sha| !sha.is_empty());
    let explicit = !before.is_empty();
    let mode = if explicit {
        None
    } else {
        match detect_working_tree_git(root) {
            WorkingTreeGit::None => return Ok(None),
            mode => Some(mode),
        }
    };
    let run = |args: &[&str]| match mode {
        Some(mode) => run_working_tree_git_mode(mode, root, args),
        None => run_snapshot_git(root, args),
    };
    let base = match (mode, working_tree_base) {
        (Some(_), Some(oid)) => oid.to_owned(),
        // The checkout may have changed after execution. Its current HEAD
        // is not evidence of the original baseline.
        (Some(_), None) => return Ok(None),
        (None, _) => before.to_string(),
    };
    if after == Some(base.as_str()) {
        return Ok(Some(PathBaseline {
            changes: Default::default(),
            untracked: Vec::new(),
        }));
    }
    let mut changes = std::collections::BTreeMap::new();
    let mut untracked = Vec::new();
    // A bash lead may spell a path with different case than Git's index. On a
    // case-insensitive volume the OS aliases them to one file, so the pathspec
    // must match case-insensitively (`core.ignorecase` only governs worktree
    // stat, not pathspecs). `--literal-pathspecs` disables `:(icase)` magic, so
    // the two are mutually exclusive.
    let icase = crate::path_identity::case_insensitive_volume(root);
    let mut specs: Vec<String> = Vec::with_capacity(paths.len());
    for path in paths {
        // macOS volumes also equate Unicode normalization forms. Git pathspecs
        // match bytes, so probe the other spelling when the model used one.
        #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
        let mut variants = vec![path.clone()];
        #[cfg(target_os = "macos")]
        if !path.is_ascii() {
            for variant in [
                crate::path_identity::macos_nfc(path),
                crate::path_identity::macos_nfd(path),
            ] {
                if !variants.contains(&variant) {
                    variants.push(variant);
                }
            }
        }
        for variant in variants {
            specs.push(if icase {
                format!(":(literal,icase){variant}")
            } else {
                variant
            });
        }
    }
    for chunk in specs.chunks(BASELINE_PATH_CHUNK) {
        let mut args = vec![
            "-c",
            "core.quotePath=false",
            // A read-only probe must not start a user's fsmonitor daemon.
            "-c",
            "core.fsmonitor=false",
        ];
        if !icase {
            args.push("--literal-pathspecs");
        }
        args.extend([
            "diff",
            "--raw",
            "--no-abbrev",
            "--numstat",
            "-z",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            "--relative",
            base.as_str(),
        ]);
        if let Some(after) = after {
            args.push(after);
        }
        args.push("--");
        args.extend(chunk.iter().map(String::as_str));
        let output = run(&args).map_err(|_| ())?;
        let mut parsed = super::git_diff::parse(&output, None, "").ok_or(())?;
        if after.is_none() {
            super::stamp_working_tree_versions(root, &mut parsed);
        }
        changes.extend(parsed);
        if after.is_none() {
            let mut args = vec!["-c", "core.quotePath=false", "-c", "core.fsmonitor=false"];
            if !icase {
                args.push("--literal-pathspecs");
            }
            args.extend(["ls-files", "--others", "--exclude-standard", "-z", "--"]);
            args.extend(chunk.iter().map(String::as_str));
            let output = run(&args).map_err(|_| ())?;
            let remaining = BASELINE_UNTRACKED_LIMIT.saturating_sub(untracked.len());
            let mut found: Vec<String> = output
                .split('\0')
                .filter(|path| !path.is_empty())
                .map(str::to_string)
                .collect();
            // Unicode spelling variants can make Git list one name twice.
            found.sort_unstable();
            found.dedup();
            untracked.extend(found.into_iter().take(remaining));
        }
    }
    Ok(Some(PathBaseline { changes, untracked }))
}

/// Compute working-tree diff against `HEAD` (or the empty tree on an unborn
/// repo). Standard Git repositories and their subdirectories compare against
/// the user's real `HEAD` instead of Pi^n's shadow snapshot `HEAD`.
pub fn compute_head_file_diff(
    repo_or_worktree: &Path,
    path: &str,
    old_path: Option<&str>,
) -> Option<ParsedFileDiff> {
    let mode = detect_working_tree_git(repo_or_worktree);
    if mode == WorkingTreeGit::None {
        return None;
    }
    let base = head_base(mode, repo_or_worktree)?;
    compute_git_file_diff_with(repo_or_worktree, &base, None, path, old_path, false, |dir, args| {
        run_working_tree_git_mode(mode, dir, args)
    })
}

#[derive(Clone, Debug)]
enum TranscriptOp {
    Write(String),
    Edit(Vec<(String, String)>),
    Measured(PreviewAccumulator),
}

fn split_text_lines(text: &str) -> Vec<&str> {
    if text.is_empty() {
        Vec::new()
    } else {
        text.lines().collect()
    }
}

fn append_text_diff_hunks(
    parsed: &mut ParsedFileDiff,
    old_text: &str,
    new_text: &str,
    max_lines: usize,
) {
    let normalize = |text: &str| {
        let mut bytes = text.as_bytes().to_vec();
        if !bytes.is_empty() && !bytes.ends_with(b"\n") {
            bytes.push(b'\n');
        }
        bytes
    };
    let old = normalize(old_text);
    let new = normalize(new_text);
    compare_buffers(&old, &new, Some(parsed), max_lines, false);
}

fn append_added_content(parsed: &mut ParsedFileDiff, content: &str, max_lines: usize) {
    if content.as_bytes().iter().take(8_000).any(|byte| *byte == 0) {
        parsed.binary = true;
        return;
    }
    let lines = split_text_lines(content);
    if lines.is_empty() {
        return;
    }
    let header = format!("@@ -0,0 +1,{} @@", lines.len());
    push_bounded_line(parsed, DiffLineKind::Hunk, &header, max_lines);
    for line in lines {
        push_bounded_line(parsed, DiffLineKind::Added, line, max_lines);
    }
}

pub(super) fn operation_preview(before: &[u8], after: &[u8]) -> ((usize, usize), ParsedFileDiff) {
    let mut parsed = ParsedFileDiff::default();
    let counts = operation_diff(before, after, Some(&mut parsed));
    (counts, parsed)
}

pub(super) fn operation_diff(
    before: &[u8],
    after: &[u8],
    preview: Option<&mut ParsedFileDiff>,
) -> (usize, usize) {
    compare_buffers(before, after, preview, MAX_DIFF_LINES_PER_FILE, true)
}

fn compare_buffers(
    before: &[u8],
    after: &[u8],
    preview: Option<&mut ParsedFileDiff>,
    max_lines: usize,
    show_endings: bool,
) -> (usize, usize) {
    if before.iter().take(8000).chain(after.iter().take(8000)).any(|byte| *byte == 0) {
        if let Some(preview) = preview {
            preview.binary = true;
        }
        return (0, 0);
    }
    // libgit2's in-memory xdiff uses the same hunk boundaries for the totals
    // and the preview, including sparse edits far apart in the file.
    let mut opts = git2::DiffOptions::new();
    opts.force_text(true);
    let patch = git2::Patch::from_buffers(before, None, after, None, Some(&mut opts));
    let Ok(patch) = patch else {
        if let Some(preview) = preview {
            *preview = ParsedFileDiff::unavailable();
        }
        return (0, 0);
    };
    let (_, added, removed) = patch.line_stats().unwrap_or_default();
    if let Some(preview) = preview {
        for h in 0..patch.num_hunks() {
            let Ok((header, count)) = patch.hunk(h) else {
                continue;
            };
            let header = String::from_utf8_lossy(header.header());
            push_bounded_line(
                preview,
                DiffLineKind::Hunk,
                header.trim_end(),
                max_lines,
            );
            for i in 0..count {
                let Ok(line) = patch.line_in_hunk(h, i) else {
                    continue;
                };
                let kind = match line.origin() {
                    '+' => DiffLineKind::Added,
                    '-' => DiffLineKind::Removed,
                    ' ' => DiffLineKind::Context,
                    _ => continue, // libgit2 also emits EOF markers. Use the original bytes below.
                };
                let bytes = line.content();
                let (body, note) = if let Some(body) = bytes.strip_suffix(b"\r\n") {
                    (body, None)
                } else if let Some(body) = bytes.strip_suffix(b"\n") {
                    (body, None)
                } else {
                    (bytes, Some(NO_FINAL_NEWLINE))
                };
                push_bounded_line(
                    preview,
                    kind,
                    &String::from_utf8_lossy(body),
                    max_lines,
                );
                if let Some(note) = note.filter(|_| show_endings && kind != DiffLineKind::Context) {
                    push_bounded_line(preview, DiffLineKind::Note, note, max_lines);
                }
            }
        }
    }
    (added, removed)
}

fn extract_tool_op(
    tool_name: &str,
    args: &serde_json::Value,
    target_path: &str,
    worktree: &str,
    repository: &str,
) -> Option<TranscriptOp> {
    match tool_name {
        "write" => {
            let raw_path = args["path"].as_str().unwrap_or_default();
            let norm = crate::file_changes::normalize_workspace_path(raw_path, worktree, repository)?;
            if norm != target_path {
                return None;
            }
            let content = args["content"].as_str()?.to_string();
            Some(TranscriptOp::Write(content))
        }
        "edit" => {
            let raw_path = args["path"].as_str().unwrap_or_default();
            let norm = crate::file_changes::normalize_workspace_path(raw_path, worktree, repository)?;
            if norm != target_path {
                return None;
            }
            let mut edits = Vec::new();
            if let Some(items) = args["edits"].as_array() {
                for item in items {
                    let old_t = item["oldText"]
                        .as_str()
                        .or_else(|| item["old_text"].as_str())
                        .unwrap_or_default();
                    let new_t = item["newText"]
                        .as_str()
                        .or_else(|| item["new_text"].as_str())
                        .unwrap_or_default();
                    if old_t != new_t {
                        edits.push((old_t.to_string(), new_t.to_string()));
                    }
                }
            } else {
                let old_t = args["oldText"]
                    .as_str()
                    .or_else(|| args["old_text"].as_str());
                let new_t = args["newText"]
                    .as_str()
                    .or_else(|| args["new_text"].as_str());
                if let (Some(old_t), Some(new_t)) = (old_t, new_t) {
                    if old_t != new_t {
                        edits.push((old_t.to_string(), new_t.to_string()));
                    }
                }
            }
            (!edits.is_empty()).then_some(TranscriptOp::Edit(edits))
        }
        _ => None,
    }
}

/// Reconstructs per-file unified diffs from execution / planning JSONL
/// transcripts when Git snapshots are unavailable (serial runs, source-direct
/// graph nodes, already-committed changes, plain folders, or reclaimed slots).
pub struct TranscriptDiffAccumulator {
    boundary: crate::transcript::RecordBoundary,
    target_path: String,
    committed: Vec<TranscriptOp>,
    has_measured_observation: bool,
    measured_from: Option<(String, usize)>,
    running_bash: Option<RunningBashCoverage>,
}

#[derive(Default)]
struct RunningBashCoverage {
    pending: HashSet<String>,
    missing: bool,
}

impl TranscriptDiffAccumulator {
    pub fn new(target_path: impl Into<String>) -> Self {
        Self {
            target_path: target_path.into(),
            boundary: Default::default(),
            committed: Vec::new(),
            has_measured_observation: false,
            measured_from: None,
            running_bash: None,
        }
    }

    pub(crate) fn new_running_direct(target_path: &str) -> Self {
        Self {
            running_bash: Some(RunningBashCoverage::default()),
            ..Self::new(target_path)
        }
    }

    fn track_bash_coverage(&mut self, event: &serde_json::Value, worktree: &str, repository: &str) {
        let Some(coverage) = self.running_bash.as_mut().filter(|coverage| !coverage.missing)
        else {
            return;
        };
        let id = event["toolCallId"].as_str().unwrap_or_default();
        let names_target = || {
            event["toolName"] == "bash"
                && event["args"]["command"].as_str().is_some_and(|command| {
                    super::parse_bash_command_changes(command, worktree, repository, None, "")
                        .items
                        .iter()
                        .flat_map(|item| {
                            std::iter::once(item.path.as_str()).chain(item.old_path.as_deref())
                        })
                        .any(|path| {
                            self.target_path == path
                                || self.target_path.strip_prefix(path)
                                    .is_some_and(|rest| rest.starts_with('/'))
                        })
                })
        };
        match event["type"].as_str() {
            Some("tool_execution_start" | "tool_execution_update") => {
                if !id.is_empty() && !coverage.pending.contains(id) && names_target() {
                    coverage.pending.insert(id.to_owned());
                }
            }
            Some("tool_execution_end") => {
                let named_in_start = coverage.pending.remove(id);
                let measured = event.get(super::operations::FIELD)
                    .and_then(|paths| paths.get(&self.target_path))
                    .is_some();
                coverage.missing = !measured && (named_in_start || names_target());
            }
            Some("pi_n_process_exited") => coverage.pending.clear(),
            _ => {}
        }
    }

    pub fn feed_jsonl(
        &mut self,
        jsonl: &str,
        worktree: &str,
        repository: &str,
        is_running: bool,
    ) {
        // Each feed is a separate execution or planner transcript.
        self.boundary = Default::default();
        self.measured_from = None;
        let mut settled_ids = HashSet::<String>::new();
        let mut pending_ops = HashMap::<String, TranscriptOp>::new();
        let mut pending_order = Vec::<String>::new();
        let mut process_alive = is_running;

        let record_pending = |id: String,
                              op: TranscriptOp,
                              pending_ops: &mut HashMap<String, TranscriptOp>,
                              pending_order: &mut Vec<String>| {
            if !pending_ops.contains_key(&id) {
                pending_order.push(id.clone());
            }
            pending_ops.insert(id, op);
        };

        for raw_line in jsonl.lines() {
            if !self.boundary.accepts(raw_line) { break; }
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
            if super::operations::is_background_receipt(&event) {
                continue;
            }
            self.track_bash_coverage(&event, worktree, repository);

            match event_type {
                "tool_execution_start" | "tool_execution_update" => {
                    let id = event["toolCallId"].as_str().unwrap_or_default().to_string();
                    if id.is_empty() || settled_ids.contains(&id) {
                        continue;
                    }
                    let tool_name = event["toolName"].as_str().unwrap_or_default();
                    let args = &event["args"];
                    if let Some(op) = extract_tool_op(
                        tool_name,
                        args,
                        &self.target_path,
                        worktree,
                        repository,
                    ) {
                        record_pending(id, op, &mut pending_ops, &mut pending_order);
                    }
                }
                "tool_execution_end" => {
                    let id = event["toolCallId"].as_str().unwrap_or_default();
                    if !id.is_empty() && !settled_ids.insert(id.to_string()) {
                        continue;
                    }
                    if let Some(measured) = super::operations::read_path(&event, &self.target_path) {
                        pending_ops.remove(id);
                        self.push_measured(id, measured);
                        continue;
                    }
                    let is_error = super::operations::operation_failed(&event);
                    if let Some(op) = pending_ops.remove(id) {
                        if !is_error {
                            self.committed.push(op);
                        }
                    } else if !is_error {
                        let tool_name = event["toolName"].as_str().unwrap_or_default();
                        if let Some(op) = extract_tool_op(
                            tool_name,
                            &event["args"],
                            &self.target_path,
                            worktree,
                            repository,
                        ) {
                            self.committed.push(op);
                        }
                    }
                }
                // Match the summary: only finalized declarations and actual
                // execution events can contribute pending operations.
                "message" | "message_end" => {
                    let msg = &event["message"];
                    if msg["role"] == "assistant" {
                        if let Some(parts) = msg["content"].as_array() {
                            for part in parts {
                                if part["type"] == "toolCall" {
                                    let id = part["id"].as_str().unwrap_or_default().to_string();
                                    if !id.is_empty() && settled_ids.contains(&id) {
                                        continue;
                                    }
                                    let tool_name = part["name"].as_str().unwrap_or_default();
                                    let args = &part["arguments"];
                                    if !id.is_empty() {
                                        if let Some(op) = extract_tool_op(
                                            tool_name,
                                            args,
                                            &self.target_path,
                                            worktree,
                                            repository,
                                        ) {
                                            record_pending(
                                                id,
                                                op,
                                                &mut pending_ops,
                                                &mut pending_order,
                                            );
                                        }
                                    }
                                }
                            }
                        }
                    } else if msg["role"] == "toolResult" {
                        let id = msg["toolCallId"].as_str().unwrap_or_default();
                        if !id.is_empty() {
                            settled_ids.insert(id.to_string());
                        }
                        let is_error = msg["isError"] == true;
                        if let Some(op) = pending_ops.remove(id) {
                            if !is_error {
                                self.committed.push(op);
                            }
                        }
                    }
                }
                "pi_n_process_exited" => {
                    process_alive = false;
                    pending_ops.clear();
                    pending_order.clear();
                }
                "pi_n_process_started" | "pi_n_session_resumed" => {
                    process_alive = is_running;
                }
                _ => {}
            }
        }

        if process_alive {
            for id in pending_order {
                if let Some(op) = pending_ops.remove(&id) {
                    self.committed.push(op);
                }
            }
        }
    }

    fn push_measured(&mut self, id: &str, change: Option<super::operations::Change>) {
        self.has_measured_observation = true;
        let Some(change) = change else { return };
        // A partial sample proves the file changed but supplies no patch.
        // In a live Direct preview let Git fill that gap, or mark earlier
        // measured lines as partial. Settled history must stay immutable.
        if let Some(coverage) = self.running_bash.as_mut() {
            if super::operations::is_partial(&change.item) {
                coverage.missing = true;
                self.measured_from = None;
                return;
            }
        }
        let index = self.committed.len();
        let continuing = self
            .measured_from
            .as_ref()
            .is_some_and(|(_, at)| at + 1 == index);
        if !continuing {
            self.measured_from = Some((id.to_owned(), index));
            self.committed
                .push(TranscriptOp::Measured(PreviewAccumulator::default()));
        }
        let Some(TranscriptOp::Measured(history)) = self.committed.last_mut() else {
            unreachable!()
        };
        if let Some(net) = change.net.filter(|net| {
            self.measured_from
                .as_ref()
                .is_some_and(|(id, _)| id == &net.first)
        }) {
            if net.item.is_none() || net.patch.is_some() {
                *history = PreviewAccumulator::default();
                if let Some(patch) = net.patch {
                    history.push(patch, MAX_DIFF_LINES_PER_FILE);
                }
                return;
            }
            history.missing = true;
        }
        history.push(
            change.patch.unwrap_or_else(ParsedFileDiff::unavailable),
            MAX_DIFF_LINES_PER_FILE,
        );
    }

    /// Tail records can supersede a net patch from the initial transcript page.
    pub(crate) fn feed_measured_line(&mut self, line: &str, worktree: &str, repository: &str) {
        if !self.boundary.accepts(line) { return; }
        let has_measurement = line.contains(super::operations::FIELD);
        let track_coverage = self.running_bash.as_ref().is_some_and(|coverage| !coverage.missing);
        let coverage_event = track_coverage
            && (line.contains("\"tool_execution_") || line.contains("\"pi_n_process_exited\""));
        if !has_measurement && !coverage_event {
            return;
        }
        let Ok(event) = serde_json::from_str::<serde_json::Value>(line) else {
            return;
        };
        if super::operations::is_background_receipt(&event) {
            return;
        }
        self.track_bash_coverage(&event, worktree, repository);
        if event["type"] != "tool_execution_end" {
            return;
        }
        if let Some(change) = super::operations::read_path(&event, &self.target_path) {
            self.push_measured(event["toolCallId"].as_str().unwrap_or_default(), change);
        }
    }

    pub(crate) fn finish_measured(self, max_lines: usize) -> Option<ParsedFileDiff> {
        if !self.has_measured_observation {
            return None;
        }
        // An observed no-op or revert can suppress the live diff only when
        // settled Bash calls that name this path also have observations.
        let missing = self.running_bash.as_ref().is_some_and(|coverage| coverage.missing);
        self.finish(max_lines)
            .map(|mut patch| {
                // Keep measured lines, but do not present them as the full
                // change when a later command went unmeasured.
                patch.partial |= missing && !patch.snapshot_unavailable;
                patch
            })
            .or_else(|| (!missing).then(ParsedFileDiff::default))
    }

    /// Only a complete rewrite can replace the entire preceding snapshot.
    fn coverage(&self) -> Coverage {
        if self.committed.iter().any(|op| matches!(op, TranscriptOp::Write(_))) {
            Coverage::Rewrite
        } else {
            Coverage::Delta
        }
    }

    pub(crate) fn replace_snapshot(self, max_lines: usize) -> Option<ParsedFileDiff> {
        (Coverage::Snapshot.merge(self.coverage(), false) == Merge::Replace)
            .then(|| self.finish(max_lines).unwrap_or_default())
    }

    pub fn finish(self, max_lines: usize) -> Option<ParsedFileDiff> {
        if self.committed.is_empty() {
            return None;
        }
        let mut previews = PreviewAccumulator::default();
        let mut parsed = ParsedFileDiff::default();
        let mut written_doc: Option<String> = None;
        let flush = |previews: &mut PreviewAccumulator, parsed: &mut ParsedFileDiff| {
            if parsed.binary || !parsed.lines.is_empty() || parsed.truncated {
                previews.push(std::mem::take(parsed), max_lines);
            }
        };

        for op in self.committed {
            match op {
                TranscriptOp::Write(content) => {
                    // A full write supersedes any earlier partial edits to this
                    // path, including already flushed measured tool patches.
                    previews = PreviewAccumulator::default();
                    parsed = ParsedFileDiff::default();
                    written_doc = Some(content);
                }
                TranscriptOp::Measured(history) => {
                    if let Some(doc) = written_doc.take() {
                        append_added_content(&mut parsed, &doc, max_lines);
                    }
                    flush(&mut previews, &mut parsed);
                    if let Some(patch) = history.finish() {
                        previews.push(patch, max_lines);
                    }
                }
                TranscriptOp::Edit(edits) => {
                    if let Some(mut doc) = written_doc.take() {
                        let mut unmatched = Vec::new();
                        for (old_text, new_text) in edits {
                            if !old_text.is_empty() && doc.contains(&old_text) {
                                doc = doc.replacen(&old_text, &new_text, 1);
                            } else {
                                unmatched.push((old_text, new_text));
                            }
                        }
                        if unmatched.is_empty() {
                            written_doc = Some(doc);
                        } else {
                            append_added_content(&mut parsed, &doc, max_lines);
                            for (old_text, new_text) in unmatched {
                                append_text_diff_hunks(&mut parsed, &old_text, &new_text, max_lines);
                            }
                        }
                    } else {
                        for (old_text, new_text) in edits {
                            append_text_diff_hunks(&mut parsed, &old_text, &new_text, max_lines);
                        }
                    }
                }
            }
        }

        if let Some(doc) = written_doc {
            append_added_content(&mut parsed, &doc, max_lines);
            // A complete write to an empty file is still a known result.
            return Some(parsed);
        }

        flush(&mut previews, &mut parsed);
        previews.finish()
    }
}

pub fn compute_transcript_file_diff(
    jsonl: &str,
    target_path: &str,
    worktree: &str,
    repository: &str,
    is_running: bool,
    max_lines: usize,
) -> Option<ParsedFileDiff> {
    let mut acc = TranscriptDiffAccumulator::new(target_path);
    acc.feed_jsonl(jsonl, worktree, repository, is_running);
    acc.finish(max_lines)
}

/// Read an untracked or newly added file safely within `root` and format
/// its lines as additions (or mark it binary when NUL bytes / >512 KiB).
pub fn read_added_file_diff(root: &Path, path: &str) -> Option<ParsedFileDiff> {
    read_added_preview(root, path, || ParsedFileDiff {
        binary: true,
        ..Default::default()
    })
}

pub(super) fn direct_added_preview(root: &Path, path: &str) -> Option<ParsedFileDiff> {
    read_added_preview(root, path, ParsedFileDiff::unavailable)
}

fn read_added_preview(
    root: &Path,
    path: &str,
    oversized: impl FnOnce() -> ParsedFileDiff,
) -> Option<ParsedFileDiff> {
    use std::io::Read;
    let target = crate::path_safety::real_child_path(root, &root.join(path), true).ok()??;
    let file = fs::File::open(&target).ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() {
        return None;
    }
    if metadata.len() > MAX_UNTRACKED_DIFF_BYTES {
        return Some(oversized());
    }
    // Bound reads even if the file grows concurrently after `metadata()`.
    let mut bytes = Vec::new();
    file.take(MAX_UNTRACKED_DIFF_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_UNTRACKED_DIFF_BYTES {
        return Some(oversized());
    }
    if bytes.iter().take(8_000).any(|byte| *byte == 0) {
        return Some(ParsedFileDiff {
            binary: true,
            ..Default::default()
        });
    }
    let text = String::from_utf8_lossy(&bytes);
    let mut parsed = ParsedFileDiff::default();
    for line in text.lines() {
        push_bounded_line(&mut parsed, DiffLineKind::Added, line, MAX_DIFF_LINES_PER_FILE);
    }
    Some(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_hunks_additions_removals_and_truncation() {
        let raw = "\
diff --git a/src/ledger.rs b/src/ledger.rs
index 1111111..2222222 100644
--- a/src/ledger.rs
+++ b/src/ledger.rs
@@ -1,3 +1,4 @@ fn apply() {
 keep
-old
+new1
+new2
\\ No newline at end of file
";
        let full = parse_unified_diff(raw, 100);
        assert!(!full.binary);
        assert!(!full.truncated);
        assert_eq!(full.hidden_lines, 0);
        assert_eq!(full.lines.len(), 6);
        assert_eq!(full.lines[0].kind, DiffLineKind::Hunk);
        assert_eq!(full.lines[1], FileDiffLine { kind: DiffLineKind::Context, text: "keep".into() });
        assert_eq!(full.lines[2], FileDiffLine { kind: DiffLineKind::Removed, text: "old".into() });
        assert_eq!(full.lines[3], FileDiffLine { kind: DiffLineKind::Added, text: "new1".into() });
        assert_eq!(full.lines[4], FileDiffLine { kind: DiffLineKind::Added, text: "new2".into() });
        assert_eq!(
            full.lines[5],
            FileDiffLine {
                kind: DiffLineKind::Note,
                text: NO_FINAL_NEWLINE.into()
            }
        );

        let capped = parse_unified_diff(raw, 3);
        assert!(capped.truncated);
        assert_eq!(capped.hidden_lines, 3);
        assert_eq!(capped.lines.len(), 3);
    }

    #[test]
    fn detects_binary_and_rename_headers() {
        let bin = "\
diff --git a/logo.png b/logo.png
index 1111111..2222222 100644
Binary files a/logo.png and b/logo.png differ
";
        let parsed = parse_unified_diff(bin, 100);
        assert!(parsed.binary);
        assert!(parsed.lines.is_empty());

        let ren = "\
diff --git a/old.txt b/new.txt
similarity index 100%
rename from old.txt
rename to new.txt
";
        let renamed = parse_unified_diff(ren, 100);
        assert!(!renamed.binary);
        assert_eq!(renamed.old_path.as_deref(), Some("old.txt"));
        assert!(renamed.lines.is_empty());
    }

    #[test]
    fn rejects_invalid_and_traversal_paths() {
        assert!(validate_relative_diff_path("").is_err());
        assert!(validate_relative_diff_path("../secret.txt").is_err());
        assert!(validate_relative_diff_path("a/../b.txt").is_err());
        assert!(validate_relative_diff_path("/etc/passwd").is_err());
        assert!(validate_relative_diff_path(".git/config").is_err());
        assert!(validate_relative_diff_path(".pi-n/state.json").is_err());
        assert_eq!(validate_relative_diff_path("src/ledger.rs").unwrap(), "src/ledger.rs");
    }

    #[test]
    fn computes_transcript_diff_for_edits_writes_and_errors() {
        let jsonl = [
            r#"{"type":"tool_execution_start","toolCallId":"t1","toolName":"edit","args":{"path":"src/app.ts","edits":[{"oldText":"const a = 1;\nconst b = 2;\n","newText":"const a = 1;\nconst b = 3;\nconst c = 4;\n"}]}}"#,
            r#"{"type":"tool_execution_end","toolCallId":"t1","toolName":"edit","isError":false}"#,
            r#"{"type":"tool_execution_start","toolCallId":"t2","toolName":"edit","args":{"path":"src/app.ts","edits":[{"oldText":"bad","newText":"ignored"}]}}"#,
            r#"{"type":"tool_execution_end","toolCallId":"t2","toolName":"edit","isError":true}"#,
            r#"{"type":"tool_execution_start","toolCallId":"t3","toolName":"write","args":{"path":"src/new.ts","content":"line1\nline2\n"}}"#,
            r#"{"type":"tool_execution_end","toolCallId":"t3","toolName":"write","isError":false}"#,
            r#"{"type":"tool_execution_start","toolCallId":"t4","toolName":"edit","args":{"path":"src/new.ts","oldText":"line2","newText":"line2-edited"}}"#,
            r#"{"type":"tool_execution_end","toolCallId":"t4","toolName":"edit","isError":false}"#,
        ]
        .join("\n");

        let edited = compute_transcript_file_diff(&jsonl, "src/app.ts", "/repo", "/repo", false, 100)
            .expect("edit diff should be reconstructed");
        assert!(!edited.binary);
        assert!(edited.lines.iter().any(|l| l.kind == DiffLineKind::Hunk));
        assert!(edited
            .lines
            .iter()
            .any(|l| l.kind == DiffLineKind::Context && l.text == "const a = 1;"));
        assert!(edited
            .lines
            .iter()
            .any(|l| l.kind == DiffLineKind::Removed && l.text == "const b = 2;"));
        assert!(edited
            .lines
            .iter()
            .any(|l| l.kind == DiffLineKind::Added && l.text == "const b = 3;"));
        assert!(edited
            .lines
            .iter()
            .any(|l| l.kind == DiffLineKind::Added && l.text == "const c = 4;"));
        assert!(!edited.lines.iter().any(|l| l.text == "ignored"));

        let written =
            compute_transcript_file_diff(&jsonl, "src/new.ts", "/repo", "/repo", false, 100)
                .expect("write+edit diff should be reconstructed");
        assert!(written
            .lines
            .iter()
            .any(|l| l.kind == DiffLineKind::Added && l.text == "line2-edited"));
    }

    #[test]
    fn head_diff_uses_project_git_head_even_when_shadow_head_matches_worktree() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("repo");
        fs::create_dir(&repo).unwrap();
        crate::workspace::git(&repo, &["init", "-q"]).unwrap();
        crate::workspace::git(&repo, &["config", "user.email", "test@example.com"]).unwrap();
        crate::workspace::git(&repo, &["config", "user.name", "Tester"]).unwrap();
        fs::write(repo.join("file.txt"), "before\n").unwrap();
        crate::workspace::git(&repo, &["add", "."]).unwrap();
        crate::workspace::git(&repo, &["commit", "-qm", "base"]).unwrap();

        // Modify working tree and take a Pi^n shadow snapshot so the shadow
        // repository's HEAD now matches the modified file while .git HEAD does not.
        fs::write(repo.join("file.txt"), "after\n").unwrap();
        let _snapshot = crate::workspace::snapshot_repository(&repo).unwrap();

        let diff = compute_head_file_diff(&repo, "file.txt", None)
            .expect("must diff against real .git HEAD, not shadow HEAD");
        assert!(diff
            .lines
            .iter()
            .any(|l| l.kind == DiffLineKind::Removed && l.text == "before"));
        assert!(diff
            .lines
            .iter()
            .any(|l| l.kind == DiffLineKind::Added && l.text == "after"));
    }

    #[test]
    fn direct_baseline_keeps_dirty_paths_relative_to_the_selected_folder() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path();
        let sub = repo.join(" app folder");
        fs::create_dir(&sub).unwrap();
        let physical = sub.canonicalize().unwrap();
        // A CI runner may keep its temporary directory inside a checkout.
        if !may_discover_git(physical.parent().unwrap()) {
            assert!(!may_discover_git(&physical));
            assert!(working_tree_baseline(&sub).is_none());
        }
        crate::workspace::git(repo, &["init", "-q"]).unwrap();
        assert!(may_discover_git(&physical));
        fs::write(sub.join("new.txt"), "before").unwrap();
        let unborn = working_tree_baseline(&sub).unwrap();
        assert!(matches!(unborn.head.as_str(), EMPTY_TREE_SHA1 | EMPTY_TREE_SHA256));
        assert!(!unborn.can_verify("new.txt"));
        crate::workspace::git(repo, &["add", "."]).unwrap();
        crate::workspace::git(repo, &["commit", "-qm", "base"]).unwrap();
        let head = crate::workspace::git(repo, &["rev-parse", "HEAD"]).unwrap();
        assert_eq!(checkout_head_and_prefix(repo), Some((head.clone(), String::new())));
        assert_eq!(checkout_head_and_prefix(&sub), Some((head.clone(), " app folder/".into())));
        fs::write(sub.join("new.txt"), "after").unwrap();
        let baseline = working_tree_baseline(&sub).unwrap();
        assert_eq!(baseline.head, head);
        assert!(!baseline.can_verify("new.txt"));
        assert!(baseline.can_verify("clean.txt"));
    }

    #[test]
    fn head_diff_works_inside_a_git_subdirectory() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("monorepo");
        let sub = repo.join("packages/web");
        fs::create_dir_all(&sub).unwrap();
        crate::workspace::git(&repo, &["init", "-q"]).unwrap();
        crate::workspace::git(&repo, &["config", "user.email", "test@example.com"]).unwrap();
        crate::workspace::git(&repo, &["config", "user.name", "Tester"]).unwrap();
        fs::write(sub.join("app.ts"), "export const v = 1;\n").unwrap();
        crate::workspace::git(&repo, &["add", "."]).unwrap();
        crate::workspace::git(&repo, &["commit", "-qm", "base"]).unwrap();

        fs::write(sub.join("app.ts"), "export const v = 2;\n").unwrap();

        assert!(has_working_tree_git(&sub));
        assert!(path_exists_in_working_tree_head(&sub, "app.ts"));
        let diff = compute_head_file_diff(&sub, "app.ts", None)
            .expect("subdirectory workspace should diff against parent repo HEAD");
        assert!(diff
            .lines
            .iter()
            .any(|l| l.kind == DiffLineKind::Removed && l.text == "export const v = 1;"));
        assert!(diff
            .lines
            .iter()
            .any(|l| l.kind == DiffLineKind::Added && l.text == "export const v = 2;"));
    }

    #[test]
    fn parses_combined_conflict_diffs_without_leaking_prefix_columns() {
        let raw = "\
diff --cc conflict.txt
index 1111111,2222222..0000000
--- a/conflict.txt
+++ b/conflict.txt
@@@ -1,2 -1,2 +1,4 @@@
  keep
- ours
++merged
\\ No newline at end of file
";
        let parsed = parse_unified_diff(raw, 100);
        assert_eq!(parsed.lines.len(), 4);
        assert_eq!(parsed.lines[0].kind, DiffLineKind::Hunk);
        assert_eq!(
            parsed.lines[1],
            FileDiffLine {
                kind: DiffLineKind::Context,
                text: "keep".into()
            }
        );
        assert_eq!(
            parsed.lines[2],
            FileDiffLine {
                kind: DiffLineKind::Removed,
                text: "ours".into()
            }
        );
        assert_eq!(
            parsed.lines[3],
            FileDiffLine {
                kind: DiffLineKind::Added,
                text: "merged".into()
            }
        );
    }

    #[test]
    fn transcript_write_supersedes_prior_edits_without_duplicating_hunks() {
        let jsonl = [
            r#"{"type":"tool_execution_start","toolCallId":"t1","toolName":"edit","args":{"path":"src/a.ts","edits":[{"oldText":"old","newText":"mid"}]}}"#,
            r#"{"type":"tool_execution_end","toolCallId":"t1","toolName":"edit","isError":false}"#,
            r#"{"type":"tool_execution_start","toolCallId":"t2","toolName":"write","args":{"path":"src/a.ts","content":"final line\n"}}"#,
            r#"{"type":"tool_execution_end","toolCallId":"t2","toolName":"write","isError":false}"#,
        ]
        .join("\n");
        let parsed =
            compute_transcript_file_diff(&jsonl, "src/a.ts", "/repo", "/repo", false, 100)
                .expect("write should produce diff");
        assert!(!parsed.lines.iter().any(|l| l.text == "old" || l.text == "mid"));
        assert!(parsed
            .lines
            .iter()
            .any(|l| l.kind == DiffLineKind::Added && l.text == "final line"));
        let cleared = jsonl.replace("final line\\n", "");
        let empty = compute_transcript_file_diff(&cleared, "src/a.ts", "/repo", "/repo", false, 100);
        assert_eq!(empty, Some(ParsedFileDiff::default()));
    }

    #[test]
    fn direct_preview_keeps_end_of_line_changes_in_shared_counts_and_patch() {
        for (before, expected_note) in [
            (&b"same"[..], Some(NO_FINAL_NEWLINE)),
            (&b"same\r\n"[..], None),
        ] {
            let (counts, patch) = operation_preview(before, b"same\n");
            assert_eq!(counts, (1, 1));
            assert_eq!(operation_diff(before, b"same\n", None), counts);
            let notes: Vec<_> = patch.lines.iter()
                .filter(|line| line.kind == DiffLineKind::Note)
                .map(|line| line.text.as_str())
                .collect();
            assert_eq!(notes, expected_note.as_slice());
        }
    }

    #[test]
    fn read_added_file_diff_bounds_size_and_rejects_symlinks() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("repo");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("ok.txt"), "hello\nworld\n").unwrap();
        let ok = read_added_file_diff(&root, "ok.txt").unwrap();
        assert!(!ok.binary);
        assert_eq!(ok.lines.len(), 2);

        fs::write(
            root.join("large.txt"),
            vec![b'a'; (MAX_UNTRACKED_DIFF_BYTES + 1) as usize],
        )
        .unwrap();
        let large = read_added_file_diff(&root, "large.txt").unwrap();
        assert!(large.binary);
        assert!(large.lines.is_empty());

        #[cfg(unix)]
        {
            let outside = temp.path().join("secret.txt");
            fs::write(&outside, "secret\n").unwrap();
            std::os::unix::fs::symlink(&outside, root.join("link.txt")).unwrap();
            assert!(read_added_file_diff(&root, "link.txt").is_none());
        }
    }
}
