//! The immutable browser projection and its delta stream share one version.
//! A view change retires the output patch cursor. Ordinary output can advance
//! the browser independently of file-change evidence or an immediate SSE wake.
use super::Runtime;
use crate::{
    api_contract::SnapshotDelta,
    model::Snapshot,
    snapshot_view::{snapshot_metadata, BrowserBase, OutputCursor},
};
use serde_json::Value;
use std::{cell::RefCell, sync::{Arc, OnceLock}};
use uuid::Uuid;

#[derive(Default)]
pub(super) struct ProjectionCache {
    revision: u64,
    files: u64,
    full: RefCell<Option<Arc<Full>>>,
    base: Option<(String, Arc<BrowserBase>)>,
    output: Option<OutputCursor>,
}

// A command can serialize its captured state after releasing the Run lock.
// A poll at the same revision shares that work. Advancing the owner detaches
// this slot; an older writer can never populate a newer revision's cache.
#[derive(Debug)]
struct Full {
    run: String,
    version: String,
    value: OnceLock<Result<Arc<Value>, String>>,
}

impl Full {
    fn read(&self, state: &Snapshot) -> Result<Arc<Value>, String> {
        self.value.get_or_init(|| {
            let started = std::time::Instant::now();
            let value = Arc::new(snapshot_metadata(state)?);
            if crate::trace_enabled() {
                eprintln!(
                    "[Pi^n] [Projection] run={} events={} build_us={}",
                    state.run_id, state.events.len(), started.elapsed().as_micros()
                );
            }
            Ok(value)
        }).clone()
    }
}

/// Keep the immutable state and its version together even across driver
/// handoff. Neither the model nor its serialized history knows about cursors.
#[derive(Debug)]
pub(crate) struct CapturedSnapshot {
    state: Snapshot,
    full: Arc<Full>,
}

impl std::ops::Deref for CapturedSnapshot {
    type Target = Snapshot;
    fn deref(&self) -> &Snapshot { &self.state }
}

impl CapturedSnapshot {
    pub(crate) fn into_state(self) -> Snapshot { self.state }
    pub(crate) fn metadata(&self) -> Result<(String, Arc<Value>), String> {
        Ok((self.full.version.clone(), self.full.read(&self.state)?))
    }
}

pub(super) enum Change<'a> {
    Durable,
    Metadata,
    Output {
        notices: &'a [(String, usize, bool)],
        metrics: bool,
        first_bytes: bool,
    },
}

impl ProjectionCache {
    fn version(&self, epoch: Uuid) -> String {
        format!("{epoch}:{}", self.revision)
    }

    fn slot(&self, state: &Snapshot, epoch: Uuid) -> Arc<Full> {
        let mut full = self.full.borrow_mut();
        if let Some(entry) = full.as_ref().filter(|entry| entry.run == state.run_id) {
            return Arc::clone(entry);
        }
        let entry = Arc::new(Full {
            run: state.run_id.clone(),
            version: self.version(epoch),
            value: OnceLock::new(),
        });
        *full = Some(Arc::clone(&entry));
        entry
    }

    fn read(&self, state: &Snapshot, epoch: Uuid) -> Result<Arc<Value>, String> {
        self.slot(state, epoch).read(state)
    }

    /// Return whether the client should be woken. A stream of raw bytes
    /// already has its own notifications and must not trigger a metadata poll.
    fn advance(&mut self, state: &Snapshot, change: Change<'_>) -> bool {
        // Only a materialized observation is a delta base. Do not wait for
        // a slow serializer while a worker is committing the next revision.
        if let Some(full) = self.full.get_mut().take() {
            if full.run != state.run_id {
                self.base = None;
                self.output = None;
            } else if let Some(Ok(value)) = full.value.get() {
                self.output = if matches!(change, Change::Output { .. }) {
                    OutputCursor::new(full.version.clone(), value)
                } else { None };
                self.base = Some((full.version.clone(), Arc::new(BrowserBase::new(Arc::clone(value)))));
            }
        }
        let cursor = &mut self.output;
        let wake = match change {
            Change::Output {
                notices,
                metrics,
                first_bytes,
            } => {
                if cursor
                    .as_mut()
                    .is_some_and(|c| !c.record(state, notices, metrics))
                {
                    *cursor = None;
                }
                first_bytes || metrics
            }
            Change::Durable | Change::Metadata => {
                *cursor = None;
                if matches!(change, Change::Durable) {
                    self.files = self.files.wrapping_add(1);
                }
                true
            }
        };
        if matches!(change, Change::Durable)
            && self.base.as_ref().is_some_and(|(_, base)| {
                base.metadata["runId"].as_str() != Some(state.run_id.as_str())
            })
        {
            // Output can leave a base without a full snapshot. Retire it on
            // rebind even if nobody read the last version of the old Run.
            self.base = None;
        }
        self.revision = self.revision.wrapping_add(1);
        wake
    }

