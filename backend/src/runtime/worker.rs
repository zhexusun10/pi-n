//! Prepare and run a dispatched node job.
use super::*;

/// Keep the engine's cause intact until the driver records the terminal event.
pub type NodeResult = Result<(String, String), ExecutionFailure>;

impl From<workspace::PreparationError> for ExecutionFailure {
    fn from(error: workspace::PreparationError) -> Self {
        match error {
            workspace::PreparationError::Conflict(message) => {
                Self::new(FailureKind::WorkspaceConflict, message)
            }
            workspace::PreparationError::Failed(message) => Self::new(FailureKind::Unknown, message),
        }
    }
}

pub fn perform(
    job: &Job,
    root: &Path,
    parents: &[String],
    on_output: impl FnMut(String),
    mut on_prepared: impl FnMut(String) -> Result<(), String>,
) -> NodeResult {
    perform_with_merger(
        job, root, parents, on_output,
        |head| on_prepared(head).map_err(Into::into),
        |_| Err("Merger event sink is unavailable".into()),
    )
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

pub fn perform_with_merger(
    job: &Job,
    root: &Path,
    parents: &[String],
    on_output: impl FnMut(String),
    on_prepared: impl FnMut(String) -> Result<(), ExecutionFailure>,
    on_merger_event: impl FnMut(EventKind) -> Result<(), String>,
) -> NodeResult {
    let resources = job
        .config
        .environment
        .as_ref()
        .and_then(|e| e.resources.as_ref());
    crate::process_control::with_resource_limits(resources, || {
        let _device = job
            .config
            .environment
            .as_ref()
            .map(crate::environment_resources::acquire)
            .transpose()?;
        perform_with_merger_inner(job, root, parents, on_output, on_prepared, on_merger_event)
    })
}

fn perform_with_merger_inner(
    job: &Job,
    root: &Path,
    parents: &[String],
    on_output: impl FnMut(String),
    mut on_prepared: impl FnMut(String) -> Result<(), ExecutionFailure>,
    mut on_merger_event: impl FnMut(EventKind) -> Result<(), String>,
) -> NodeResult {
    let repository = resolve_repository(root, &job.config)?;
    let path = Path::new(&job.execution.worktree);
    use super::plan::{ExecutionPlan, InputPlan, WorkspacePlan};
    let ExecutionPlan { session, input, workspace, environment: environments } =
        job.execution_plan(root, &repository)?;
    let source_tree = matches!(workspace, WorkspacePlan::Source);
    #[cfg(not(feature = "fixture"))]
    if !source_tree
        && job
            .config
            .environment
            .as_ref()
            .is_some_and(|policy| !policy.launch.state_bound())
    {
        return Err("Legacy in-project native state requires explicit migration/reconstruction before another agent launch; the original workspace is retained".into());
    }
    let reused = path.is_dir();
    // Validate before any checkout, copying or native-environment preparation.
    // An interrupted writer's dirty files belong to that execution, not to an
    // expendable workspace slot. Never stash, clean or reset them on recovery.
    let preserved_head = if let WorkspacePlan::Retain(previous) = workspace {
        if !reused
            || !crate::path_identity::same_path(
                Path::new(&previous.worktree),
                Path::new(&job.execution.worktree),
            )
            || previous.node != job.execution.node
            // A failed preparation may have retained its files before the
            // conversation fork was written. Rebuilding that own-history fork
            // is independent of ownership of the prepared workspace.
            || (previous.session_id != job.execution.session_id && session.fork().is_none())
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
        let standard_git = workspace::is_standard_git(&repository);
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
                && prepared_input_available(&repository, path, standard_git, input)
                && workspace::git(
                    path,
                    &["merge-base", "--is-ancestor", input, &previous.before],
                )
                .is_err()
            {
                return Err("Recovery inputs changed after preparation; refusing to reset preserved partial work".into());
            }
        }
        Some(workspace::git(path, &["rev-parse", "HEAD"])?)
    } else {
        None
    };
    let pending_merge = !source_tree
        && reused
        && workspace::git(path, &["rev-parse", "-q", "--verify", "MERGE_HEAD"]).is_ok();
    let incomplete_preparation = !source_tree
        && reused
        && preserved_head.is_none()
        && !job.history_edit
        && !job.feedback_repair_retry
        && (!workspace::has_private_git(path)
            || (crate::workspace_view::is_bound(path)
                && (pending_merge
                    || crate::workspace_view::validate_ready(path, &repository).is_err())));
    let preserve_failed_environment = job.preserve_failed_environment && !incomplete_preparation;
    // Source-native jobs use live files: user/Planner/other-node edits are
    // allowed, not a violation of a private workspace's completion seal.
    if !source_tree
        && reused
        && preserved_head.is_none()
        && !incomplete_preparation
        && !job.history_edit
        && !job.feedback_repair_retry
        && crate::workspace_view::is_bound(path)
    {
        let current = workspace::git(path, &["rev-parse", "HEAD"])?;
        let early_exclusions = if let (Some(store), Some(input)) = (&environments, &job.environment_input) {
            store.exclusions_at(path, &input.launch_ref)?
        } else {
            Vec::new()
        };
        crate::workspace_view::verify_result_scoped(
            path,
            &repository,
            &current,
            &early_exclusions,
        )?;
    }
    let mut selected_environment = job.environment_input.clone();
    // A failed slot may still carry an environment scope that an older Merger
    // committed by mistake. Untrack it (keeping the live files) before any
    // discovery or tracked-file validation so a retry can reuse the composed
    // head instead of failing before recomposition.
    if let Some(policy) = &job.config.environment {
        if workspace::has_private_git(path) {
            workspace::unstage_scoped(path, &policy.exclusions())?;
        }
    }
    if job.history_edit {
        if let (Some(store), Some(input), Some(previous)) = (
            &environments, &selected_environment, &job.previous_environment_launch,
        ) {
            store.preflight_project_runtime_evidence(&repository, &job.execution.before, input)?;
            store.preflight_history_result(path, input, previous)?;
        }
    }
    if preserve_failed_environment {
        if let (Some(store), Some(input), Some(previous)) = (
            &environments, &selected_environment, session.origin(),
        ) {
            let previous_input = input.clone();
            selected_environment = Some(store.discover(
                path,
                &previous_input,
                &root.join("sessions").join(previous),
            )?);
        }
    }
    let mut exclusions = job
        .config
        .environment
        .as_ref()
        .map(|e| e.exclusions())
        .unwrap_or_default();
    if let (Some(store), Some(input)) = (&environments, &selected_environment) {
        exclusions = store.exclusions_at(path, &input.launch_ref)?;
    }
    if let Some(store) = &environments {
        for source in &job.environment_sources {
            store.validate_result(source)?;
            exclusions.extend(store.exclusions_at(path, &source.launch_ref)?);
        }
        exclusions.sort();
        exclusions.dedup();
        if job
            .config
            .environment
            .as_ref()
            .is_some_and(|policy| policy.best_effort)
            && selected_environment
                .as_ref()
                .is_some_and(|selected| selected.layout.is_none())
            && reused
            && !incomplete_preparation
            && !preserve_failed_environment
        {
            if let Some(previous) = &job.environment_previous {
                store.verify_view(path, &previous.launch_ref, &previous.environment_ref)?;
            }
        }
    }
    if let (Some(store), Some(input)) = (&environments, &job.environment_input) {
        if !job.environment_sources.iter().any(|source| {
            source.environment_ref == input.environment_ref && source.launch_ref == input.launch_ref
        }) {
            store.validate_result(input)?;
        }
        if job
            .feedback_workspace
            .as_ref()
            .is_some_and(|input| input.additional_sources.is_empty())
        {
            store.verify_view(path, &input.launch_ref, &input.environment_ref)?;
        }
    }
    let mut adopted_feedback_head: Option<String> = None;
    if let Some(input) = &job.feedback_workspace {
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
            let mut source_exclusions = exclusions.clone();
            if let Some(store) = &environments {
                let result = store.load_record_metadata(&source.source_execution_id, "after")?;
                store.validate_result(&result)?;
                source_exclusions.extend(store.exclusions(&result.launch_ref)?);
            }
            let feedback_head = workspace::git(source_path, &["rev-parse", "HEAD"])?;
            let feedback_status = workspace::repository_status(source_path, &source_exclusions)?;
            if feedback_head != source.head
                || !feedback_status.is_empty()
                || crate::workspace_view::verify_result_scoped(
                    source_path,
                    &repository,
                    &source.head,
                    &source_exclusions,
                )
                .is_err()
            {
                // A single-source handoff executes the target in the sender's
                // directory, so a failed attempt of this very node can leave
                // residue there: its unrecorded after-snapshot commit or
                // interrupted writes. That residue belongs to the failed
                // attempt, and the directory stays reserved for it until the
                // repair releases the handoff. Refusing it would wedge every
                // retry on a pin nothing will ever satisfy again, so the retry
                // adopts the live head as its base — the mutation becomes
                // represented by the retry's own Prepared input — while any
                // residue that discarded the pinned history stays refused.
                // `feedback_repair_retry` is computed at launch from the run's
                // execution history, so attribution never depends on whether
                // the failed attempt's own session happened to be persisted.
                let own_residue = job.feedback_repair_retry
                    && crate::path_identity::same_path(
                        Path::new(&source.worktree),
                        Path::new(&job.execution.worktree),
                    )
                    && workspace::verify_prepared_ancestor(source_path, &source.head).is_ok();
                if !own_residue {
                    return Err("Feedback workspace changed after completion".into());
                }
                adopted_feedback_head = Some(feedback_head.clone());
            }
            if let Some(target) = session.fork() {
                if let Some(head) = target.after.as_ref().filter(|head| !head.is_empty()) {
                    workspace::verify_prepared_ancestor(source_path, head)?;
                }
            }
        }
    }
    #[cfg(not(feature = "fixture"))]
    if !source_tree {
        crate::native::require_graph_execution()?;
    }
    // Direct `perform` callers (fixtures, embedded use) may not have gone
    // through the server worker's lazy materialization. Reuse the existing
    // snapshot or create it once. Production workers already did this under
    // the per-source lock and passed the commit in through the Job.
    let materialized_base = if job.materialize_source && !source_tree {
        Some(
            collect_source_snapshot(&repository, &exclusions, job.expected_source_head.is_empty())
                .map_err(crate::source_error::SourceError::into_message)?,
        )
    } else {
        None
    };
    let expected_source_head = materialized_base
        .as_deref()
        .unwrap_or(&job.expected_source_head);
    let source_based =
        job.execution.before.is_empty() || job.execution.before == job.expected_source_head;
    let pinned = job.history_edit || job.feedback_workspace.is_some();
    let execution_before = if let Some(adopted) = &adopted_feedback_head {
        adopted.as_str()
    } else if (!pinned && source_based) || job.execution.before.is_empty() {
        materialized_base
            .as_deref()
            .unwrap_or(&job.execution.before)
    } else {
        job.execution.before.as_str()
    };
    let parent_refs = if job.parent_heads.is_empty() && !job.batch_workspaces {
        parents
    } else {
        &job.parent_heads
    };
    let mut input_heads = parent_refs.to_vec();
    if let Some(input) = &job.feedback_workspace {
        // Unlike stale published parents, a pinned feedback input must never be
        // silently filtered out of composition when its commit is unavailable.
        for source in input.sources() {
            workspace::repository_git(
                &repository,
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
    if job.history_edit && environments.is_some() {
        input_heads.clear();
    }
    // Serial runs and post-publication source-direct follow-ups execute in the
    // source directory: no shadow base pin, no worktree composition, no refs.
    // A post-publication rebaseline recreates a plain folder's shadow snapshot
    // from the current source files, so parent commits recorded before it no
    // longer exist. Empty heads come from source-direct edits. In both cases the
    // parent's content is already part of the prepared source snapshot, so it
    // must not be resolved or merged as a commit. A same-batch parent, on
    // the other hand, has not been delivered. Let composition fail if its
    // snapshot is missing rather than starting a child with incomplete input.
    if !source_tree && !job.require_parent_heads {
        let standard_git = workspace::is_standard_git(&repository);
        input_heads.retain(|head| {
            if head.is_empty() {
                return false;
            }
            standard_git
                || workspace::repository_git(
                    &repository,
                    &["cat-file", "-e", &format!("{head}^{{commit}}")],
                )
                .is_ok()
        });
    }
    if !source_tree
        && !expected_source_head.is_empty()
        && execution_before != expected_source_head
        && !(job.history_edit && environments.is_some())
    {
        // Continuations keep their own result and dependency inputs, while also
        // receiving source files written by a subsequent Planner turn.
        workspace::pin_repository_head(&repository, expected_source_head)?;
        if !input_heads.contains(&expected_source_head.to_string()) {
            input_heads.push(expected_source_head.to_string());
        }
    }
    let inherited_head = if !matches!(workspace, WorkspacePlan::Inherit) {
        None
    } else {
        workspace::git(path, &["rev-parse", "HEAD"]).ok()
    };
    let can_inherit = matches!(workspace, WorkspacePlan::Inherit)
        && !incomplete_preparation
        && !expected_source_head.is_empty()
        && inherited_head.as_deref().is_some_and(|head| {
            (!job.parent_heads.is_empty() && job.parent_heads.iter().any(|parent| parent == head)
                || job.execution.workspace_lineage.len() > 1 && job.parent_heads.is_empty())
                && job.parent_heads.iter().all(|parent| {
                    workspace::git(path, &["merge-base", "--is-ancestor", parent, head]).is_ok()
                })
                && workspace::git(
                    path,
                    &["merge-base", "--is-ancestor", expected_source_head, head],
                )
                .is_ok()
        })
        && workspace::repository_status(path, &exclusions).is_ok_and(|status| status.is_empty())
        && workspace::git(path, &["rev-parse", "-q", "--verify", "MERGE_HEAD"]).is_err()
        // A head that still tracks a managed scope (an older Merger could commit
        // it) must be recomposed from the clean base instead of inherited.
        && workspace::has_tracked_scoped(path, &exclusions).is_ok_and(|tracked| !tracked);
    let before = if let Some(head) = preserved_head.as_ref().or(adopted_feedback_head.as_ref()) {
        // A failed import can leave a host snapshot ahead of its ready marker.
        // Only try to finish that snapshot, never seal ordinary in-progress
        // commits. Recovery verifies the binding, ancestry, view and tree;
        // native launch still requires a valid marker.
        if crate::workspace_view::is_bound(path)
            && crate::workspace_view::validate_ready(path, &repository).is_err()
            && workspace::git(path, &["show", "-s", "--format=%B", head])?
                .starts_with("snapshot\n\nworkspace-view:")
        {
            workspace::recover_snapshot_readiness(path, &repository, head, &exclusions)?;
        }
        head.clone()
    } else if can_inherit {
        inherited_head.unwrap_or_else(|| execution_before.to_string())
    } else if source_tree {
        String::new()
    } else {
        crate::activity::set_prepare_phase(&job.run_id, &job.execution.id, "compose");
        workspace::prepare_with_checkout_gate(
            &repository,
            path,
            execution_before,
            &input_heads,
            expected_source_head,
            Some(&job.run_id),
            &exclusions,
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
                crate::graph_merge::resolve_with_merger_for_node_revision(
                    path,
                    &job.task,
                    &job.config,
                    root,
                    job.execution.revision,
                    job.execution.attempt,
                    &format!("merge:{}", job.execution.node),
                    crate::graph_merge::MergerConflicts::GIT,
                    &exclusions,
                    &mut on_merger_event,
                )?;
                Ok(())
            },
        )
        .map_err(|error| {
            let error = ExecutionFailure::from(error);
            ExecutionFailure::new(
                error.kind(),
                format!("Cannot compose Graph workspace {}: {error}", path.display()),
            )
        })?
    };
    if !reused && !crate::workspace_view::is_bound(path) {
        if let Some(source) = &job.copy_from_workspace {
            crate::activity::set_prepare_phase(&job.run_id, &job.execution.id, "copy");
            workspace::copy_ordinary_files(Path::new(source), path, &exclusions, root)?;
        }
    }
    let environment_input = if let Some(store) = &environments {
        Some(
            store.prepare(
                path,
                selected_environment
                    .as_ref()
                    .ok_or("Missing managed environment input")?,
                &job.execution.id,
                &before,
                vec![],
                preserve_failed_environment,
                job.history_edit || !reused || incomplete_preparation,
            )?,
        )
    } else {
        None
    };
    on_prepared(before.clone())?;
    if let Some(source) = session.fork() {
        let source_dir = crate::session_branch::files::node_directory(root, &source.id)?;
        // Synthetic agents can omit Pi history, never substitute damaged evidence.
        let synthetic = cfg!(feature = "fixture") && !job.history_edit && job.edit_seal.is_none()
            && crate::session_branch::find_session_path(&source_dir, &source.session_id)?.is_none();
        if !synthetic {
            let access = crate::process_control::session_access(&job.execution.session_id)?;
            let _gate = access.lock().map_err(|error| error.to_string())?;
            crate::process_control::check_current_owner_stop()?;
            crate::session_branch::fork_session_checked(
                &source_dir,
                &source.session_id,
                Path::new(&source.worktree),
                &crate::session_branch::files::node_directory(root, &job.execution.id)?,
                &job.execution.session_id,
                path,
                job.edit_seal.as_ref(),
            )?;
        }
    } else if let Some(seal) = &job.edit_seal {
        // Preparation may be long. Recheck the admitted writer before
        // handing the replacement to Pi, including for synthetic agents.
        let owner = session.origin().ok_or("Missing edited Pi session")?;
        crate::session_branch::verify_edited_session(
            &crate::session_branch::files::node_directory(root, owner)?,
            &job.execution.session_id,
            path,
            seal,
        )?;
    } else if input == InputPlan::RecoverInitial {
        // Preparation can race the appearance of history in a previously
        // empty slot. Never deliver a fresh opening to that conversation.
        let owner = session.origin().unwrap_or(&job.execution.id);
        let dir = crate::session_branch::files::node_directory(root, owner)?;
        if crate::session_branch::find_session_path(&dir, &job.execution.session_id)?.is_some() {
            return Err("Pi session appeared during initial recovery".into());
        }
    }
    // Capture the exact pre-input session boundary after forking and before
    // launch, which can fail without delivering the turn.
    feedback_continuation::record_feedback_input(root, job)?;
    let mut execution_view = job.execution.clone();
    execution_view.input = environment_input.clone();
    let mut on_output = on_output;
    let prompt = engine::feedback_input::prompt(&job.task, job.feedback_delivery_id.as_deref());
    let output = engine::execute(
        &job.run_id,
        &job.config,
        &execution_view,
        engine::PiPrompt { text: &prompt, literal_slash: job.literal_slash },
        job.feedback_source,
        job.agent_kind,
        session.origin(),
        input == InputPlan::Continue,
        input == InputPlan::RecoverInitial,
        job.images.as_deref(),
        root,
        &mut on_output,
    )?;
    // A malformed verdict is a protocol error, not a node failure: push a
    // bounded repair turn into this node's own session and let it restate the
    // verdict before completion is committed. Exhausted repairs still fail
    // closed with the protocol error inside finish.
    let output = if job.feedback_source {
        engine::repair_feedback_verdict(
            &job.run_id,
            &job.config,
            &execution_view,
            job.agent_kind,
            output,
            session.origin(),
            root,
            &mut on_output,
        )?
    } else {
        output
    };
    let settlement_started = std::time::Instant::now();
    let mut completion = completion::NodeCompletion::new(
        &job.run_id,
        &job.execution.id,
        &job.execution.node,
        &mut on_output,
    );
    completion.run("verify", || {
        if !source_tree {
            workspace::verify_prepared_ancestor(path, &before)?;
            // The agent may have staged a managed scope itself. Untrack it
            // without changing the live files before recording the result.
            workspace::unstage_scoped(path, &exclusions)?;
        }
        Ok(())
    })?;
    let environment_result_input = completion.run("discovery", || {
        if let (Some(store), Some(input)) = (&environments, &environment_input) {
            let discovered = store.discover(
                path,
                input,
                &root.join("sessions").join(
                    session.origin().unwrap_or(&job.execution.id),
                ),
            )?;
            exclusions.extend(store.exclusions(&discovered.launch_ref)?);
            Ok(Some(discovered))
        } else {
            Ok(None)
        }
    })?;
    let head = completion.run("snapshot", || {
        if let Some(config) = &job.config.environment {
            config.check_tracked(path)?;
        }
        if source_tree {
            // Source execution never creates Git snapshots.
            Ok(String::new())
        } else if environments.is_some() {
            workspace::snapshot_node_scoped(
                path,
                &repository,
                &job.execution.node,
                Some(&job.run_id),
                &exclusions,
            )
        } else {
            workspace::snapshot_node_for_run(
                path,
                &repository,
                &job.execution.node,
                Some(&job.run_id),
            )
        }
    })?;
    completion.run("file_changes", || {
        if !head.is_empty() && !before.is_empty() {
            crate::file_changes::record_git_commit_changes(
                &job.run_id,
                &job.execution.id,
                &job.execution.node,
                path,
                &repository,
                &before,
                &head,
            );
        }
        Ok(())
    })?;
    completion.run("environment", || {
        if let (Some(store), Some(input)) = (&environments, &environment_result_input) {
            store.prove_accelerator(&repository, path, input)?;
            store.seal(path, input, &head, vec![])?;
        }
        Ok(())
    })?;
    if let Some(record) = workspace::commit_summary_record(path, &before, &head) {
        on_output(record);
    }
    if trace_enabled() {
        eprintln!("[Pi^n] [Worker] execution={} worker_settlement_ms={}",
            job.execution.id, settlement_started.elapsed().as_millis());
    }
    Ok((head, output))
}
