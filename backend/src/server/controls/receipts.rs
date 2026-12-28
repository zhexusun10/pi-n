//! One timer for acknowledgement deadlines. A timeout is not a rejection and
//! never authorizes resending a message. Exact late evidence may supersede it.
use super::*;
use std::sync::mpsc::{sync_channel, SyncSender};
use std::time::Instant;

struct Deadline {
    service: Weak<Service>,
    run: String,
    target: DeliveryTarget,
    request: String,
    at: Instant,
}

/// Commit before enqueue, under the same Run lock as the slot reservation.
/// Rollback drops the slot without sending. Planner returns a recorded rejection
/// in its Snapshot; a node also reports it to the caller (including retries).
pub(super) fn submit(
    service: &Arc<Service>,
    runtime: &mut Runtime,
    events: Vec<EventKind>,
    reservation: Result<Reservation, String>,
) -> ApiResult<CapturedSnapshot> {
    // The submission itself addresses both the failure receipt and deadline.
    let Some((key, DeliveryStatus::Submitted)) = events.last().and_then(EventKind::delivery) else {
        return Err(ApiError::internal("Missing live input submission"));
    };
    let target = match key.target {
        DeliveryTarget::Planner(id) => DeliveryTarget::Planner(id.into()),
        DeliveryTarget::Execution(id) => DeliveryTarget::Execution(id.into()),
    };
    let request = key.request_id.to_owned();
    runtime.emit_outputs(events)?;
    // Refused aborts are terminal for this ID too. Replaying one cannot
    // interrupt again or bypass the refusal with an ordinary send.
    if let Err(error) = reservation.and_then(Reservation::send) {
        let key = target.borrowed().request(&request);
        // A lost failure receipt cannot undo the committed submission.
        commit_delivery(runtime, key, DeliveryEvidence::Failed(Some(&error)))
            .map_err(|e| ApiError::new(ErrorCode::OperationOutcomeUnknown, e))?;
        if matches!(target, DeliveryTarget::Execution(_)) {
            return Err(ApiError::conflict(error));
        }
    } else {
        watch(service, &runtime.state.run_id, target, request);
    }
    Ok(runtime.capture_snapshot())
}

fn watch(service: &Arc<Service>, run: &str, target: DeliveryTarget, request: String) {
    static TIMER: OnceLock<SyncSender<Deadline>> = OnceLock::new();
    let timer = TIMER.get_or_init(|| {
        let (tx, rx) = sync_channel::<Deadline>(4096);
        let _ = thread::Builder::new()
            .name("pi-n-receipts".into())
            .spawn(move || {
                for deadline in rx {
                    thread::sleep(deadline.at.saturating_duration_since(Instant::now()));
                    if let Some(service) = deadline.service.upgrade() {
                        expire_steer_confirmation(
                            &service,
                            &deadline.run,
                            deadline.target.borrowed().request(&deadline.request),
                        );
                    }
                }
            });
        tx
    });
    // Never block a Run lock on the timer or report a committed send as failed.
    if timer
        .try_send(Deadline {
            service: Arc::downgrade(service),
            run: run.into(),
            target,
            request,
            at: Instant::now() + crate::engine::mailbox::ACK_WINDOW,
        })
        .is_err()
    {
        eprintln!("Cannot schedule Pi acknowledgement check; delivery is still pending");
    }
}
