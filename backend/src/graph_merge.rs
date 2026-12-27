use crate::{
    engine::{PiModelConfig, PiRequest, PiRole},
    model::{now, Config, EventKind, Execution, ExecutionFailure, FailureKind, ImageAttachment},
    process_control::{self, OperationControl},
    source_error::SourceError,
    workspace::{self, repository_git as git},
};
use std::{
    collections::HashSet,
    fs::{self, OpenOptions},
    path::Path,
};
use uuid::Uuid;

mod publication;
mod validation;
pub use publication::publication_workspace;
pub(crate) use publication::journal::RunDelivery;
pub(crate) use validation::ResolutionError;
use validation::{output_failure, persist_output, run_validated_merger};

/// Git composition is the only Merger responsibility. Environment differences
/// are handled by Runtime as reuse-or-unbound and never enter this prompt.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct MergerConflicts {
    pub(crate) git: bool,
}

impl MergerConflicts {
    pub(crate) const GIT: Self = Self { git: true };
}

pub(crate) fn merger_prompt(query: &str, _conflicts: MergerConflicts) -> String {
    format!(
        "Resolve the merge conflicts. The workspace objective is context, not a task to execute.\n\n{MERGER_GIT_INSTRUCTIONS}\n\n{MERGER_SELF_CHECK}\n\n<workspace_objective>\n{query}\n</workspace_objective>"
    )
}

const MERGER_GIT_INSTRUCTIONS: &str =
    "Use the existing Git repository. Do not initialize a repository or create commits.";

const PROJECT_MERGER_INSTRUCTIONS: &str = "Use the supplied GIT_DIR and GIT_WORK_TREE even if .git is absent. Do not override them, initialize a repository or create commits.";

const MERGER_SELF_CHECK: &str = "- Run git ls-files -u to find all conflicts, including binary files and deletions.\n- Inspect both sides and preserve valid changes from each. Choose one side only where the changes are incompatible. Remove leftover conflict markers; do not reset merge history.\n- Write the resolved files. To explicitly keep unchanged content use git add -f -- <paths>, or git rm -- <paths> for intentional deletions. Do not stage runtime internals or managed environments/caches.\n- Stop once the files can be merged. Formatting, builds and tests are not acceptance criteria.";

fn pending(repository: &Path) -> Option<String> {
    git(repository, &["rev-parse", "--verify", "MERGE_HEAD"]).ok()
}

/// Compose terminal heads at the tree level, without materializing a worktree.
///
/// Publication only needs the composed tree, the internal commits and the
/// recorded project view, so a clean composition never has to check out (or
/// stage, or scan) the whole project. `Ok(None)` means this composition needs a
/// real workspace: a real conflict, a nested repository or submodule, or a Git
/// old enough to lack `merge-tree --write-tree`. The caller then falls back to
/// the materialized path, which also owns Merger repair.
fn compose_graph_virtual(
    repository: &Path,
    input: &str,
    heads: &[String],
) -> Result<Option<String>, String> {
    if workspace::shadow_repo_if_exists(repository)?.is_none() {
        // Without the private host database, `repository_git` would compose in
        // the user's own repository.
        return Ok(None);
    }
    let mut current = input.to_string();
    for head in workspace::independent_heads(repository, heads)? {
        if git(
            repository,
            &["merge-base", "--is-ancestor", &head, &current],
        )
        .is_ok()
        {
            continue;
        }
        let tree = match git(repository, &["merge-tree", "--write-tree", &current, &head]) {
            Ok(output) => output
                .lines()
                .next()
                .map(|line| line.trim().to_string())
                .unwrap_or_default(),
            // A conflict, a missing object or an unsupported option: only a real
            // workspace can resolve or diagnose it.
            Err(_) => return Ok(None),
        };
        if !matches!(tree.len(), 40 | 64) || !tree.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Ok(None);
        }
        let message = format!("Merge commit '{head}'");
        current = git(
            repository,
            &[
                "commit-tree",
                &tree,
                "-p",
                &current,
                "-p",
                &head,
                "-m",
                &message,
            ],
        )?;
    }
    Ok(Some(current))
}

#[derive(Clone, Copy)]
enum ResolutionIndex {
    Collect,
    Imported,
}

fn unmerged_paths(repository: &Path) -> Result<Vec<String>, String> {
    let raw = git(repository, &["diff", "--name-only", "--diff-filter=U", "-z"])?;
    Ok(raw
        .split('\0')
        .filter(|path| !path.is_empty())
        .map(str::to_owned)
        .collect())
}

/// `resolved` distinguishes a merge Git completed by itself from one a Merger
/// had to repair. Only a repair can leave unresolved entries, a staged managed
/// scope or uncommitted leftovers, and only then are the full-tree status walks
/// worth their cost; a clean merge is already committed by Git.
#[cfg(test)]
fn finish_merge(
    repository: &Path,
    head: &str,
    exclusions: &[String],
    resolved: bool,
) -> Result<(), String> {
    finish_merge_with_paths(repository, head, exclusions, resolved, &[], None)
}

fn finish_merge_with_paths(
    repository: &Path,
    head: &str,
    exclusions: &[String],
    resolved: bool,
    check_paths: &[String],
    before_head: Option<&str>,
) -> Result<(), String> {
    finish_merge_checked_paths(
        repository,
        head,
        exclusions,
        resolved,
        ResolutionIndex::Collect,
        check_paths,
        before_head,
    )
    .map_err(|error| error.to_string())
}

#[cfg(test)]
fn finish_merge_checked(
    repository: &Path,
    head: &str,
    exclusions: &[String],
    resolved: bool,
    index: ResolutionIndex,
) -> Result<(), ResolutionError> {
    finish_merge_checked_paths(repository, head, exclusions, resolved, index, &[], None)
}

fn finish_merge_checked_paths(
    repository: &Path,
    head: &str,
    exclusions: &[String],
    resolved: bool,
    index: ResolutionIndex,
    check_paths: &[String],
    before_head: Option<&str>,
) -> Result<(), ResolutionError> {
    if resolved {
        // Resetting to the incoming head can leave a clean tree that passes
        // the incoming-ancestor check but discards all earlier inputs.
        if let Some(base) = before_head {
            if git(repository, &["merge-base", "--is-ancestor", base, "HEAD"]).is_err() {
                git(repository, &["rev-parse", "--verify", &format!("{base}^{{commit}}")])?;
                git(repository, &["rev-parse", "--verify", "HEAD^{commit}"])?;
                return Err(ResolutionError::Repair(format!(
                    "Merger did not preserve the pre-merge commit {base}"
                )));
            }
        }
        let unmerged = git(repository, &["diff", "--name-only", "--diff-filter=U"])?;
        if !unmerged.is_empty() {
            return Err(ResolutionError::Repair(format!(
                "Merger left unresolved conflicts: {unmerged}"
            )));
        }
        // Bound workspaces pin an immutable snapshot of the original merge
        // index. Check the whole repair against it on both Merger import and
        // publication retry, not just the originally conflicted paths or HEAD.
        let patch_base = if crate::workspace_view::is_bound(repository) {
            crate::workspace_view::merge_patch_base(repository)?
        } else {
            None
        };
        if pending(repository).is_some() {
            // Bound resolution import has already captured the drained writer's
            // full project tree. Repeating it here scans and stages every file
            // again before the same patch validation and commit.
            if matches!(index, ResolutionIndex::Collect)
                || !crate::workspace_view::is_bound(repository)
            {
                workspace::stage_scoped_local(repository, exclusions)?;
            }
            // A Merger may have staged a managed environment/cache scope itself;
            // never let a runtime-owned path enter the merge commit.
            workspace::unstage_scoped(repository, exclusions)?;
            // Revalidate even a retained merge whose index no longer has U
            // entries. Publication retry must not commit staged conflict markers
            // left by a failed Merger or an index-only reset.
            let diagnostic = if let Some(base) = &patch_base {
                workspace::check_staged_patch_against(repository, base, &[])?
            } else {
                workspace::check_staged_patch(repository, check_paths)?
            };
            if let Some(diagnostic) = diagnostic {
                return Err(ResolutionError::Repair(format!(
                    "Merge failed patch check:\n{diagnostic}"
                )));
            }
            process_control::check_current_owner_stop_typed().map_err(ResolutionError::Fatal)?;
            git(repository, &["commit", "--no-edit"])?;
        } else {
            // Once MERGE_HEAD has already been committed (either because the
            // Merger committed itself or an earlier repair turn committed before
            // failing post-commit checks), amend any newly staged repair or
            // unstaged managed scope into that merge commit so repair turns that
            // follow "do not create commits" can converge.
            let merge_committed = git(repository, &["rev-parse", "--verify", "HEAD^2"]).is_ok()
                && git(repository, &["merge-base", "--is-ancestor", head, "HEAD"]).is_ok();
            let has_staged = !git(repository, &["diff", "--cached", "--name-only"])?.is_empty();
            let tracked_scoped = workspace::has_tracked_scoped(repository, exclusions)?;
            let amend = (merge_committed && (has_staged || tracked_scoped))
                || (!has_staged && tracked_scoped);
            if amend {
                workspace::unstage_scoped(repository, exclusions)?;
            }
            if let Some(base) = &patch_base {
                if let Some(diagnostic) =
                    workspace::check_staged_patch_against(repository, base, &[])?
                {
                    return Err(ResolutionError::Repair(format!(
                        "Merge commit failed patch check:\n{diagnostic}"
                    )));
                }
            }
            if amend && !git(repository, &["diff", "--cached", "--name-only"])?.is_empty() {
                process_control::check_current_owner_stop_typed().map_err(ResolutionError::Fatal)?;
                git(repository, &["commit", "--amend", "--no-edit"])?;
            }
            // Without a pinned baseline, keep comparing the committed result
            // against the recorded pre-merge HEAD rather than the last commit.
            let diff_base = before_head.unwrap_or("HEAD^1");
            if patch_base.is_none()
                && git(repository, &["rev-parse", "--verify", diff_base]).is_ok()
            {
                if let Some(diagnostic) =
                    workspace::check_committed_patch(repository, diff_base, "HEAD", check_paths)?
                {
                    return Err(ResolutionError::Repair(format!(
                        "Merge commit failed patch check:\n{diagnostic}"
                    )));
                }
            }
        }
    }
    if git(repository, &["merge-base", "--is-ancestor", head, "HEAD"]).is_err() {
        // Missing repositories/objects are infrastructure failures, not a
        // request for the model to improvise a replacement history.
        git(
            repository,
            &["rev-parse", "--verify", &format!("{head}^{{commit}}")],
        )?;
        git(repository, &["rev-parse", "--verify", "HEAD^{commit}"])?;
        return Err(ResolutionError::Repair(format!(
            "Merger did not preserve the incoming commit {head}"
        )));
    }
    if resolved && !workspace::repository_status(repository, exclusions)?.is_empty() {
        return Err(ResolutionError::Repair(
            "Merge left uncommitted changes; inspect the affected workspace".into(),
        ));
    }
    if resolved && crate::workspace_view::is_bound(repository) {
        crate::workspace_view::clear_merge_patch_evidence(repository)?;
    }
    Ok(())
}

