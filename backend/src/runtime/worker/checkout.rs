//! Resolve the physical checkout without changing the admitted placement.
//! Inspection and feedback validation precede any destructive composition.
use super::{managed::{Checked, Selected}, Slot, Work};
use crate::model::{EventKind, Execution, ExecutionFailure};
use crate::workspace;
use std::path::Path;

pub(super) fn inspect(work: &Work<'_>, selected: Option<&Selected<'_>>) -> Result<Slot, String> {
    let Work { job, path, repository, .. } = *work;
    if let Some(previous) = job.retained_workspace() {
        return retained_head(work, previous).map(Slot::Retained);
    }
    if !path.is_dir() { return Ok(Slot::Fresh); }
    // Edits and repairs have their own pinned inputs. A source turn can
    // observe user changes and has no private checkout seal to verify.
    if job.in_source() || job.history_edit || job.feedback_repair_retry {
        return Ok(Slot::Existing);
    }
    if !workspace::has_private_git(path) { return Ok(Slot::Incomplete); }
    if crate::workspace_view::is_bound(path) {
        if workspace::git(path, &["rev-parse", "-q", "--verify", "MERGE_HEAD"]).is_ok()
            || crate::workspace_view::validate_ready(path, repository).is_err()
        {
            return Ok(Slot::Incomplete);
        }
        let current = workspace::git(path, &["rev-parse", "HEAD"])?;
        let exclusions = selected.map(|env| env.exclusions_at(path)).transpose()?.unwrap_or_default();
        crate::workspace_view::verify_result_scoped(path, repository, &current, &exclusions)?;
    }
    Ok(Slot::Existing)
}

fn retained_head(work: &Work<'_>, previous: &Execution) -> Result<String, String> {
    let Work { job, path, repository, .. } = *work;
    if !path.is_dir()
        || !crate::path_identity::same_path(Path::new(&previous.worktree), path)
        || previous.node != job.execution.node
        // A failed preparation may have retained its files before the
        // conversation fork was written. Rebuilding that own-history fork
        // is independent of ownership of the prepared workspace.
        || (previous.session_id != job.execution.session_id && job.fork_source().is_none())
        || job.history_edit
        || job
            .feedback_workspace
            .as_ref()
            .is_some_and(|input| input.additional_sources.is_empty())
    {
        return Err("Recovery workspace is missing or reassigned; refusing to replace preserved partial work".into());
    }
    workspace::verify_prepared_ancestor(path, &previous.before)?;
    // Only inputs that composition would still merge can have moved. A head
    // reclaimed by a rebaseline is already part of the prepared snapshot.
    let standard_git = workspace::is_standard_git(repository);
    for input in job
        .parent_heads
        .iter()
        .chain(std::iter::once(&job.expected_source_head))
        .chain(
            job.feedback_workspace
                .iter()
                .flat_map(|input| input.additional_sources.iter().map(|source| &source.head)),
        )
    {
        if !input.is_empty()
            && prepared_input_available(repository, path, standard_git, input)
            && workspace::git(
                path,
                &["merge-base", "--is-ancestor", input, &previous.before],
            )
            .is_err()
        {
            return Err("Recovery inputs changed after preparation; refusing to reset preserved partial work".into());
        }
    }
    workspace::git(path, &["rev-parse", "HEAD"])
}

/// Whether `input` is still an input composition would merge. A post-publication
/// rebaseline recreates a plain folder's shadow snapshot, which reclaims the
/// parent commits and project views recorded before it; composition skips such
/// an input because the prepared source snapshot already carries its content.
/// Recovery must apply the same rule, or a reclaimed head would be reported as a
/// changed input and block the preserved partial work forever. Standard Git keeps
/// its strict inputs: there a vanished commit means real repository damage.
fn prepared_input_available(
    repository: &Path,
    path: &Path,
    standard_git: bool,
    input: &str,
) -> bool {
    if standard_git {
        return true;
    }
    if workspace::repository_git(
        repository,
        &["cat-file", "-e", &format!("{input}^{{commit}}")],
    )
    .is_err()
    {
        return false;
    }
    !crate::workspace_view::is_bound(path) || crate::workspace_view::has_record(repository, input)
}

