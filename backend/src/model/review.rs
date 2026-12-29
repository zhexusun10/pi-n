//! Resolve the current Planner attempt and review from one immutable Run.
//! No filesystem probes, graph compilation, goal reconstruction or event writes.
//! Delivery order is dispatch order, even when workers finish out of order.
use super::{Event, EventKind, PlanningSummary, RunDecision, RunPhase, Snapshot};
mod history;
pub use history::ReviewHistory;
use history::Owner;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReviewDelivery {
    #[serde(deserialize_with = "super::delivery_identity")]
    pub execution_id: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ContinuationError {
    Ineligible,
    NoVersion,
    MissingFailure,
    Replaced,
    MissingWorkspace,
}

/// Only a durable failed review can authorize starting without a Pi draft.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PlannerContinuation<'a> {
    Ordinary { planning_id: &'a str },
    Review { planning_id: &'a str, failed_at: i64, unstarted: bool },
}

/// A read-only decision. A later pause or a different delivery invalidates
/// the reservation before the runtime records either admission event.
pub(crate) struct ReviewTarget {
    run: String,
    pub(crate) execution: String,
    generation: i64,
    seen: i64,
}

impl ReviewTarget {
    fn matches(&self, state: &Snapshot, projection: &PlannerProjection<'_>) -> bool {
        state.observed(&self.run, self.seen)
            && projection.automatic() == Some(self.execution.as_str())
            && projection.delivery.is_some_and(|d| d.generation == self.generation)
            && RunDecision::Scheduling.is_current(state, self.seen)
    }

    pub(crate) fn is_current(&self, state: &Snapshot) -> bool {
        self.matches(state, &state.planner_projection())
    }
}

/// The execution identifies the delivered work. The generation also pins
/// the graph and inputs seen by a reservation: re-publication or a new
/// Planner question can keep the same execution ID.
#[derive(Clone, Copy)]
struct Delivery<'a> {
    execution: &'a str,
    generation: i64,
    claimed: bool,
}

/// Authorization for Planner operations only. Delivery and user-turn
/// outcomes do not depend on a background Planner attempt.
pub(crate) struct PlannerProjection<'a> {
    pub continuation: Result<PlannerContinuation<'a>, ContinuationError>,
    delivery: Option<Delivery<'a>>,
    active: Option<&'a PlanningSummary>,
}

impl<'a> PlannerProjection<'a> {
    fn automatic(&self) -> Option<&'a str> {
        self.delivery.filter(|d| !d.claimed).map(|d| d.execution)
    }

    /// Pin both the delivery generation and, for Continue, the failed
    /// attempt. Seeing the delivery alone does not authorize a later draft.
    pub(crate) fn review_current(&self, seen: i64) -> bool {
        self.delivery.is_some_and(|delivery| delivery.generation <= seen)
            && !matches!(self.continuation,
                Ok(PlannerContinuation::Review { failed_at, .. }) if failed_at > seen)
    }

    pub(crate) fn delivery_id(&self) -> Option<&'a str> {
        self.delivery.map(|delivery| delivery.execution)
    }

    pub(crate) fn allows_commit(&self, planning: &PlanningSummary) -> bool {
        self.active.is_some_and(|owner| {
            owner.planning_id == planning.planning_id && owner.review == planning.review
                && owner.run_id == planning.run_id
        })
    }
}

impl PlanningSummary {
    fn review_execution(&self) -> Option<&str> {
        self.review.as_ref().map(|delivery| delivery.execution_id.as_str())
    }

    pub(crate) fn fail(&mut self, message: impl Into<String>) {
        self.status = Some("failed".into());
        self.error = Some(message.into());
    }

    pub(crate) fn valid_id(id: &str) -> bool {
        !id.is_empty()
            && id.len() <= 128
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    }
}

impl Snapshot {
    pub(super) fn all_nodes_completed(&self) -> bool {
        self.nodes.values().all(|node| node.status == crate::model::NodePhase::Completed)
    }

    pub(crate) fn result_writer_active(&self) -> bool {
        self.phase == RunPhase::LaunchingResult
            || self
                .mode.compile_view().published.execution
                .as_ref()
                .is_some_and(|e| e.status == "running")
    }

