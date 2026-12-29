//! Live, read-only review of a workspace card. Unlike a Run review this must
//! never discover a parent repository, use a snapshot, or include ignored files.
use super::{
    file_diff::{self, validate_relative_diff_path, FileDiffResult, ParsedFileDiff},
    git_diff,
    projection::{document_priority, sort_review_files},
    stamp_working_tree_version, untracked_file_stats, FileChangeItem, FileChangeSummary,
    MAX_DISPLAYED_FILE_CHANGES,
};
use crate::workspace::{project_git, project_git_bytes, validate_binding};
use serde::Serialize;
use std::{
    collections::{BTreeMap, HashSet},
    io::Read,
    path::{Path, PathBuf},
};

const GIT: &[&str] = &[
    "--git-dir=.git",
    "--work-tree=.",
    "-c",
    "core.fsmonitor=false",
    "--literal-pathspecs",
];
const MAX_LOCAL_FILES: usize = 2_000;
const MAX_LOCAL_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
const CHANGED: &str = "文件状态已变化，请刷新本地变更。";

/// Interactive review reads must not queue behind a wedged repository: bound
/// them and terminate the tracked Git child on timeout.
const LOCAL_GIT_DEADLINE: std::time::Duration = std::time::Duration::from_secs(5);
fn bounded<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    match super::within_deadline(LOCAL_GIT_DEADLINE, work) {
        Some(result) => result,
        None => Err("Local Git review timed out".into()),
    }
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "LocalFileChanges")]
pub(crate) struct LocalChanges {
    repository: PathBuf,
    branch: Option<String>,
    total_files: usize,
    staged: FileChangeSummary,
    unstaged: FileChangeSummary,
}

fn branch_name(root: &Path) -> Option<String> {
    let repo = git2::Repository::open(root).ok()?;
    let head = repo.find_reference("HEAD").ok()?;
    match head.symbolic_target().ok()? {
        Some(name) => name.strip_prefix("refs/heads/").map(str::to_owned),
        None => Some(head.target()?.to_string()[..8].to_owned()),
    }
}

