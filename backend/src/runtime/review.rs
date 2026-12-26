//! Planner review is owed for the newest delivered graph execution. A
//! reservation is read-only until its Planner attempt commits alongside it.
use super::*;

pub(crate) struct ReviewTarget {
    run: String,
    execution: String,
    seen: i64,
}

impl ReviewTarget {
    pub(crate) fn is_current(&self, runtime: &Runtime) -> bool {
        let state = &runtime.state;
        self.run == state.run_id
            && RunDecision::Scheduling.is_current(state, self.seen)
            && state.review_candidate() == Some(self.execution.as_str())
    }
}

impl Runtime {
    pub(crate) fn review_requirements(&self) -> Result<Acceptance, String> {
        let execution = self
            .state
            .review_execution(0)
            .ok_or("No graph delivery to review")?;
        Ok(Acceptance::for_delivery(&self.state, execution))
    }

    /// Validate the admitted delivery again under the graph commit lock.
    /// A Pause followed by Continue also invalidates the old reservation.
    pub(crate) fn owns_review(&self, planning_id: &str, execution_id: &str) -> bool {
        let state = &self.state;
        let Some(start) = state.events.iter().rev().find(|event| {
            matches!(&event.kind, EventKind::PlannerReviewStarted { planning } if planning.planning_id == planning_id)
        }) else { return false };
        self.state.review_execution(0) == Some(execution_id)
            && state.planning_id.as_deref() == Some(planning_id)
            && state.review_graph.is_some()
            && state.approved
            && !state.paused
            && !state.stop_requested
            && state.nodes.values().all(|node| node.status == "completed")
            && RunDecision::Scheduling.is_current(state, start.sequence)
            && RunDecision::PlannerContinuation.is_current(state, start.sequence)
    }

    pub(crate) fn pending_review(&self) -> Option<(ReviewTarget, Config)> {
        let execution = self.state.review_candidate()?;
        Some((
            ReviewTarget {
                run: self.state.run_id.clone(),
                execution: execution.to_owned(),
                seen: self.state.event_cursor(),
            },
            self.state.effective_config()?,
        ))
    }

    /// Automatic review claims the delivery exactly once. An explicit
    /// continuation starts another attempt on an already claimed delivery.
    pub(crate) fn start_review(
        &mut self,
        planning: PlanningSummary,
        automatic: Option<&ReviewTarget>,
    ) -> Result<bool, String> {
        let eligible = match automatic {
            Some(target) => target.is_current(self),
            None => {
                self.state.ready_for_review()
                    && planning.continued_from.as_deref().is_none_or(|id| {
                        self.state.planning.as_ref().is_some_and(|previous| {
                            previous.planning_id == id
                                && previous.acceptance.as_ref().is_none_or(|review| {
                                    review.current(&self.state, id)
                                        && self.state.review_execution(0)
                                            == Some(&review.execution_id)
                                })
                        })
                    })
            }
        };
        if !eligible || planning.run_id.as_deref() != Some(self.state.run_id.as_str()) {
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
        planning.status = Some("failed".into());
        planning.error = Some("Runtime fixture has no Planner".into());
        planning.acceptance.as_mut().unwrap().status = AcceptanceStatus::Unverified;
        self.emit(EventKind::PlannerReviewFinished {
            planning,
            approval_required: false,
        })?;
        Ok(Some(config))
    }
}
