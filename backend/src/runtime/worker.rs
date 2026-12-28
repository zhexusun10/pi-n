//! Run one admitted node. Resource limits and the device lease span checkout,
//! Pi and settlement. Only a committed Prepared may bind the session; only a
//! completed Pi turn may seal the workspace.
use super::*;

mod checkout;
mod managed;
mod session;
mod settlement;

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
    on_output: impl FnMut(String),
    on_prepared: impl FnOnce(String) -> Result<(), String>,
) -> NodeResult {
    perform_with_merger(
        job, root, on_output,
        |head| on_prepared(head).map_err(Into::into),
        |_| Err("Merger event sink is unavailable".into()),
    )
}

pub fn perform_with_merger(
    job: &Job,
    root: &Path,
    on_output: impl FnMut(String),
    on_prepared: impl FnOnce(String) -> Result<(), ExecutionFailure>,
    on_merger_event: impl FnMut(EventKind) -> Result<(), String>,
) -> NodeResult {
    if job.requires_launch() {
        return Err("A bound Pi launch requires its Run owner".into());
    }
    perform_dispatched(job, root, on_output, on_prepared, on_merger_event,
        #[cfg(not(feature = "fixture"))] || unreachable!("non-workbench job"),
    )
}

pub(crate) fn perform_dispatched(
    job: &Job,
    root: &Path,
    mut on_output: impl FnMut(String),
    on_prepared: impl FnOnce(String) -> Result<(), ExecutionFailure>,
    on_merger_event: impl FnMut(EventKind) -> Result<(), String>,
    #[cfg(not(feature = "fixture"))]
    take_launch: impl FnOnce() -> Result<engine::LaunchBinding, ExecutionFailure>,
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
        let repository = resolve_repository(root, &job.config)?;
        let work = Work {
            job, root, repository: &repository, path: Path::new(&job.execution.worktree),
        };
        let prepared = work.prepare(on_merger_event, on_prepared)?;
        let turn = prepared.bind_writer()?;
        let answer = turn.run(
            &mut on_output,
            #[cfg(not(feature = "fixture"))] take_launch,
        )?;
        answer.settle(&mut on_output)
    })
}

struct Work<'a> {
    job: &'a Job,
    root: &'a Path,
    repository: &'a Path,
    path: &'a Path,
}

/// Physical observations, not another placement decision. A retained slot
/// may contain dirty work and must never take the composition path.
enum Slot {
    Fresh,
    Existing,
    Incomplete,
    Retained(String),
}

impl Slot {
    fn reused(&self) -> bool { !matches!(self, Self::Fresh) }
    fn incomplete(&self) -> bool { matches!(self, Self::Incomplete) }
}

struct Prepared<'a> {
    work: Work<'a>,
    before: String,
    exclusions: Vec<String>,
    environment: Option<managed::PreparedEnvironment>,
}

struct Answer<'a> {
    prepared: Prepared<'a>,
    output: String,
}

impl<'a> Work<'a> {
    fn prepare(
        self,
        on_merger_event: impl FnMut(EventKind) -> Result<(), String>,
        on_prepared: impl FnOnce(String) -> Result<(), ExecutionFailure>,
    ) -> Result<Prepared<'a>, ExecutionFailure> {
        self.job.plan.workspace.validate_path(self.path, self.repository)?;
        let selected = managed::open(&self)?;
        let slot = checkout::inspect(&self, selected.as_ref())?;
        let (checked, exclusions) = managed::preflight(&self, &slot, selected)?;
        let before = checkout::materialize(
            &self, slot, checked.as_ref(), &exclusions, on_merger_event,
        )?;
        let environment = checked.map(|env| env.prepare(&self, &before)).transpose()?;

        // A refusal here must not fork a transcript, record a feedback
        // boundary or consume the Run's one-shot launch.
        on_prepared(before.clone())?;
        Ok(Prepared { work: self, before, exclusions, environment })
    }
}
