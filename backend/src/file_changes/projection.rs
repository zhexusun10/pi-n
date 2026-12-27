//! Read-side file review: filter, rank, page and fingerprint display rows.
//! None of these transforms change the collected or persisted evidence.

use super::{
    combine_content_versions, direct_snapshot, file_content_fingerprint, operations, FileChangeItem,
    FileChangeSummary,
};
use crate::model::Snapshot;
use std::{
    collections::HashMap,
    hash::{DefaultHasher, Hash, Hasher},
    path::{Component, Path},
};

/// The first page keeps full totals even when a Run has thousands of paths.
pub const MAX_DISPLAYED_FILE_CHANGES: usize = 60;

/// Hide untracked ignored/generated artifacts, never tracked project files.
pub fn filter_display_ignored(summary: FileChangeSummary, state: &Snapshot) -> FileChangeSummary {
    let mut summary = filter_checkout_rows(summary, state);
    for row in &mut summary.files {
        if operations::is_linked(row) {
            row.source = Some(operations::SOURCE.into());
        }
    }
    summary
}

fn filter_checkout_rows(summary: FileChangeSummary, state: &Snapshot) -> FileChangeSummary {
    if summary.files.is_empty() {
        return summary;
    }
    let Some(repo_str) = state
        .config
        .as_ref()
        .map(|config| config.repository.as_str())
        .filter(|p| !p.is_empty())
    else {
        return summary;
    };
    let repo = Path::new(repo_str);
    // Snapshots and measured linked-worktree rows were filtered at capture.
    let captured = |item: &FileChangeItem| {
        item.source.as_deref() == Some(direct_snapshot::SOURCE) || operations::is_linked(item)
    };
    let paths: Vec<&str> = summary
        .files
        .iter()
        .filter(|item| !captured(item))
        .map(|item| item.path.as_str())
        .collect();
    if paths.is_empty() {
        return summary;
    }
    let raw_ignored = crate::workspace::project_ignored_paths_raw(repo, &paths);
    let has_generated = paths
        .iter()
        .any(|path| crate::workspace::is_generated_artifact(Path::new(path)));
    if raw_ignored.is_empty() && !has_generated {
        return summary;
    }
    let tracked = crate::workspace::project_tracked_paths(repo);
    let tracked_index = crate::workspace::TrackedPathIndex::new(repo, &tracked);
    let files = summary
        .files
        .into_iter()
        .filter(|item| {
            let path = &item.path;
            captured(item)
                || (!raw_ignored.contains(path) && !crate::workspace::is_generated_artifact(Path::new(path)))
                || tracked_index.matches(path)
                // Pending tools and transcript-only edits have no captured ownership.
                || (item.source.as_deref() != Some("git") && operations::linked_file(repo, path))
        })
        .collect::<Vec<_>>();
    let active = summary.active_file_path.filter(|path| files.iter().any(|row| row.path == *path));
    FileChangeSummary::from_files(files, summary.is_running, active)
        .with_incomplete(summary.incomplete)
}

/// Match the sidebar before paging: pin the main README and CHANGELOG,
/// then their nested or localized versions, then other Markdown files.
pub(super) fn document_priority(path: &str) -> u8 {
    // Dotfiles and dot-directories such as .gitignore or .github rank ahead
    // of CHANGELOG.md because they usually configure the checkout itself.
    if path
        .split('/')
        .any(|part| part.len() > 1 && part.starts_with('.'))
    {
        return 1;
    }
    let name = path.rsplit('/').next().unwrap_or(path);
    let (stem, ext) = name.rsplit_once('.').unwrap_or((name, ""));
    if stem != name
        && !["md", "markdown", "mdx"]
            .iter()
            .any(|e| ext.eq_ignore_ascii_case(e))
    {
        return 6;
    }
    let base = stem.split('.').next().unwrap_or(stem);
    let variant = path != name || base != stem;
    if base.eq_ignore_ascii_case("readme") {
        if variant { 3 } else { 0 }
    } else if base.eq_ignore_ascii_case("changelog") {
        if variant { 4 } else { 2 }
    } else if stem != name {
        5
    } else {
        6
    }
}

