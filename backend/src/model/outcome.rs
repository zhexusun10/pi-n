//! One decision for the same committed turn, whether observed live or
//! replayed after a restart. A delivered graph can still owe the Planner
//! a review. A proposal awaiting approval has not delivered a result.
use super::{
    AcceptanceStatus, EventKind, PlannerProjection, ReviewStatus, RunActivityFacts, RunPhase,
    Snapshot,
};
use serde::Serialize;
use ts_rs::TS;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
pub(crate) enum TurnStatus {
    Pending,
    AwaitingApproval,
    Completed,
    Failed,
    Stopped,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
pub(crate) struct TurnOutcome {
    pub status: TurnStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(type = "number", optional)]
    pub sequence: Option<i64>,
}

impl EventKind {
    /// The outbox reserves the same event that the projection can settle.
    /// Renames, passive messages and bookkeeping never mint a new turn.
    pub(crate) fn turn_evidence(&self) -> bool {
        use EventKind::*;
        matches!(
            self,
            Settled
                | PublicationCompleted { .. }
                | PublicationFailed { .. }
                | Finished { .. }
                | Failed { .. }
                | MergerFinished { .. }
                | MergerFailed { .. }
                | PlanningFailed { .. }
                | PlannerTurnAborted { .. }
                | StopRequested
                | ExecutionStopRequested { .. }
                | Created { .. }
                | GraphRevised { .. }
                | PlannerReviewFinished { .. }
                | ResultExecutionFinished { .. }
                | ResultExecutionFailed { .. }
        )
    }
}

impl Snapshot {
    /// Planner-only cancellation belongs to the live owner or its recorded
    /// outbox candidate. It must never be inferred from a worker failure.
    pub(crate) fn turn_outcome(
        &self,
        planner: &PlannerProjection<'_>,
        activity: RunActivityFacts,
        planner_stop: bool,
    ) -> TurnOutcome {
        use RunPhase as P;
        use TurnStatus::*;
        let evidence = self
            .review_history
            .read(&self.events)
            .turn_event
            .and_then(|index| self.events.get(index));
        let event = evidence.map(|event| &event.kind);
        let stopped_planner = evidence
            .and_then(|e| e.planning_summary())
            .is_some_and(|turn| turn.stopped_by_user && turn.status.as_deref() == Some("failed"));
        let stopped_direct = self.plan_type.as_deref() == Some("serial")
            && self.executions.last().is_some_and(|e| {
                e.status == "failed" && self.execution_stop_requests.contains(&e.id)
            });
        let status = if activity.has_active_executions()
            || activity.publishing
            || self.phase == P::LaunchingResult
        {
            Pending
        } else if planner_stop || stopped_planner || self.stop_requested || stopped_direct {
            Stopped
        } else if activity.planner_running || self.pending_planner_edit().is_some() {
            Pending
        } else if matches!(
            event,
            Some(
                EventKind::PlanningFailed { .. }
                    | EventKind::PlannerTurnAborted { .. }
                    | EventKind::ResultExecutionFailed { .. }
            )
        ) {
            Failed
        } else {
            match self.phase {
                P::NeedsAttention | P::PublicationFailed | P::PlanningFailed | P::Failed => Failed,
                P::Paused
                    if matches!(
                        event,
                        Some(EventKind::Failed { .. } | EventKind::PublicationFailed { .. })
                    ) =>
                {
                    Failed
                }
                P::Followup
                    if self.scheduling_in_progress()
                        || self
                            .nodes
                            .values()
                            .any(|node| matches!(node.status.as_str(), "waiting" | "dirty")) =>
                {
                    Pending
                }
                P::Completed | P::Followup | P::AwaitingApproval
                    if planner.completion_error().is_some() =>
                {
                    match planner.review.map(|r| r.status) {
                        Some(
                            ReviewStatus::Running
                            | ReviewStatus::Report(
                                AcceptanceStatus::Pending | AcceptanceStatus::ChangesRequested,
                            ),
                        ) => Pending,
                        _ => Failed,
                    }
                }
                P::AwaitingApproval if self.plan_type.as_deref() != Some("serial") => {
                    AwaitingApproval
                }
                P::Completed | P::Followup
                    if matches!(
                        event,
                        Some(EventKind::Failed { .. } | EventKind::MergerFailed { .. })
                    ) =>
                {
                    Failed
                }
                P::Completed | P::Followup => Completed,
                _ => Pending,
            }
        };
        TurnOutcome {
            status,
            sequence: evidence
                .filter(|_| status != Pending)
                .map(|event| event.sequence),
        }
    }
}
