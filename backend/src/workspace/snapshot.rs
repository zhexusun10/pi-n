//! Capture source and private-slot snapshots and pin their immutable evidence.

use super::{
    bridge_plain_snapshot, canonical_workspace_path, ensure_graph_metadata, ensure_shadow_metadata,
    git, git_file_url, host_index_lock, host_ref_lock, independent_heads, is_standard_git,
    private_git_dir, private_slot_layout, repository_git, rollback_shadow_head, scope_contains,
    shadow_repo_dir, shadow_repo_if_exists, shadow_use_lock, stage_scoped_local, SlotGitGuard,
};
use crate::{source_capture, source_error::SourceError};
use std::path::Path;

pub(crate) struct RunSource {
    pub head: String,
    pub branch: Option<String>,
}

/// A Run carries either an explicit checkout or the original view that
/// proves it. Reading an archived view must happen outside the Run lock.
#[derive(PartialEq, Eq)]
pub(crate) enum SourceBinding {
    Branch(String),
    Legacy(String),
}

impl SourceBinding {
    pub(crate) fn resolve(&self, repository: &Path) -> Result<Option<String>, String> {
        match self {
            Self::Branch(branch) => Ok(Some(branch.clone())),
            Self::Legacy(snapshot) => super::legacy_source_branch(repository, snapshot),
        }
    }
}

fn checkout(repository: &Path) -> Result<Option<String>, String> {
    if !is_standard_git(repository) {
        return Ok(None);
    }
    let branch = super::source_branch(repository)?;
    if branch == "HEAD" {
        return git(repository, &["rev-parse", "--verify", "HEAD"]).map(Some);
    }
    Ok(Some(branch))
}

/// Capture the checkout identity under the same source lock as the tree.
/// A different branch can have the very same commit and working files.
pub(crate) fn collect_run_source(
    repository: &Path,
    exclusions: &[String],
    fresh: bool,
    binding: Option<&SourceBinding>,
) -> Result<RunSource, SourceError> {
    if !fresh {
        let shadow = shadow_repo_if_exists(repository)?
            .ok_or_else(|| "临时 Git 快照不存在或已回收；请重新派发节点或开启新对话。".to_string())?;
        let git_dir = shadow.to_str().ok_or("Invalid shadow path")?;
        let head = git(repository, &["--git-dir", git_dir, "rev-parse", "HEAD"])?;
        return Ok(RunSource { head, branch: None });
    }
    let branch = match binding {
        Some(binding) => binding.resolve(repository)?,
        None => checkout(repository)?,
    };
    let mut wait_budget = source_capture::INITIAL_SOURCE_WRITE_WAIT;
    let head = source_capture::capture(repository, &mut wait_budget, || {
        // Check after waiting for writers, on every retry. Capturing first
        // would already advance shadow HEAD and alter later merge ancestry.
        if checkout(repository)? != branch {
            return Err(match &branch {
                Some(expected) => format!("Source branch changed; restore {expected} before continuing"),
                None => "Source checkout type changed; restore the original project before continuing".into(),
            }.into());
        }
        let head = if branch.is_some() {
            snapshot_repository_scoped(repository, exclusions)?
        } else {
            super::capture_shadow_repo(repository, exclusions)?
        };
        if checkout(repository)? != branch {
            return Err(SourceError::Changed("Source branch changed while capturing the workspace".into()));
        }
        Ok(head)
    })?;
    Ok(RunSource { head, branch })
}

pub(crate) fn collect_source_snapshot(
    repository: &Path,
    exclusions: &[String],
    fresh: bool,
) -> Result<String, SourceError> {
    collect_run_source(repository, exclusions, fresh, None).map(|source| source.head)
}

/// Internal snapshot label. All Graph commits stay private; delivery never
/// creates a commit in the user's repository.
pub(crate) const SNAPSHOT_COMMIT_MESSAGE: &str = "snapshot";

/// Capture the sealed commit's subject once, while the worker still owns its slot.
/// Older executions can display their recorded SHA without reopening a worktree.
pub(crate) fn commit_summary_record(path: &Path, before: &str, head: &str) -> Option<String> {
    if head.is_empty() || head == before {
        return None;
    }
    let subject = git(path, &["log", "-1", "--format=%s", head, "--"]).ok()?;
    let record = serde_json::json!({
        "type": "pi_n_git_commit",
        "head": head,
        "subject": subject.chars().take(160).collect::<String>(),
    });
    Some(format!("{record}\n"))
}

