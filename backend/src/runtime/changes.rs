//! Per-Runtime observation of committed state and live ownership. This is
//! distinct from the driver's work generation: observing never requests work.
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Instant;

#[derive(Default)]
pub(crate) struct RunChanges {
    generation: Mutex<u64>,
    changed: Condvar,
}

pub(crate) struct Observation {
    changes: Arc<RunChanges>,
    seen: u64,
}

impl RunChanges {
    fn lock(&self) -> MutexGuard<'_, u64> {
        self.generation.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Observe before reading the owner bits: a Planner can release its
    /// reservation from Drop without holding the Run mutex.
    pub(crate) fn observe(self: &Arc<Self>) -> Observation {
        Observation {
            changes: self.clone(),
            seen: *self.lock(),
        }
    }

    pub(crate) fn notify(&self) {
        let mut generation = self.lock();
        *generation = generation.wrapping_add(1);
        self.changed.notify_all();
    }
}

impl Observation {
    /// No Run lock, callback or I/O under this mutex. Changes during a slow
    /// progress write coalesce into a single immediate recheck.
    pub(crate) fn wait(self) {
        let mut generation = self.changes.lock();
        while *generation == self.seen {
            generation = self
                .changes
                .changed
                .wait(generation)
                .unwrap_or_else(|e| e.into_inner());
        }
    }

    pub(crate) fn wait_until(self, deadline: Instant) -> bool {
        let generation = self.changes.lock();
        let remaining = deadline.saturating_duration_since(Instant::now());
        let (current, _) = self
            .changes
            .changed
            .wait_timeout_while(generation, remaining, |current| *current == self.seen)
            .unwrap_or_else(|e| e.into_inner());
        *current != self.seen
    }
}
