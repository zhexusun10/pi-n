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
use std::{cell::RefCell, sync::Arc};
use uuid::Uuid;

#[derive(Default)]
pub(super) struct ProjectionCache {
    revision: u64,
    files: u64,
    full: RefCell<Option<Full>>,
    base: Option<(String, Arc<BrowserBase>)>,
    output: RefCell<Option<OutputCursor>>,
}

struct Full {
    run: String,
    version: String,
    value: Arc<Value>,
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

    fn read(&self, state: &Snapshot, epoch: Uuid) -> Result<Arc<Value>, String> {
        if let Some(entry) = self.full.borrow().as_ref() {
            if entry.run == state.run_id {
                return Ok(entry.value.clone());
            }
        }
        let started = std::time::Instant::now();
        let value = Arc::new(snapshot_metadata(state)?);
        if crate::trace_enabled() {
            eprintln!(
                "[Pi^n] [Projection] run={} events={} build_us={}",
                state.run_id,
                state.events.len(),
                started.elapsed().as_micros()
            );
        }
        let version = self.version(epoch);
        *self.output.borrow_mut() = OutputCursor::new(version.clone(), &value);
        *self.full.borrow_mut() = Some(Full {
            run: state.run_id.clone(),
            version,
            value: value.clone(),
        });
        Ok(value)
    }

    /// Return whether the client should be woken. A stream of raw bytes
    /// already has its own notifications and must not trigger a metadata poll.
    fn advance(&mut self, state: &Snapshot, change: Change<'_>) -> bool {
        let cursor = self.output.get_mut();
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
        if let Some(full) = self.full.get_mut().take() {
            self.base = (full.run == state.run_id)
                .then(|| (full.version, Arc::new(BrowserBase::new(full.value))));
        } else if matches!(change, Change::Durable)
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
        sparse: bool,
    ) -> Result<Option<SnapshotDelta>, String> {
        let Some(cursor) = self.output.get_mut() else {
            return Ok(None);
        };
        let Some((base_version, base)) = &mut self.base else {
            return Ok(None);
        };
        if base_version != requested {
            return Ok(None);
        }
        let delta = cursor.delta(state, requested, version, sparse)?;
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
        sparse: bool,
    ) -> Result<Option<SnapshotDelta>, String> {
        self.cache
            .delta(&self.projection.state, requested, version, sparse)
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
        assert!(cache.output.get_mut().is_none());
        assert_eq!(cache.base.as_ref().unwrap().0, version);
        state.run_id = "second".into();
        assert!(cache.advance(&state, Change::Durable));
        assert_eq!(cache.files, 1);
        assert!(cache.base.is_none());
        assert_eq!(cache.read(&state, epoch).unwrap()["runId"], "second");
        assert_eq!(full["runId"], "first");
    }
}