/// Recover only the gate of a verified, idle host snapshot. Keep the slot
/// leased through inspection, evidence publication and the local gate update.
pub(crate) fn recover_snapshot_readiness(
    path: &Path,
    repository: &Path,
    expected: &str,
    exclusions: &[String],
) -> Result<(), String> {
    let _lease = SlotGitGuard::acquire(path)?;
    crate::workspace_view::recover_snapshot_readiness(path, repository, expected, exclusions)
}

/// Snapshot an isolated node and import its commit into the host repository.
/// Repository identity stays in the host Runtime rather than the agent checkout.
pub fn snapshot_node(path: &Path, repository: &Path, node_name: &str) -> Result<String, String> {
    let run = path
        .parent()
        .and_then(Path::file_name)
        .and_then(|name| name.to_str())
        .ok_or("Node snapshots require a Run identity")?;
    snapshot_node_for_run(path, repository, node_name, Some(run))
}

pub fn snapshot_node_for_run(
    path: &Path,
    repository: &Path,
    node_name: &str,
    run_id: Option<&str>,
) -> Result<String, String> {
    snapshot_node_scoped(path, repository, node_name, run_id, &[])
}

pub(crate) fn snapshot_node_scoped(
    path: &Path,
    repository: &Path,
    node_name: &str,
    run_id: Option<&str>,
    exclusions: &[String],
) -> Result<String, String> {
    let node_id = crate::compiler::node_id(node_name);
    let target_ref = if let Some(id) = run_id {
        uuid::Uuid::parse_str(id).map_err(|_| "Invalid Run ID for node snapshot")?;
        format!("refs/pi-n/runs/{id}/nodes/{node_id}")
    } else {
        return Err("Node snapshots require a Run identity".into());
    };
    snapshot_slot_to_ref_scoped(path, repository, &target_ref, exclusions)
}

/// Merger helpers are executions, not graph nodes. Pin their output without
/// overwriting a literal task such as `merge:join` or `merger`.
pub(crate) fn snapshot_merger_scoped(
    path: &Path, repository: &Path, run_id: Option<&str>, execution_id: &str, exclusions: &[String],
) -> Result<String, String> {
    let run = uuid::Uuid::parse_str(run_id.ok_or("Merger snapshots require a Run identity")?)
        .map_err(|_| "Invalid Run ID for Merger snapshot")?;
    if execution_id.trim().is_empty() {
        return Err("Invalid Merger execution ID".into());
    }
    let execution = uuid::Uuid::parse_str(execution_id)
        .map(|id| id.to_string())
        .unwrap_or_else(|_| crate::compiler::node_id(execution_id));
    snapshot_slot_to_ref_scoped(path, repository, &format!("refs/pi-n/runs/{run}/mergers/{execution}"), exclusions)
}

/// Retain Planner writes from a superseded execution without advancing the
/// active node's ref. The run-owned ref is removed by ordinary Run cleanup.
pub(crate) fn snapshot_detached_planner_scoped(
    path: &Path,
    repository: &Path,
    run_id: &str,
    execution_id: &str,
    exclusions: &[String],
) -> Result<String, String> {
    uuid::Uuid::parse_str(run_id).map_err(|_| "Invalid Run ID for Planner snapshot")?;
    uuid::Uuid::parse_str(execution_id).map_err(|_| "Invalid execution ID for Planner snapshot")?;
    let target_ref = format!("refs/pi-n/runs/{run_id}/planner-detached/{execution_id}");
    snapshot_slot_to_ref_scoped(path, repository, &target_ref, exclusions)
}

