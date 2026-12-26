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

use admission::{Admitted, TurnKind};
pub(super) use lifecycle::Lifecycle;
use preparation::Turn;
use request::{Callbacks, TurnRequest};

#[cfg(all(test, feature = "fixture"))]
pub(super) use lifecycle::planner_conversation_stopped;
pub(super) use lifecycle::{
    active_planning_id, active_planning_ids, cancel_planning,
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
    callbacks: Callbacks<'_>,
) -> PlanningResult {
    let lifecycle = Lifecycle::acquire(service, request.revision_run_id.is_some())
        .map_err(|error| (error.before_planning_admission(), None))?;
    run_reserved(lifecycle, request, callbacks)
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
        lifecycle.review = Some(review);
        (lifecycle, config, runtime.review_output.unwrap_or(|_| {}))
    };
    let request = TurnRequest {
        goal: POST_TASK_REVIEW_PROMPT.into(),
        literal_slash: false,
        config: request::bounded_config(config),
        mode: "graph",
        images: None,
        revision_run_id: Some(owner.to_owned()),
        background_review: true,
        continue_planning_id: None,
        edit_sequence: None,
    };
    let result = run_reserved(lifecycle, request, Callbacks {
        started: &mut |_, _| {},
        route: &mut |_| {},
        line: &mut output,
        preview: None,
    });
    if let Err((error, attempt)) = result {
        eprintln!("Post-task Planner review failed: {error}");
        // An unadmitted delivery is still pending. Leave the loop even if
        // storage was also unable to persist the pause.
        return Ok(attempt.is_some());
    }
    Ok(true)
}

fn run_reserved(
    mut lifecycle: Lifecycle,
    request: TurnRequest,
    mut callbacks: Callbacks<'_>,
) -> PlanningResult {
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