    /// Shared by foreground revisions and retry hints. Physical workspace
    /// identity and retained session files are checked only during admission.
    pub(crate) fn planner_revision_blocker(&self, owner: &str) -> Option<&'static str> {
        if self.result_writer_active() {
            return Some("Wait for the published result to finish before revising the graph");
        }
        (owner.trim().is_empty()
            || self.run_id != owner
            || self.plan_type() != Some("graph")
            || self.mode.compile_view().config.is_none()
            || self.phase.owns_publication())
        .then_some("Graph is no longer available for revision")
    }

    pub(crate) fn review_target(&self) -> Option<ReviewTarget> {
        let projection = self.planner_projection();
        let execution = projection.automatic()?;
        Some(ReviewTarget {
            run: self.run_id.clone(),
            execution: execution.to_owned(),
            generation: projection.delivery?.generation,
            seen: self.event_cursor(),
        })
    }

    pub(crate) fn may_start_review(
        &self,
        planning: &PlanningSummary,
        automatic: Option<&ReviewTarget>,
    ) -> bool {
        let projection = self.planner_projection();
        if !self.has_version() || !PlanningSummary::valid_id(&planning.planning_id)
            || planning.run_id.as_deref() != Some(self.run_id.as_str())
            || planning.status.as_deref() != Some("running")
            || planning.review_execution().is_none_or(|id| Some(id) != projection.delivery_id())
        {
            return false;
        }
        // There are only two authorities to open a review. An omitted
        // reservation is not permission to re-review a settled delivery.
        match (automatic, planning.continued_from.as_deref()) {
            (Some(target), None) => target.matches(self, &projection),
            (None, Some(id)) => matches!(projection.continuation,
                Ok(PlannerContinuation::Review { planning_id, .. }) if planning_id == id),
            _ => false,
        }
    }

    /// Keep late summaries in trace and accounting. A rejected replay
    /// record cannot turn a closed attempt back into a live Planner or
    /// replace its verdict (even when it reuses the same ID).
    pub(crate) fn current_planning(&self) -> Option<&PlanningSummary> {
        if self.is_direct() { return None; }
        let positions = self.indexes.review_history.read(&self.events);
        if positions.turn.late_planner {
            return positions.turn.planner.and_then(|i| self.events[i].planning_summary());
        }
        self.mode.compile_view().planning.as_ref()
    }

    pub(crate) fn current_planning_id(&self) -> Option<&str> {
        if self.is_direct() { return None; }
        if self.indexes.review_history.read(&self.events).turn.late_planner {
            return self.current_planning().map(|p| p.planning_id.as_str());
        }
        self.mode.compile_view().planning_id.as_deref()
    }

    pub(crate) fn planner_projection(&self) -> PlannerProjection<'_> {
        use ContinuationError::*;
        let plan = self.current_planning();
        let mut continuation = plan.filter(|p| p.status.as_deref() == Some("failed"))
            .ok_or(Ineligible).and_then(|failed| self.planner_continuation(failed));
        let reviewing = self.mode.compile_view().review_graph.is_some();
        let delivery = self.review_delivery();
        let active = plan.filter(|p| {
            reviewing && p.status.as_deref() == Some("running")
                && self.review_owner(p).is_some_and(|event| {
                    matches!(event.kind, EventKind::PlannerReviewStarted { .. })
                        && delivery.is_some_and(|d| p.review_execution() == Some(d.execution)
                            && d.generation <= event.sequence)
                        && RunDecision::Scheduling.is_current(self, event.sequence)
                        && RunDecision::PlannerContinuation.is_current(self, event.sequence)
                })
        });
        // A manual continuation can only reopen the exact interrupted draft.
        // It is never a Run recovery action, nor inherited by another answer.
        let available = delivery.filter(|_| !reviewing && self.has_version()
            && !self.activity_facts().planner_running && !self.result_writer_active());
        if matches!(continuation, Ok(PlannerContinuation::Review { .. }))
            && !plan.is_some_and(|p| {
                available.is_some_and(|d| p.review_execution() == Some(d.execution))
                    && self.review_owner(p).is_some_and(|event|
                        matches!(event.kind, EventKind::PlannerReviewFinished { .. }))
            })
        {
            continuation = Err(Replaced);
        }
        PlannerProjection { continuation, delivery: available, active }
    }

    /// Determine which delivery a new or admitted review may refer to.
    /// A standalone follow-up has no automatic graph review of its own.
    fn review_delivery(&self) -> Option<Delivery<'_>> {
        if self.plan_type() != Some("graph")
            || !self.mode.compile_view().config.as_ref().is_some_and(|config| config.post_task_review)
            || (self.phase != RunPhase::Completed && self.mode.compile_view().review_graph.is_none())
            || !self.approved()
            || self.paused
            || self.stop_requested
            || self.activity_facts().has_active_executions()
            || !self.mode.compile_view().feedback.pending.is_empty()
            || !self.all_nodes_completed()
            || self.pending_planner_edit().is_some()
        {
            return None;
        }
        let (index, execution) = self.executions
            .iter()
            .enumerate()
            .rev()
            .find(|(_, execution)| {
                execution.status == "completed"
                    && !self.is_standalone(execution)
                    && !self.superseded_execution_ids.contains(&execution.id)
            })?;
        let history = self.indexes.review_history.read(&self.events);
        // Removing a later dispatch must not re-charge a retained predecessor.
        let claimed = history.admitted_claim.is_some_and(|position| {
            matches!(&self.events[position].kind, EventKind::SharedWorkspaceReviewRequested { execution_id }
                if self.executions[index..].iter().any(|e| e.id == *execution_id))
        });
        Some(Delivery { execution: &execution.id, generation: history.generation, claimed })
    }

    /// A later dispatch, edit or write-back retires only the projection.
    /// The original turn remains in the event log.
    fn review_owner(&self, summary: &PlanningSummary) -> Option<&Event> {
        if self.current_planning_id() != Some(&summary.planning_id)
            || summary
                .run_id
                .as_ref()
                .is_some_and(|owner| owner != &self.run_id)
        {
            return None;
        }
        let index = match self.indexes.review_history.read(&self.events).owner {
            Owner::Started(index) => index,
            Owner::Finished(index) => index,
            _ => return None,
        };
        let event = &self.events[index];
        let planning = event.planning_summary()?;
        if planning.planning_id != summary.planning_id || planning.review != summary.review
            || planning.run_id != summary.run_id || planning.status != summary.status
        {
            return None;
        }
        Some(event)
    }

    fn planner_continuation(
        &self,
        summary: &PlanningSummary,
    ) -> Result<PlannerContinuation<'_>, ContinuationError> {
        use ContinuationError::*;
        if !self.has_version() {
            return Err(NoVersion);
        }
        if self.indexes.review_history.read(&self.events).turn.late_planner {
            return Err(Replaced);
        }
        if !PlanningSummary::valid_id(&summary.planning_id)
            || summary.plan_type.as_deref() != Some("graph")
            || self.run_id.is_empty()
            || self
                .planner_revision_blocker(summary.run_id.as_deref().unwrap_or_default())
                .is_some()
            || self.mode.compile_view().planning_id.as_ref() != Some(&summary.planning_id)
        {
            return Err(Ineligible);
        }
        let failure = self
            .indexes.review_history
            .read(&self.events)
            .failure
            .and_then(|index| self.events.get(index))
            .filter(|event| {
                event.planning_summary().is_some_and(|p| {
                    p.planning_id == summary.planning_id && p.status.as_deref() == Some("failed")
                        && p.run_id == summary.run_id && p.worktree == summary.worktree
                        && p.review == summary.review && p.dispatch == summary.dispatch
                })
            })
            .ok_or(MissingFailure)?;
        if self.pending_planner_edit().is_some()
            || self.indexes.review_history.read(&self.events).turn.retired.contains(&summary.planning_id)
            || !RunDecision::PlannerContinuation.is_current(self, failure.sequence)
        {
            return Err(Replaced);
        }
        if summary.worktree.as_deref().is_none_or(str::is_empty) {
            return Err(MissingWorkspace);
        }
        match &failure.kind {
            EventKind::PlannerReviewFinished { planning, .. } => Ok(PlannerContinuation::Review {
                planning_id: &planning.planning_id,
                failed_at: failure.sequence,
                unstarted: planning.review_unstarted,
            }),
            EventKind::PlanningFailed { planning } | EventKind::PlannerTurnAborted { planning } =>
                Ok(PlannerContinuation::Ordinary { planning_id: &planning.planning_id }),
            _ => Err(MissingFailure),
        }
    }
}

#[cfg(test)]
mod tests;