fn snapshot_slot_to_ref_scoped(
    path: &Path,
    repository: &Path,
    target_ref: &str,
    exclusions: &[String],
) -> Result<String, String> {
    let canonical_repo = repository
        .canonicalize()
        .map_err(|error| error.to_string())?;
    let canonical_path = path.canonicalize().map_err(|error| error.to_string())?;
    if scope_contains(&canonical_path, &canonical_repo)
        || scope_contains(&canonical_repo, &canonical_path)
    {
        return Err("Node snapshot requires a non-overlapping isolated workspace".into());
    }
    // Scanning/staging/committing only changes this private slot. Do not hold
    // the repository's ref lock while doing that work (or waiting for this
    // slot): independent nodes must be able to finish their own snapshots.
    // Keep the slot lease through import and view capture so its local ref,
    // bytes and metadata cannot be rebound halfway through the handoff.
    // Lock order is node slot -> host refs; host-ref owners must not enter a
    // node slot. Preparation releases the host lock before acquiring its slot.
    let _lease = SlotGitGuard::acquire(&canonical_path)?;
    if !git(&canonical_path, &["diff", "--name-only", "--diff-filter=U"])?.is_empty() {
        return Err("Unresolved merge conflicts remain".into());
    }
    let staged = crate::workspace_view::stage_node_snapshot_with_record(
        &canonical_path,
        &canonical_repo,
        exclusions,
    )?;
    let current = git(&canonical_path, &["rev-parse", "HEAD"])?;
    let changed_view = !staged.record_matches(&canonical_repo, &current)?;
    let view_identity = staged.identity;
    let staged_reuse = staged.reuse;
    // A head that already exists without a view record (an explicit human or
    // agent commit) is captured below instead of being given a redundant
    // snapshot commit. This keeps `runtime.resolved` importing the user's
    // commit as the node result. Only a head whose recorded view disagrees
    // needs a new binding commit.
    let rebind_view = changed_view && crate::workspace_view::has_record(&canonical_repo, &current);
    if rebind_view || !git(&canonical_path, &["diff", "--cached", "--name-only"])?.is_empty() {
        let message = view_identity
            .as_ref()
            .map(|id| format!("snapshot\n\nworkspace-view:{id}"))
            .unwrap_or_else(|| SNAPSHOT_COMMIT_MESSAGE.into());
        git(
            &canonical_path,
            &["commit", "--allow-empty", "-m", &message],
        )?;
    }
    let head = git(&canonical_path, &["rev-parse", "HEAD"])?;
    git(
        &canonical_path,
        &["update-ref", "refs/heads/pi-n-node", &head],
    )?;

    let path_url = git_file_url(
        private_git_dir(&canonical_path)
            .as_deref()
            .unwrap_or(&canonical_path),
    )?;
    let head_ref = format!("refs/pi-n/heads/{head}");
    let head_refspec = format!("+refs/heads/pi-n-node:{head_ref}");
    let node_refspec = format!("+refs/heads/pi-n-node:{target_ref}");
    // Only host-object/ref writes need to serialize with other imports and GC.
    // The prepared inputs are already pinned; local staging above writes to
    // the slot's own object database, never the shared alternate.
    // Acquire `shadow_use_lock` before `host_ref_lock` to preserve strict lock order.
    let shadow_lock = shadow_use_lock(&shadow_repo_dir(&canonical_repo)?)?;
    let _shadow_guard = shadow_lock.read().map_err(|error| error.to_string())?;
    let lock = host_ref_lock(&canonical_repo)?;
    let guard = lock.lock().map_err(|error| error.to_string())?;
    let shadow = if is_standard_git(&canonical_repo) {
        Some(ensure_graph_metadata(&canonical_repo)?)
    } else {
        shadow_repo_if_exists(&canonical_repo)?
    };
    let source_args = shadow
        .as_ref()
        .map(|shadow| {
            vec![
                "--git-dir".to_string(),
                shadow.to_string_lossy().into_owned(),
                "--work-tree".to_string(),
                canonical_repo.to_string_lossy().into_owned(),
            ]
        })
        .unwrap_or_default();
    // Serialize host ref writes for this repository, not node execution or
    // writes to other repositories. Git's packed-refs lock can outlive a
    // short retry window even when each worker writes a different node ref.
    // External Git processes may still contend, so retain bounded retries.
    for attempt in 0..4 {
        let mut check = source_args.iter().map(String::as_str).collect::<Vec<_>>();
        check.extend(["rev-parse", &head_ref]);
        let pinned = git(&canonical_repo, &check).ok().as_deref() == Some(head.as_str());
        let mut args = source_args.iter().map(String::as_str).collect::<Vec<_>>();
        args.extend([
            "fetch",
            "-q",
            "--no-tags",
            "--no-write-fetch-head",
            // Ref import is part of node completion; never run maintenance here.
            "--no-auto-gc",
            &path_url,
        ]);
        if !pinned {
            args.push(&head_refspec);
        }
        args.push(&node_refspec);
        match git(&canonical_repo, &args) {
            Ok(_) => {
                // The imported head is pinned before releasing GC protection.
                // View capture publishes its own immutable record atomically;
                // its full scan/copy must not serialize unrelated node imports.
                // Completion still waits for capture to succeed.
                drop(guard);
                crate::workspace_view::capture_node_scoped_with_reuse(
                    &canonical_path,
                    &canonical_repo,
                    &head,
                    exclusions,
                    view_identity.as_deref(),
                    staged_reuse.as_ref(),
                )?;
                return Ok(head);
            }
            Err(error) if attempt == 3 => return Err(error),
            Err(_) => std::thread::sleep(std::time::Duration::from_millis(20)),
        }
    }
    unreachable!()
}