fn feedback_head(
    work: &Work<'_>,
    environment: Option<&Checked<'_>>,
    exclusions: &[String],
) -> Result<Option<String>, String> {
    let Work { job, path, repository, .. } = *work;
    let Some(input) = &job.feedback_workspace else { return Ok(None) };
    let mut adopted = None;
    for source in input.sources() {
        let source_path = Path::new(&source.worktree);
        let owner = source_path
            .parent()
            .and_then(Path::file_name)
            .and_then(|name| name.to_str());
        let bucket = source_path
            .parent()
            .and_then(Path::parent)
            .and_then(Path::file_name)
            .and_then(|name| name.to_str());
        if owner != Some(&job.run_id)
            || bucket != Some(".pi-n-worktrees")
            || !source_path.is_dir()
        {
            return Err("Feedback requires an existing worktree owned by this Run".into());
        }
        let mut source_exclusions = exclusions.to_vec();
        if let Some(env) = environment {
            source_exclusions.extend(env.feedback_exclusions(&source.source_execution_id)?);
        }
        let feedback_head = workspace::git(source_path, &["rev-parse", "HEAD"])?;
        let feedback_status = workspace::repository_status(source_path, &source_exclusions)?;
        if feedback_head != source.head
            || !feedback_status.is_empty()
            || crate::workspace_view::verify_result_scoped(
                source_path,
                repository,
                &source.head,
                &source_exclusions,
            )
            .is_err()
        {
            // Only this repair's own failed attempt may leave residue in
            // the pinned sender slot, and only while it retains its ancestry.
            if !job.feedback_repair_retry || !crate::path_identity::same_path(source_path, path)
                || workspace::verify_prepared_ancestor(source_path, &source.head).is_err()
            {
                return Err("Feedback workspace changed after completion".into());
            }
            adopted = Some(feedback_head);
        }
        if let Some(head) = job.fork_source().and_then(|e| e.after.as_ref()).filter(|head| !head.is_empty()) {
            workspace::verify_prepared_ancestor(source_path, head)?;
        }
    }
    Ok(adopted)
}

fn composition_inputs(work: &Work<'_>, execution_before: &str) -> Result<Vec<String>, String> {
    let Work { job, repository, .. } = *work;
    let expected_source_head = job.expected_source_head.as_str();
    // The admitted set is authoritative, including an empty set after
    // publication. Graph node names are not checkout revisions.
    let mut input_heads = job.parent_heads.clone();
    if let Some(input) = &job.feedback_workspace {
        // Unlike stale published parents, a pinned feedback input must never be
        // silently filtered out of composition when its commit is unavailable.
        for source in input.sources() {
            workspace::repository_git(
                repository,
                &["cat-file", "-e", &format!("{}^{{commit}}", source.head)],
            )
            .map_err(|error| format!("Feedback input commit is unavailable: {error}"))?;
        }
        input_heads.extend(
            input
                .additional_sources
                .iter()
                .map(|source| source.head.clone()),
        );
    }
    if job.history_edit && job.config.environment.is_some() {
        return Ok(Vec::new());
    }
    if job.in_source() { return Ok(input_heads); }
    // The prepared shadow source already contains reclaimed published
    // inputs. Undelivered same-batch inputs remain mandatory.
    if !job.require_parent_heads {
        let standard_git = workspace::is_standard_git(repository);
        input_heads.retain(|head| {
            if head.is_empty() {
                return false;
            }
            standard_git
                || workspace::repository_git(
                    repository,
                    &["cat-file", "-e", &format!("{head}^{{commit}}")],
                )
                .is_ok()
        });
    }
    if !expected_source_head.is_empty() && execution_before != expected_source_head {
        workspace::pin_repository_head(repository, expected_source_head)?;
        if !input_heads.iter().any(|head| head == expected_source_head) {
            input_heads.push(expected_source_head.to_owned());
        }
    }
    Ok(input_heads)
}

fn inherited_head(work: &Work<'_>, slot: &Slot, exclusions: &[String]) -> Option<String> {
    let Work { job, path, .. } = *work;
    let source = &job.expected_source_head;
    if !job.inherits_workspace() || slot.incomplete() || source.is_empty() { return None; }
    let head = workspace::git(path, &["rev-parse", "HEAD"]).ok()?;
    let owns_head = if job.parent_heads.is_empty() {
        job.execution.workspace_lineage.len() > 1
    } else {
        job.parent_heads.contains(&head)
    };
    let contains = |parent: &String| {
        workspace::git(path, &["merge-base", "--is-ancestor", parent, &head]).is_ok()
    };
    let clean = owns_head && job.parent_heads.iter().all(contains) && contains(source)
        && workspace::repository_status(path, exclusions).is_ok_and(|status| status.is_empty())
        && workspace::git(path, &["rev-parse", "-q", "--verify", "MERGE_HEAD"]).is_err()
        // A head that still tracks a managed scope (an older Merger could commit
        // it) must be recomposed from the clean base instead of inherited.
        && workspace::has_tracked_scoped(path, exclusions).is_ok_and(|tracked| !tracked);
    clean.then_some(head)
}

