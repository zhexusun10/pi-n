//! Live output never changes the event prefix. Late output for a settled
//! attempt can change recovery evidence, so it needs the general projection.
use super::{Execution, Snapshot, Value};
use crate::api_contract::{ExecutionUpdate, SnapshotDelta};
use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
};

const COLLECTIONS: [&str; 2] = ["executions", "mergers"];

/// Last advertised projection. Keep the large immutable history shared, even
/// when a concurrent reader is still serializing the original full snapshot.
#[derive(Clone)]
pub(crate) struct BrowserBase {
    pub(crate) metadata: Arc<Value>,
    run_metrics: Option<Value>,
    // Materialize only touched rows, never a chain of patches.
    rows: [BTreeMap<usize, Value>; 2],
}

impl BrowserBase {
    pub(crate) fn new(metadata: Arc<Value>) -> Self {
        Self {
            metadata,
            run_metrics: None,
            rows: Default::default(),
        }
    }

    pub(crate) fn advance(&mut self, delta: &SnapshotDelta) {
        if let Some(metrics) = delta.set.get("runMetrics") {
            self.run_metrics = Some(metrics.clone());
        }
        for patch in delta.execution_updates.iter().flatten() {
            let i = usize::from(patch.merger);
            let key = COLLECTIONS[i];
            let base = &self.metadata[key];
            let row = self.rows[i]
                .entry(patch.index)
                .or_insert_with(|| base[patch.index].clone());
            row["outputBytes"] = patch.output_bytes.into();
            row["pid"] = patch.pid.into();
            if let Some(metrics) = &patch.metrics {
                row["metrics"] = metrics.clone();
            }
        }
    }

    pub(crate) fn get(&self, key: &str) -> Option<&Value> {
        if key == "runMetrics" && self.run_metrics.is_some() {
            return self.run_metrics.as_ref();
        }
        self.metadata.get(key)
    }

    pub(crate) fn matches_field(&self, key: &str, next: &Value) -> bool {
        let Some(base) = self.get(key) else {
            return false;
        };
        if let Some(i) = COLLECTIONS.iter().position(|&name| name == key) {
            if !self.rows[i].is_empty() {
                let (Some(old), Some(new)) = (base.as_array(), next.as_array()) else {
                    return false;
                };
                return old.len() == new.len()
                    && new
                        .iter()
                        .enumerate()
                        .all(|(j, row)| self.rows[i].get(&j).unwrap_or(&old[j]) == row);
            }
        }
        base == next
    }
}

pub(crate) struct OutputCursor {
    version: String,
    run: String,
    after: i64,
    event_cursor: i64,
    lengths: [usize; 2],
    positions: HashMap<String, (usize, usize)>,
    dirty: [BTreeMap<usize, bool>; 2],
}

impl OutputCursor {
    pub(crate) fn new(version: String, metadata: &Value) -> Option<Self> {
        let mut lengths = [0; 2];
        let mut positions = HashMap::new();
        for (i, key) in COLLECTIONS.iter().enumerate() {
            let rows = metadata[*key].as_array()?;
            lengths[i] = rows.len();
            for (j, row) in rows.iter().enumerate() {
                if row["status"] == "running" {
                    let id = row["id"].as_str()?.to_owned();
                    if positions.insert(id, (i, j)).is_some() {
                        return None;
                    }
                }
            }
        }
        Some(Self {
            version,
            run: metadata["runId"].as_str()?.to_owned(),
            after: metadata["events"]
                .as_array()?
                .last()
                .map_or(Some(0), |e| e["sequence"].as_i64())?,
            event_cursor: metadata["eventCursor"].as_i64()?,
            lengths,
            positions,
            dirty: Default::default(),
        })
    }

    pub(crate) fn record(
        &mut self,
        state: &Snapshot,
        outputs: &[(String, usize, bool)],
        metrics: bool,
    ) -> bool {
        let collections = [&state.executions, &state.mode.compile_view().mergers];
        for (id, _, _) in outputs {
            let Some(&(i, j)) = self.positions.get(id) else {
                return false;
            };
            let Some(row) = collections[i].get(j) else {
                return false;
            };
            if row.id != *id || row.status != "running" {
                return false;
            }
            *self.dirty[i].entry(j).or_default() |= metrics;
        }
        true
    }

    pub(crate) fn delta(
        &mut self,
        state: &Snapshot,
        requested: &str,
        version: &str,
    ) -> Result<Option<SnapshotDelta>, String> {
        let collections: [&[Execution]; 2] = [&state.executions, &state.mode.compile_view().mergers];
        if self.version != requested
            || self.run != state.run_id
            // A log-only patch can inherit decisions only from this exact
            // event prefix, even when its final receipt was filtered out.
            || self.event_cursor != state.event_cursor()
            || self.dirty.iter().all(BTreeMap::is_empty)
            || collections
                .iter()
                .zip(self.lengths)
                .any(|(items, len)| items.len() != len)
        {
            return Ok(None);
        }
        let mut set = BTreeMap::new();
        let mut updates = Vec::new();
        for (i, items) in collections.iter().enumerate() {
            for (&index, &metrics) in &self.dirty[i] {
                let e = &items[index];
                updates.push(ExecutionUpdate {
                    merger: i == 1,
                    index,
                    id: e.id.clone(),
                    output_bytes: e.output_bytes.max(e.output.len()),
                    pid: e.pid,
                    metrics: metrics
                        .then(|| serde_json::to_value(&e.metrics))
                        .transpose()
                        .map_err(|e| e.to_string())?,
                });
            }
        }
        if self
            .dirty
            .iter()
            .any(|rows| rows.values().any(|changed| *changed))
        {
            set.insert(
                "runMetrics".into(),
                serde_json::to_value(&state.run_metrics).map_err(|e| e.to_string())?,
            );
        }
        self.dirty = Default::default();
        self.version = version.to_owned();
        Ok(Some(SnapshotDelta {
            base_version: requested.into(),
            version: version.into(),
            after_sequence: self.after,
            events: Vec::new(),
            removed: Vec::new(),
            set,
            execution_updates: Some(updates),
        }))
    }
}
