//! Durable delivery belongs to a single Planner attempt or execution.
//! The mailbox translates Pi frames. These rules also apply to local
//! timeouts, queue actions and replay, none of which need a Pi frame.
use super::{EventKind, Snapshot};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryStatus {
    /// The submission event itself. Never emit a second status for it.
    #[serde(skip)]
    Submitted,
    Queued,
    Accepted,
    Consumed,
    Handled,
    Failed,
    Withdrawn,
    Unknown,
}

impl DeliveryStatus {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Submitted => "submitted",
            Self::Queued => "queued",
            Self::Accepted => "accepted",
            Self::Consumed => "consumed",
            Self::Handled => "handled",
            Self::Failed => "failed",
            Self::Withdrawn => "withdrawn",
            Self::Unknown => "unknown",
        }
    }

    pub(crate) fn pending(self) -> bool {
        matches!(
            self,
            Self::Submitted | Self::Queued | Self::Accepted | Self::Unknown
        )
    }

    pub(crate) fn excluded_from_prompt(self) -> bool {
        matches!(self, Self::Handled | Self::Failed | Self::Withdrawn)
    }

    fn accepts(self, next: Self) -> bool {
        if self == next {
            return false;
        }
        match next {
            Self::Submitted => false,
            // A deadline can only report a missing acknowledgement.
            Self::Unknown => self == Self::Submitted,
            // The exact user object reached Pi. An acknowledgement can arrive
            // before or after it, including a transport error during shutdown.
            // A confirmed withdrawal already returned this exact item to
            // the composer. Neither role can return it and also consume it.
            Self::Consumed => self != Self::Withdrawn,
            _ => self.pending(),
        }
    }
}

/// Borrow IDs while folding the log. Only timers and pending RPC calls need
/// to own a copy of the target across the Run lock boundary.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd, Hash)]
pub(crate) enum DeliveryTarget<T = String> {
    Planner(T),
    Execution(T),
}

impl DeliveryTarget<String> {
    pub(crate) fn borrowed(&self) -> DeliveryTarget<&str> {
        match self {
            Self::Planner(id) => DeliveryTarget::Planner(id),
            Self::Execution(id) => DeliveryTarget::Execution(id),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd, Hash)]
pub(crate) struct DeliveryKey<'a> {
    pub target: DeliveryTarget<&'a str>,
    pub request_id: &'a str,
}

impl<'a> DeliveryTarget<&'a str> {
    pub(crate) fn request(self, request_id: &'a str) -> DeliveryKey<'a> {
        DeliveryKey {
            target: self,
            request_id,
        }
    }
}

impl EventKind {
    pub(crate) fn delivery(&self) -> Option<(DeliveryKey<'_>, DeliveryStatus)> {
        let (target, id, status) = match self {
            Self::Steered {
                execution_id,
                request_id: Some(id),
                ..
            } => (
                DeliveryTarget::Execution(execution_id.as_str()),
                id,
                DeliveryStatus::Submitted,
            ),
            Self::PlannerSteerSubmitted {
                planning_id,
                request_id,
                ..
            } => (
                DeliveryTarget::Planner(planning_id.as_str()),
                request_id,
                DeliveryStatus::Submitted,
            ),
            Self::NodeSteerStatus {
                execution_id,
                request_id,
                status,
                ..
            } => (
                DeliveryTarget::Execution(execution_id.as_str()),
                request_id,
                *status,
            ),
            Self::PlannerSteerStatus {
                planning_id,
                request_id,
                status,
                ..
            } => (
                DeliveryTarget::Planner(planning_id.as_str()),
                request_id,
                *status,
            ),
            _ => return None,
        };
        Some((target.request(id), status))
    }
}

impl DeliveryKey<'_> {
    pub(crate) fn status(self, state: &Snapshot) -> Option<DeliveryStatus> {
        // Ignore orphan acknowledgements. Only a submission creates a request.
        let mut latest = None;
        for event in state.events.iter().rev() {
            let Some((key, status)) = event.kind.delivery() else {
                continue;
            };
            if self != key {
                continue;
            }
            if status == DeliveryStatus::Submitted {
                return Some(latest.unwrap_or(status));
            }
            latest.get_or_insert(status);
        }
        None
    }

    /// Earlier receipts in the same database transaction count as evidence.
    pub(crate) fn transition(
        self,
        state: &Snapshot,
        batch: &[EventKind],
        next: DeliveryStatus,
        error: Option<String>,
    ) -> Option<EventKind> {
        let previous = batch
            .iter()
            .rev()
            .filter_map(EventKind::delivery)
            .find_map(|(key, status)| (key == self).then_some(status))
            .or_else(|| self.status(state))?;
        if !previous.accepts(next) {
            return None;
        }
        Some(self.event(next, error))
    }

    fn event(self, status: DeliveryStatus, error: Option<String>) -> EventKind {
        let request_id = self.request_id.to_owned();
        match self.target {
            DeliveryTarget::Planner(id) => EventKind::PlannerSteerStatus {
                user_turn_offset: None,
                planning_id: id.into(),
                request_id,
                status,
                error,
            },
            DeliveryTarget::Execution(id) => EventKind::NodeSteerStatus {
                execution_id: id.into(),
                request_id,
                status,
                error,
            },
        }
    }
}

/// Fold in event order so a recall cannot claim a later submission, another
/// execution, or an unrelated event with the same sequence in a different Run.
/// The search reader uses this fold without retaining a second event history.
#[derive(Default)]
pub(crate) struct SteerWithdrawals {
    owners: HashMap<i64, String>,
    removed: BTreeSet<i64>,
}

