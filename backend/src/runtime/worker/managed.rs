//! Native environment preflight owns discovery and validates immutable
//! selections before checkout. Only preparation against the actual checkout
//! head produces the environment input that can be handed to Pi.
use super::{Slot, Work};
use crate::environment::{CompositeResult, EnvironmentConfig, Environments, LiveEnvironment};
use crate::model::ExecutionFailure;
use crate::workspace;

pub(super) struct Checked<'a> {
    store: Environments,
    live: LiveEnvironment<'a>,
    preserve_failed: bool,
    restore: bool,
}

pub(super) struct PreparedEnvironment {
    pub(super) store: Environments,
    pub(super) input: CompositeResult,
}

pub(super) struct Selected<'a> {
    store: Environments,
    input: &'a CompositeResult,
    policy: &'a EnvironmentConfig,
}

impl Selected<'_> {
    pub(super) fn exclusions_at(&self, path: &std::path::Path) -> Result<Vec<String>, String> {
        self.store.exclusions_at(path, &self.input.launch_ref)
    }
}

pub(super) fn with_selected<'a>(
    job: &'a super::Job,
    root: &std::path::Path,
    run: impl FnOnce(Option<Selected<'a>>) -> super::NodeResult,
) -> super::NodeResult {
    let Some(policy) = &job.config.environment else {
        return crate::process_control::with_resource_limits(Default::default(), || run(None));
    };
    #[cfg(not(feature = "fixture"))]
    if !job.in_source() && !policy.launch.state_bound() {
        return Err("Legacy in-project native state requires explicit migration/reconstruction before another agent launch; the original workspace is retained".into());
    }
    let input = job.plan.environment.selected.as_ref().ok_or("Missing managed environment input")?;
    Environments::with_execution_scope(root, &job.run_id, policy, |store| {
        run(Some(Selected { store, input, policy }))
    })
}

pub(super) fn preflight<'a>(
    work: &Work<'a>,
    slot: &Slot,
    selected: Option<Selected<'a>>,
) -> Result<(Option<Checked<'a>>, Vec<String>), String> {
    let Some(Selected { store, input, policy }) = selected else { return Ok((None, Vec::new())) };
    let Work { job, root, path, repository } = *work;
    let selection = &job.plan.environment;
    let preserve_failed = selection.preserve_failed && !slot.incomplete();

    // Remove managed scopes from the Git index without changing live bytes.
    if workspace::has_private_git(path) {
        workspace::unstage_scoped(path, &policy.exclusions())?;
    }
    if job.history_edit {
        if let Some(previous) = &selection.previous_launch {
            store.preflight_project_runtime_evidence(repository, &job.execution.before, input)?;
            store.preflight_history_result(path, input, previous)?;
        }
    }
    let live = match job.session_origin() {
        Some(previous) if preserve_failed => store.discover(path, input, &root.join("sessions").join(previous))?,
        _ => input.into(),
    };
    let mut exclusions = store.exclusions_at(path, live.launch_ref())?;
    for source in &selection.sources {
        store.validate_result(source)?;
        exclusions.extend(store.exclusions_at(path, &source.launch_ref)?);
    }
    exclusions.sort();
    exclusions.dedup();
    if policy.best_effort && input.layout.is_none() && slot.reused()
        && !slot.incomplete() && !preserve_failed
    {
        if let Some(previous) = &selection.previous {
            store.verify_view(path, previous)?;
        }
    }
    if !selection.sources.iter().any(|source| {
        source.environment_ref == input.environment_ref && source.launch_ref == input.launch_ref
    }) {
        store.validate_result(input)?;
    }
    if job.feedback_workspace.as_ref().is_some_and(|input| input.additional_sources.is_empty()) {
        store.verify_view(path, input)?;
    }
    let restore = job.history_edit || !slot.reused() || slot.incomplete();
    Ok((Some(Checked { store, live, preserve_failed, restore }), exclusions))
}

impl Checked<'_> {
    pub(super) fn feedback_exclusions(&self, execution: &str) -> Result<Vec<String>, String> {
        let result = self.store.load_record_metadata(execution, "after")?;
        self.store.validate_result(&result)?;
        self.store.exclusions(&result.launch_ref)
    }

    pub(super) fn prepare(self, work: &Work<'_>, before: &str) -> Result<PreparedEnvironment, ExecutionFailure> {
        let input = self.store.prepare(
            work.path, self.live, &work.job.execution.id, before, self.preserve_failed, self.restore,
        )?;
        Ok(PreparedEnvironment { store: self.store, input })
    }
}