fn diff_args<'a>(staged: bool, format: &[&'a str], paths: &[&'a str]) -> Vec<&'a str> {
    let mut args = GIT.to_vec();
    args.extend([
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--find-renames",
        "--submodule=short",
    ]);
    if staged {
        // With no explicit revision Git uses the empty tree on an unborn
        // branch. An unmerged index entry isn't a staged version.
        args.extend(["--cached", "--diff-filter=u"]);
    }
    args.extend_from_slice(format);
    args.push("--");
    args.extend_from_slice(paths);
    args
}

fn reviewable(path: &str) -> bool {
    !path.ends_with('/') && validate_relative_diff_path(path).is_ok()
}

/// The workspace menu needs the whole checkout count, not the truncated
/// groups or their line statistics. The caller has validated the binding.
pub(crate) fn change_count(root: &Path) -> Result<Option<usize>, String> {
    let root = root.to_path_buf();
    bounded(move || change_count_inner(&root))
}

fn change_count_inner(root: &Path) -> Result<Option<usize>, String> {
    if !root.join(".git").try_exists().map_err(|e| e.to_string())? {
        return Ok(None);
    }
    let mut args = GIT.to_vec();
    args.extend([
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--renames",
        "--",
    ]);
    let status = project_git(root, &args)?;
    let mut records = status.split_terminator('\0');
    let mut paths = HashSet::new();
    while let Some(record) = records.next() {
        // Porcelain -z: XY <destination> NUL [<source> NUL]. A path may
        // occur twice, e.g. a staged deletion recreated as untracked.
        let path = record.get(3..).ok_or("Invalid Git status record")?;
        if record.as_bytes()[..2]
            .iter()
            .any(|c| matches!(c, b'R' | b'C'))
        {
            let old_path = records.next().ok_or("Missing Git rename source")?;
            if !reviewable(old_path) {
                continue;
            }
        }
        if reviewable(path) {
            paths.insert(path);
        }
    }
    Ok(Some(paths.len()))
}

fn tracked(
    root: &Path,
    staged: bool,
    paths: &[&str],
) -> Result<BTreeMap<String, FileChangeItem>, String> {
    let args = diff_args(staged, &["--raw", "--numstat", "--no-abbrev", "-z"], paths);
    let mut items =
        git_diff::parse(&project_git(root, &args)?, None, "").ok_or("Invalid local Git diff")?;
    // Only filter the list. A targeted request must reject any additional
    // matches, even ones that wouldn't normally be displayed.
    if paths.is_empty() {
        items.retain(|path, item| {
            reviewable(path) && item.old_path.as_deref().is_none_or(reviewable)
        });
    }
    Ok(items)
}

fn untracked(root: &Path, paths: &[&str]) -> Result<String, String> {
    let mut args = GIT.to_vec();
    args.extend(["ls-files", "--others", "--exclude-standard", "-z", "--"]);
    args.extend_from_slice(paths);
    project_git(root, &args)
}

fn untracked_item(path: &str) -> FileChangeItem {
    FileChangeItem {
        source: Some("untracked".into()),
        ..super::path_change_item(path.to_owned(), None, "added", None, "")
    }
}

fn is_untracked(item: &FileChangeItem) -> bool {
    item.source.as_deref() == Some("untracked")
}

pub(crate) fn changes(
    repository: PathBuf,
    limit: Option<usize>,
) -> Result<Option<LocalChanges>, String> {
    bounded(move || changes_inner(repository, limit))
}

fn changes_inner(
    repository: PathBuf,
    limit: Option<usize>,
) -> Result<Option<LocalChanges>, String> {
    validate_binding(&repository)?;
    if !repository
        .join(".git")
        .try_exists()
        .map_err(|e| e.to_string())?
    {
        return Ok(None);
    }
    let limit = limit
        .unwrap_or(MAX_DISPLAYED_FILE_CHANGES)
        .clamp(1, MAX_LOCAL_FILES);
    // Count the union before either group is capped. Reuse the tracked maps
    // rather than scanning status again or retaining all untracked names.
    let staged = tracked(&repository, true, &[])?;
    let mut worktree = tracked(&repository, false, &[])?;
    let mut total_files = staged.len() + worktree.keys().filter(|p| !staged.contains_key(*p)).count();

    // Git lists untracked names in path order, not review order. Keep just
    // one prefix per tier so late README files can still make the first page
    // without allocating a row or reading content for every untracked file.
    let other_paths = untracked(&repository, &[])?;
    let mut tiers = BTreeMap::<_, Vec<&str>>::new();
    let mut other_count = 0usize;
    for path in other_paths
        .split_terminator('\0')
        .filter(|path| reviewable(path))
    {
        // The index can change between diff and ls-files. Prefer the row
        // already read if the same path just became untracked.
        if worktree.contains_key(path) {
            continue;
        }
        total_files += usize::from(!staged.contains_key(path));
        other_count += 1;
        let tier = tiers.entry(document_priority(path)).or_default();
        if tier.len() < limit {
            tier.push(path);
        }
    }
    let mut staged = FileChangeSummary::from_files(staged.into_values().collect(), false, None);
    sort_review_files(&mut staged.files);
    staged.files.truncate(limit);
    for path in tiers.into_values().flatten().take(limit) {
        worktree.insert(path.to_owned(), untracked_item(path));
    }
    let omitted = other_count.saturating_sub(limit);
    let mut unstaged = FileChangeSummary::from_files(worktree.into_values().collect(), false, None);
    sort_review_files(&mut unstaged.files);
    unstaged.total_files += omitted;
    unstaged.added_count += omitted;
    unstaged.incomplete = omitted != 0 || unstaged.files.iter().skip(limit).any(is_untracked);
    unstaged.files.truncate(limit);
    for item in &mut unstaged.files {
        if is_untracked(item) {
            if let Some((lines, version)) = untracked_file_stats(&repository.join(&item.path)) {
                item.content_version = Some(version);
                item.additions = lines.unwrap_or_default();
                unstaged.total_additions += item.additions;
                unstaged.incomplete |= lines.is_none();
            } else {
                unstaged.incomplete = true;
            }
        } else {
            stamp_working_tree_version(&repository, item);
        }
    }
    Ok(Some(LocalChanges {
        branch: branch_name(&repository),
        repository,
        total_files,
        staged,
        unstaged,
    }))
}

pub(crate) struct LocalFile {
    root: PathBuf,
    item: FileChangeItem,
    staged: bool,
}

fn file_paths<'a>(path: &'a str, old_path: Option<&'a str>) -> Vec<&'a str> {
    old_path.into_iter().chain([path]).collect()
}

/// A literal pathspec can still match a whole directory. Require an exact
/// current entry before returning a patch, reading an addition or launching
/// the system opener. In particular, never treat an arbitrary path as new.
pub(crate) fn file(
    root: PathBuf,
    path: String,
    old_path: Option<String>,
    staged: bool,
) -> Result<LocalFile, String> {
    bounded(move || file_inner(root, path, old_path, staged))
}

fn file_inner(
    root: PathBuf,
    path: String,
    old_path: Option<String>,
    staged: bool,
) -> Result<LocalFile, String> {
    validate_binding(&root)?;
    let path = validate_relative_diff_path(&path)?;
    let old_path = old_path
        .as_deref()
        .map(validate_relative_diff_path)
        .transpose()?;
    let paths = file_paths(&path, old_path.as_deref());
    let mut entries = tracked(&root, staged, &paths)?;
    let item = match entries.len() {
        1 => entries
            .remove(&path)
            .filter(|item| item.old_path == old_path)
            .ok_or(CHANGED)?,
        0 if !staged
            && old_path.is_none()
            && untracked(&root, &paths)?
                .split_terminator('\0')
                .any(|entry| entry == path) =>
        {
            untracked_item(&path)
        }
        _ => return Err(CHANGED.into()),
    };
    Ok(LocalFile { root, item, staged })
}

impl LocalFile {
    pub(crate) fn open_target(&self) -> Result<PathBuf, String> {
        if self.item.status == "deleted" {
            return Err(CHANGED.into());
        }
        crate::path_safety::real_child_path(&self.root, &self.root.join(&self.item.path), true)?
            .ok_or_else(|| CHANGED.to_owned())
    }

    /// Preview bytes for an image in review. Staged rows read the index blob so
    /// a later worktree edit does not leak into the staged review; unstaged and
    /// untracked rows read the bounded worktree file.
    pub(crate) fn image_bytes(self) -> Result<(String, Vec<u8>), String> {
        bounded(move || self.image_bytes_inner())
    }

    fn image_bytes_inner(self) -> Result<(String, Vec<u8>), String> {
        if self.item.status == "deleted" {
            return Err(CHANGED.into());
        }
        let bytes = if self.staged {
            let repo = git2::Repository::open(&self.root).map_err(|e| e.to_string())?;
            let index = repo.index().map_err(|e| e.to_string())?;
            let entry = index
                .get_path(Path::new(&self.item.path), 0)
                .ok_or(CHANGED)?;
            if u64::from(entry.file_size) > MAX_LOCAL_IMAGE_BYTES {
                return Err("Image file exceeds 20 MiB".into());
            }
            let blob = repo.find_blob(entry.id).map_err(|e| e.to_string())?;
            if blob.size() as u64 > MAX_LOCAL_IMAGE_BYTES {
                return Err("Image file exceeds 20 MiB".into());
            }
            blob.content().to_vec()
        } else {
            let target =
                crate::path_safety::real_child_path(&self.root, &self.root.join(&self.item.path), true)?
                    .ok_or_else(|| CHANGED.to_owned())?;
            let file = std::fs::File::open(&target).map_err(|e| e.to_string())?;
            let metadata = file.metadata().map_err(|e| e.to_string())?;
            if !metadata.is_file() {
                return Err("Image path must be a regular file".into());
            }
            if metadata.len() > MAX_LOCAL_IMAGE_BYTES {
                return Err("Image file exceeds 20 MiB".into());
            }
            let mut bytes = Vec::new();
            file.take(MAX_LOCAL_IMAGE_BYTES + 1)
                .read_to_end(&mut bytes)
                .map_err(|e| e.to_string())?;
            if bytes.len() as u64 > MAX_LOCAL_IMAGE_BYTES {
                return Err("Image file exceeds 20 MiB".into());
            }
            bytes
        };
        Ok((self.item.path, bytes))
    }

    fn added_diff(&self) -> Result<ParsedFileDiff, String> {
        let path = self.root.join(&self.item.path);
        // For a new symlink Git records the link text, not the target file.
        if let Ok(link) = std::fs::read_link(&path) {
            return Ok(file_diff::operation_preview(&[], link.as_os_str().as_encoded_bytes()).1);
        }
        file_diff::read_added_file_diff(&self.root, &self.item.path)
            .ok_or_else(|| CHANGED.to_owned())
    }

    pub(crate) fn diff(self) -> Result<FileDiffResult, String> {
        bounded(move || self.diff_inner())
    }

    fn diff_inner(self) -> Result<FileDiffResult, String> {
        let parsed = if is_untracked(&self.item) {
            self.added_diff()?
        } else {
            let paths = file_paths(&self.item.path, self.item.old_path.as_deref());
            let args = diff_args(self.staged, &["--patch"], &paths);
            let patch = project_git_bytes(&self.root, &args, None)?;
            file_diff::parse_unified_diff(
                &String::from_utf8_lossy(&patch),
                file_diff::MAX_DIFF_LINES_PER_FILE,
            )
        };
        Ok(FileDiffResult {
            path: self.item.path,
            old_path: self.item.old_path,
            binary: parsed.binary,
            truncated: parsed.truncated,
            hidden_lines: parsed.hidden_lines,
            lines: parsed.lines,
            ..Default::default()
        })
    }
}
