//! A named historical snapshot is a query, not a request to start a scheduler.
use super::*;
use crate::api_contract::{SnapshotPollRequest, SnapshotPollResponse};
use crate::store::{HistoryRevision, Reader, Store};
use serde_json::Value;

fn stamp(snapshot: &mut Value, version: String) {
    let Some(id) = snapshot["runId"].as_str().filter(|id| !id.is_empty()) else { return };
    let activity = run_activity(id);
    snapshot["observation"] = serde_json::json!({ "version": version, "activity": activity });
}

pub(super) fn versioned_metadata(runtime: &Runtime) -> Result<Value, String> {
    let (metadata, version) = workbench_metadata(runtime)?;
    let mut snapshot = Arc::unwrap_or_clone(metadata);
    stamp(&mut snapshot, version);
    Ok(snapshot)
}

pub(super) fn captured_metadata(capture: &CapturedSnapshot) -> Result<Value, String> {
    let (version, projected) = capture.metadata()?;
    let mut snapshot = Arc::unwrap_or_clone(projected);
    stamp(&mut snapshot, version);
    Ok(snapshot)
}

#[derive(Clone)]
struct Projection {
    generation: Uuid,
    state: Arc<Snapshot>,
    revision: HistoryRevision,
}

// Only use values from the replay transaction. A later commit must never
// version an earlier projection, even if its last event sequence is unchanged.
fn replay(reader: &Reader, id: &str) -> ApiResult<(Projection, usize)> {
    let replay = reader.load_weighted(id).map_err(ApiError::internal)?
        .ok_or_else(ApiError::run_not_found)?;
    let state = Arc::new(replay.state);
    let revision = HistoryRevision {
        sequence: state.events.last().ok_or_else(ApiError::run_not_found)?.sequence,
        warm_requests: state.warm_usage.values().filter_map(|usage| usage.warming.as_ref())
            .map(|warming| warming.requests).sum(),
        repairs: replay.repairs,
    };
    Ok((Projection { generation: reader.generation(), state, revision }, replay.bytes))
}

fn history_revision(reader: &Store, id: &str) -> ApiResult<HistoryRevision> {
    reader.run_history_revision(id).map_err(ApiError::internal)?.ok_or_else(ApiError::run_not_found)
}

// Navigation, Changes prefetch and transcript pages share settled projections
// per data-directory lease. The replay weight is an estimate, not an RSS cap.
const HISTORY_SLOTS: usize = 6;
const HISTORY_BYTES: usize = 32 * 1024 * 1024;

#[derive(Default)]
pub(super) struct HistoryCache(Mutex<Vec<(Arc<HistorySlot>, usize)>>);

struct HistorySlot {
    id: String,
    state: Mutex<Option<Projection>>,
}

impl HistoryCache {
    pub(super) fn invalidate(&self, id: Option<&str>) {
        let mut slots = self.0.lock().unwrap_or_else(|error| error.into_inner());
        // Retire the projection outside the directory lock, including on clear.
        if let Some(id) = id {
            let retired = slots.iter().position(|(slot, _)| slot.id == id)
                .map(|index| slots.remove(index));
            drop(slots);
            drop(retired);
        } else {
            let retired = std::mem::take(&mut *slots);
            drop(slots);
            drop(retired);
        }
    }

    fn slot(&self, id: &str) -> Arc<HistorySlot> {
        let mut slots = self.0.lock().unwrap_or_else(|error| error.into_inner());
        let entry = slots.iter().position(|(slot, _)| slot.id == id)
            .map(|i| slots.remove(i))
            .unwrap_or_else(|| (Arc::new(HistorySlot { id: id.to_owned(), state: Mutex::new(None) }), 0));
        let slot = entry.0.clone();
        slots.push(entry);
        let retired = (slots.len() > HISTORY_SLOTS).then(|| slots.remove(0));
        drop(slots);
        drop(retired);
        slot
    }

    fn trace_read(&self, hit: bool) {
        if !crate::trace_enabled() { return; }
        let slots = self.0.lock().unwrap_or_else(|error| error.into_inner());
        let entries = slots.len();
        let bytes = slots.iter().map(|(_, weight)| weight).sum::<usize>();
        drop(slots);
        eprintln!("[Pi^n] [HistoryCache] hit={hit} slots={entries} cache_bytes={bytes}");
    }

