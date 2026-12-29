//! The immutable browser projection and its delta stream share one version.
//! A view change retires the output patch cursor. Ordinary output can advance
//! the browser independently of file-change evidence or an immediate SSE wake.
use super::Runtime;
use crate::{
    api_contract::SnapshotDelta,
    model::{DirectRecovery, Snapshot},
    snapshot_view::{full_snapshot, metadata_with_recovery, BrowserBase, OutputCursor},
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
    // Only the unshown prefix of live executions needs a text cursor.
    // This owns no log bytes or transport handles and is never replayed.
    pub(super) replies: ReplyWakes,
}

#[derive(Default)]
pub(super) struct ReplyWakes(std::collections::BTreeMap<String, crate::compact_transcript::InlineText>);

impl ReplyWakes {
    // Observe only committed output. This is a scheduling hint, not
    // delivery evidence; partial or malformed records use normal batching.
    pub(super) fn observe(&mut self, id: &str, bytes: usize, text: &str) -> bool {
        if text.is_empty() { return false; }
        if bytes == text.len() {
            self.0.insert(id.to_owned(), Default::default());
        }
        let Some(cursor) = self.0.get_mut(id) else { return false };
        for line in crate::transcript::record_lines(text) {
            // Never deserialize tool payloads or large bodies just to
            // prioritize a wake. Pi writes a complete JSONL frame at a time.
            if line.len() > 128 * 1024 || !line.starts_with('{')
                || !(line.contains("\"text_delta\"") || line.contains("\"message_end\""))
            {
                continue;
            }
            let Ok(event) = serde_json::from_str::<Value>(line) else { continue };
            let visible = match crate::transcript::kind(&event) {
                crate::transcript::Kind::MessageDelta => {
                    let update = &event["assistantMessageEvent"];
                    update["type"] == "text_delta" && update["delta"].as_str()
                        .is_some_and(|delta| cursor.classify_delta(delta).0)
                }
                crate::transcript::Kind::MessageEnd => {
                    let visible = cursor.visible_end(&event["message"]);
                    *cursor = Default::default();
                    visible
                }
                _ => false,
            };
            if visible {
                self.finish(id);
                return true;
            }
        }
        false
    }

    pub(super) fn finish(&mut self, id: &str) {
        self.0.remove(id);
    }
}

// A command can serialize its captured state after releasing the Run lock.
// A poll at the same revision shares that work. Advancing the owner detaches
// this slot; an older writer can never populate a newer revision's cache.
#[derive(Debug)]
struct Full {
    run: String,
    version: String,
    value: OnceLock<Result<Arc<Value>, String>>,
    recovery: Option<DirectRecovery>,
}

impl Full {
    fn read(&self, state: &Snapshot) -> Result<Arc<Value>, String> {
        self.value.get_or_init(|| {
            let started = std::time::Instant::now();
            let value = Arc::new(metadata_with_recovery(state, self.recovery.clone())?);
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
    pub(crate) fn browser_wire(&self) -> Result<Value, String> {
        full_snapshot(&self.state, self.full.recovery.clone())
    }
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

    fn slot(&self, state: &Snapshot, epoch: Uuid, recovery: impl FnOnce() -> Option<DirectRecovery>) -> Arc<Full> {
        let mut full = self.full.borrow_mut();
        if let Some(entry) = full.as_ref().filter(|entry| entry.run == state.run_id) {
            return Arc::clone(entry);
        }
        let entry = Arc::new(Full {
            run: state.run_id.clone(),
            version: self.version(epoch),
            value: OnceLock::new(),
            recovery: recovery(),
        });
        *full = Some(Arc::clone(&entry));
        entry
    }

    #[cfg(test)]
    fn read(&self, state: &Snapshot, epoch: Uuid) -> Result<Arc<Value>, String> {
        self.slot(state, epoch, || None).read(state)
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

    fn projection_slot(&self) -> Arc<Full> {
        self.cache.slot(&self.state, self.epoch, || self.direct_recovery())
    }

    pub(crate) fn browser_wire(&self) -> Result<Value, String> {
        full_snapshot(&self.state, self.projection_slot().recovery.clone())
    }

    /// A receipt may arrive after the old host exited. On a selected
    /// conversation recheck only an unsettled claim, never start a worker
    /// or convert the result to a durable recovery grant.
    pub(crate) fn refresh_direct_recovery(&mut self) {
        if !self.state.is_direct() { return; }
        // A parked writer may have exited between maintenance sweeps.
        // Revoke it before comparing the client's version, so an unchanged
        // event cursor cannot hide the loss behind a "not modified" reply.
        #[cfg(not(feature = "fixture"))]
        self.reap_exited_launches();
        let cached = self.cache.full.get_mut().as_ref()
            .and_then(|slot| slot.recovery.as_ref())
            .filter(|hint| matches!(hint.reason.as_str(), "verification_pending" | "host_lost"))
            .cloned();
        if cached.is_some() && cached != self.direct_recovery() {
            self.update_projection(Change::Metadata);
        }
    }

    pub(crate) fn capture_snapshot(&self) -> CapturedSnapshot {
        CapturedSnapshot {
            state: self.state.clone(),
            full: self.projection_slot(),
        }
    }

    pub(crate) fn browser_metadata(&self) -> Result<Arc<Value>, String> {
        self.projection_slot().read(&self.state)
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
            .chain(&self.state.mode.compile_view().mergers)
            .find(|e| e.id == execution_id)
            .map(|e| e.output.len().max(e.output_bytes))
            .unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_first_visible_committed_reply_bypasses_batching_per_execution() {
        let mut wakes = ReplyWakes::default();
        let delta = |text: &str| serde_json::json!({"type":"message_update",
            "assistantMessageEvent":{"type":"text_delta","delta":text}}).to_string() + "\n";
        let first = delta("<thi");
        assert!(!wakes.observe("a", first.len(), &first));
        let other = delta("other");
        assert!(wakes.observe("b", other.len(), &other));
        assert!(!wakes.observe("b", 2 * other.len(), &other));
        assert!(!wakes.observe("a", 1024, &delta("nk>hidden</think>   ")));
        assert!(wakes.observe("a", 2048, &delta("answer")));
        assert!(!wakes.observe("a", 4096, &delta("more")));
        let end = r#"{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"only at end"}]}}"#;
        assert!(wakes.observe("c", end.len(), end));
        assert!(!wakes.observe("d", first.len(), &first));
        wakes.finish("d");
        assert!(wakes.0.is_empty());
    }

    #[test]
    fn late_projection_cannot_seed_a_replacement_revision() {
        let mut cache = ProjectionCache::default();
        let epoch = Uuid::new_v4();
        let mut state = Snapshot { run_id: "same".into(), ..Default::default() };
        let pending = cache.slot(&state, epoch, || None);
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
