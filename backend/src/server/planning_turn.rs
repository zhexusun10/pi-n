//! A Planner turn owns its admission, Pi session and graph commit. Normal
//! dispatch resumes only after the turn releases its scheduling hold.
use super::*;

mod admission;
mod commit;
mod execution;
mod lifecycle;
mod preparation;
mod recovery;
#[cfg(all(test, feature = "fixture"))]
mod removal_tests;
mod request;

use admission::{Admitted, TurnKind};
pub(super) use lifecycle::Lifecycle;
use preparation::Turn;
use request::{Callbacks, TurnRequest};

#[cfg(all(test, feature = "fixture"))]
pub(super) use lifecycle::planner_conversation_stopped;
pub(super) use lifecycle::{
    active_planning_id, active_planning_ids, approve_manually, cancel_planning,
    check_planning_cancelled, PendingDraft, StopScope,
};
pub(super) use recovery::capture_planner_turn_workspaces;
pub(super) use request::{
    plan_goal, plan_goal_internal_with_preview, plan_goal_internal_with_started,
};
#[cfg(all(test, feature = "fixture"))]
pub(super) use request::{plan_goal_internal, plan_goal_internal_with_options};

fn run(
    service: &Arc<Service>,
    request: TurnRequest,
    mut callbacks: Callbacks<'_>,
) -> PlanningResult {
    let mut lifecycle = Lifecycle::acquire(service, request.revision_run_id.is_some())
        .map_err(|error| (error.before_planning_admission(), None))?;
    let process_owner = crate::process_control::planning_owner(&lifecycle.owner);
    let result = crate::process_control::with_owner(&process_owner, || {
        // Rejected admission must leave the previous draft eligible for retry.
        let mut turn = admission::admit(&lifecycle, request)
            .and_then(|input| preparation::prepare(&lifecycle, input))
            .map_err(|error| (error.before_planning_admission(), None))?;
        // From publication onward every failure has a durable turn identity.
        let result = execution::execute(&lifecycle, &mut turn, &mut callbacks)
            .and_then(|candidate| commit::commit(&mut lifecycle, &turn, candidate))
            .map_err(|error| {
                let summary = recovery::record_failure(&mut lifecycle, &turn, &error);
                (error, Some(Box::new(summary)))
            });
        // A transcript read racing the writer may have cached a stale EOF.
        notify_planning_output(&lifecycle.owner, &turn.running.planning_id);
        result
    });
    lifecycle.finish(result)
}
