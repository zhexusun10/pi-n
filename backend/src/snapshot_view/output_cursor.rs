//! Live output never changes the event prefix. Late output for a settled
//! attempt can change recovery evidence, so it needs the general projection.
use super::{execution_metadata_with_status, Execution, Snapshot, Value};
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
    output: BTreeMap<String, Value>,
    // Materialize only touched rows, never a chain of patches. Legacy clients
    // can replace one collection without retiring the other one's overlay.
    rows: [BTreeMap<usize, Value>; 2],
}

impl BrowserBase {
    pub(crate) fn new(metadata: Arc<Value>) -> Self {
        Self {
            metadata,
            output: BTreeMap::new(),
            rows: Default::default(),
        }
    }

    pub(crate) fn advance(&mut self, delta: &SnapshotDelta) {
        for (key, value) in &delta.set {
            debug_assert!(self.metadata.get(key).is_some());
            if let Some(i) = COLLECTIONS.iter().position(|&name| name == key) {
                self.rows[i].clear();
            }
            self.output.insert(key.clone(), value.clone());
        }
        for patch in delta.execution_updates.iter().flatten() {
            let i = usize::from(patch.merger);
            let key = COLLECTIONS[i];
            let base = self.output.get(key).unwrap_or(&self.metadata[key]);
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
        self.output.get(key).or_else(|| self.metadata.get(key))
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
    statuses: [Vec<String>; 2],
    positions: HashMap<String, (usize, usize)>,
    dirty: [BTreeMap<usize, bool>; 2],
}

impl OutputCursor {
    pub(crate) fn new(version: String, metadata: &Value) -> Option<Self> {
        let mut statuses: [Vec<String>; 2] = Default::default();
        let mut positions = HashMap::new();
        for (i, key) in COLLECTIONS.iter().enumerate() {
            for (j, row) in metadata[*key].as_array()?.iter().enumerate() {
                statuses[i].push(row["status"].as_str()?.to_owned());
                // Match Store::apply_output's lookup order, even for old data.
                positions
                    .entry(row["id"].as_str()?.to_owned())
                    .or_insert((i, j));
            }
        }
        Some(Self {
            version,
            run: metadata["runId"].as_str()?.to_owned(),
            after: metadata["events"]
                .as_array()?
                .last()
                .map_or(Some(0), |e| e["sequence"].as_i64())?,
            statuses,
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
        let collections = [&state.executions, &state.mergers];
        for (id, _, _) in outputs {
            let Some(&(i, j)) = self.positions.get(id) else {
                return false;
            };
            let Some(row) = collections[i].get(j) else {
                return false;
            };
            if row.id != *id || row.status != "running" || self.statuses[i][j] != "running" {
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
        sparse: bool,
    ) -> Result<Option<SnapshotDelta>, String> {
        let collections: [&[Execution]; 2] = [&state.executions, &state.mergers];
        if self.version != requested
            || self.run != state.run_id
            || self.dirty.iter().all(BTreeMap::is_empty)
            || collections
                .iter()
                .zip(&self.statuses)
                .any(|(items, statuses)| items.len() != statuses.len())
        {
            return Ok(None);
        }
        let mut set = BTreeMap::new();
        let mut updates = Vec::new();
        for (i, items) in collections.iter().enumerate() {
            if self.dirty[i].is_empty() {
                continue;
            }
            if sparse {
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
            } else {
                let rows: Vec<_> = items
                    .iter()
                    .zip(&self.statuses[i])
                    .map(|(e, status)| execution_metadata_with_status(e, status))
                    .collect();
                set.insert(
                    COLLECTIONS[i].into(),
                    serde_json::to_value(rows).map_err(|e| e.to_string())?,
                );
            }
        }
        if self
            .dirty
            .iter()
            .any(|rows| rows.values().any(|changed| *changed))
        {
            set.insert(
                "runMetrics".into(),
                serde_json::to_value(super::browser_run_metrics(state)).map_err(|e| e.to_string())?,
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
            execution_updates: sparse.then_some(updates),
        }))
    }
}
