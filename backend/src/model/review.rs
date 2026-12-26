//! Resolve the current Planner attempt and review from one immutable Run.
//! No filesystem probes, graph compilation, goal reconstruction or event writes.
//! Delivery order is dispatch order, even when workers finish out of order.
use super::{
    Acceptance, AcceptanceStatus, Event, EventKind, PlanningSummary, RunDecision, Snapshot,
};
use serde::Serialize;
use ts_rs::TS;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ReviewStatus {
    Disabled,
    Legacy,
    Stale,
    Running,
    #[serde(untagged)]
    Report(AcceptanceStatus),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ReviewRetry {
    Resume,
    ContinuePlanner,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReviewState<'a> {
    pub status: ReviewStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub execution_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub planning_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub retry: Option<ReviewRetry>,
    pub blocks_completion: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ContinuationError {
    Ineligible,
    MissingFailure,
    Replaced,
    PrivateWorkspace,
    MissingWorkspace,
}

/// A read-only decision. A later pause or a different delivery invalidates
/// the reservation before the runtime records either admission event.
pub(crate) struct ReviewTarget {
    run: String,
    pub(crate) execution: String,
    seen: i64,
}

impl ReviewTarget {
    fn matches(&self, state: &Snapshot, projection: &PlannerProjection<'_>) -> bool {
        self.run == state.run_id
            && projection.pending() == Some(self.execution.as_str())
            && RunDecision::Scheduling.is_current(state, self.seen)
    }

    pub(crate) fn is_current(&self, state: &Snapshot) -> bool {
        self.matches(state, &state.planner_projection())
    }
}

/// A continuation belongs to the failed attempt. A scheduling Resume instead
/// releases a delivery for which no Planner has yet been admitted.
pub(crate) struct PlannerProjection<'a> {
    pub review: Option<ReviewState<'a>>,
    pub acceptance: Option<&'a Acceptance>,
    pub continuation: Result<&'a EventKind, ContinuationError>,
    pub delivery: Option<&'a str>,
    can_commit: bool,
    failure: Option<&'a str>,
}

impl<'a> PlannerProjection<'a> {
    /// ACP/A2A wait for review as well as delivery. A blocked verdict
    /// must never fall through to success on the strength of Run phase.
    #[cfg(any(not(feature = "fixture"), test))]
    pub(crate) fn completion_error(&self) -> Option<&'a str> {
        self.failure.or_else(|| {
            self.review
                .filter(|state| state.blocks_completion)
                .map(|_| "Piⁿ Planner has not verified this delivery")
        })
    }

    pub(crate) fn pending(&self) -> Option<&'a str> {
        self.review
            .filter(|r| r.status == ReviewStatus::Report(AcceptanceStatus::Pending))?
            .execution_id
    }

    pub(crate) fn can_resume_review(&self) -> bool {
        self.review
            .is_some_and(|review| review.retry == Some(ReviewRetry::Resume))
    }

    /// A new question has superseded the failed draft. Only an explicit
    /// Continue can request a fresh review, never a passive read or driver wake.
    pub(crate) fn recheck_request(&self) -> Option<EventKind> {
        let review = self.review?;
        if !self.can_resume_review() || self.pending().is_some() {
            return None;
        }
        Some(EventKind::PlannerReviewRetryRequested {
            execution_id: review.execution_id?.to_owned(),
        })
    }

    fn allows_start(&self, planning: &PlanningSummary) -> bool {
        self.delivery.is_some_and(|id| {
            planning
                .acceptance
                .as_ref()
                .is_some_and(|a| a.status == AcceptanceStatus::Pending && a.execution_id == id)
        }) && planning.continued_from.as_ref().is_none_or(|id| {
            matches!(self.continuation, Ok(EventKind::PlannerReviewFinished { planning, .. })
                    if planning.planning_id == *id)
        })
    }

    pub(crate) fn allows_commit(&self, planning: &PlanningSummary) -> bool {
        self.can_commit
            && self.review.is_some_and(|current| {
                current.planning_id == Some(&planning.planning_id)
                    && planning
                        .acceptance
                        .as_ref()
                        .is_some_and(|a| current.execution_id == Some(&a.execution_id))
            })
    }
}

impl PlanningSummary {
    fn review_outcome(&self) -> ReviewStatus {
        use AcceptanceStatus::*;
        match (&self.acceptance, self.status.as_deref()) {
            (Some(report), Some("success"))
                if matches!(report.status, Passed | ChangesRequested) && report.complete() =>
            {
                ReviewStatus::Report(report.status)
            }
            (None, Some("success")) => ReviewStatus::Legacy,
            _ => ReviewStatus::Report(Unverified),
        }
    }

