//! One decision for the same committed turn, whether observed live or
//! replayed after a restart. A background Planner may propose more work;
//! its own success or failure is not evidence about the delivered work.
use super::{
    Event, EventKind, FailureKind, PlanningSummary,
    RunActivityFacts, RunPhase, Snapshot,
};
use serde::Serialize;
use ts_rs::TS;

pub(super) mod history;

wire_enum! {
    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
    #[serde(rename_all = "snake_case")]
    pub(crate) enum TurnStatus {
        Pending,
        AwaitingApproval,
        Completed,
        Failed,
        Stopped,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
pub(crate) struct TurnOutcome<'a> {
    pub status: TurnStatus,
    // Private adapters need the accepted cause even when Settled owns the
    // sequence. The browser already gets failureKind on the attempt.
    #[serde(skip)]
    #[ts(skip)]
    pub worker_failure: Option<FailureKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(type = "number", optional)]
    pub sequence: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, inline)]
    notification: Option<Notification<'a>>,
}

/// Only this optional field authorizes a completion notification. Its key
/// is (Run, sequence); lack of a source never authorizes a transcript search.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
struct Notification<'a> {
    #[ts(type = "number")]
    sequence: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, inline)]
    source: Option<Reply<'a>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Reply<'a> {
    Planning {
        #[serde(rename = "planningId")]
        planning_id: &'a str,
    },
    Execution {
        #[serde(rename = "executionId")]
        execution_id: &'a str,
    },
}

impl EventKind {
    /// The outbox reserves the same event that the projection can settle.
    /// Renames, passive messages and bookkeeping never mint a new turn.
    pub(crate) fn turn_evidence(&self, run_stopped: bool) -> bool {
        use EventKind::*;
        // A background draft and its closing event are not a second user
        // turn. Only an approval gate or an explicit Run stop takes over.
        match self {
            GraphRevised { planning, .. } => return planning.review.is_none(),
            PlannerReviewFinished { planning, approval_required } =>
                return *approval_required || (run_stopped && planning.stopped_by_user),
            _ => {}
        }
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
                | Created { .. }
                | ResultExecutionFinished { .. }
                | ResultExecutionFailed { .. }
        )
    }
}

impl Snapshot {
    /// Use the committed outcome for browser, headless, and Hook consumers.
    /// A cancellation arriving during teardown cannot change a terminal event.
    pub(crate) fn turn_outcome(
        &self,
        activity: RunActivityFacts,
    ) -> TurnOutcome<'_> {
        use RunPhase as P;
        use TurnStatus::*;
        let history = self.indexes.review_history.read(&self.events);
        let turn = &history.turn;
        let evidence = turn.evidence(self);
        let event = evidence.map(|e| &e.kind);
        // Settled can own the sequence without replacing an accepted
        // attempt's failure. A failure before Started has no attempt.
        let failure = event.and_then(|kind| turn.worker_failure(self, kind));
        let worker_failure = failure.is_some()
            || matches!(event, Some(EventKind::Failed { execution_id: None, .. }));
        let summary = evidence.and_then(Event::planning_summary);
        let stopped_planner = summary
            .is_some_and(|p| p.stopped_by_user && p.status.as_deref() == Some("failed"));
        let background = self.phase == P::Planning && self.mode.compile_view().review_graph.is_some()
            && self.approved() && self.all_nodes_completed();
        let status = if activity.has_active_executions() || activity.publishing
            || (activity.planner_running && !background) || self.phase == P::LaunchingResult
            || self.pending_planner_edit().is_some()
        {
            Pending
        } else if stopped_planner || failure == Some(FailureKind::UserStopped) {
            Stopped
        } else if matches!(event, Some(EventKind::PlanningFailed { .. }
            | EventKind::PlannerTurnAborted { .. } | EventKind::ResultExecutionFailed { .. }
            | EventKind::PublicationFailed { .. })) || (self.stop_requested && worker_failure)
        {
            Failed
        } else if self.stop_requested || (turn.cut.is_some() && evidence.is_none()) {
            // A request is a scheduling fence, not proof of process exit.
            Pending
        } else {
            match self.phase {
                P::NeedsAttention | P::PublicationFailed | P::PlanningFailed | P::Failed => Failed,
                P::Paused | P::Completed | P::Followup if worker_failure => Failed,
                P::Followup if self.scheduling_in_progress()
                    || self.nodes.values().any(|n| n.status.ready()) => Pending,
                P::Planning if background => Completed,
                P::AwaitingApproval if self.awaiting_approval() => AwaitingApproval,
                P::Completed | P::Followup => Completed,
                _ => Pending,
            }
        };
        let sequence = match status {
            Pending => None,
            AwaitingApproval => self.approval_sequence(),
            _ => evidence.map(|e| e.sequence).filter(|&s| s > 0),
        };
        // A phase from a partial snapshot is never terminal evidence.
        let status = if sequence.is_some() { status } else { Pending };
        let notification = sequence.and_then(|sequence| {
            if !self.has_version() || !matches!(status, Completed | AwaitingApproval) {
                return None;
            }
            let source = turn.reply.and_then(|i| {
                let answer = &self.events[i];
                if status == AwaitingApproval {
                    // Only the proposal that owns this sequence can request
                    // approval. Later settings changes never rewrite it.
                    let manual = match &answer.kind {
                        EventKind::Created { config, .. } => !config.auto_approve,
                        EventKind::GraphRevised { planning, .. } => planning.draft_auto_approve == Some(false),
                        EventKind::PlannerReviewFinished { approval_required, .. } => *approval_required,
                        _ => false,
                    };
                    if answer.sequence != sequence || !manual {
                        return None;
                    }
                }
                self.reply(answer, status)
            });
            // Delivery without agent output can still be announced, but
            // a bare Settled, imported draft or edit is not a new answer.
            (source.is_some() || (status == Completed && turn.delivered))
                .then_some(Notification { sequence, source })
        });
        TurnOutcome {
            status, sequence, notification,
            worker_failure: failure.filter(|_| matches!(status, Failed | Stopped)),
        }
    }

    fn reply<'a>(&'a self, event: &'a Event, status: TurnStatus) -> Option<Reply<'a>> {
        if let Some(plan) = event.planning_summary() {
            let id = event.planner_id()?;
            return (PlanningSummary::valid_id(id) && plan.planning_id == id
                && plan.run_id.as_ref().is_none_or(|run| run == &self.run_id)
                && plan.status.as_deref() == Some("success"))
                .then_some(Reply::Planning { planning_id: id });
        }
        let (execution_id, attempts) = match &event.kind {
            EventKind::Finished { execution_id, .. } => (execution_id, &self.executions),
            EventKind::MergerFinished { execution_id, .. } => (execution_id, &self.mode.compile_view().mergers),
            _ => return None,
        };
        (status == TurnStatus::Completed && PlanningSummary::valid_id(execution_id)
            && !self.superseded_execution_ids.contains(execution_id)
            && attempts.iter().rev().any(|e| e.id == *execution_id && e.status == "completed"))
            .then_some(Reply::Execution { execution_id })
    }
}
