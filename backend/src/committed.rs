//! Synchronous, borrowed notifications. Observers run after COMMIT and outside
//! the store write lock, before the next projection step in the same batch.
use crate::model::{Event, EventKind, Execution, Snapshot};
use std::{path::Path, sync::OnceLock};

pub(crate) enum CommittedEvent<'a> {
    Projected {
        state: &'a Snapshot,
        event: &'a Event,
        root: Option<&'a Path>,
    },
    Output {
        run: &'a str,
        execution: &'a Execution,
        repository: &'a str,
        text: &'a str,
    },
    Deleted(&'a str),
    /// All the driver's events, logs, metrics and cursors are now projected.
    Batch {
        run: &'a str,
        root: &'a Path,
        events: &'a [Event],
        deferred: Option<&'a mut crate::file_changes::DeferredSidecar>,
    },
}

/// The driver can defer the expensive baseline observation, never the writer
/// reservation. Standalone Store users get the same observer with inline capture.
pub(crate) fn observer(
    mut baselines: Option<&mut crate::file_changes::DeferredBaselines>,
) -> impl FnMut(CommittedEvent<'_>) + '_ {
    move |event| {
        if let CommittedEvent::Projected { state, event, .. } = &event {
            // Each entry owns exactly one opening event.
            // Neither retries, later revisions nor replay may resample defaults.
            if state.events.len() == 1
                && matches!(
                    event.kind,
                    EventKind::DirectOpened { .. } | EventKind::PlanningStarted { .. } | EventKind::Created { .. }
                )
            {
                crate::pi_extensions::initialize_run_speed(&state.run_id);
            }
        }
        crate::file_changes::on_committed(event, baselines.as_deref_mut());
    }
}

pub(crate) fn publish(event: CommittedEvent<'_>) {
    observer(None)(event);
}

/// Version/byte notices describe the final *batch* projection, not each row.
/// A backend without a live transport needs no queue or notification thread.
pub(crate) enum RuntimeNotice<'a> {
    SessionUiChanged(Option<uuid::Uuid>),
    #[cfg(not(feature = "fixture"))]
    CommandOpening,
    Snapshot(&'a str, &'a str),
    Output { run: &'a str, execution: &'a str, bytes: usize, settled: bool, first_text: bool },
}

static TRANSPORT: OnceLock<fn(RuntimeNotice<'_>)> = OnceLock::new();

pub(crate) fn subscribe(transport: fn(RuntimeNotice<'_>)) {
    TRANSPORT.get_or_init(|| transport);
}

impl RuntimeNotice<'_> {
    pub fn publish(self) {
        if let Some(send) = TRANSPORT.get() {
            send(self);
        }
    }
}

pub(crate) fn notify_snapshot_changed(run: &str, version: &str) {
    RuntimeNotice::Snapshot(run, version).publish();
}