    pub(crate) fn fail(&mut self, message: impl Into<String>) {
        self.status = Some("failed".into());
        self.error = Some(message.into());
        if let Some(report) = &mut self.acceptance {
            report.status = AcceptanceStatus::Unverified;
        }
    }

    pub(crate) fn valid_id(id: &str) -> bool {
        !id.is_empty()
            && id.len() <= 128
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    }
}

fn changes_delivery(kind: &EventKind) -> bool {
    matches!(
        kind,
        EventKind::Started { .. }
            | EventKind::MergerStarted { .. }
            | EventKind::PublicationCompleted { .. }
            | EventKind::ExecutionBatchStarted { .. }
            | EventKind::NodeMessaged { .. }
            | EventKind::Invalidated { .. }
            | EventKind::ConversationEdited { .. }
            | EventKind::PlannerConversationEdited { .. }
            | EventKind::DraftEdited { .. }
            | EventKind::NodeTaskUpdated { .. }
            | EventKind::GraphRevised { .. }
            | EventKind::ManualGraphRevised { .. }
    )
}

impl Snapshot {
    pub(crate) fn result_writer_active(&self) -> bool {
        self.phase == "launching_result"
            || self
                .result_execution
                .as_ref()
                .is_some_and(|e| e.status == "running")
    }

