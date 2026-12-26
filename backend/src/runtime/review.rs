//! Planner review is owed for the newest delivered graph execution. A
//! reservation is read-only until its Planner attempt commits alongside it.
use super::*;

impl Runtime {
    pub(crate) fn review_requirements(&self) -> Result<Acceptance, String> {
        let execution = self
            .state
            .planner_projection()
            .delivery_id()
            .ok_or("No graph delivery to review")?;
        Ok(Acceptance::for_delivery(&self.state, execution))
    }

    pub(crate) fn pending_review(&self) -> Option<(ReviewTarget, Config)> {
        Some((self.state.review_target()?, self.state.effective_config()?))
    }

    /// Automatic review claims the delivery exactly once. An explicit
    /// continuation starts another attempt on an already claimed delivery.
    pub(crate) fn start_review(
        &mut self,
        planning: PlanningSummary,
        automatic: Option<&ReviewTarget>,
    ) -> Result<bool, String> {
        if !self.state.may_start_review(&planning, automatic) {
            return Ok(false);
        }
        let mut events = Vec::with_capacity(2);
        if let Some(target) = automatic {
            events.push(EventKind::SharedWorkspaceReviewRequested {
                execution_id: target.execution.clone(),
            });
        }
        events.push(EventKind::PlannerReviewStarted { planning });
        self.emit_outputs(events)?;
        Ok(true)
    }
}

// Runtime-only tests do not run a Planner. Finish a real review transition
// so subsequent dispatches exercise the same durable boundary as the driver.
#[cfg(test)]
impl Runtime {
    pub(crate) fn take_shared_workspace_review(&mut self) -> Result<Option<Config>, String> {
        let Some((target, config)) = self.pending_review() else {
            return Ok(None);
        };
        let mut planning = PlanningSummary {
            planning_id: Uuid::new_v4().to_string(),
            run_id: Some(self.state.run_id.clone()),
            status: Some("running".into()),
            acceptance: Some(self.review_requirements()?),
            ..Default::default()
        };
        assert!(self.start_review(planning.clone(), Some(&target))?);
        // There was no evaluator. The delivery was claimed but has no proof.
        planning.fail("Runtime fixture has no Planner");
        self.emit(EventKind::PlannerReviewFinished {
            planning,
            approval_required: false,
        })?;
        Ok(Some(config))
    }
}