pub(super) fn materialize(
    work: &Work<'_>,
    slot: Slot,
    environment: Option<&Checked<'_>>,
    exclusions: &[String],
    on_merger_event: impl FnMut(EventKind) -> Result<(), String>,
) -> Result<String, ExecutionFailure> {
    let Work { job, path, root, .. } = *work;
    let adopted = feedback_head(work, environment, exclusions)?;
    #[cfg(not(feature = "fixture"))]
    if !job.in_source() { crate::native::require_graph_execution()?; }

    let base = adopted.as_deref().unwrap_or(&job.execution.before);
    let inputs = composition_inputs(work, base)?;
    let retained = match &slot {
        Slot::Retained(head) => Some(head.as_str()),
        _ => adopted.as_deref(),
    };
    let before = if let Some(head) = retained {
        recover_head(work, head, exclusions)?
    } else if let Some(head) = inherited_head(work, &slot, exclusions) {
        head
    } else if job.in_source() {
        String::new()
    } else {
        compose(work, base, &inputs, exclusions, on_merger_event)?
    };
    if !slot.reused() && !crate::workspace_view::is_bound(path) {
        if let Some(source) = &job.copy_from_workspace {
            crate::activity::set_prepare_phase(&job.run_id, &job.execution.id, "copy");
            workspace::copy_ordinary_files(Path::new(source), path, exclusions, root)?;
        }
    }
    Ok(before)
}

fn recover_head(work: &Work<'_>, head: &str, exclusions: &[String]) -> Result<String, String> {
    let Work { path, repository, .. } = *work;
    // A failed import can leave a host snapshot ahead of its ready marker.
    // Only try to finish that snapshot, never seal ordinary in-progress
    // commits. Recovery verifies the binding, ancestry, view and tree;
    // native launch still requires a valid marker.
    if crate::workspace_view::is_bound(path)
        && crate::workspace_view::validate_ready(path, repository).is_err()
        && workspace::git(path, &["show", "-s", "--format=%B", head])?
            .starts_with("snapshot\n\nworkspace-view:")
    {
        workspace::recover_snapshot_readiness(path, repository, head, exclusions)?;
    }
    Ok(head.to_owned())
}

fn compose(
    work: &Work<'_>,
    execution_before: &str,
    input_heads: &[String],
    exclusions: &[String],
    mut on_merger_event: impl FnMut(EventKind) -> Result<(), String>,
) -> Result<String, ExecutionFailure> {
    let Work { job, path, repository, root } = *work;
    crate::activity::set_prepare_phase(&job.run_id, &job.execution.id, "compose");
    workspace::prepare_with_checkout_gate(
        repository,
        path,
        execution_before,
        input_heads,
        &job.expected_source_head,
        Some(&job.run_id),
        exclusions,
        true,
        |path, target, indexed| match &job.checkout_ticket {
            Some(ticket) => ticket.check(path, target, indexed),
            None => workspace::check_checkout_space(path, target, indexed),
        },
        || {
            // Conflict preparation re-materializes the composed view and can
            // take far longer than the merge itself; report it distinctly so
            // the browser does not keep showing a routine preparation label.
            crate::activity::set_prepare_phase(&job.run_id, &job.execution.id, "conflict");
            crate::graph_merge::MergerRequest {
                target: crate::graph_merge::MergerTarget::Node {
                    id: &job.execution.node, revision: job.execution.revision,
                },
                repository: path,
                query: &job.task,
                config: &job.config,
                root,
                attempt: job.execution.attempt,
                exclusions,
            }.resolve(&mut on_merger_event)?;
            Ok(())
        },
    )
    .map_err(|error| {
        let error = ExecutionFailure::from(error);
        ExecutionFailure::new(
            error.kind(),
            format!("Cannot compose Graph workspace {}: {error}", path.display()),
        )
    })
}