/// Local Git groups and Run pages share the same order. A status or line
/// count update must not move a path across the page boundary.
pub(super) fn sort_review_files(files: &mut [FileChangeItem]) {
    files.sort_unstable_by(|a, b| a.path.cmp(&b.path));
    files.sort_by_cached_key(|item| document_priority(&item.path));
}

/// Independent reads with different order versions cannot be joined by offset.
pub(crate) fn rank_summary_files(files: &mut [FileChangeItem]) -> String {
    sort_review_files(files);
    let mut order = DefaultHasher::new();
    for item in files {
        item.path.hash(&mut order);
    }
    format!("{:016x}", order.finish())
}

pub fn cap_summary_files(mut summary: FileChangeSummary, limit: usize) -> FileChangeSummary {
    sort_review_files(&mut summary.files);
    summary.files.truncate(limit);
    summary
}

fn is_safe_relative_path(path: &str) -> bool {
    let p = Path::new(path);
    !path.is_empty()
        && !p.is_absolute()
        && p.components()
            .all(|component| matches!(component, Component::Normal(_)))
}

/// Live rows prefer the newest owning execution's worktree over the repository
/// root. Settled snapshots and frozen commit rows retain their original version.
pub fn refresh_live_content_versions(summary: &mut FileChangeSummary, state: &Snapshot) {
    let repo = state
        .config
        .as_ref()
        .map(|config| Path::new(&config.repository))
        .filter(|path| !path.as_os_str().is_empty() && path.exists());
    let executions: HashMap<_, _> = state
        .executions
        .iter()
        .chain(state.mergers.iter())
        .map(|exec| (exec.id.as_str(), exec))
        .collect();
    let all_settled_with_commits = state.publication.is_some()
        || (!state.executions.is_empty()
            && state
                .executions
                .iter()
                .chain(state.mergers.iter())
                .filter(|exec| !state.superseded_execution_ids.contains(&exec.id))
                .all(|exec| {
                    exec.status != "running"
                        && exec.after.as_deref().is_some_and(|sha| !sha.is_empty())
                }));
    for item in &mut summary.files {
        if !item.is_running && item.source.as_deref() == Some(direct_snapshot::SOURCE) {
            continue;
        }
        let frozen_commit = all_settled_with_commits
            && item
                .content_version
                .as_deref()
                .is_some_and(|version| version.starts_with("git:"));
        let owners = || {
            item.execution_ids
                .iter()
                .filter_map(|id| executions.get(id.as_str()).copied())
        };
        // A retired workspace can still contain writes after its branch cut.
        // Only current owners may contribute a live fingerprint.
        let current = || owners().filter(|exec| !state.superseded_execution_ids.contains(&exec.id));
        let only_retired = owners().next().is_some() && current().next().is_none();
        let settled_direct = current().any(|exec| exec.before.is_empty())
            && current().all(|exec| exec.status != "running");
        if frozen_commit
            || only_retired
            || settled_direct
            || item.status == "deleted"
            || !is_safe_relative_path(&item.path)
        {
            continue;
        }
        let item_root = current()
            .filter(|exec| !exec.worktree.is_empty() && Path::new(&exec.worktree).exists())
            .max_by_key(|exec| exec.started_at)
            .map(|exec| Path::new(&exec.worktree))
            .or(repo);
        let Some(root) = item_root else {
            continue;
        };
        if let Some(fp) = file_content_fingerprint(&root.join(&item.path)) {
            item.content_version = combine_content_versions(
                item.content_version.as_deref(),
                Some(&format!("live:{fp}")),
            );
        }
    }
}

#[test]
fn run_reviews_prioritize_documents_before_the_page_cutoff() {
    let mut files = [
        "z.rs",
        "a.rs",
        "docs/guide.mdx",
        "z.markdown",
        "README.MD",
        ".gitignore",
        "CHANGELOG.md",
    ]
    .map(|path| super::path_change_item(path.into(), None, "modified", "", ""));
    files[0].status = "added".into();
    files[0].additions = 100;
    rank_summary_files(&mut files);
    assert_eq!(
        files.map(|item| item.path),
        [
            "README.MD",
            ".gitignore",
            "CHANGELOG.md",
            "docs/guide.mdx",
            "z.markdown",
            "a.rs",
            "z.rs"
        ]
    );
}
