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

/// Called under the same Run lock, after the durable submission. Only a
/// successful enqueue starts a deadline. Planner returns the recorded rejection
/// in its Snapshot; a node also reports it to the caller (including retries).
pub(super) fn send(
    service: &Arc<Service>,
    runtime: &mut Runtime,
    reservation: crate::engine::mailbox::Reservation,
    target: DeliveryTarget,
    request: String,
) -> ApiResult<()> {
    if let Err(error) = reservation.send() {
        let key = target.borrowed().request(&request);
        commit_delivery(runtime, key, DeliveryEvidence::Failed(Some(&error)))?;
        if matches!(target, DeliveryTarget::Execution(_)) {
            return Err(error.into());
        }
    } else {
        watch(service, &runtime.state.run_id, target, request);
    }
    Ok(())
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