    fn delta(
        &mut self,
        state: &Snapshot,
        requested: &str,
        version: &str,
    ) -> Result<Option<SnapshotDelta>, String> {
        let Some(cursor) = &mut self.output else {
            return Ok(None);
        };
        let Some((base_version, base)) = &mut self.base else {
            return Ok(None);
        };
        if base_version != requested {
            return Ok(None);
        }
        let delta = cursor.delta(state, requested, version)?;
        if let Some(patch) = &delta {
            Arc::make_mut(base).advance(patch);
            version.clone_into(base_version);
        }
        Ok(delta)
    }
}

impl Runtime {
    pub fn snapshot_version(&self) -> String {
        self.cache.version(self.epoch)
    }

    pub(crate) fn file_changes_version(&self) -> (Uuid, u64) {
        (self.epoch, self.cache.files)
    }

    pub(crate) fn capture_snapshot(&self) -> CapturedSnapshot {
        CapturedSnapshot {
            state: self.state.clone(),
            full: self.cache.slot(&self.state, self.epoch),
        }
    }

    pub(crate) fn browser_metadata(&self) -> Result<Arc<Value>, String> {
        self.cache.read(&self.state, self.epoch)
    }

    pub(crate) fn browser_delta_base(&self, version: &str) -> Option<Arc<BrowserBase>> {
        self.cache
            .base
            .as_ref()
            .filter(|(base, _)| base == version)
            .map(|(_, value)| value.clone())
    }

    pub(crate) fn output_delta(
        &mut self,
        requested: &str,
        version: &str,
    ) -> Result<Option<SnapshotDelta>, String> {
        self.cache
            .delta(&self.projection.state, requested, version)
    }

    pub fn touch(&mut self) {
        self.update_projection(Change::Durable);
    }

    pub(super) fn update_projection(&mut self, change: Change<'_>) {
        if self.cache.advance(&self.projection.state, change) {
            crate::committed::notify_snapshot_changed(&self.state.run_id, &self.snapshot_version());
        }
    }

    pub(super) fn execution_bytes(&self, execution_id: &str) -> usize {
        self.state
            .executions
            .iter()
            .chain(&self.state.mergers)
            .find(|e| e.id == execution_id)
            .map(|e| e.output.len().max(e.output_bytes))
            .unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn late_projection_cannot_seed_a_replacement_revision() {
        let mut cache = ProjectionCache::default();
        let epoch = Uuid::new_v4();
        let mut state = Snapshot { run_id: "same".into(), ..Default::default() };
        let pending = cache.slot(&state, epoch);
        let before = state.clone();
        state.original_goal = "new".into();
        cache.advance(&state, Change::Durable);
        let new = cache.read(&state, epoch).unwrap();
        let old = pending.read(&before).unwrap();
        assert_ne!(pending.version, cache.version(epoch));
        assert_eq!(old["originalGoal"], "");
        assert_eq!(new["originalGoal"], "new");
        assert!(Arc::ptr_eq(&new, &cache.read(&state, epoch).unwrap()));
    }

    #[test]
    fn output_then_rebind_retires_the_old_base_even_without_an_intervening_read() {
        let mut cache = ProjectionCache::default();
        let epoch = Uuid::new_v4();
        let mut state = Snapshot {
            run_id: "first".into(),
            ..Default::default()
        };
        let full = cache.read(&state, epoch).unwrap();
        assert!(Arc::ptr_eq(&full, &cache.read(&state, epoch).unwrap()));
        let version = cache.version(epoch);
        assert!(!cache.advance(
            &state,
            Change::Output {
                notices: &[],
                metrics: false,
                first_bytes: false,
            }
        ));
        assert_ne!(cache.version(epoch), version);
        assert_eq!(cache.files, 0);
        assert_eq!(cache.base.as_ref().unwrap().0, version);
        assert!(cache.advance(&state, Change::Metadata));
        assert_eq!(cache.files, 0);
        assert!(cache.output.is_none());
        assert_eq!(cache.base.as_ref().unwrap().0, version);
        state.run_id = "second".into();
        assert!(cache.advance(&state, Change::Durable));
        assert_eq!(cache.files, 1);
        assert!(cache.base.is_none());
        assert_eq!(cache.read(&state, epoch).unwrap()["runId"], "second");
        assert_eq!(full["runId"], "first");
    }
}
