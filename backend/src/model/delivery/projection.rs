//! Workbench output for one metadata observation. Read the same ordered
//! events as the transcript, without rescanning the Run for each Stop.
use super::{
    DeliveryRecord, DeliveryStatus, DeliveryTarget, DeliveryWriters, Event, EventKind, History,
    Snapshot, Stops, Writer,
};
use serde::Serialize;
use std::collections::BTreeMap;

/// Queue controls and the badge reflect the same domain decision.
/// Keep the receipt even when its controls have expired.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DeliveryDisplay {
    Submitted, Queued, Accepted, Consumed, Handled, Failed,
}

impl DeliveryRecord<&str, &Event> {
    fn display(&self, writers: &DeliveryWriters<'_>) -> Option<DeliveryDisplay> {
        use DeliveryDisplay as View;
        use DeliveryStatus::*;
        match self.status {
            Submitted => writers.owns(&self.submission.kind).then_some(View::Submitted),
            Queued => self.can_target(writers).then_some(View::Queued),
            Accepted => writers.owns(&self.submission.kind).then_some(View::Accepted),
            Consumed => Some(View::Consumed),
            Handled => Some(View::Handled),
            Failed => Some(View::Failed),
            Unknown | Withdrawn => None,
        }
    }
}

/// Refer to immutable events, never duplicate prompts, images or errors.
#[derive(Serialize, ts_rs::TS)]
pub(crate) struct DeliveryRow {
    #[ts(type = "number")]
    submission: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(type = "number", optional)]
    receipt: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    display: Option<DeliveryDisplay>,
}

/// Only the current revision may receive an asynchronous Stop draft.
/// A candidate permits a read, never a replay or a live queue action.
#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoppedQueueOwner {
    execution_id: String,
    node: String,
    merger: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    recovered_by: Option<String>,
}

impl Writer<'_> {
    fn queue_owner(self, recovered_by: Option<String>) -> StoppedQueueOwner {
        StoppedQueueOwner {
            execution_id: self.execution.id.clone(), node: self.execution.node.clone(),
            merger: self.merger, recovered_by,
        }
    }
}

/// Browser read model derived from accepted per-request statuses.
#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeliveryFacts {
    rows: Vec<DeliveryRow>,
    #[ts(type = "number[]")]
    withdrawn_sequences: Vec<i64>,
    stopped_queues: Vec<StoppedQueueOwner>,
}

pub(crate) struct DeliveryProjection<'a> {
    history: History<'a>,
    stops: Stops<'a>,
}

impl<'a> DeliveryProjection<'a> {
    pub(crate) fn new(state: &'a Snapshot) -> Self {
        Self {
            history: History::default(),
            stops: Stops::new(state.execution_stop_requests.iter().map(String::as_str)),
        }
    }

    pub(crate) fn read(&mut self, event: &'a Event) -> bool {
        self.stops.read(event);
        self.history.read(event)
    }

    pub(crate) fn withdrawn(&self, owner: &str, sequence: i64) -> bool {
        self.history.records.get(&sequence).is_some_and(|record|
            record.target == DeliveryTarget::Execution(owner) && record.status == DeliveryStatus::Withdrawn)
    }

    pub(crate) fn finish(self, state: &Snapshot) -> DeliveryFacts {
        let mut withdrawn_sequences = Vec::new();
        let mut rows = Vec::with_capacity(self.history.records.len());
        let mut stopped = BTreeMap::new();
        if self.history.records.is_empty() {
            return DeliveryFacts { rows, withdrawn_sequences, stopped_queues: Vec::new() };
        }
        let writers = DeliveryWriters::new(state);
        for (sequence, row) in self.history.records {
            rows.push(DeliveryRow {
                submission: sequence,
                receipt: row.receipt.map(|event| event.sequence),
                display: row.display(&writers),
            });
            let DeliveryTarget::Execution(id) = row.target else { continue };
            if row.status == DeliveryStatus::Withdrawn {
                withdrawn_sequences.push(sequence);
            }
            if stopped.contains_key(id) { continue; }
            let EventKind::Steered { node, .. } = &row.submission.kind else { continue };
            let Some(writer) = writers.stopped(node, id) else { continue };
            let Some(stop) = self.stops.interrupted(writer) else { continue };
            if sequence <= stop.started || sequence >= stop.stopped { continue; }
            // A confirmed claim survives removal of the last queue entry.
            // Only this exact request can install the recovered draft.
            if let Some(request) = stop.claim {
                stopped.insert(id, writer.queue_owner(Some(request.to_owned())));
            } else if row.status == DeliveryStatus::Queued || (stop.terminal.is_none()
                && matches!(row.status, DeliveryStatus::Submitted | DeliveryStatus::Unknown)) {
                stopped.insert(id, writer.queue_owner(None));
            }
        }
        DeliveryFacts { rows, withdrawn_sequences, stopped_queues: stopped.into_values().collect() }
    }
}