impl SteerWithdrawals {
    pub(crate) fn observe(&mut self, sequence: i64, event: &EventKind) {
        match event {
            EventKind::Steered { execution_id, .. } => {
                self.owners.insert(sequence, execution_id.clone());
            }
            EventKind::SteersWithdrawn {
                execution_id,
                message_sequences,
            } => {
                for id in message_sequences {
                    if *id < sequence && self.owners.get(id) == Some(execution_id) {
                        self.removed.insert(*id);
                    }
                }
            }
            _ => {}
        }
    }

    pub(crate) fn into_sequences(self) -> BTreeSet<i64> {
        self.removed
    }
}

impl Snapshot {
    pub(crate) fn withdrawn_steer_sequences(&self) -> BTreeSet<i64> {
        if !self
            .events
            .iter()
            .any(|event| matches!(event.kind, EventKind::SteersWithdrawn { .. }))
        {
            return BTreeSet::new();
        }
        let mut withdrawals = SteerWithdrawals::default();
        for event in &self.events {
            withdrawals.observe(event.sequence, &event.kind);
        }
        withdrawals.into_sequences()
    }

    pub(crate) fn trace_delivery(&self, event: &super::Event) {
        let Some((key, status)) = event.kind.delivery() else {
            return;
        };
        if status == DeliveryStatus::Submitted {
            return;
        }
        let role = match key.target {
            DeliveryTarget::Planner(_) => "planner",
            DeliveryTarget::Execution(_) => "execution",
        };
        let sent = self
            .events
            .iter()
            .rev()
            .find(|prior| prior.kind.delivery() == Some((key, DeliveryStatus::Submitted)));
        if let Some(sent) = sent {
            let elapsed = super::now().saturating_sub(sent.timestamp);
            let metric = match status {
                DeliveryStatus::Consumed => "steer_consumption_ms",
                DeliveryStatus::Accepted
                | DeliveryStatus::Handled
                | DeliveryStatus::Queued
                | DeliveryStatus::Failed => "steer_ack_ms",
                _ => "steer_status_ms",
            };
            let status = status.as_str();
            eprintln!("[Pi^n] [Delivery] role={role} status={status} {metric}={elapsed}");
        }
    }

    /// Closing an execution retires only the submissions still missing a
    /// response. Use the same transaction as its final output.
    pub(crate) fn finish_delivery(&self, execution_id: &str, batch: &mut Vec<EventKind>) {
        let target = DeliveryTarget::Execution(execution_id);
        let mut seen: std::collections::BTreeSet<String> = batch
            .iter()
            .filter_map(EventKind::delivery)
            .filter(|(key, _)| key.target == target)
            .map(|(key, _)| key.request_id.to_owned())
            .collect();
        for event in self.events.iter().rev() {
            if matches!(&event.kind, EventKind::Started { execution, .. } | EventKind::MergerStarted { execution }
                if execution.id == execution_id)
            {
                break;
            }
            let Some((key, status)) = event.kind.delivery() else {
                continue;
            };
            if key.target == target
                && seen.insert(key.request_id.to_owned())
                && status == DeliveryStatus::Submitted
            {
                batch.push(key.event(DeliveryStatus::Unknown, None));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Event;

    #[test]
    fn acknowledgements_are_scoped_to_the_attempt_and_cannot_reopen_a_delivery() {
        use DeliveryStatus::*;
        let mut state = Snapshot::default();
        let mut batch = Vec::new();
        let owner = DeliveryTarget::Planner("plan").request("same");
        let other = DeliveryTarget::Planner("other").request("same");
        let worker = DeliveryTarget::Execution("plan").request("same");
        state.events.push(Event {
            sequence: 1,
            timestamp: 1,
            kind: EventKind::PlannerSteerSubmitted {
                receipt_in_metadata: true,
                planning_id: "plan".into(),
                request_id: "same".into(),
                instruction: "example".into(),
                images: None,
            },
        });
        for foreign in [other, worker] {
            assert!(foreign.transition(&state, &batch, Queued, None).is_none());
        }
        for status in [Unknown, Queued, Consumed] {
            batch.push(owner.transition(&state, &batch, status, None).unwrap());
        }
        for status in [
            Unknown, Queued, Accepted, Consumed, Handled, Failed, Withdrawn,
        ] {
            assert!(
                owner.transition(&state, &batch, status, None).is_none(),
                "{status:?}"
            );
        }
        assert!(!Queued.accepts(Unknown));
        assert!(Failed.accepts(Consumed));
        assert!(!Withdrawn.accepts(Consumed));
    }

    #[test]
    fn planner_and_execution_receipts_keep_the_same_wire_status_on_replay() {
        for status in [
            "queued",
            "accepted",
            "consumed",
            "handled",
            "failed",
            "withdrawn",
            "unknown",
        ] {
            for (kind, field) in [
                ("planner_steer_status", "planning_id"),
                ("node_steer_status", "execution_id"),
            ] {
                let value = serde_json::json!({"type":kind,field:"attempt","request_id":"same","status":status});
                let event: EventKind = serde_json::from_value(value.clone()).unwrap();
                let (_, current) = event.delivery().unwrap();
                assert_eq!(current.as_str(), status);
                assert_eq!(serde_json::to_value(event).unwrap(), value);
            }
        }
    }
}