    /// Shared by foreground revisions and retry hints. Physical workspace
    /// identity and retained session files are checked only during admission.
    pub(crate) fn planner_revision_blocker(&self, owner: &str) -> Option<&'static str> {
        if self.result_writer_active() {
            return Some("Wait for the published result to finish before revising the graph");
        }
        (self.run_id != owner
            || self.plan_type.as_deref() != Some("graph")
            || self.config.is_none()
            || matches!(
                self.phase.as_str(),
                "publishing" | "merging" | "publication_failed"
            ))
        .then_some("Graph is no longer available for revision")
    }

    pub(crate) fn review_target(&self) -> Option<ReviewTarget> {
        let execution = self.planner_projection().pending()?;
        Some(ReviewTarget {
            run: self.run_id.clone(),
            execution: execution.to_owned(),
            seen: self.event_cursor(),
        })
    }

    pub(crate) fn may_start_review(
        &self,
        planning: &PlanningSummary,
        automatic: Option<&ReviewTarget>,
    ) -> bool {
        let projection = self.planner_projection();
        planning.run_id.as_deref() == Some(self.run_id.as_str())
            && projection.allows_start(planning)
            && automatic.is_none_or(|target| target.matches(self, &projection))
    }

    pub(crate) fn planner_projection(&self) -> PlannerProjection<'_> {
        use AcceptanceStatus::*;
        use ReviewStatus::*;
        let plan = self.planning.as_ref();
        let failed = plan.filter(|p| p.status.as_deref() == Some("failed"));
        let mut result = PlannerProjection {
            review: None,
            acceptance: None,
            delivery: None,
            can_commit: false,
            continuation: Err(ContinuationError::Ineligible),
            failure: failed.map(|p| p.error.as_deref().unwrap_or("Piⁿ Planner review failed")),
        };
        let report = plan.and_then(|p| p.acceptance.as_ref());
        let reviewing = self.review_graph.is_some();
        let completed = self.phase == "completed";
        // No history scan on a regular live execution or foreground draft.
        if self.plan_type.as_deref() == Some("serial")
            || (!completed && !reviewing && report.is_none() && failed.is_none())
        {
            return result;
        }
        if let Some(failed) = failed {
            result.continuation = self.planner_continuation(failed);
        }

        let latest = self.review_delivery();
        if completed {
            result.delivery = latest.map(|(_, id)| id);
        }
        let owner = plan.and_then(|p| Some((p, self.review_owner(p)?)));
        let automatic = self
            .config
            .as_ref()
            .is_some_and(|config| config.post_task_review);
        // A successful answer can replace the visible Planner turn without
        // delivering anything new. Keep the prior verdict separate from the
        // new answer and never lend the next turn the old review's evidence.
        if automatic && owner.is_none() && report.is_none() && failed.is_none() {
            if let Some(id) = result.delivery {
                if let Some(review) = self.unverified_after_followup(id) {
                    result.review = Some(review);
                    return result;
                }
            }
        }
        let mut execution_id = report.map(|a| a.execution_id.as_str());
        let mut planning_id = plan.map(|p| p.planning_id.as_str());
        let pending = automatic
            && completed
            && latest.is_some_and(|(index, id)| {
                // Historical review events may predate the separate claim.
                let covered = owner.is_some() && execution_id.is_none_or(|claimed| claimed == id);
                !covered && !self.review_claimed(index)
            });
        let status = if pending {
            execution_id = result.delivery;
            planning_id = None;
            result.failure = None;
            result.continuation = Err(ContinuationError::Replaced);
            Report(Pending)
        } else if let Some((plan, event)) = owner {
            match &event.kind {
                EventKind::PlannerReviewStarted { .. } if reviewing => {
                    result.acceptance = report.filter(|a| a.status == Pending);
                    result.can_commit = result.acceptance.is_some()
                        && latest.is_some_and(|(_, id)| execution_id == Some(id))
                        && RunDecision::Scheduling.is_current(self, event.sequence)
                        && RunDecision::PlannerContinuation.is_current(self, event.sequence);
                    Running
                }
                EventKind::PlannerReviewFinished { .. } => {
                    let status = plan.review_outcome();
                    result.acceptance = report.filter(|a| status == Report(a.status));
                    status
                }
                _ => Stale,
            }
        } else if report.is_some()
            || matches!(
                result.continuation,
                Ok(EventKind::PlannerReviewFinished { .. })
            )
        {
            result.failure = None;
            Stale
        } else if !automatic && self.config.is_some() && completed {
            planning_id = None;
            Disabled
        } else {
            return result;
        };

        let review_retry = matches!(
            result.continuation,
            Ok(EventKind::PlannerReviewFinished { .. })
        );
        let retry = match status {
            Report(Pending) => Some(ReviewRetry::Resume),
            Report(Unverified)
                if review_retry
                    && result.delivery.is_some()
                    && execution_id.is_none_or(|id| result.delivery == Some(id)) =>
            {
                Some(ReviewRetry::ContinuePlanner)
            }
            _ => None,
        };
        if review_retry && retry != Some(ReviewRetry::ContinuePlanner) {
            result.continuation = Err(ContinuationError::Replaced);
        }
        let blocks_completion = match status {
            Report(Pending | Unverified) | Running => true,
            Report(ChangesRequested) => !self.awaiting_approval(),
            Report(Passed) | Legacy | Stale | Disabled => false,
        };
        result.review = Some(ReviewState {
            status,
            execution_id,
            planning_id,
            retry,
            blocks_completion,
        });
        result
    }

    fn unverified_after_followup<'a>(&'a self, delivery: &'a str) -> Option<ReviewState<'a>> {
        let current = self.planning.as_ref()?;
        if current.status.as_deref() != Some("success")
            || self.planning_id.as_deref() != Some(current.planning_id.as_str())
        {
            return None;
        }
        let mut answered = false;
        let mut requested = false;
        for (index, event) in self.events.iter().enumerate().rev() {
            match &event.kind {
                EventKind::PlannerReviewRetryRequested { execution_id } if !answered => {
                    requested = execution_id == delivery;
                }
                EventKind::GraphRevised {
                    graph: None,
                    invalidated,
                    planning_id,
                    ..
                } if invalidated.is_empty() => {
                    if !answered && planning_id != &current.planning_id {
                        return None;
                    }
                    answered = true;
                }
                EventKind::PlannerReviewFinished { planning, .. } if answered => {
                    if planning.review_outcome()
                        != ReviewStatus::Report(AcceptanceStatus::Unverified)
                        || !self.review_matches_delivery(&self.events[..index], planning, delivery)
                    {
                        return None;
                    }
                    return Some(ReviewState {
                        status: ReviewStatus::Report(if requested {
                            AcceptanceStatus::Pending
                        } else {
                            AcceptanceStatus::Unverified
                        }),
                        execution_id: Some(delivery),
                        planning_id: (!requested).then_some(&planning.planning_id),
                        retry: Some(ReviewRetry::Resume),
                        blocks_completion: true,
                    });
                }
                EventKind::PlannerReviewStarted { .. }
                | EventKind::PlannerReviewFinished { .. } => return None,
                kind if changes_delivery(kind) => return None,
                _ => {}
            }
        }
        None
    }

    fn review_matches_delivery(
        &self,
        before_finish: &[Event],
        review: &PlanningSummary,
        delivery: &str,
    ) -> bool {
        let same_run =
            |turn: &PlanningSummary| turn.run_id.as_deref().is_none_or(|id| id == self.run_id);
        if !same_run(review) {
            return false;
        }
        if let Some(report) = &review.acceptance {
            return report.execution_id == delivery;
        }

        // Legacy failures have no checklist. Bind the failed attempt to its
        // own start and claim without crossing another review or delivery.
        if review.status.as_deref() != Some("failed") || review.planning_id.is_empty() {
            return false;
        }
        let mut started = false;
        for event in before_finish.iter().rev() {
            match &event.kind {
                EventKind::PlannerReviewStarted { planning }
                    if !started
                        && planning.planning_id == review.planning_id
                        && same_run(planning)
                        && planning
                            .acceptance
                            .as_ref()
                            .is_none_or(|a| a.execution_id == delivery) =>
                {
                    started = true;
                }
                EventKind::SharedWorkspaceReviewRequested { execution_id } => {
                    return started && execution_id == delivery;
                }
                EventKind::PlannerReviewStarted { .. }
                | EventKind::PlannerReviewFinished { .. }
                | EventKind::PlannerReviewRetryRequested { .. } => return false,
                kind if changes_delivery(kind) => return false,
                _ => {}
            }
        }
        false
    }

    /// Determine which delivery a new or admitted review may refer to.
    /// A standalone follow-up has no automatic graph review of its own.
    fn review_delivery(&self) -> Option<(usize, &str)> {
        if (self.phase != "completed" && self.review_graph.is_none())
            || !self.approved
            || self.paused
            || self.stop_requested
            || self.activity_facts().has_active_executions()
            || !self.pending_feedback.is_empty()
            || !self.nodes.values().all(|node| node.status == "completed")
            || self.pending_planner_edit().is_some()
        {
            return None;
        }
        self.executions
            .iter()
            .enumerate()
            .rev()
            .find_map(|(index, execution)| {
                (execution.status == "completed"
                    && !self.is_standalone(execution)
                    && !self.superseded_execution_ids.contains(&execution.id))
                .then_some((index, execution.id.as_str()))
            })
    }

    /// Old writers recorded a claim before admitting the Planner. A crash
    /// between those writes left no attempt to continue. Treat that claim
    /// as provisional, without reopening a review that actually started.
    fn review_claimed(&self, delivery: usize) -> bool {
        let mut admitted = false;
        for event in self.events.iter().rev() {
            match &event.kind {
                EventKind::PlannerReviewStarted { .. }
                | EventKind::PlannerReviewFinished { .. } => admitted = true,
                EventKind::SharedWorkspaceReviewRequested { execution_id } if admitted => {
                    return self.executions[delivery..]
                        .iter()
                        .any(|e| e.id == *execution_id);
                }
                _ => {}
            }
        }
        false
    }

    /// A later dispatch, edit or write-back retires only the projection.
    /// The durable report remains available in the original event.
    fn review_owner(&self, summary: &PlanningSummary) -> Option<&Event> {
        if self.planning_id.as_deref() != Some(&summary.planning_id)
            || summary
                .run_id
                .as_ref()
                .is_some_and(|owner| owner != &self.run_id)
        {
            return None;
        }
        for event in self.events.iter().rev() {
            match &event.kind {
                EventKind::PlannerReviewStarted { planning }
                | EventKind::PlannerReviewFinished { planning, .. } => {
                    if planning.planning_id != summary.planning_id
                        || planning.acceptance != summary.acceptance
                    {
                        return None;
                    }
                    if let Some(a) = &planning.acceptance {
                        if !self
                            .executions
                            .iter()
                            .rev()
                            .any(|e| e.id == a.execution_id && e.status == "completed")
                            || (a.status == AcceptanceStatus::Passed
                                && self.superseded_execution_ids.contains(&a.execution_id))
                        {
                            return None;
                        }
                    }
                    return Some(event);
                }
                kind if changes_delivery(kind) => return None,
                _ => {}
            }
        }
        None
    }

    fn planner_continuation(
        &self,
        summary: &PlanningSummary,
    ) -> Result<&EventKind, ContinuationError> {
        use ContinuationError::*;
        if !PlanningSummary::valid_id(&summary.planning_id)
            || summary.plan_type.as_deref() != Some("graph")
            || self.run_id.is_empty()
            || self
                .planner_revision_blocker(summary.run_id.as_deref().unwrap_or_default())
                .is_some()
            || self.planning_id.as_ref() != Some(&summary.planning_id)
        {
            return Err(Ineligible);
        }
        let failure = self
            .events
            .iter()
            .rev()
            .find(|event| match &event.kind {
                EventKind::PlanningFailed { planning }
                | EventKind::PlannerTurnAborted { planning }
                | EventKind::PlannerReviewFinished { planning, .. } => {
                    planning.planning_id == summary.planning_id
                        && planning.status.as_deref() == Some("failed")
                }
                _ => false,
            })
            .ok_or(MissingFailure)?;
        if self.pending_planner_edit().is_some()
            || !RunDecision::PlannerContinuation.is_current(self, failure.sequence)
        {
            return Err(Replaced);
        }
        if summary.workspace_execution_id.is_some() {
            return Err(PrivateWorkspace);
        }
        if summary.worktree.as_deref().is_none_or(str::is_empty) {
            return Err(MissingWorkspace);
        }
        Ok(&failure.kind)
    }
}

#[cfg(test)]
mod tests;