    // Called under the per-Run lock. The directory never acquires a slot lock
    // and never resurrects a reader invalidated or evicted during replay.
    fn charge(&self, slot: &Arc<HistorySlot>, bytes: usize) {
        let mut slots = self.0.lock().unwrap_or_else(|error| error.into_inner());
        let Some(i) = slots.iter().position(|(s, _)| Arc::ptr_eq(s, slot)) else { return };
        slots.remove(i);
        if bytes > HISTORY_BYTES { return; }
        let mut retired = Vec::new();
        let mut total = bytes + slots.iter().map(|(_, weight)| weight).sum::<usize>();
        while total > HISTORY_BYTES {
            let (old, weight) = slots.remove(0);
            total -= weight;
            retired.push(old);
        }
        slots.push((slot.clone(), bytes));
        drop(slots);
        drop(retired);
    }
}

#[test]
fn historical_queries_enforce_weight_and_never_reinsert_invalidated_slots() {
    let cache = HistoryCache::default();
    let first = cache.slot("first");
    cache.charge(&first, HISTORY_BYTES);
    let second = cache.slot("second");
    cache.charge(&second, 1);
    assert!(!Arc::ptr_eq(&first, &cache.slot("first")));
    let huge = cache.slot("huge");
    cache.charge(&huge, HISTORY_BYTES + 1);
    assert!(!Arc::ptr_eq(&huge, &cache.slot("huge")));
    assert!(Arc::ptr_eq(&second, &cache.slot("second")));
    cache.invalidate(Some("second"));
    cache.charge(&second, 1);
    assert!(!Arc::ptr_eq(&second, &cache.slot("second")));
    cache.invalidate(None);
    assert!(cache.0.lock().unwrap().is_empty());
}

fn needs_owner(state: &Snapshot) -> bool {
    Runtime::is_run_active(state)
        || state.scheduling_in_progress()
        || state.mode.compile_view().review_graph.is_some()
}

pub(super) fn load(reader: &Store, id: &str) -> ApiResult<Snapshot> {
    reader.load_optional(id).map_err(ApiError::internal)?.ok_or_else(ApiError::run_not_found)
}

pub(super) fn revision(reader: &Store, id: &str) -> ApiResult<(i64, i64)> {
    reader.run_event_revision(id).map_err(ApiError::internal)?.ok_or_else(ApiError::run_not_found)
}

pub(super) fn projection(
    service: &Arc<Service>,
    reader: &Reader,
    id: &str,
) -> ApiResult<Arc<Snapshot>> {
    Ok(versioned_projection(service, reader, id)?.state)
}

fn versioned_projection(service: &Arc<Service>, reader: &Reader, id: &str) -> ApiResult<Projection> {
    let Some(cache) = history_cache(service) else {
        return replay(reader, id).map(|(projection, _)| projection);
    };
    let slot = cache.slot(id);
    // Only same-Run readers wait for replay. Check visibility and sequence
    // even on a hit; a rename or deletion invalidates all read paths at once.
    let mut cached = slot.state.lock()?;
    if let Some(hit) = cached.as_ref() {
        if hit.generation == reader.generation() && hit.revision == history_revision(reader, id)? {
            let projection = hit.clone();
            drop(cached);
            cache.trace_read(true);
            return Ok(projection);
        }
        *cached = None;
    }
    let (projection, bytes) = replay(reader, id)?;
    if !needs_owner(&projection.state) {
        cache.charge(&slot, bytes);
        *cached = Some(projection.clone());
    } else {
        cache.charge(&slot, 0);
    }
    drop(cached);
    cache.trace_read(false);
    Ok(projection)
}

/// A cold request may be routed to the primary only to borrow its data root.
/// Do not queue behind a different conversation's projection lock. Standalone
/// (unregistered) services still check their projection in the handler.
pub(super) fn historical_root(service: &Arc<Service>, id: &str) -> Result<Option<PathBuf>, String> {
    let Some(root) = known_service_root(service).filter(|_| !id.is_empty()) else {
        return Ok(None);
    };
    let live = indexed(&root, id)?.is_some_and(|owner| Arc::ptr_eq(service, &owner));
    Ok((!live).then_some(root))
}