/// Pin an immutable source input for composition with a retained node result.
/// This changes only Pi^n-owned refs, never the source working files.
pub fn pin_repository_head(repository: &Path, head: &str) -> Result<(), String> {
    let repository = canonical_workspace_path(repository)?;
    let shadow_lock = shadow_use_lock(&shadow_repo_dir(&repository)?)?;
    let _shadow_guard = shadow_lock.read().map_err(|error| error.to_string())?;
    let lock = host_ref_lock(&repository)?;
    let _guard = lock.lock().map_err(|error| error.to_string())?;
    repository_git(
        &repository,
        &["update-ref", &format!("refs/pi-n/heads/{head}"), head],
    )?;
    Ok(())
}

/// Snapshot the user-owned source workspace (Planner or Serial). Graph workspaces
/// must use `snapshot_node` to import their commits into Pi^n-owned host refs.
/// This never stages, commits or moves the user's branch/index, including for an
/// unborn repository.
pub fn snapshot_repository(path: &Path) -> Result<String, String> {
    snapshot_repository_scoped(path, &[]).map_err(SourceError::into_message)
}

/// A private Planner/node slot owns its own Git database (visible or hidden).
/// Never route it through the source shadow used for source capture.
fn snapshot_private_workspace_scoped(path: &Path, exclusions: &[String]) -> Result<String, String> {
    if !git(path, &["diff", "--name-only", "--diff-filter=U"])?.is_empty() {
        return Err("Unresolved merge conflicts remain".into());
    }
    stage_scoped_local(path, exclusions)?;
    if !git(path, &["diff", "--cached", "--name-only"])?.is_empty() {
        git(path, &["commit", "-m", SNAPSHOT_COMMIT_MESSAGE])?;
    }
    git(path, &["rev-parse", "HEAD"])
}

/// Exclusions never alter source .gitignore or unstage unrelated user changes.
pub(crate) fn snapshot_repository_scoped(
    path: &Path,
    exclusions: &[String],
) -> Result<String, SourceError> {
    snapshot_source_scoped(path, exclusions, true)
}

/// Inspect the live worktree without creating a snapshot commit, ref or
/// project-view evidence. Publication only needs this to compare the source
/// against a retained input, so it must not pay for the durable record that a
/// real snapshot requires. The result is a tree object; `rev-parse <result>^{tree}`
/// and `read-tree` accept it exactly like a snapshot commit.
pub(crate) fn live_tree_scoped(path: &Path, exclusions: &[String]) -> Result<String, SourceError> {
    snapshot_source_scoped(path, exclusions, false)
}

