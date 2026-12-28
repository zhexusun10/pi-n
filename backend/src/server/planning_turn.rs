//! A Planner turn owns its admission, Pi session and graph commit. Normal
//! dispatch resumes only after the turn releases its scheduling hold.
use super::*;

mod admission;
mod commit;
mod execution;
mod lifecycle;
mod output;
mod preparation;
mod preview;
mod progress;
mod recovery;
#[cfg(all(test, feature = "fixture"))]
mod removal_tests;
#[cfg(all(test, feature = "fixture"))]
mod replacement_tests;
mod request;
mod review;
mod session;
mod submission;
mod task;
#[cfg(all(test, feature = "fixture"))]
mod tests;
mod tools;

use crate::runtime::PlannerTurnKind as TurnKind;
use admission::Admitted;
pub(super) use lifecycle::Lifecycle;
use preparation::Turn;
pub(super) use preview::{DraftPreview, GraphPreviewCallback};
use request::Callbacks;
pub(super) use request::TurnTarget;
pub(super) use request::{Callbacks as PlannerCallbacks, TurnRequest};
use submission::PendingAdmission;

#[cfg(all(test, feature = "fixture"))]
pub(super) use lifecycle::planner_conversation_stopped;
pub(super) use lifecycle::{
    active_planning_id, active_planning_ids, cancel_planning, check_planning_cancelled,
    PendingDraft, StopScope,
};
pub(super) use review::review_after_delivery;
pub(super) use submission::{AdmissionJournal, CommitStart};
#[cfg(all(test, feature = "fixture"))]
mod fixture_calls;
#[cfg(all(test, feature = "fixture"))]
pub(super) use fixture_calls::*;

/// Rejection has no attempt to recover. Once published, a turn always
/// returns its own terminal summary on failure, regardless of the caller.
#[derive(Debug)]
pub(super) enum TurnFailure {
    Rejected(ApiError),
    Failed {
        error: ApiError,
        summary: Box<PlanningSummary>,
    },
}

type TurnResult = Result<CapturedSnapshot, TurnFailure>;

fn run_reserved(
    mut lifecycle: Lifecycle,
    request: TurnRequest,
    pending: PendingAdmission<'_>,
    mut callbacks: Callbacks<'_>,
) -> TurnResult {
    let process_owner = crate::process_control::planning_owner(&lifecycle.owner);
    let result = crate::process_control::with_owner(&process_owner, || {
        let mut turn = submission::publish_turn(&lifecycle, request, pending)
            .map_err(TurnFailure::Rejected)?;
        // From publication onward every failure has a durable turn identity.
        let result = execution::execute(&lifecycle, &mut turn, &mut callbacks)
            .and_then(|candidate| commit::commit(&mut lifecycle, &turn, candidate))
            .map_err(|error| {
                let summary = recovery::record_failure(&lifecycle, &turn, &error.message);
                TurnFailure::Failed {
                    error,
                    summary: Box::new(summary),
                }
            });
        // A transcript read racing the writer may have cached a stale EOF.
        notify_planning_output(&lifecycle.owner, &turn.running.planning_id);
        result
    });
    lifecycle.finish(result)
}
