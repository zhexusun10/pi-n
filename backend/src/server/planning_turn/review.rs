//! Driver entry point. Reserve the exact delivery before leaving the Run lock.
use super::*;

/// Select the delivery and reserve the Planner in one critical section.
/// No durable claim exists while source validation and preparation can fail.
/// Return true when the driver should inspect the graph again.
pub(in crate::server) fn review_after_delivery(
    service: &Arc<Service>,
    owner: &str,
) -> ApiResult<bool> {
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
    if let Err(failure) = result {
        let (error, admitted) = match failure {
            TurnFailure::Rejected(error) => (error, false),
            TurnFailure::Failed { error, .. } => (error, true),
        };
        eprintln!("Post-task Planner review failed: {error}");
        // Never spin on a failed background launch.
        return Ok(admitted);
    }
    Ok(true)
}
