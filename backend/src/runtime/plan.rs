//! Admission chooses execution intent once. A cloned job owns the same plan,
//! never a Pi process, filesystem lease or open environment store.
use super::*;
use crate::environment::CompositeResult;
use crate::scheduler::batch::DispatchTarget;

#[derive(Clone)]
pub(crate) struct ExecutionPlan {
    pub(super) session: SessionPlan,
    pub(super) input: InputPlan<input::Dispatch>,
    pub(super) workspace: WorkspacePlan,
    pub(crate) environment: EnvironmentPlan,
    pub(super) launch: LaunchRequirement,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum LaunchRequirement {
    Standard,
    Home,
    Saved,
}

#[derive(Clone)]
pub(super) enum SessionPlan {
    New,
    Existing(String),
    Fork(Box<Execution>),
}

impl SessionPlan {
    pub(super) fn origin(&self) -> Option<&str> {
        match self {
            Self::Existing(id) => Some(id),
            _ => None,
        }
    }

    pub(super) fn fork(&self) -> Option<&Execution> {
        match self {
            Self::Fork(source) => Some(source),
            _ => None,
        }
    }
}

/// The recovery decision precedes turn allocation. Bind the channel and
/// immutable turn ID without adding a second continuation/recovery flag.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum InputPlan<T> {
    Prompt(T),
    RecoverInitial(T),
    Continue,
}

impl<T> InputPlan<T> {
    pub(super) fn try_map<U>(self, turn: impl FnOnce(T) -> Result<U, String>) -> Result<InputPlan<U>, String> {
        Ok(match self {
            Self::Prompt(input) => InputPlan::Prompt(turn(input)?),
            Self::RecoverInitial(input) => InputPlan::RecoverInitial(turn(input)?),
            Self::Continue => InputPlan::Continue,
        })
    }

    pub(super) fn turn(&self) -> Option<&T> {
        match self {
            Self::Prompt(turn) | Self::RecoverInitial(turn) => Some(turn),
            Self::Continue => None,
        }
    }
}

#[derive(Clone)]
pub(crate) struct EnvironmentPlan {
    pub(crate) selected: Option<CompositeResult>,
    pub(crate) sources: Vec<CompositeResult>,
    pub(crate) previous: Option<CompositeResult>,
    pub(crate) previous_launch: Option<String>,
    pub(crate) preserve_failed: bool,
}

#[derive(Clone)]
pub(super) enum WorkspacePlan {
    Source(engine::AgentKind),
    Compose,
    Inherit,
    Retain(Box<Execution>),
}

impl WorkspacePlan {
    pub(super) fn resolve(
        path: &Path,
        repository: &Path,
        target: DispatchTarget,
        retained: Option<Execution>,
        inherit: bool,
    ) -> Result<Self, String> {
        let plan = match (target, retained) {
            (DispatchTarget::Private, Some(previous)) => Self::Retain(Box::new(previous)),
            (DispatchTarget::Private, None) if inherit => Self::Inherit,
            (DispatchTarget::Private, None) => Self::Compose,
            (_, Some(_)) => return Err("Cannot reassign a preserved private workspace to source".into()),
            (DispatchTarget::Serial, None) => Self::Source(engine::AgentKind::Serial),
            (DispatchTarget::SharedSource, None) => Self::Source(engine::AgentKind::Node),
        };
        plan.validate_path(path, repository)?;
        Ok(plan)
    }

    /// Paths and directory links can change after admission. Validate the
    /// original decision at worker launch; never infer a different placement.
    pub(super) fn validate_path(&self, path: &Path, repository: &Path) -> Result<(), String> {
        let exact_source = path == repository;
        let in_source = exact_source || crate::path_identity::same_path(path, repository);
        match self {
            Self::Source(_) if in_source => Ok(()),
            Self::Source(_) => Err("Source execution requires the bound project directory".into()),
            _ if exact_source => Err("Private Graph job cannot execute in the source directory".into()),
            _ if in_source => Err("Graph workspace resolves to the source directory; an isolated workspace is required".into()),
            _ => workspace::check_private_slot(path),
        }
    }
}

impl Job {
    pub fn session_origin(&self) -> Option<&str> {
        self.plan.session.origin()
    }

    pub fn fork_source(&self) -> Option<&Execution> {
        self.plan.session.fork()
    }

    pub fn recovers_initial(&self) -> bool {
        matches!(self.plan.input, InputPlan::RecoverInitial(_))
    }

    pub fn in_source(&self) -> bool {
        matches!(self.plan.workspace, WorkspacePlan::Source(_))
    }

    pub fn inherits_workspace(&self) -> bool {
        matches!(self.plan.workspace, WorkspacePlan::Inherit)
    }

    pub fn retained_workspace(&self) -> Option<&Execution> {
        match &self.plan.workspace {
            WorkspacePlan::Retain(previous) => Some(previous),
            _ => None,
        }
    }

    pub(super) fn agent_kind(&self) -> engine::AgentKind {
        match self.plan.workspace {
            WorkspacePlan::Source(kind) => kind,
            _ => engine::AgentKind::Node,
        }
    }

    pub(super) fn requires_launch(&self) -> bool {
        self.plan.launch != LaunchRequirement::Standard
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_alias_is_accepted_and_private_alias_is_rejected() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        std::fs::create_dir_all(&source).unwrap();
        let alias = temp.path().join("alias");
        crate::path_safety::directory_link(&source, &alias);
        assert!(matches!(
            WorkspacePlan::resolve(&alias, &source, DispatchTarget::SharedSource, None, false),
            Ok(WorkspacePlan::Source(engine::AgentKind::Node))
        ));
        let error = WorkspacePlan::resolve(&alias, &source, DispatchTarget::Private, None, false)
            .err().unwrap();
        assert!(error.contains("resolves to the source directory"), "{error}");
        let private = temp.path().join("private");
        let plan = WorkspacePlan::resolve(&private, &source, DispatchTarget::Private, None, true).unwrap();
        crate::path_safety::directory_link(&source, &private);
        assert!(plan.validate_path(&private, &source).unwrap_err().contains("resolves to the source"));
        assert!(matches!(plan, WorkspacePlan::Inherit));
    }

    #[test]
    fn a_source_target_cannot_adopt_a_preserved_private_slot() {
        let previous = serde_json::from_value(serde_json::json!({
            "id": "attempt", "node": "worker", "sessionId": "session", "revision": 1, "attempt": 1,
            "worktree": "slot", "before": "head", "status": "failed", "startedAt": 1
        })).unwrap();
        let path = Path::new("source");
        let error = WorkspacePlan::resolve(path, path, DispatchTarget::SharedSource, Some(previous), false)
            .err().unwrap();
        assert!(error.contains("preserved private workspace"));
    }

    #[test]
    fn continuation_never_allocates_a_turn_and_recovery_keeps_its_identity() {
        let plan = InputPlan::<()>::Continue.try_map::<u8>(|_| panic!("allocated a turn")).unwrap();
        assert_eq!(plan, InputPlan::Continue);
        let recovered = InputPlan::RecoverInitial(17).try_map(Ok).unwrap();
        assert_eq!(recovered, InputPlan::RecoverInitial(17));
    }
}
