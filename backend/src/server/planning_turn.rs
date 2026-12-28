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
#[cfg(all(test, feature = "fixture"))]
mod replacement_tests;
mod request;
mod submission;

use admission::{Admitted, TurnKind};
pub(super) use lifecycle::Lifecycle;
use preparation::Turn;
use request::{Callbacks, TurnTarget};
use submission::PendingAdmission;
pub(super) use request::{Callbacks as PlannerCallbacks, TurnRequest};

#[cfg(all(test, feature = "fixture"))]
pub(super) use lifecycle::planner_conversation_stopped;
pub(super) use lifecycle::{
    active_planning_id, active_planning_ids, cancel_planning,
    check_planning_cancelled, PendingDraft, StopScope,
};
pub(super) use request::plan_opening;
#[cfg(all(test, feature = "fixture"))]
mod fixture_calls;
#[cfg(all(test, feature = "fixture"))]
pub(super) use fixture_calls::*;

fn run(service: &Arc<Service>, request: TurnRequest, callbacks: Callbacks<'_>) -> PlanningResult<CapturedSnapshot> {
    // Internal callers (ACP, hooks and plan_opening) already own their
    // service. A workbench target must always reserve its own identity.
    let turn = request.on_service(service)
        .map_err(|error| (error.before_planning_admission(), None))?;
    turn.submit(None, callbacks)
}

/// Select the delivery and reserve the Planner in one critical section.
/// No durable claim exists while source validation and preparation can fail.
/// Return true when the driver should inspect the graph again.
pub(super) fn review_after_delivery(service: &Arc<Service>, owner: &str) -> ApiResult<bool> {
    let (lifecycle, config, mut output) = {
        let runtime = service.runtime.lock()?;
        if runtime.state.run_id != owner {
            return Ok(false);
        }
        // A background review must never use a pending edit's Pi branch.
        if runtime.state.pending_planner_edit().is_some() {
            return Ok(false);
        }
        let Some((review, config)) = runtime.pending_review() else {
            return Ok(false);
        };
        #[cfg(feature = "fixture")]
        if config.engine != "pi" {
            return Ok(false);
        }
        let Some(mut lifecycle) = Lifecycle::try_acquire_locked(service, &runtime, true)? else {
            // The existing Planner owns the graph. The driver waits for it
            // to settle before considering its resulting delivery.
            return Ok(true);
        };
        RunLifecycle::seal_turn(&runtime);
        lifecycle.review = Some(review);
        (lifecycle, config, runtime.review_output.unwrap_or(|_| {}))
    };
    let request = TurnRequest {
        goal: POST_TASK_REVIEW_PROMPT.into(),
        literal_slash: false,
        config: request::bounded_config(config),
        images: None,
        target: TurnTarget::Review(owner.to_owned()),
    };
    let result = run_reserved(
        lifecycle,
        request,
        PendingAdmission::default(),
        Callbacks {
            started: &mut |_, _| {},
            route: &mut |_| {},
            line: &mut output,
            preview: None,
        },
    );
    if let Err((error, attempt)) = result {
        eprintln!("Post-task Planner review failed: {error}");
        // Never spin on a failed background launch.
        return Ok(attempt.is_some());
    }
    Ok(true)
}

fn run_reserved(
    mut lifecycle: Lifecycle,
    request: TurnRequest,
    pending: PendingAdmission<'_>,
    mut callbacks: Callbacks<'_>,
) -> PlanningResult<CapturedSnapshot> {
    let process_owner = crate::process_control::planning_owner(&lifecycle.owner);
    let result = crate::process_control::with_owner(&process_owner, || {
        // Rejected admission must leave the previous draft eligible for retry.
        let input = admission::admit(&lifecycle, request)
            .map_err(|error| (error.before_planning_admission(), None))?;
        // Keep the held native call pinned through preparation and execution.
        // Dropping the reservation on failure allows the same input to retry.
        let _opening = match &input.request.target {
            #[cfg(not(feature = "fixture"))]
            TurnTarget::CommandRevision { run, instance, ticket } => {
                crate::engine::idle::reserve_session(run, &input.repository, run, Some(instance),
                    ticket, &input.request.goal, input.request.images.as_deref())
                    .map_err(|error| (ApiError::conflict(error).before_planning_admission(), None))?
            }
            #[cfg(feature = "fixture")]
            TurnTarget::CommandRevision { .. } => return Err((ApiError::conflict("No resident Pi host"), None)),
            #[cfg(not(feature = "fixture"))]
            _ => None,
            #[cfg(feature = "fixture")]
            _ => (),
        };
        let mut turn = preparation::prepare_turn(&lifecycle, input, pending)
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
