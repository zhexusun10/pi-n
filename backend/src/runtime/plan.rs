//! Admission owns these choices; workers borrow them after checking the public
//! dispatch record again, before any workspace mutation.
//! Session history, turn input and physical workspace ownership are independent:
//! a feedback recheck may fork a session onto a completely fresh workspace.
use super::*;

#[derive(Clone, Copy)]
pub(super) enum SessionPlan<Id, Source> {
    New,
    Existing(Id),
    Fork(Source),
}

impl<'a> SessionPlan<&'a str, &'a Execution> {
    pub(super) fn origin(self) -> Option<&'a str> {
        match self {
            Self::Existing(id) => Some(id),
            _ => None,
        }
    }
    pub(super) fn fork(self) -> Option<&'a Execution> {
        match self {
            Self::Fork(source) => Some(source),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum InputPlan {
    Prompt,
    RecoverInitial,
    Continue,
}

pub(super) enum WorkspacePlan<Previous> {
    Source,
    Compose,
    Inherit,
    Retain(Previous),
}

pub(super) struct ExecutionPlan<'a> {
    pub(super) session: SessionPlan<&'a str, &'a Execution>,
    pub(super) input: InputPlan,
    pub(super) workspace: WorkspacePlan<&'a Execution>,
    pub(super) environment: Option<crate::environment::Environments>,
}

impl Job {
    pub(super) fn execution_plan(
        &self,
        root: &Path,
        repository: &Path,
    ) -> Result<ExecutionPlan<'_>, String> {
        let session = match (
            self.resume_execution_id.as_deref(),
            self.session_fork.as_ref(),
        ) {
            (Some(_), Some(_)) => return Err("Cannot both resume and fork a Pi session".into()),
            (Some(id), None) => SessionPlan::Existing(id),
            (None, Some(source)) => SessionPlan::Fork(source),
            (None, None) => SessionPlan::New,
        };
        let input = match (self.is_continuation(), self.initial_recovery) {
            (true, true) => return Err("Cannot continue an unstarted Pi turn".into()),
            (true, false) => InputPlan::Continue,
            (false, true) => InputPlan::RecoverInitial,
            _ => InputPlan::Prompt,
        };
        let workspace = WorkspacePlan::resolve(
            Path::new(&self.execution.worktree),
            repository,
            self.source_direct || self.agent_kind == engine::AgentKind::Serial,
            self.preserved_workspace.as_ref(),
            self.inherit_workspace && !self.history_edit,
        )?;
        let environment = self
            .config
            .environment
            .as_ref()
            .map(|policy| crate::environment::Environments::new(root, &self.run_id, policy))
            .transpose()?;
        Ok(ExecutionPlan {
            session,
            input,
            workspace,
            environment,
        })
    }
}

impl<Previous> WorkspacePlan<Previous> {
    pub(super) fn resolve(
        path: &Path,
        repository: &Path,
        source: bool,
        retained: Option<Previous>,
        inherit: bool,
    ) -> Result<Self, String> {
        let exact_source = path == repository;
        let workspace = if exact_source || crate::path_identity::same_path(path, repository) {
            if !source {
                return Err(if exact_source {
                    "Private Graph job cannot execute in the source directory".into()
                } else {
                    "Graph workspace resolves to the source directory; an isolated workspace is required".into()
                });
            }
            if retained.is_some() {
                return Err("Cannot reassign a preserved private workspace to source".into());
            }
            WorkspacePlan::Source
        } else if source {
            return Err("Source execution requires the bound project directory".into());
        } else if let Some(previous) = retained {
            WorkspacePlan::Retain(previous)
        } else if inherit {
            WorkspacePlan::Inherit
        } else {
            WorkspacePlan::Compose
        };
        // Recheck at worker launch as well as admission: even a retained
        // checkout with the expected HEAD can now point at a sibling.
        if !source {
            workspace::check_private_slot(path)?;
        }
        Ok(workspace)
    }
}

#[cfg(test)]
mod tests {
    use super::WorkspacePlan;

    #[test]
    fn source_alias_is_accepted_and_private_alias_is_rejected() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        std::fs::create_dir(&source).unwrap();
        let alias = temp.path().join("alias");
        crate::path_safety::directory_link(&source, &alias);
        assert!(matches!(
            WorkspacePlan::<()>::resolve(&alias, &source, true, None, false),
            Ok(WorkspacePlan::Source)
        ));
        let error = WorkspacePlan::<()>::resolve(&alias, &source, false, None, false)
            .err()
            .unwrap();
        assert!(error.contains("resolves to the source directory"), "{error}");
        assert!(WorkspacePlan::<()>::resolve(&alias, &source, true, Some(()), false)
            .err()
            .unwrap()
            .contains("preserved private workspace"));
    }
}