pub(crate) fn finish_project_resolution(
    repository: &Path,
    exclusions: &[String],
) -> Result<(), String> {
    let mut check_paths = unmerged_paths(repository)?;
    if check_paths.is_empty() {
        check_paths = crate::workspace_view::merge_input_paths(repository)?;
    }
    crate::workspace_view::accept_resolution_scoped(repository, true, exclusions)?;
    if let Some(incoming) = pending(repository) {
        finish_merge_checked_paths(
            repository,
            &incoming,
            exclusions,
            true,
            ResolutionIndex::Imported,
            &check_paths,
            None,
        )
        .map_err(|error| error.to_string())?;
    } else if crate::workspace_view::is_bound(repository)
        && crate::workspace_view::merge_patch_base(repository)?.is_some()
    {
        validate_bound_post_commit_resolution(repository, "")
            .map_err(|error| error.to_string())?;
        crate::workspace_view::clear_merge_patch_evidence(repository)?;
    }
    Ok(())
}

/// Deliver project files only, keeping every commit, snapshot and conflict
/// repair private. The user's Git HEAD, index and object database stay unchanged.
/// Use `merge_graph_with_workspace` when conflict repair needs the private cwd.
pub fn merge_graph(
    repository: &Path,
    heads: &[String],
    mut resolve: impl FnMut() -> Result<(), String>,
) -> Result<String, String> {
    merge_graph_scoped(repository, heads, &[], |_| resolve())
}

pub fn merge_graph_with_workspace(
    repository: &Path,
    heads: &[String],
    resolve: impl FnMut(&Path) -> Result<(), String>,
) -> Result<String, String> {
    merge_graph_scoped(repository, heads, &[], resolve)
}

pub(crate) fn merge_graph_scoped(
    repository: &Path,
    heads: &[String],
    exclusions: &[String],
    resolve: impl FnMut(&Path) -> Result<(), String>,
) -> Result<String, String> {
    publication::publish(repository, heads, exclusions, None, resolve)
}

pub(crate) fn merge_graph_scoped_at(
    repository: &Path,
    heads: &[String],
    exclusions: &[String],
    path: &Path,
    expected_branch: Option<&str>,
    resolve: impl FnMut(&Path) -> Result<(), String>,
) -> Result<String, SourceError> {
    publication::publish_with_options(
        repository,
        heads,
        exclusions,
        Some(path),
        publication::PublishOptions {
            expected_branch,
            ..publication::PublishOptions::concurrent_friendly()
        },
        resolve,
    )
}

/// `fresh` means the caller just materialized this workspace from a snapshot, so
/// it already holds exactly the collected base: staging it again would only walk
/// the whole tree. Any retained or agent-written workspace stages as usual.
fn compose_graph_scoped(
    repository: &Path,
    source: &Path,
    heads: &[String],
    exclusions: &[String],
    fresh: bool,
    mut resolve: impl FnMut() -> Result<(), String>,
) -> Result<String, String> {
    workspace::validate_binding(repository)?;
    // Verify common project-view ancestry before performing any merges or
    // invoking a Merger agent so missing/ambiguous evidence fails immediately
    // instead of after expensive conflict resolution.
    let preflight_base = git(repository, &["rev-parse", "refs/pi-n/base"])
        .ok()
        .filter(|base| crate::workspace_view::has_record(source, base));
    // Materialized publication starts from `prepare_composition`, which defers
    // binding the visible project view until either conflict repair or final
    // sealing. Pin parent refs whenever recorded view evidence is present so
    // `prepare_conflicts_scoped` composes every parent's metadata before a
    // Merger runs instead of falling back to bare Git checkout metadata.
    if crate::workspace_view::is_bound(repository) || preflight_base.is_some() {
        for head in heads {
            git(
                repository,
                &["update-ref", &format!("refs/pi-n/parents/{head}"), head],
            )?;
        }
    }
    if let Some(base) = preflight_base.as_deref() {
        crate::workspace_view::composition_base(source, base, heads)?;
    }
    let mut resolved_heads = Vec::new();
    // Retain a previously sealed HEAD (for example a `continue_merger` repair
    // committed before `retry_publication`) so a subsequent clean source merge
    // does not drop that resolution's project view during metadata composition.
    if let Ok(pre_head) = git(repository, &["rev-parse", "HEAD"]) {
        if crate::workspace_view::has_record(source, &pre_head) {
            resolved_heads.push(pre_head);
        }
    }
    if let Some(head) = pending(repository) {
        if !heads.contains(&head) {
            return Err(
                "An unrelated merge is in progress; finish it before retrying publication".into(),
            );
        }
        let before_resolve = git(repository, &["rev-parse", "HEAD"]).ok();
        let conflict_paths = unmerged_paths(repository)?;
        if !conflict_paths.is_empty() {
            resolve()?;
        }
        let check_paths = if conflict_paths.is_empty() {
            crate::workspace_view::merge_input_paths(repository)?
        } else {
            conflict_paths
        };
        finish_merge_with_paths(
            repository,
            &head,
            exclusions,
            true,
            &check_paths,
            before_resolve.as_deref(),
        )?;
        let merged = git(repository, &["rev-parse", "HEAD"])?;
        if crate::workspace_view::has_record(source, &merged) {
            resolved_heads.push(merged);
        }
    }
    // Commit pending user edits as the base before node results merge on top.
    // The user's work is always accepted; a real conflict with node results is
    // handled by the ordinary merge/Merger path below, not by refusing here.
    if !fresh {
        workspace::stage_scoped_local(repository, exclusions)?;
        if !git(repository, &["diff", "--cached", "--name-only"])?.is_empty() {
            git(
                repository,
                &["commit", "-m", workspace::SNAPSHOT_COMMIT_MESSAGE],
            )?;
        }
    }
    // A failed Merger may have self-committed conflict markers (clearing
    // MERGE_HEAD while keeping all incoming heads as ancestors). Revalidate
    // against the pinned baseline before retry skips the merge loop.
    if crate::workspace_view::is_bound(repository)
        && crate::workspace_view::merge_patch_base(repository)?.is_some()
    {
        validate_bound_post_commit_resolution(repository, "")
            .map_err(|error| error.to_string())?;
        crate::workspace_view::clear_merge_patch_evidence(repository)?;
    }
    // Complete a pending merge above before pruning, so publication retries
    // retain their original incoming commit even if it is now redundant.
    for head in &workspace::independent_heads(repository, heads)? {
        if git(repository, &["merge-base", "--is-ancestor", head, "HEAD"]).is_ok() {
            continue;
        }
        let mut resolved = false;
        let mut conflict_paths = Vec::new();
        let before_resolve = git(repository, &["rev-parse", "HEAD"]).ok();
        if let Err(error) = workspace::merge_graph_head(repository, head) {
            conflict_paths = unmerged_paths(repository)?;
            if pending(repository).as_deref() != Some(head.as_str()) || conflict_paths.is_empty() {
                return Err(format!("Graph publication failed: {error}"));
            }
            resolve()?;
            resolved = true;
        }
        finish_merge_with_paths(
            repository,
            head,
            exclusions,
            resolved,
            &conflict_paths,
            before_resolve.as_deref(),
        )?;
        if resolved {
            let merged = git(repository, &["rev-parse", "HEAD"])?;
            if crate::workspace_view::has_record(source, &merged) {
                resolved_heads.push(merged);
            }
        }
    }
    // A plain-folder or bound composition carries a recorded source view, so the
    // composed head needs its own project-view record. Host-only fixture
    // checkouts without that evidence keep their bare head.
    let recorded_base = git(repository, &["rev-parse", "refs/pi-n/base"])
        .ok()
        .filter(|base| crate::workspace_view::has_record(source, base));
    if let Some(base) = recorded_base {
        let current = git(repository, &["rev-parse", "HEAD"])?;
        // A Merger's newly resolved head may still exist only in this private
        // workspace. Choose the common source baseline from the imported inputs
        // before adding local resolution views and pruning dominated ancestors.
        let base = crate::workspace_view::composition_base(source, &base, heads)?;
        let mut inputs: Vec<String> = heads
            .iter()
            .filter(|head| crate::workspace_view::has_record(source, head))
            .cloned()
            .collect();
        for merged in resolved_heads {
            if !inputs.contains(&merged) {
                inputs.push(merged);
            }
        }
        if crate::workspace_view::has_record(source, &current) && !inputs.contains(&current) {
            inputs.push(current);
        }
        // Only independent recorded heads compete in metadata composition; a
        // Merger commit (or newer descendant) already supersedes its ancestors
        // and must not falsely conflict with them.
        let inputs = workspace::independent_heads(repository, &inputs)?;
        let observed =
            crate::workspace_view::prepare(source, repository, &base, &inputs, exclusions, false)?;
        return crate::workspace_view::seal_prepared_scoped(
            repository, source, exclusions, observed,
        );
    }
    git(repository, &["rev-parse", "HEAD"])
}