// A full projection is already a JSON tree. Serialize only the small envelope
// and move the tree into it instead of cloning every event during navigation.
pub(super) fn poll_reply(mut reply: SnapshotPollResponse) -> ApiResult<Value> {
    let snapshot = reply.snapshot.take();
    let mut envelope = serde_json::to_value(reply).map_err(ApiError::internal)?;
    if let Some(snapshot) = snapshot {
        envelope["snapshot"] = snapshot;
    }
    Ok(envelope)
}

/// A live writer needs its own cursor and mutex. A cold writer may offer
/// recovery on the workbench, without taking ownership of historical work.
pub(super) fn cold_snapshot(
    primary: &Arc<Service>,
    polling: bool,
    body: &Value,
) -> ApiResult<Option<Value>> {
    let metadata = body["detail"] == "metadata";
    let versioned = metadata && body["withVersion"] == true;
    if !polling && metadata && !versioned {
        return Ok(None);
    }
    let Some(id) = body["runId"].as_str().filter(|id| !id.is_empty()) else {
        return Ok(None);
    };
    let root = service_data_root(primary).map_err(ApiError::internal)?;
    if indexed(&root, id).map_err(ApiError::internal)?.is_some() {
        return Ok(None);
    }
    let reader = history_reader(&root).map_err(ApiError::internal)?;
    // Use a separate namespace from Runtime's epoch/revision. Never relabel a
    // live delta base or acknowledge a later write with an earlier projection.
    let version = |r: HistoryRevision| format!("history:{}:{}:{}:{}",
        reader.generation(), r.repairs, r.warm_requests, r.sequence);
    let reply = |version, snapshot| {
        poll_reply(SnapshotPollResponse {
            version, snapshot, delta: None, activity: run_activity(id), busy: None,
        }).map(Some)
    };
    if polling {
        let poll: SnapshotPollRequest =
            serde_json::from_value(body.clone()).map_err(|e| e.to_string())?;
        if let Some(requested) = poll.version.filter(|v| v.starts_with("history:")) {
            if requested == version(history_revision(&reader, id)?) {
                return reply(requested, None);
            }
        }
    }
    let Projection { state, revision, .. } = versioned_projection(primary, &reader, id)?;
    // A selected, interrupted Direct conversation needs a current check
    // of the exact owner. A history preview never enters this path. Avoid
    // giving a waiting projection a history version that will never expire.
    if needs_owner(&state) || (state.is_direct() && (state.paused || state.can_resume_node("task"))) {
        if polling { return Ok(None); }
        let owner = service_for_run(primary, id, false)?;
        let mut runtime = owner.runtime.lock()?;
        if runtime.state.run_id != id { return Err(ApiError::lookup_busy()); }
        runtime.refresh_direct_recovery();
        let (mut projected, observed) = if metadata {
            let (view, version) = workbench_metadata(&runtime).map_err(ApiError::internal)?;
            (Arc::unwrap_or_clone(view), version)
        } else {
            (runtime.browser_wire().map_err(ApiError::internal)?, runtime.snapshot_version())
        };
        if body["compact"] == true {
            if let Some(events) = projected["events"].as_array_mut() {
                events.retain(|event| event["type"] != "output");
            }
        }
        return if versioned { reply(observed, Some(projected)) } else { Ok(Some(projected)) };
    }
    let snapshot = snapshot_wire(&state, metadata).map_err(ApiError::internal)?;
    if polling || versioned {
        reply(version(revision), Some(snapshot))
    } else {
        Ok(Some(snapshot))
    }
}

/// A recovery preview is never part of the replay cache. History pages and
/// diagnostics always see the actual event log and historical phase.
pub(super) fn workbench_metadata(runtime: &Runtime) -> Result<(Arc<Value>, String), String> {
    let version = runtime.snapshot_version();
    if let Some((view, action)) = runtime.recovery_preview()? {
        // A late Pi receipt can retire the original launch requirement
        // without changing the journal. Recheck it on conditional reads.
        let reason = action.as_ref().map_or("graph", |hint| hint.reason.as_str());
        let version = format!("{version}:recovery:{reason}");
        let value = crate::snapshot_view::metadata_with_recovery(&view, action)?;
        return Ok((Arc::new(value), version));
    }
    Ok((runtime.browser_metadata()?, version))
}