fn snapshot_source_scoped(
    path: &Path,
    exclusions: &[String],
    evidence: bool,
) -> Result<String, SourceError> {
    if private_slot_layout(path) {
        if !evidence {
            if !git(path, &["diff", "--name-only", "--diff-filter=U"])?.is_empty() {
                return Err("Unresolved merge conflicts remain".into());
            }
            stage_scoped_local(path, exclusions)?;
            return git(path, &["write-tree"]).map_err(Into::into);
        }
        return snapshot_private_workspace_scoped(path, exclusions).map_err(Into::into);
    }
    if is_standard_git(path) {
        if !git(path, &["diff", "--name-only", "--diff-filter=U"])?.is_empty()
            || git(path, &["rev-parse", "--verify", "MERGE_HEAD"]).is_ok()
        {
            return Err("Unresolved or unrelated source merge remains".into());
        }
        let shadow_path = shadow_repo_dir(path)?;
        let shadow_lock = shadow_use_lock(&shadow_path)?;
        let _shadow_guard = shadow_lock.read().map_err(|e| e.to_string())?;
        let index_lock = host_index_lock(path)?;
        let _index_guard = index_lock.lock().map_err(|e| e.to_string())?;
        // A source view embeds the project's own Git state, so only a durable
        // snapshot inspects it; a live tree check compares collected content.
        let source_inspection = if evidence {
            Some(crate::workspace_view::inspect_source_scoped_with_stats(
                path, exclusions,
            )?)
        } else {
            None
        };
        let identity = source_inspection
            .as_ref()
            .map(|inspected| crate::workspace_view::view_identity(&inspected.view))
            .transpose()?;
        let head = super::source_commit(path)?;
        let shadow = {
            let lock = host_ref_lock(path)?;
            let _guard = lock.lock().map_err(|e| e.to_string())?;
            ensure_shadow_metadata(path)?
        };
        let shadow_text = shadow.to_str().ok_or("Invalid internal repository path")?;
        if let Some(head) = head.as_deref() {
            if repository_git(path, &["cat-file", "-e", &format!("{head}^{{commit}}")]).is_err() {
                let url = git_file_url(private_git_dir(path).as_deref().unwrap_or(path))?;
                git(
                    path,
                    &[
                        "--git-dir",
                        shadow_text,
                        "fetch",
                        "-q",
                        "--no-tags",
                        "--no-write-fetch-head",
                        "--no-auto-gc",
                        &url,
                        head,
                    ],
                )?;
            }
        }
        if !evidence {
            return crate::workspace_view::live_tree_scoped(
                path,
                &shadow,
                exclusions,
                head.as_deref(),
            );
        }
        if let Some(head) = head.as_deref() {
            // Read/write only the private index. The user's index and branch are
            // untouched, even when their staged content differs from the worktree.
            repository_git(path, &["read-tree", head])?;
        } else {
            // An unborn repository has no user commit to copy. Build a root
            // snapshot from the current files without creating one in the user
            // repository.
            repository_git(path, &["read-tree", "--empty"])?;
        }
        let tree = if let Some(inspected) = source_inspection.as_ref() {
            crate::workspace_view::stage_project_with_view(path, &shadow, &inspected.view)?
        } else {
            crate::workspace_view::stage_project_scoped(path, &shadow, exclusions)?
        };
        let original = match head.as_deref() {
            Some(head) => Some(repository_git(
                path,
                &["rev-parse", &format!("{head}^{{tree}}")],
            )?),
            None => None,
        };
        let lock = host_ref_lock(path)?;
        let _guard = lock.lock().map_err(|e| e.to_string())?;
        let published = repository_git(
            path,
            &["rev-parse", "--verify", "refs/pi-n/published/source"],
        )
        .ok();
        let composed = repository_git(
            path,
            &["rev-parse", "--verify", "refs/pi-n/published/composed"],
        )
        .ok();
        // Without a user commit there is no merge base between successive
        // captures. Keep the last input for this unborn branch in the shadow
        // cache, never by creating a commit or ref in the user's repository.
        let unborn_ref = if head.is_none() {
            let branch = git(path, &["symbolic-ref", "-q", "HEAD"])?;
            let key = git2::Oid::hash_object(git2::ObjectType::Blob, branch.as_bytes())
                .map_err(|e| e.to_string())?;
            Some(format!("refs/pi-n/inputs/unborn-{key}"))
        } else {
            None
        };
        let unborn_input = unborn_ref.as_deref().and_then(|reference| {
            repository_git(path, &["rev-parse", "--verify", reference]).ok()
        });
        let bridge = head
            .as_deref()
            .or(unborn_input.as_deref())
            .zip(published.as_deref())
            .zip(composed.as_deref())
            .and_then(|((head, published), composed)| {
                repository_git(path, &["merge-base", "--is-ancestor", published, head])
                    .is_ok()
                    .then_some(composed)
            });
        let input_ref = format!(
            "refs/pi-n/inputs/{}-{}-{}-{}",
            head.as_deref().unwrap_or("unborn"),
            tree,
            bridge.unwrap_or("source"),
            identity
                .as_deref()
                .ok_or("Missing current source-view identity")?
        );
        let message = format!(
            "snapshot\n\nworkspace-view:{}",
            identity
                .as_ref()
                .ok_or("Missing current source-view identity")?
        );
        // Source snapshots follow the observed source history. Reusing an older
        // matching tree after the user reverted an edit would otherwise make the
        // fork's dirty baseline an incoming change and restore the reverted file.
        // Walk first-parent history if an older process left shadow HEAD on an
        // unrecorded commit, so source-view ancestry is never silently severed.
        let previous = unborn_input.or_else(|| {
            let head = head.as_deref()?;
            repository_git(path, &["rev-list", "--first-parent", "-n", "32", "HEAD"])
                .ok()
                .and_then(|history| {
                    history
                        .lines()
                        .find(|candidate| {
                            *candidate != head
                                && crate::workspace_view::has_record(path, candidate)
                                && repository_git(path, &["merge-base", head, candidate]).is_ok()
                                && repository_git(
                                    path,
                                    &["merge-base", "--is-ancestor", candidate, head],
                                )
                                .is_err()
                        })
                        .map(str::to_owned)
                })
        });
        let existing = repository_git(path, &["rev-parse", "--verify", &input_ref])
            .ok()
            .filter(|existing| {
                crate::workspace_view::has_record(path, existing)
                    && previous.as_deref().is_none_or(|previous| {
                        repository_git(path, &["merge-base", "--is-ancestor", previous, existing])
                            .is_ok()
                    })
            });
        let (snapshot, newly_created) = if let Some(existing) = existing {
            (existing, false)
        } else {
            let changed_view = match (head.as_deref(), source_inspection.as_ref()) {
                (Some(head), Some(inspected)) if original.as_deref() == Some(tree.as_str()) => {
                    crate::workspace_view::source_record_changed(path, head, &inspected.view)?
                }
                _ => false,
            };
            let snapshot = match head.as_deref() {
                Some(head)
                    if bridge.is_none()
                        && previous.is_none()
                        && original.as_deref() == Some(tree.as_str())
                        && !changed_view =>
                {
                    head.to_string()
                }
                _ => {
                    // Include both the current user commit and the preceding
                    // observed source view when they diverged (for example the
                    // user committed while nodes were running). A published
                    // result is a third possible parent, never user history.
                    let parents: Vec<String> = head
                        .as_deref()
                        .into_iter()
                        .chain(previous.as_deref())
                        .chain(bridge)
                        .map(str::to_owned)
                        .collect();
                    let parents = independent_heads(path, &parents)?;
                    let mut args = vec!["commit-tree", tree.as_str()];
                    for parent in &parents {
                        args.extend(["-p", parent.as_str()]);
                    }
                    args.extend(["-m", message.as_str()]);
                    repository_git(path, &args)?
                }
            };
            (snapshot, true)
        };
        // Persist the project-view record BEFORE advancing shadow `HEAD` or
        // caching refs: if the source changes mid-capture and fails, shadow
        // `HEAD` must stay on the previous recorded snapshot so subsequent
        // retries preserve the common ancestor needed for publication.
        if !crate::workspace_view::has_record(path, &snapshot) {
            if let (Some(identity), Some(inspected)) = (identity.as_deref(), source_inspection) {
                crate::workspace_view::capture_source_with_inspection(
                    path, &snapshot, identity, exclusions, inspected,
                )?;
            } else if let Some(identity) = identity {
                crate::workspace_view::capture_source(path, &snapshot, &identity)?;
            } else {
                // A scoped snapshot (managed environment/cache scopes excluded)
                // still needs reconstructable evidence for its base.
                crate::workspace_view::capture_source_scoped(path, &snapshot, exclusions)?;
            }
        }
        if newly_created {
            repository_git(path, &["update-ref", &input_ref, &snapshot])?;
        }
        if let Some(reference) = unborn_ref {
            repository_git(path, &["update-ref", &reference, &snapshot])?;
        }
        repository_git(path, &["update-ref", "HEAD", &snapshot])?;
        repository_git(
            path,
            &[
                "update-ref",
                &format!("refs/pi-n/heads/{snapshot}"),
                &snapshot,
            ],
        )?;
        Ok(snapshot)
    } else {
        let canonical = path.canonicalize().map_err(|error| error.to_string())?;
        let shadow_path = shadow_repo_dir(&canonical)?;
        let shadow_lock = shadow_use_lock(&shadow_path)?;
        let _shadow_guard = shadow_lock.read().map_err(|e| e.to_string())?;
        let index_lock = host_index_lock(&canonical)?;
        let _index_guard = index_lock.lock().map_err(|e| e.to_string())?;
        let shadow = {
            let lock = host_ref_lock(&canonical)?;
            let _guard = lock.lock().map_err(|e| e.to_string())?;
            ensure_shadow_metadata(&canonical)?
        };
        let git_dir_str = shadow.to_str().ok_or("Invalid shadow path")?;
        let work_tree_str = canonical.to_str().ok_or("Invalid target path")?;
        let source_inspection = if evidence {
            Some(crate::workspace_view::inspect_source_scoped_with_stats(
                &canonical, exclusions,
            )?)
        } else {
            None
        };
        let identity = source_inspection
            .as_ref()
            .map(|inspected| crate::workspace_view::view_identity(&inspected.view))
            .transpose()?;
        if !evidence {
            return crate::workspace_view::live_tree_scoped(&canonical, &shadow, exclusions, None);
        }
        if let Some(inspected) = source_inspection.as_ref() {
            crate::workspace_view::stage_project_with_view(&canonical, &shadow, &inspected.view)?;
        } else {
            crate::workspace_view::stage_project_scoped(&canonical, &shadow, exclusions)?;
        }
        let lock = host_ref_lock(&canonical)?;
        let _guard = lock.lock().map_err(|e| e.to_string())?;
        let prior_head = git(
            &canonical,
            &["--git-dir", git_dir_str, "rev-parse", "-q", "--verify", "HEAD"],
        )
        .ok();
        let unborn = prior_head.is_none();
        let status = if unborn {
            String::new()
        } else {
            git(
                &canonical,
                &[
                    "--git-dir",
                    git_dir_str,
                    "--work-tree",
                    work_tree_str,
                    "diff",
                    "--cached",
                    "--name-only",
                ],
            )?
        };
        let changed_view = if status.trim().is_empty() && !unborn {
            let head = prior_head
                .as_deref()
                .ok_or("Missing previous plain snapshot HEAD")?;
            crate::workspace_view::source_record_changed(
                &canonical,
                head,
                &source_inspection
                    .as_ref()
                    .ok_or("Missing source view")?
                    .view,
            )?
        } else {
            false
        };
        let mut head_moved = false;
        if !status.trim().is_empty() || unborn || changed_view {
            let mut commit = vec![
                "--git-dir",
                git_dir_str,
                "--work-tree",
                work_tree_str,
                "commit",
                "-q",
            ];
            if status.trim().is_empty() {
                commit.push("--allow-empty");
            }
            commit.extend(["-m", SNAPSHOT_COMMIT_MESSAGE]);
            git(&canonical, &commit)?;
            head_moved = true;
        }
        let head = match bridge_plain_snapshot(&canonical) {
            Ok(head) => head,
            Err(error) => {
                if head_moved {
                    rollback_shadow_head(&canonical, prior_head.as_deref());
                }
                return Err(error.into());
            }
        };
        head_moved |= prior_head.as_deref() != Some(head.as_str());
        if !crate::workspace_view::has_record(&canonical, &head) {
            let capture_result = if let (Some(identity), Some(inspected)) =
                (identity.as_deref(), source_inspection)
            {
                crate::workspace_view::capture_source_with_inspection(
                    &canonical, &head, identity, exclusions, inspected,
                )
            } else if let Some(identity) = &identity {
                crate::workspace_view::capture_source(&canonical, &head, identity)
            } else {
                crate::workspace_view::capture_source_scoped(&canonical, &head, exclusions)
            };
            if let Err(error) = capture_result {
                if head_moved {
                    rollback_shadow_head(&canonical, prior_head.as_deref());
                }
                return Err(error);
            }
        }
        Ok(head)
    }
}

/// Snapshot only isolated Graph workspaces. Executions in the source directory
/// (Serial and source-direct follow-ups) never stage, commit or create Git metadata.
pub fn snapshot_execution(
    path: &Path,
    repository: &Path,
    node_name: &str,
) -> Result<String, String> {
    snapshot_execution_for_run(path, repository, node_name, None)
}

pub fn snapshot_execution_for_run(
    path: &Path,
    repository: &Path,
    node_name: &str,
    run_id: Option<&str>,
) -> Result<String, String> {
    let canonical_repo = repository
        .canonicalize()
        .map_err(|error| error.to_string())?;
    let canonical_path = path.canonicalize().map_err(|error| error.to_string())?;
    if crate::path_identity::same_path(&canonical_path, &canonical_repo) {
        Ok(String::new())
    } else {
        snapshot_node_for_run(&canonical_path, &canonical_repo, node_name, run_id)
    }
}
