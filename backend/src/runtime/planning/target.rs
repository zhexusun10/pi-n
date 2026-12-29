//! Classify Planner work against one Run, independently of transport,
//! command tickets, process ownership and draft files.
use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PlannerTurnKind {
    New,
    InitialRetry,
    Revision,
    Review,
}

impl PlannerTurnKind {
    pub(crate) fn initial(self) -> bool {
        matches!(self, Self::New | Self::InitialRetry)
    }
}

pub(crate) enum PlannerIntent<'a> {
    Revision,
    Review,
    Continue { planning: &'a str, review_at: Option<i64> },
}

#[derive(Debug)]
pub(crate) enum PlannerTargetError {
    Unavailable(&'static str),
    Continuation(ContinuationError),
    ReviewChanged,
}

impl Snapshot {
    /// A pinned review cannot become an ordinary continuation during preflight.
    pub(crate) fn checked_planner_continuation(
        &self,
        planning: &str,
        review_at: Option<i64>,
    ) -> Result<PlannerContinuation<'_>, PlannerTargetError> {
        let view = self.planner_projection();
        let continuation = view.continuation.map_err(PlannerTargetError::Continuation)?;
        let id = match continuation {
            PlannerContinuation::Review { planning_id, .. }
            | PlannerContinuation::Ordinary { planning_id } => planning_id,
        };
        if id != planning {
            return Err(PlannerTargetError::Continuation(ContinuationError::Ineligible));
        }
        if let Some(seen) = review_at {
            if !matches!(continuation, PlannerContinuation::Review { .. })
                || !self.observed(&self.run_id, seen) || !view.review_current(seen)
            {
                return Err(PlannerTargetError::ReviewChanged);
            }
        }
        Ok(continuation)
    }

}

impl PlannerIntent<'_> {
    pub(crate) fn bind(
        self,
        state: &Snapshot,
        run: &str,
        config: &mut Config,
    ) -> Result<PlannerTurnKind, PlannerTargetError> {
        if let Some(reason) = state.planner_revision_blocker(run) {
            return Err(PlannerTargetError::Unavailable(reason));
        }
        let frozen = state.mode.compile_view().config.as_ref().filter(|current| {
            current.repository == config.repository || crate::path_identity::same_repository_binding(
                &current.repository, &config.repository,
            )
        }).ok_or(PlannerTargetError::Unavailable("Graph is no longer available for revision"))?;
        let review = match self {
            PlannerIntent::Revision => false,
            PlannerIntent::Review => true,
            PlannerIntent::Continue { planning, review_at } => matches!(
                state.checked_planner_continuation(planning, review_at)?,
                PlannerContinuation::Review { .. }
            ),
        };
        // Session-level settings stay frozen. Model and approval selections
        // remain turn-specific, including for headless callers.
        config.repository.clone_from(&frozen.repository);
        config.feedback_enabled = frozen.feedback_enabled;
        config.post_task_review = frozen.post_task_review;
        config.isolated_workspaces_enabled = frozen.isolated_workspaces_enabled;
        Ok(if !state.events.iter().any(|event| matches!(
            event.kind, EventKind::Created { .. } | EventKind::GraphRevised { .. }
        )) {
            PlannerTurnKind::InitialRetry
        } else if review {
            PlannerTurnKind::Review
        } else {
            PlannerTurnKind::Revision
        })
    }
}