pub fn resolve_with_merger(
    repository: &Path,
    query: &str,
    config: &Config,
    root: &Path,
    attempt: usize,
    emit: impl FnMut(EventKind) -> Result<(), String>,
) -> Result<(), String> {
    resolve_with_merger_for_node(
        repository,
        query,
        config,
        root,
        attempt,
        "merger",
        MergerConflicts::GIT,
        emit,
    )
    .map(|_| ())
}

pub(crate) fn resolve_with_merger_scoped(
    repository: &Path,
    query: &str,
    config: &Config,
    root: &Path,
    attempt: usize,
    exclusions: &[String],
    emit: impl FnMut(EventKind) -> Result<(), String>,
) -> Result<(), String> {
    resolve_with_merger_for_node_revision(
        repository,
        query,
        config,
        root,
        1,
        attempt,
        "merger",
        MergerConflicts::GIT,
        exclusions,
        emit,
    )
    .map(|_| ())
}

/// Resolve an in-progress Git merge in either the publication checkout or a DAG node checkout.
#[allow(clippy::too_many_arguments)]
pub(crate) fn resolve_with_merger_for_node(
    repository: &Path,
    query: &str,
    config: &Config,
    root: &Path,
    attempt: usize,
    node: &str,
    conflicts: MergerConflicts,
    emit: impl FnMut(EventKind) -> Result<(), String>,
) -> Result<(), String> {
    resolve_with_merger_for_node_revision(
        repository,
        query,
        config,
        root,
        1,
        attempt,
        node,
        conflicts,
        &config
            .environment
            .as_ref()
            .map(|environment| environment.exclusions())
            .unwrap_or_default(),
        emit,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn resolve_with_merger_for_node_revision(
    repository: &Path,
    query: &str,
    config: &Config,
    root: &Path,
    revision: usize,
    attempt: usize,
    node: &str,
    conflicts: MergerConflicts,
    exclusions: &[String],
    mut emit: impl FnMut(EventKind) -> Result<(), String>,
) -> Result<(), String> {
    let id = Uuid::new_v4().to_string();
    let operation = OperationControl::reserve_merger(
        &process_control::current_owner().unwrap_or_default(), &id,
    )?;
    let canonical = repository.canonicalize().map_err(|e| e.to_string())?;
    let repository = canonical.as_path();
    if !crate::path_identity::same_path(repository, Path::new(&config.repository)) {
        crate::workspace_view::prepare_conflicts_scoped(
            Path::new(&config.repository),
            repository,
            exclusions,
        )?;
    }
    let _git_view = if crate::path_identity::same_path(repository, Path::new(&config.repository)) {
        None
    } else {
        Some(workspace::MergerGitView::open(repository)?)
    };
    let incoming = pending(repository).ok_or("No pending merge to resolve")?;
    let conflict_paths = unmerged_paths(repository)?;
    let before_head = git(repository, &["rev-parse", "HEAD"])?;
    let prompt = if crate::workspace_view::is_bound(repository) {
        merger_prompt(query, conflicts)
            .replace(MERGER_GIT_INSTRUCTIONS, PROJECT_MERGER_INSTRUCTIONS)
    } else {
        merger_prompt(query, conflicts)
    };
    let directory = root.join("mergers").join(&id);
    // Commit ownership before allocation; even a failed mkdir/open belongs to
    // this Run and can be reclaimed when the conversation is deleted.
    emit(EventKind::MergerStarted {
        execution: Execution {
            id: id.clone(),
            node: node.into(),
            revision,
            attempt,
            session_id: id.clone(),
            worktree: repository.to_string_lossy().into(),
            before: before_head.clone(),
            workspace_lineage: vec![],
            after: None,
            input: None,
            result: None,
            status: "running".into(),
            output: String::new(),
            output_bytes: 0,
            pid: None,
            started_at: now(),
            completed_at: None,
            metrics: None,
        },
    })?;
    let mut log = match (|| -> Result<_, String> {
        fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
        OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(directory.join("output.jsonl"))
            .map_err(|error| error.to_string())
    })() {
        Ok(log) => log,
        Err(error) => {
            emit(EventKind::MergerFailed {
                execution_id: id,
                error: ExecutionFailure::new(FailureKind::Persistence, error.clone()),
                output_bytes: 0,
                metrics: None,
            })?;
            return Err(error);
        }
    };
    // A bound project view keeps its composition merge (MERGE_HEAD and the
    // unmerged index) in graph Git, separate from the project's own index.
    // Point the Merger's Git at the graph metadata so
    // its `git` commands see MERGE_HEAD and can resolve the merge.
    let environment_vars: Vec<(&str, String)> =
        if let Some(metadata) = workspace::private_git_dir(repository) {
            vec![
                (
                    "GIT_DIR",
                    crate::native::host_path(&metadata).to_string_lossy().into(),
                ),
                (
                    "GIT_WORK_TREE",
                    crate::native::host_path(repository)
                        .to_string_lossy()
                        .into(),
                ),
            ]
        } else {
            Vec::new()
        };
    let merger_model_cfg = PiModelConfig::resolve(PiRole::Merger, config);
    let merger_config = merger_model_cfg.effective_config(config);
    let mut extra_args = vec!["--no-context-files"];
    if let Some(thinking) = &merger_model_cfg.thinking {
        extra_args.push("--thinking");
        extra_args.push(thinking.as_str());
    }
    let result = run_validated_merger(
        &operation,
        PiRequest {
            role: PiRole::Merger,
            config: &merger_config,
            cwd: repository,
            task: "Resolve merge conflicts".into(),
            session_dir: &directory,
            extension: None,
            tools: None,
            session_id: Some(&id),
            extra_args,
            environment: environment_vars,
            system_prompt: Some(&prompt),
            images: None,
        },
        |text| {
            persist_output(&mut log, text, |text| {
                emit(EventKind::Output {
                    execution_id: id.clone(),
                    text,
                })
            })
        },
        || {
            // Node composition must exclude the managed environment/cache scopes
            // exactly like publication does; otherwise Pi^n's own staging would
            // commit `.agent-home`/`.venv` and the next preparation would reject the
            // merge as a tracked-file conflict.
            crate::workspace_view::import_resolution_scoped(repository, exclusions)?;
            finish_merge_checked_paths(
                repository,
                &incoming,
                exclusions,
                true,
                ResolutionIndex::Imported,
                &conflict_paths,
                Some(&before_head),
            )?;
            if crate::workspace_view::is_bound(repository) {
                crate::workspace_view::seal_prepared_scoped(
                    repository,
                    Path::new(&config.repository),
                    exclusions,
                    None,
                )?;
            }
            Ok(())
        },
    );
    let result = result.and_then(|()| {
        let head = git(repository, &["rev-parse", "HEAD"])?;
        if let Some(text) = workspace::commit_summary_record(repository, &before_head, &head) {
            persist_output(&mut log, text, |text| {
                emit(EventKind::Output {
                    execution_id: id.clone(),
                    text,
                })
            }).map_err(output_failure)?;
        }
        Ok(head)
    });
    match &result {
        Ok(head) => {
            eprintln!(
                "[Pi^n] [Merger] Finished resolving conflicts for '{node}' (HEAD: {head})"
            );
            emit(EventKind::MergerFinished {
                execution_id: id.clone(),
                head: head.clone(),
                output_bytes: 0,
                metrics: None,
            })?
        }
        Err(error) => {
            eprintln!("[Pi^n] [Merger] Failed resolving conflicts for '{node}': {error}");
            emit(EventKind::MergerFailed {
                execution_id: id.clone(),
                error: error.clone(),
                output_bytes: 0,
                metrics: None,
            })?
        }
    }
    if let Ok(bytes) = serde_json::to_vec_pretty(&serde_json::json!({
        "id": id, "name": "merger", "node": node, "cwd": repository,
        "status": if result.is_ok() { "completed" } else { "failed" }, "error": result.as_ref().err().map(ExecutionFailure::as_str),
    })) {
        if let Err(error) = fs::write(directory.join("result.json"), bytes) {
            eprintln!("[Pi^n] [Merger] Cannot write auxiliary result.json for '{node}': {error}");
        }
    }
    result.map(|_| ()).map_err(ExecutionFailure::into_message)
}

/// Continue a settled publication Merger conversation. The new execution keeps
/// previous Pi history and the selected workspace: private repair before
/// delivery, source-direct afterward. No new Merger-specific system prompt is
/// appended, and it does not
/// re-enter the publication state machine.
///
/// The caller has already emitted `MergerStarted` for `execution` under the Run
/// lock and verified that no other execution owns the workspace. This function
/// only drives the model turn and records its terminal event.
pub fn continue_merger_for_node(
    previous: &Execution,
    execution: &Execution,
    instruction: &str,
    images: Option<&[ImageAttachment]>,
    config: &Config,
    session_dir: &Path,
    emit: impl FnMut(EventKind) -> Result<(), String>,
) -> Result<(), String> {
    let exclusions = config
        .environment
        .as_ref()
        .map(|e| e.exclusions())
        .unwrap_or_default();
    let operation = OperationControl::reserve_merger(
        &process_control::current_owner().unwrap_or_default(), &execution.id,
    )?;
    continue_merger_for_node_scoped(
        &operation,
        previous,
        execution,
        instruction.into(),
        images,
        config,
        session_dir,
        None,
        &exclusions,
        emit,
    )
    .map_err(ExecutionFailure::into_message)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn continue_merger_for_node_scoped(
    operation: &OperationControl,
    previous: &Execution,
    execution: &Execution,
    instruction: crate::engine::ExecutionInput<'_>,
    images: Option<&[ImageAttachment]>,
    config: &Config,
    session_dir: &Path,
    run_id: Option<&str>,
    exclusions: &[String],
    mut emit: impl FnMut(EventKind) -> Result<(), String>,
) -> Result<(), ExecutionFailure> {
    process_control::check_current_owner_stop_typed()?;
    let canonical = Path::new(&execution.worktree)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let repository = canonical.as_path();
    let run_id = run_id.or_else(|| {
        repository
            .parent()?
            .file_name()?
            .to_str()
            .filter(|id| Uuid::parse_str(id).is_ok())
    });
    // A resumed Merger conversation may target a composition workspace that was
    // never prepared for an agent (publication materializes the composed view
    // only after its merges). Materialize the conflict view first; a workspace
    // that is already prepared keeps the Merger's own pending edits untouched.
    if !crate::path_identity::same_path(repository, Path::new(&config.repository))
        && !crate::workspace_view::is_bound(repository)
    {
        crate::workspace_view::prepare_conflicts_scoped(
            Path::new(&config.repository),
            repository,
            exclusions,
        )?;
    }
    let _git_view = if crate::path_identity::same_path(repository, Path::new(&config.repository)) {
        None
    } else {
        Some(workspace::MergerGitView::open(repository)?)
    };
    let id = execution.id.clone();
    // Continue Pi's session file in the original Merger directory. The native
    // process identity is the new execution so it stays steerable in its own right.
    // A successful publication reclaims the temporary shadow snapshot of an
    // ordinary folder, so that continuation edits the source directly with no
    // Git (there is nothing left to commit or merge into); a retained
    // failed-publication snapshot keeps the previous Git-backed behavior. The
    // caller's recorded `before` commit is authoritative for an ordinary
    // folder: reclaiming may race this worker, and only a retained snapshot
    // has a `before` commit.
    let standard_git = workspace::is_standard_git(repository);
    let shadow = if standard_git || execution.before.is_empty() {
        None
    } else {
        workspace::shadow_repo_if_exists(repository)?
    };
    let git_backed = !execution.before.is_empty() && (standard_git || shadow.is_some());
    if !crate::path_identity::same_path(Path::new(&previous.worktree), repository) {
        crate::session_branch::rebind_session_cwd_by_header(
            session_dir,
            &previous.session_id,
            repository,
        )?;
    }
    // A bound project view keeps its composition merge (MERGE_HEAD and the
    // unmerged index) in the graph Git, exactly like the initial Merger. Point
    // the continued Merger's own Git at the graph metadata so `git add` stages
    // the resolution there, leaving the project's own index alone.
    let mut environment: Vec<(&str, String)> = Vec::new();
    if let Some(metadata) = workspace::private_git_dir(repository) {
        environment.push((
            "GIT_DIR",
            crate::native::host_path(&metadata).to_string_lossy().into(),
        ));
        environment.push((
            "GIT_WORK_TREE",
            crate::native::host_path(repository)
                .to_string_lossy()
                .into(),
        ));
    }
    environment.push(("PI_N_NODE_EXECUTION_ID", id.clone()));
    // Retain this ancestry requirement across validation turns, even when a
    // model commits/aborts the pending merge during its first turn.
    let incoming = if git_backed {
        pending(repository)
    } else {
        None
    };
    let conflict_paths = if incoming.is_some() {
        let current = unmerged_paths(repository)?;
        if current.is_empty() {
            crate::workspace_view::merge_input_paths(repository)?
        } else {
            current
        }
    } else {
        Vec::new()
    };
    let merger_model_cfg = PiModelConfig::resolve(PiRole::Merger, config);
    let merger_config = merger_model_cfg.effective_config(config);
    let mut extra_args = vec!["--no-context-files"];
    if let Some(thinking) = &merger_model_cfg.thinking {
        extra_args.push("--thinking");
        extra_args.push(thinking.as_str());
    }
    let result = run_validated_merger(
        operation,
        PiRequest {
            role: PiRole::Merger,
            config: &merger_config,
            cwd: repository,
            task: instruction,
            session_dir,
            extension: None,
            tools: None,
            session_id: Some(&previous.session_id),
            extra_args,
            environment,
            system_prompt: None,
            images,
        },
        |text| {
            emit(EventKind::Output {
                execution_id: id.clone(),
                text,
            })
        },
        || {
            if !git_backed {
                return Ok(());
            }
            crate::workspace_view::import_resolution_scoped(repository, exclusions)?;
            if let Some(head) = &incoming {
                finish_merge_checked_paths(
                    repository,
                    head,
                    exclusions,
                    true,
                    ResolutionIndex::Imported,
                    &conflict_paths,
                    (!execution.before.is_empty()).then_some(execution.before.as_str()),
                )?;
                if crate::workspace_view::is_bound(repository) {
                    crate::workspace_view::seal_prepared_scoped(
                        repository,
                        Path::new(&config.repository),
                        exclusions,
                        None,
                    )?;
                }
                // Import a repaired private Merger commit into the host
                // repository (pinned under `refs/pi-n/runs/<run>/mergers/<id>`)
                // so a repaired node's next preparation or a publication retry
                // can reuse and inspect the resolved commit directly.
                if !crate::path_identity::same_path(repository, Path::new(&config.repository))
                    && run_id.is_some()
                {
                    workspace::snapshot_merger_scoped(
                        repository, Path::new(&config.repository), run_id, &execution.id, exclusions,
                    )
                    .map(|_| ())
                    .map_err(ResolutionError::from)?;
                }
                Ok(())
            } else if crate::workspace_view::is_bound(repository) {
                validate_bound_post_commit_resolution(repository, &execution.before)?;
                workspace::snapshot_merger_scoped(
                    repository, Path::new(&config.repository), run_id, &execution.id, exclusions,
                )
                .map_err(ResolutionError::from)?;
                crate::workspace_view::clear_merge_patch_evidence(repository)
                    .map_err(ResolutionError::from)
            } else if !workspace::repository_status(repository, exclusions)?.is_empty() {
                Err(ResolutionError::Repair(
                    "Merger left uncommitted changes; commit or discard them".into(),
                ))
            } else {
                Ok(())
            }
        },
    );
    let result = result.and_then(|()| {
        let head = if git_backed {
            git(repository, &["rev-parse", "HEAD"])?
        } else {
            // No Git snapshot exists for this source-direct continuation.
            String::new()
        };
        if let Some(text) = workspace::commit_summary_record(repository, &execution.before, &head) {
            emit(EventKind::Output {
                execution_id: id.clone(),
                text,
            }).map_err(output_failure)?;
        }
        Ok(head)
    });
    match &result {
        Ok(head) => {
            eprintln!("[Pi^n] [Merger] Continued publication repair (HEAD: {head})");
            emit(EventKind::MergerFinished {
                execution_id: id,
                head: head.clone(),
                output_bytes: 0,
                metrics: None,
            })?;
        }
        Err(error) => {
            eprintln!("[Pi^n] [Merger] Publication continuation failed: {error}");
            emit(EventKind::MergerFailed {
                execution_id: id,
                error: error.clone(),
                output_bytes: 0,
                metrics: None,
            })?;
        }
    }
    result.map(|_| ())
}

fn validate_bound_post_commit_resolution(
    repository: &Path,
    before: &str,
) -> Result<(), ResolutionError> {
    let diagnostic = if let Some(base) = crate::workspace_view::merge_patch_base(repository)? {
        // Use the true conflict input, not a later merge whose parents may
        // already contain the unresolved markers. This also preserves fixture
        // lines that Git auto-merged before the Merger was even launched.
        workspace::check_staged_patch_against(repository, &base, &[])?
    } else {
        retained_merge_patch_diagnostic(repository, before)?
    };
    if let Some(diagnostic) = diagnostic {
        return Err(ResolutionError::Repair(format!(
            "Merge commit failed patch check:\n{diagnostic}"
        )));
    }
    Ok(())
}

fn retained_merge_patch_diagnostic(
    repository: &Path,
    before: &str,
) -> Result<Option<String>, String> {
    // Retained slots created before the input tree was pinned still have
    // conflict path evidence. Check those paths from the recorded composition
    // base so that a later merge cannot mask the original conflict markers.
    let conflict_paths = crate::workspace_view::merge_input_paths(repository)?;
    if !conflict_paths.is_empty() {
        let base = git(repository, &["rev-parse", "--verify", "refs/pi-n/base"])?;
        let paths: Vec<_> = conflict_paths.iter().map(String::as_str).collect();
        if let Some(diagnostic) = workspace::check_staged_patch_against(repository, &base, &paths)? {
            return Ok(Some(diagnostic));
        }
    }

    let merge = if !before.is_empty()
        && git(repository, &["rev-parse", "--verify", &format!("{before}^2")]).is_ok()
    {
        before.to_owned()
    } else if git(repository, &["rev-parse", "--verify", "HEAD^2"]).is_ok() {
        "HEAD".to_owned()
    } else if git(repository, &["rev-parse", "--verify", "refs/pi-n/base"]).is_ok() {
        git(
            repository,
            &["rev-list", "--first-parent", "--merges", "-n", "1", "refs/pi-n/base..HEAD"],
        )?
    } else {
        return Ok(None);
    };
    if merge.is_empty() {
        return Ok(None);
    }
    let parent_ids = git(repository, &["rev-list", "--parents", "-n", "1", &merge])?;
    let mut parents = parent_ids.split_whitespace().skip(1);
    let base = parents.next().ok_or("Missing first parent for merge validation")?;
    let Some(first) = workspace::check_staged_patch_against(repository, base, &[])? else {
        return Ok(None);
    };
    // Git describes added markers by their path and line in the same staged
    // tree for each comparison. A marker absent from any parent's diagnostic
    // can be an inherited fixture line even when the rest of its file changed.
    let marker = |line: &&str| line.ends_with(": leftover conflict marker");
    let mut added: Vec<_> = first.lines().filter(marker).collect();
    if added.is_empty() {
        return Ok(Some(first));
    }
    for parent in parents {
        let Some(diagnostic) = workspace::check_staged_patch_against(repository, parent, &[])? else {
            return Ok(None);
        };
        let lines: HashSet<_> = diagnostic.lines().filter(marker).collect();
        if lines.is_empty() {
            return Ok(Some(diagnostic));
        }
        added.retain(|line| lines.contains(line));
        if added.is_empty() {
            return Ok(None);
        }
    }
    Ok(Some(added.join("\n")))
}

#[cfg(test)]
mod tests {
    use super::{merger_prompt, MergerConflicts};

    #[test]
    fn merger_prompt_keeps_git_checks_and_bound_workspace_guidance_concise() {
        let prompt = merger_prompt("Combine results", MergerConflicts::GIT);
        let bound = prompt.replace(
            super::MERGER_GIT_INSTRUCTIONS,
            super::PROJECT_MERGER_INSTRUCTIONS,
        );
        for prompt in [&prompt, &bound] {
            assert!(prompt.contains("git ls-files -u"));
            assert!(prompt.contains("including binary files and deletions"));
            assert!(!prompt.contains("git diff --cached --check"));
            assert!(prompt.contains("Inspect both sides and preserve valid changes"));
            assert!(prompt.contains("do not reset merge history"));
            assert!(prompt.contains("initialize a repository or create commits"));
            assert_eq!(prompt.matches("git add -f -- <paths>").count(), 1);
            assert!(prompt.split_whitespace().count() < 160);
        }
        assert!(bound.contains("GIT_DIR and GIT_WORK_TREE even if .git is absent"));
    }

    #[test]
    fn merger_treats_original_planning_request_as_context_not_its_current_task() {
        let query = "Create two nodes with the node tool, then stop planning.";
        let prompt = merger_prompt(query, MergerConflicts::GIT);
        assert!(prompt.starts_with("Resolve the merge conflicts."));
        assert!(prompt.contains("The workspace objective is context, not a task to execute."));
        assert!(prompt.ends_with(&format!(
            "<workspace_objective>\n{query}\n</workspace_objective>"
        )));
    }

    #[test]
    fn merger_prompt_force_stages_ignored_project_paths_without_collecting_internal_scopes() {
        let prompt = merger_prompt("resolve", MergerConflicts::GIT);
        assert!(prompt.contains("git add -f -- <paths>"));
        assert!(prompt.contains("git rm -- <paths> for intentional deletions"));
        assert!(prompt.contains("Do not stage runtime internals or managed environments/caches"));
        assert!(
            !prompt.contains("git add -f -A"),
            "Merger must stage explicit project paths, not all environment files"
        );
        assert!(!prompt.contains("environment reconciliation"));
    }

    #[test]
    fn finish_merge_never_commits_a_managed_environment_scope() {
        use std::fs;
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("repo");
        fs::create_dir(&repo).unwrap();
        let git = |args: &[&str]| crate::workspace::git(&repo, args).unwrap();
        git(&["init", "-q"]);
        git(&["config", "user.email", "graph@test"]);
        git(&["config", "user.name", "Graph"]);
        fs::write(repo.join("f.txt"), "base\n").unwrap();
        git(&["add", "-A"]);
        git(&["commit", "-qm", "base"]);
        let base = git(&["rev-parse", "HEAD"]);
        git(&["checkout", "-qb", "incoming"]);
        fs::write(repo.join("f.txt"), "incoming\n").unwrap();
        git(&["commit", "-qam", "incoming"]);
        let incoming = git(&["rev-parse", "HEAD"]);
        git(&["checkout", "-q", "-B", "main", &base]);
        fs::write(repo.join("f.txt"), "main\n").unwrap();
        git(&["commit", "-qam", "main"]);
        // The Merger resolves the conflict and (incorrectly) stages a scope.
        fs::create_dir_all(repo.join(".agent-home/AppData")).unwrap();
        fs::write(repo.join(".agent-home/AppData/config.json"), "junk\n").unwrap();
        let _ = crate::workspace::git(&repo, &["merge", "--no-edit", "--no-ff", &incoming]);
        fs::write(repo.join("f.txt"), "resolved\n").unwrap();
        git(&["add", "f.txt"]);
        git(&["add", "-f", ".agent-home"]);
        assert!(git(&["diff", "--cached", "--name-only"]).contains(".agent-home"));

        super::finish_merge(&repo, &incoming, &[".agent-home".to_string()], true).unwrap();

        let tree = git(&["ls-tree", "-r", "--name-only", "HEAD"]);
        assert!(
            !tree.contains(".agent-home"),
            "merge commit carried a managed scope: {tree}"
        );
        assert!(repo.join(".agent-home/AppData/config.json").is_file());
    }

    #[test]
    fn finish_merge_rejects_self_committed_conflict_markers() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path();
        let git = |args: &[&str]| crate::workspace::git(repo, args).unwrap();
        git(&["init", "-q"]);
        std::fs::write(repo.join("shared.txt"), "base\n").unwrap();
        git(&["add", "-A"]);
        git(&["commit", "-qm", "base"]);
        git(&["checkout", "-qb", "incoming"]);
        std::fs::write(repo.join("shared.txt"), "incoming\n").unwrap();
        git(&["commit", "-qam", "incoming"]);
        let head = git(&["rev-parse", "HEAD"]);
        git(&["checkout", "-q", "-"]);
        std::fs::write(repo.join("shared.txt"), "main\n").unwrap();
        git(&["commit", "-qam", "main"]);
        assert!(crate::workspace::merge_graph_head(repo, &head).is_err());
        // A Merger that commits unresolved conflict markers itself must still fail validation.
        git(&["add", "shared.txt"]);
        git(&["commit", "--no-edit"]);
        let error = super::finish_merge_checked(
            repo,
            &head,
            &[],
            true,
            super::ResolutionIndex::Collect,
        )
        .unwrap_err();
        assert!(matches!(error, super::ResolutionError::Repair(_)));
        assert!(error.to_string().contains("leftover conflict marker"), "{error}");
    }

    #[test]
    fn finish_merge_amends_a_merger_commit_that_carried_a_managed_scope() {
        use std::fs;
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("repo");
        fs::create_dir(&repo).unwrap();
        let git = |args: &[&str]| crate::workspace::git(&repo, args).unwrap();
        git(&["init", "-q"]);
        git(&["config", "user.email", "graph@test"]);
        git(&["config", "user.name", "Graph"]);
        fs::write(repo.join("f.txt"), "base\n").unwrap();
        git(&["add", "-A"]);
        git(&["commit", "-qm", "base"]);
        let base = git(&["rev-parse", "HEAD"]);
        git(&["checkout", "-qb", "incoming"]);
        fs::write(repo.join("f.txt"), "incoming\n").unwrap();
        git(&["commit", "-qam", "incoming"]);
        let incoming = git(&["rev-parse", "HEAD"]);
        git(&["checkout", "-q", "-B", "main", &base]);
        fs::write(repo.join("f.txt"), "main\n").unwrap();
        git(&["commit", "-qam", "main"]);
        fs::create_dir_all(repo.join(".agent-home/AppData")).unwrap();
        fs::write(repo.join(".agent-home/AppData/config.json"), "junk\n").unwrap();
        let _ = crate::workspace::git(&repo, &["merge", "--no-edit", "--no-ff", &incoming]);
        fs::write(repo.join("f.txt"), "resolved\n").unwrap();
        git(&["add", "f.txt"]);
        git(&["add", "-f", ".agent-home"]);
        // A Merger that commits the merge itself leaves no MERGE_HEAD behind.
        git(&["commit", "--no-edit"]);
        assert!(git(&["ls-tree", "-r", "--name-only", "HEAD"]).contains(".agent-home"));
        assert!(
            crate::workspace::git(&repo, &["rev-parse", "--verify", "-q", "MERGE_HEAD"]).is_err()
        );

        super::finish_merge(&repo, &incoming, &[".agent-home".to_string()], true).unwrap();

        let tree = git(&["ls-tree", "-r", "--name-only", "HEAD"]);
        assert!(
            !tree.contains(".agent-home"),
            "amended commit carried a managed scope: {tree}"
        );
        assert!(repo.join(".agent-home/AppData/config.json").is_file());
        let parents = git(&["rev-list", "--parents", "-n", "1", "HEAD"]);
        assert_eq!(
            parents.split_whitespace().count(),
            3,
            "amended merge must keep both parents: {parents}"
        );
    }

    #[cfg(all(unix, feature = "fixture"))]
    #[test]
    fn continue_merger_seals_resolved_pending_merge_in_bound_workspace() {
        use std::fs;
        crate::ensure_test_data_root();
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        fs::create_dir(&source).unwrap();
        crate::workspace::git(&source, &["init", "-q"]).unwrap();
        fs::write(source.join("f.txt"), "base\n").unwrap();
        crate::workspace::git(&source, &["add", "-A"]).unwrap();
        crate::workspace::git(&source, &["commit", "-qm", "base"]).unwrap();
        let base = crate::workspace::snapshot_repository(&source).unwrap();

        let run = uuid::Uuid::new_v4().to_string();
        let worktrees = temp.path().join(".pi-n-worktrees").join(&run);
        let left_dir = worktrees.join("left");
        let right_dir = worktrees.join("right");
        let target_dir = worktrees.join("target");

        crate::workspace::prepare(&source, &left_dir, &base, &[]).unwrap();
        fs::write(left_dir.join("f.txt"), "left\n").unwrap();
        let left_head =
            crate::workspace::snapshot_node_for_run(&left_dir, &source, "left", Some(&run))
                .unwrap();

        crate::workspace::prepare(&source, &right_dir, &base, &[]).unwrap();
        fs::write(right_dir.join("f.txt"), "right\n").unwrap();
        let right_head =
            crate::workspace::snapshot_node_for_run(&right_dir, &source, "right", Some(&run))
                .unwrap();

        // Fail initial conflict resolution so `target_dir` keeps a pending merge.
        let prep_err = crate::workspace::prepare_with_merger_expected_for_run(
            &source,
            &target_dir,
            &base,
            &[left_head.clone(), right_head.clone()],
            "merge task",
            Some(&run),
            || Err("initial merger failed".into()),
        );
        assert!(prep_err.is_err());
        assert!(super::pending(&target_dir).is_some());

        let script = temp.path().join("resolve.sh");
        fs::write(
            &script,
            "cat >/dev/null\nprintf 'resolved\\n' > f.txt\ngit add -f -- f.txt\nprintf '%s\\n' '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"resolved\"}]}}'\n",
        )
        .unwrap();
        let config: crate::model::Config = serde_json::from_value(serde_json::json!({
            "repository": source,
            "model": "fixture",
            "maxParallel": 1,
            "piCommand": "/bin/sh",
            "piArgs": [script],
        }))
        .unwrap();
        let before = crate::workspace::git(&target_dir, &["rev-parse", "HEAD"]).unwrap();
        let prev_id = uuid::Uuid::new_v4().to_string();
        let next_id = uuid::Uuid::new_v4().to_string();
        let session_dir = temp.path().join("mergers").join(&prev_id);
        fs::create_dir_all(&session_dir).unwrap();
        let make_exec = |id: &str| crate::model::Execution {
            id: id.into(),
            node: "merge:target".into(),
            revision: 1,
            attempt: 1,
            session_id: prev_id.clone(),
            worktree: target_dir.to_string_lossy().into_owned(),
            before: before.clone(),
            workspace_lineage: vec![],
            after: None,
            input: None,
            result: None,
            status: "running".into(),
            output: String::new(),
            output_bytes: 0,
            pid: None,
            started_at: crate::model::now(),
            completed_at: None,
            metrics: None,
        };
        let previous = make_exec(&prev_id);
        let execution = make_exec(&next_id);
        let mut finished_head = None;
        super::continue_merger_for_node(
            &previous,
            &execution,
            "resolve conflict",
            None,
            &config,
            &session_dir,
            |event| {
                if let crate::model::EventKind::MergerFinished { head, .. } = event {
                    finished_head = Some(head);
                }
                Ok(())
            },
        )
        .unwrap();

        let resolved_head = finished_head.expect("MergerFinished must report resolved HEAD");
        assert!(
            crate::workspace_view::has_record(&source, &resolved_head),
            "continued merger must seal its resolved merge commit view"
        );
        crate::workspace_view::validate_ready(&target_dir, &source)
            .expect("continued merger must advance project-ready to the sealed HEAD");
    }

    #[cfg(feature = "fixture")]
    #[test]
    fn continue_merger_in_bound_workspace_without_merge_head_snapshots_with_run_id() {
        use std::fs;
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        fs::create_dir(&source).unwrap();
        let git = |dir: &std::path::Path, args: &[&str]| crate::workspace::git(dir, args).unwrap();
        git(&source, &["init", "-q"]);
        git(&source, &["config", "user.email", "graph@test"]);
        git(&source, &["config", "user.name", "Graph"]);
        fs::write(source.join("f.txt"), "base\n").unwrap();
        git(&source, &["add", "-A"]);
        git(&source, &["commit", "-q", "-m", "base"]);

        let base = crate::workspace::snapshot_repository(&source).unwrap();
        let run_id = uuid::Uuid::new_v4().to_string();
        let target_dir = temp.path().join(".pi-n-worktrees").join(&run_id).join("merger");
        crate::workspace::prepare(&source, &target_dir, &base, &[]).unwrap();
        assert!(crate::workspace_view::is_bound(&target_dir));
        assert!(super::pending(&target_dir).is_none());

        let script = temp.path().join("followup.sh");
        fs::write(
            &script,
            "cat >/dev/null\nprintf 'followup fix\\n' > f.txt\nprintf '%s\\n' '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"fixed\"}]}}'\n",
        )
        .unwrap();
        let config: crate::model::Config = serde_json::from_value(serde_json::json!({
            "repository": source,
            "model": "fixture",
            "maxParallel": 1,
            "piCommand": "/bin/sh",
            "piArgs": [script],
        }))
        .unwrap();
        let before = crate::workspace::git(&target_dir, &["rev-parse", "HEAD"]).unwrap();
        let prev_id = uuid::Uuid::new_v4().to_string();
        let next_id = uuid::Uuid::new_v4().to_string();
        let session_dir = temp.path().join("mergers").join(&prev_id);
        fs::create_dir_all(&session_dir).unwrap();
        let make_exec = |id: &str| crate::model::Execution {
            id: id.into(),
            node: "merger".into(),
            revision: 1,
            attempt: 1,
            session_id: prev_id.clone(),
            worktree: target_dir.to_string_lossy().into_owned(),
            before: before.clone(),
            workspace_lineage: vec![],
            after: None,
            input: None,
            result: None,
            status: "running".into(),
            output: String::new(),
            output_bytes: 0,
            pid: None,
            started_at: crate::model::now(),
            completed_at: None,
            metrics: None,
        };
        let previous = make_exec(&prev_id);
        let execution = make_exec(&next_id);
        let mut finished_head = None;
        super::continue_merger_for_node(
            &previous,
            &execution,
            "fix remaining file",
            None,
            &config,
            &session_dir,
            |event| {
                if let crate::model::EventKind::MergerFinished { head, .. } = event {
                    finished_head = Some(head);
                }
                Ok(())
            },
        )
        .expect("bound Merger follow-up without MERGE_HEAD must snapshot with Run identity");

        let resolved_head = finished_head.expect("MergerFinished must report snapshot HEAD");
        assert_ne!(resolved_head, before);
        assert!(crate::workspace_view::has_record(&source, &resolved_head));
        let merger_ref = format!("refs/pi-n/runs/{run_id}/mergers/{next_id}");
        let literal_node_ref = format!("refs/pi-n/runs/{run_id}/nodes/{}", crate::compiler::node_id("merger"));
        assert!(crate::workspace::repository_git(&source, &["rev-parse", "--verify", &merger_ref]).is_ok());
        assert!(crate::workspace::repository_git(&source, &["rev-parse", "--verify", &literal_node_ref]).is_err());
    }

    #[test]
    fn finish_merge_amends_staged_repair_after_self_committed_conflict_markers() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path();
        let git = |args: &[&str]| crate::workspace::git(repo, args).unwrap();
        git(&["init", "-q"]);
        std::fs::write(repo.join("shared.txt"), "base\n").unwrap();
        git(&["add", "-A"]);
        git(&["commit", "-qm", "base"]);
        git(&["checkout", "-qb", "incoming"]);
        std::fs::write(repo.join("shared.txt"), "incoming\n").unwrap();
        git(&["commit", "-qam", "incoming"]);
        let head = git(&["rev-parse", "HEAD"]);
        git(&["checkout", "-q", "-"]);
        std::fs::write(repo.join("shared.txt"), "main\n").unwrap();
        git(&["commit", "-qam", "main"]);
        assert!(crate::workspace::merge_graph_head(repo, &head).is_err());
        // Turn 0: Merger commits unresolved conflict markers itself -> Repair.
        git(&["add", "shared.txt"]);
        git(&["commit", "--no-edit"]);
        let error = super::finish_merge_checked(
            repo,
            &head,
            &[],
            true,
            super::ResolutionIndex::Collect,
        )
        .unwrap_err();
        assert!(matches!(error, super::ResolutionError::Repair(_)));
        // Turn 1: Merger fixes the file and stages it without creating a commit.
        std::fs::write(repo.join("shared.txt"), "resolved\n").unwrap();
        git(&["add", "-f", "--", "shared.txt"]);
        super::finish_merge_checked(repo, &head, &[], true, super::ResolutionIndex::Collect)
            .expect("staged repair must amend the self-committed merge commit");
        assert_eq!(git(&["show", "HEAD:shared.txt"]), "resolved");
        let parents = git(&["rev-list", "--parents", "-n", "1", "HEAD"]);
        assert_eq!(
            parents.split_whitespace().count(),
            3,
            "amended merge must preserve both parents: {parents}"
        );
    }

    #[test]
    fn finish_merge_ignores_trailing_whitespace_and_unrelated_fixture_markers() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path();
        let git = |args: &[&str]| crate::workspace::git(repo, args).unwrap();
        git(&["init", "-q"]);
        std::fs::write(repo.join("shared.txt"), "base\n").unwrap();
        git(&["add", "-A"]);
        git(&["commit", "-qm", "base"]);
        git(&["checkout", "-qb", "incoming"]);
        std::fs::write(repo.join("shared.txt"), "incoming\n").unwrap();
        // Per-path whitespace attributes override even the host's core.whitespace.
        std::fs::write(repo.join(".gitattributes"), "shared.txt whitespace=blank-at-eol,blank-at-eof\n").unwrap();
        // Markdown two-space line break and a fixture containing literal markers.
        std::fs::write(repo.join("notes.md"), "line one  \nline two\n\n").unwrap();
        std::fs::write(
            repo.join("fixture.txt"),
            "<<<<<<< HEAD\nexample\n=======\nother\n>>>>>>> branch\n",
        )
        .unwrap();
        git(&["add", "-A"]);
        git(&["commit", "-qm", "incoming"]);
        let head = git(&["rev-parse", "HEAD"]);
        git(&["checkout", "-q", "-"]);
        std::fs::write(repo.join("shared.txt"), "main\n").unwrap();
        git(&["commit", "-qam", "main"]);
        assert!(crate::workspace::merge_graph_head(repo, &head).is_err());
        let conflict_paths = super::unmerged_paths(repo).unwrap();
        assert_eq!(conflict_paths, vec!["shared.txt".to_string()]);
        std::fs::write(repo.join("shared.txt"), "resolved  \n\n").unwrap();
        git(&["add", "-f", "--", "shared.txt"]);
        super::finish_merge_checked_paths(
            repo,
            &head,
            &[],
            true,
            super::ResolutionIndex::Collect,
            &conflict_paths,
            None,
        )
        .expect("unrelated fixture markers and trailing whitespace must not reject merge");
    }

    #[test]
    fn finish_merge_rejects_reset_to_incoming_that_loses_local_history() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path();
        let git = |args: &[&str]| crate::workspace::git(repo, args).unwrap();
        git(&["init", "-q"]);
        git(&["commit", "--allow-empty", "-qm", "incoming"]);
        let incoming = git(&["rev-parse", "HEAD"]);
        git(&["commit", "--allow-empty", "-qm", "local work"]);
        let local = git(&["rev-parse", "HEAD"]);
        git(&["reset", "--hard", &incoming]);
        let error = super::finish_merge_with_paths(repo, &incoming, &[], true, &[], Some(&local))
            .unwrap_err();
        assert!(error.contains(&local), "{error}");
    }

    #[test]
    fn finish_merge_rejects_conflict_markers_masked_by_second_commit() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path();
        let git = |args: &[&str]| crate::workspace::git(repo, args).unwrap();
        git(&["init", "-q"]);
        std::fs::write(repo.join("shared.txt"), "base\n").unwrap();
        git(&["add", "-A"]);
        git(&["commit", "-qm", "base"]);
        git(&["checkout", "-qb", "incoming"]);
        std::fs::write(repo.join("shared.txt"), "incoming\n").unwrap();
        git(&["commit", "-qam", "incoming"]);
        let head = git(&["rev-parse", "HEAD"]);
        git(&["checkout", "-q", "-"]);
        std::fs::write(repo.join("shared.txt"), "main\n").unwrap();
        git(&["commit", "-qam", "main"]);
        let before_head = git(&["rev-parse", "HEAD"]);
        assert!(crate::workspace::merge_graph_head(repo, &head).is_err());
        let conflict_paths = super::unmerged_paths(repo).unwrap();
        // Self-commit leftover conflict markers, then stack an unrelated commit
        // so `HEAD^1..HEAD` no longer touches `shared.txt`.
        git(&["add", "shared.txt"]);
        git(&["commit", "--no-edit"]);
        std::fs::write(repo.join("other.txt"), "distraction\n").unwrap();
        git(&["add", "other.txt"]);
        git(&["commit", "-qm", "unrelated follow-up"]);
        let error = super::finish_merge_checked_paths(
            repo,
            &head,
            &[],
            true,
            super::ResolutionIndex::Collect,
            &conflict_paths,
            Some(&before_head),
        )
        .unwrap_err();
        assert!(matches!(error, super::ResolutionError::Repair(_)));
        assert!(error.to_string().contains("leftover conflict marker"), "{error}");
    }

    #[test]
    fn bound_post_commit_validation_catches_stacked_markers_and_ignores_unrelated_fixtures() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        let run_id = uuid::Uuid::new_v4().to_string();
        let worktrees = temp.path().join(".pi-n-worktrees").join(&run_id);
        let slot = worktrees.join("slot");
        std::fs::create_dir_all(&source).unwrap();
        let git_in = |dir: &std::path::Path, args: &[&str]| crate::workspace::git(dir, args).unwrap();
        git_in(&source, &["init", "-q"]);
        std::fs::write(source.join("shared.txt"), "base\n").unwrap();
        let fixture = format!("header\n{}footer\n", "body\n".repeat(16));
        for name in ["fixture-a.txt", "fixture-b.txt"] {
            std::fs::write(source.join(name), &fixture).unwrap();
        }
        git_in(&source, &["add", "-A"]);
        git_in(&source, &["commit", "-qm", "base"]);
        let base = crate::workspace::snapshot_repository(&source).unwrap();

        let markers = "<<<<<<< fixture\nleft\n=======\nright\n>>>>>>> fixture\n";
        let assert_new_marker = |error: super::ResolutionError| {
            assert!(matches!(error, super::ResolutionError::Repair(_)));
            assert!(
                error.to_string().contains("new-module.txt:1: leftover conflict marker"),
                "{error}"
            );
        };
        let with_markers = format!("{markers}{fixture}");
        let with_footer = fixture.replace("footer", "edited footer");
        let branch_a = worktrees.join("a");
        crate::workspace::prepare(&source, &branch_a, &base, &[]).unwrap();
        std::fs::write(branch_a.join("shared.txt"), "branch a\n").unwrap();
        std::fs::write(branch_a.join("fixture-a.txt"), &with_markers).unwrap();
        std::fs::write(branch_a.join("fixture-b.txt"), &with_footer).unwrap();
        let head_a =
            crate::workspace::snapshot_node_for_run(&branch_a, &source, "a", Some(&run_id))
                .unwrap();

        let branch_b = worktrees.join("b");
        crate::workspace::prepare(&source, &branch_b, &base, &[]).unwrap();
        std::fs::write(branch_b.join("shared.txt"), "branch b\n").unwrap();
        // Both fixtures auto-merge to content different from either parent.
        std::fs::write(branch_b.join("fixture-b.txt"), &with_markers).unwrap();
        std::fs::write(branch_b.join("fixture-a.txt"), &with_footer).unwrap();
        let head_b =
            crate::workspace::snapshot_node_for_run(&branch_b, &source, "b", Some(&run_id))
                .unwrap();

        assert!(crate::workspace::prepare(&source, &slot, &base, &[head_a, head_b]).is_err());
        crate::workspace_view::prepare_conflicts_scoped(&source, &slot, &[]).unwrap();
        let conflict_paths = crate::workspace_view::merge_input_paths(&slot).unwrap();
        assert_eq!(conflict_paths, ["shared.txt"]);
        let incoming = super::pending(&slot).unwrap();
        let before = git_in(&slot, &["rev-parse", "HEAD"]);
        let unresolved = std::fs::read(slot.join("shared.txt")).unwrap();
        std::fs::write(slot.join("shared.txt"), "resolved\n").unwrap();
        std::fs::write(slot.join("new-module.txt"), markers).unwrap();
        crate::workspace_view::import_resolution_scoped(&slot, &[]).unwrap();
        let error = super::finish_merge_checked_paths(
            &slot,
            &incoming,
            &[],
            true,
            super::ResolutionIndex::Imported,
            &conflict_paths,
            Some(&before),
        )
        .unwrap_err();
        assert_new_marker(error);
        assert_eq!(super::pending(&slot).as_deref(), Some(incoming.as_str()));
        git_in(&slot, &["rm", "-f", "--", "new-module.txt"]);
        std::fs::write(slot.join("shared.txt"), unresolved).unwrap();

        // Simulate an earlier Merger self-committing conflict markers AND stacking a
        // follow-up commit on top (clearing MERGE_HEAD and making HEAD non-merge).
        git_in(&slot, &["add", "shared.txt"]);
        git_in(&slot, &["commit", "--no-edit"]);
        let merge_head = git_in(&slot, &["rev-parse", "HEAD"]);
        std::fs::write(slot.join("extra.txt"), "extra\n").unwrap();
        git_in(&slot, &["add", "extra.txt"]);
        git_in(&slot, &["commit", "-qm", "stacked"]);
        let stacked_head = git_in(&slot, &["rev-parse", "HEAD"]);

        let error = super::validate_bound_post_commit_resolution(&slot, &stacked_head).unwrap_err();
        assert!(matches!(error, super::ResolutionError::Repair(_)));
        assert!(error.to_string().contains("leftover conflict marker"), "{error}");

        // Once the conflicted path is cleanly resolved, the unrelated fixture file
        // containing literal markers must not falsely reject continuation.
        std::fs::write(slot.join("shared.txt"), "resolved\n").unwrap();
        crate::workspace_view::import_resolution_scoped(&slot, &[]).unwrap();
        super::validate_bound_post_commit_resolution(&slot, &stacked_head)
            .expect("resolved conflict must pass even if unrelated fixtures were auto-merged");
        assert!(super::retained_merge_patch_diagnostic(&slot, &stacked_head).unwrap().is_none());

        // An additional clean merge, with a later commit on top, must not make
        // the original markers count as inherited from the new merge's parent.
        git_in(&slot, &["reset", "--hard", &stacked_head]);
        git_in(&slot, &["checkout", "-qb", "clean-side", "refs/pi-n/base"]);
        std::fs::write(slot.join("clean.txt"), "clean side\n").unwrap();
        git_in(&slot, &["add", "clean.txt"]);
        git_in(&slot, &["commit", "-qm", "clean side"]);
        git_in(&slot, &["checkout", "-q", "-"]);
        git_in(&slot, &["merge", "--no-edit", "--no-ff", "clean-side"]);
        git_in(&slot, &["commit", "-qm", "later stack", "--allow-empty"]);
        let later_head = git_in(&slot, &["rev-parse", "HEAD"]);
        let error = super::validate_bound_post_commit_resolution(&slot, &later_head).unwrap_err();
        assert!(matches!(error, super::ResolutionError::Repair(_)));
        let reported = "shared.txt:1: leftover conflict marker";
        assert!(error.to_string().contains(reported), "{error}");
        assert!(super::retained_merge_patch_diagnostic(&slot, &later_head)
            .unwrap().is_some_and(|diagnostic| diagnostic.contains(reported)));

        // A new file written during repair is not an inherited fixture. It
        // must fail both when staged and after a Merger stacks another commit.
        std::fs::write(slot.join("shared.txt"), "resolved\n").unwrap();
        std::fs::write(slot.join("new-module.txt"), markers).unwrap();
        crate::workspace_view::import_resolution_scoped(&slot, &[]).unwrap();
        assert_new_marker(
            super::validate_bound_post_commit_resolution(&slot, &merge_head).unwrap_err(),
        );
        git_in(&slot, &["commit", "-qm", "stacked repair with markers"]);
        let head = git_in(&slot, &["rev-parse", "HEAD"]);
        assert_new_marker(super::validate_bound_post_commit_resolution(&slot, &head).unwrap_err());
        assert_new_marker(
            super::finish_merge_checked_paths(
                &slot,
                &incoming,
                &[],
                true,
                super::ResolutionIndex::Imported,
                &conflict_paths,
                Some(&before),
            )
            .unwrap_err(),
        );
    }

    #[test]
    fn publication_retry_rejects_failed_merger_markers_in_new_files_and_self_commits() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        let run_id = uuid::Uuid::new_v4().to_string();
        let worktrees = temp.path().join(".pi-n-worktrees").join(&run_id);
        let pub_slot = worktrees.join("publication");
        std::fs::create_dir_all(&source).unwrap();
        let git_in = |dir: &std::path::Path, args: &[&str]| crate::workspace::git(dir, args).unwrap();
        git_in(&source, &["init", "-q"]);
        std::fs::write(source.join("shared.txt"), "base\n").unwrap();
        git_in(&source, &["add", "-A"]);
        git_in(&source, &["commit", "-qm", "base"]);
        let base = crate::workspace::snapshot_repository(&source).unwrap();

        let markers = "<<<<<<< conflict\nleft\n=======\nright\n>>>>>>> conflict\n";
        let branch_a = worktrees.join("a");
        crate::workspace::prepare(&source, &branch_a, &base, &[]).unwrap();
        std::fs::write(branch_a.join("shared.txt"), "branch a\n").unwrap();
        let head_a =
            crate::workspace::snapshot_node_for_run(&branch_a, &source, "a", Some(&run_id))
                .unwrap();

        let branch_b = worktrees.join("b");
        crate::workspace::prepare(&source, &branch_b, &base, &[]).unwrap();
        std::fs::write(branch_b.join("shared.txt"), "branch b\n").unwrap();
        let head_b =
            crate::workspace::snapshot_node_for_run(&branch_b, &source, "b", Some(&run_id))
                .unwrap();

        // Case 1: failed Merger cleared U entries by fixing shared.txt, wrote
        // conflict markers into a new file, and left MERGE_HEAD pending.
        // Retrying publication (ResolutionIndex::Collect) must still reject it.
        let heads = vec![head_a.clone(), head_b.clone()];
        let err = super::merge_graph_scoped_at(&source, &heads, &[], &pub_slot, None, |ws| {
            crate::workspace_view::prepare_conflicts_scoped(&source, ws, &[])?;
            std::fs::write(ws.join("shared.txt"), "resolved\n").map_err(|e| e.to_string())?;
            std::fs::write(ws.join("new-module.txt"), markers).map_err(|e| e.to_string())?;
            crate::workspace_view::import_resolution_scoped(ws, &[])
                .map_err(|e| e.to_string())?;
            Err("simulated failed merger with pending MERGE_HEAD".into())
        })
        .unwrap_err();
        assert!(err.to_string().contains("simulated failed merger"), "{err}");
        assert!(super::pending(&pub_slot).is_some());
        assert!(super::unmerged_paths(&pub_slot).unwrap().is_empty());

        let retry_err =
            super::merge_graph_scoped_at(&source, &heads, &[], &pub_slot, None, |_| Ok(())).unwrap_err();
        assert!(
            retry_err.to_string().contains("new-module.txt:1: leftover conflict marker"),
            "retry_publication must reject markers in newly added files: {retry_err}"
        );

        // Case 2: failed Merger self-committed conflict markers (clearing
        // MERGE_HEAD so all heads are ancestors of HEAD). Retrying publication
        // must still validate against merge-patch-base and reject it.
        git_in(&pub_slot, &["commit", "--no-edit"]);
        assert!(super::pending(&pub_slot).is_none());
        let retry_self_commit_err =
            super::merge_graph_scoped_at(&source, &heads, &[], &pub_slot, None, |_| Ok(())).unwrap_err();
        assert!(
            retry_self_commit_err.to_string().contains("new-module.txt:1: leftover conflict marker"),
            "retry_publication must reject self-committed conflict markers: {retry_self_commit_err}"
        );

        // Removing the markers lets retry_publication succeed cleanly and clears evidence.
        std::fs::write(pub_slot.join("new-module.txt"), "clean\n").unwrap();
        super::merge_graph_scoped_at(&source, &heads, &[], &pub_slot, None, |_| Ok(())).unwrap();
        assert_eq!(std::fs::read_to_string(source.join("new-module.txt")).unwrap(), "clean\n");
        assert!(crate::workspace_view::merge_patch_base(&pub_slot).unwrap().is_none());
    }

    #[test]
    fn completed_merge_and_slot_reprepare_clear_stale_patch_base_for_later_fixtures() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        let run_id = uuid::Uuid::new_v4().to_string();
        let worktrees = temp.path().join(".pi-n-worktrees").join(&run_id);
        let slot = worktrees.join("slot");
        std::fs::create_dir_all(&source).unwrap();
        let git_in = |dir: &std::path::Path, args: &[&str]| crate::workspace::git(dir, args).unwrap();
        git_in(&source, &["init", "-q"]);
        std::fs::write(source.join("shared.txt"), "base\n").unwrap();
        git_in(&source, &["add", "-A"]);
        git_in(&source, &["commit", "-qm", "base"]);
        let base = crate::workspace::snapshot_repository(&source).unwrap();

        let markers = "<<<<<<< fixture\nleft\n=======\nright\n>>>>>>> fixture\n";
        let branch = |name: &str, files: &[(&str, &str)]| {
            let dir = worktrees.join(name);
            crate::workspace::prepare(&source, &dir, &base, &[]).unwrap();
            for (path, content) in files {
                std::fs::write(dir.join(path), content).unwrap();
            }
            crate::workspace::snapshot_node_for_run(&dir, &source, name, Some(&run_id)).unwrap()
        };
        let head_a = branch("a", &[("shared.txt", "branch a\n")]);
        let head_b = branch("b", &[("shared.txt", "branch b\n")]);
        let head_c = branch("c", &[("fixture-c.txt", markers)]);

        // Merge 1 (a + b) conflicts and resolves cleanly; merge 2 (c) merges cleanly
        // introducing a literal-marker fixture. Post-commit validation (e.g. a later
        // continue_merger) must not falsely flag fixture-c.txt against Merge 1's base.
        assert!(crate::workspace::prepare(&source, &slot, &base, &[head_a.clone(), head_b.clone()]).is_err());
        crate::workspace_view::prepare_conflicts_scoped(&source, &slot, &[]).unwrap();
        let incoming = super::pending(&slot).unwrap();
        let conflict_paths = crate::workspace_view::merge_input_paths(&slot).unwrap();
        let before = git_in(&slot, &["rev-parse", "HEAD"]);
        std::fs::write(slot.join("shared.txt"), "resolved\n").unwrap();
        crate::workspace_view::import_resolution_scoped(&slot, &[]).unwrap();
        super::finish_merge_checked_paths(
            &slot,
            &incoming,
            &[],
            true,
            super::ResolutionIndex::Imported,
            &conflict_paths,
            Some(&before),
        )
        .unwrap();
        assert!(crate::workspace_view::merge_patch_base(&slot).unwrap().is_none());
        assert!(crate::workspace_view::merge_input_paths(&slot).unwrap().is_empty());

        git_in(&slot, &["merge", "--no-edit", "--no-ff", &head_c]);
        let merged_c = git_in(&slot, &["rev-parse", "HEAD"]);
        super::validate_bound_post_commit_resolution(&slot, &merged_c)
            .expect("cleanly merged fixture from a later parent must not be rejected");

        // Reusing the same bound slot on a later revision clears any leftover
        // merge-patch-base before new conflicts so manual resolution accepts new fixtures.
        assert!(crate::workspace::prepare(&source, &slot, &base, &[head_a.clone(), head_b.clone()]).is_err());
        crate::workspace_view::prepare_conflicts_scoped(&source, &slot, &[]).unwrap();
        assert!(crate::workspace_view::merge_patch_base(&slot).unwrap().is_some());

        let head_a2 = branch("a2", &[("shared.txt", "rev2 a\n"), ("fixture-v2.txt", markers)]);
        let head_b2 = branch("b2", &[("shared.txt", "rev2 b\n")]);
        assert!(crate::workspace::prepare(&source, &slot, &base, &[head_a2, head_b2]).is_err());
        assert!(crate::workspace_view::merge_patch_base(&slot).unwrap().is_none());
        std::fs::write(slot.join("shared.txt"), "rev2 resolved\n").unwrap();
        super::finish_project_resolution(&slot, &[])
            .expect("reused slot must not compare rev2 fixture against rev1 patch base");
    }
}
