//! Durable delivery belongs to a single Planner attempt or execution.
//! The mailbox translates Pi frames. These rules also apply to local
//! timeouts, queue actions and replay, none of which need a Pi frame.
use super::{Event, EventKind, Execution, RecalledMessage, Snapshot};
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
        match next {
            Self::Submitted => false,
            Self::Unknown => self == Self::Submitted,
            // Pi gives one prompt disposition. A late response can settle a
            // missing reply, not replace another acknowledgement.
            Self::Queued | Self::Accepted | Self::Handled | Self::Failed => {
                matches!(self, Self::Submitted | Self::Unknown)
            }
            Self::Withdrawn => self.pending(),
            // The actual user object outranks even a transport failure, but
            // cannot also have been returned to the composer.
            Self::Consumed => !matches!(self, Self::Consumed | Self::Withdrawn),
        }
    }
}

/// Observations are not wire statuses. In particular, no observation creates
/// a request, and only a marked user start can carry a Planner log cursor.
#[derive(Clone, Copy, Debug)]
pub(crate) enum DeliveryEvidence<'a> {
    MissingReply,
    Queued,
    Accepted,
    Handled,
    Failed(Option<&'a str>),
    Consumed { user_turn_offset: Option<u64> },
}

/// A live retry need not resolve a process (it may have exited). The receipt
/// still binds the actual attempt and selection. Legacy receipts were live only.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case")]
pub enum WithdrawalScope {
    Withdraw {
        owner_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        queued_message_id: Option<String>,
    },
    RecoverStopped {
        execution_id: String,
    },
}

/// Single-item confirmations carry only an identity. A queue drain can
/// additionally return user input owned by Pi or an extension.
pub(crate) enum RemovedInput {
    Request(String),
    Reported {
        request_id: Option<String>,
        message: RecalledMessage,
    },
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
    pub(crate) fn id(self) -> &'a str {
        match self {
            Self::Planner(id) | Self::Execution(id) => id,
        }
    }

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

struct DeliveryRecord<'a> {
    key: DeliveryKey<'a>,
    submission: &'a Event,
    status: DeliveryStatus,
}

impl DeliveryRecord<'_> {
    fn apply(&mut self, status: DeliveryStatus) -> bool {
        if !self.status.accepts(status) {
            return false;
        }
        self.status = status;
        true
    }

    fn transition(&mut self, evidence: DeliveryEvidence<'_>) -> Option<EventKind> {
        use DeliveryEvidence::*;
        let (status, error, offset) = match evidence {
            MissingReply => (DeliveryStatus::Unknown, None, None),
            Queued => (DeliveryStatus::Queued, None, None),
            Accepted => (DeliveryStatus::Accepted, None, None),
            Handled => (DeliveryStatus::Handled, None, None),
            Failed(error) => (DeliveryStatus::Failed, error, None),
            Consumed { user_turn_offset } => (DeliveryStatus::Consumed, None, user_turn_offset),
        };
        self.advance(status, error, offset)
    }

    fn advance(
        &mut self,
        status: DeliveryStatus,
        error: Option<&str>,
        user_turn_offset: Option<u64>,
    ) -> Option<EventKind> {
        if !self.apply(status) {
            return None;
        }
        let request_id = self.key.request_id.to_owned();
        let error = error.map(str::to_owned);
        Some(match self.key.target {
            DeliveryTarget::Planner(id) => EventKind::PlannerSteerStatus {
                planning_id: id.into(),
                request_id,
                status,
                user_turn_offset,
                error,
            },
            DeliveryTarget::Execution(id) => EventKind::NodeSteerStatus {
                execution_id: id.into(),
                request_id,
                status,
                error,
            },
        })
    }
}

/// Only the selectors are borrowed, not the Run. The same proof can be
/// rechecked after reading the sealed log without holding the Run lock.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct StopBoundary<'a> {
    node: &'a str,
    execution_id: &'a str,
    started: i64,
    pub(crate) stopped: i64,
    terminal: i64,
    pub(crate) bytes: usize,
}

/// One transaction's view, in submission order. Only borrow the event log
/// under the Run lock; never copy drafts or attachments across an RPC wait.
#[derive(Default)]
pub(crate) struct Deliveries<'a> {
    index: HashMap<DeliveryKey<'a>, usize>,
    records: Vec<DeliveryRecord<'a>>,
}

impl Snapshot {
    /// Final status by owner and request. Build once per batch, and only
    /// for actual receipts, never model deltas. A receipt without a preceding
    /// durable submission has no slot, including during replay.
    pub(crate) fn deliveries(&self) -> Deliveries<'_> {
        let withdrawn = self.withdrawn_steer_sequences();
        let mut deliveries = Deliveries::default();
        for event in &self.events {
            let Some((key, status)) = event.kind.delivery() else {
                continue;
            };
            deliveries.observe(event, key, status, &withdrawn);
        }
        deliveries
    }

    /// Only the current attempt with an explicit stop can be draining
    /// (Ok(None)). A sealed boundary also needs its own typed user failure.
    pub(crate) fn stop_boundary<'a>(
        &self,
        node: &'a str,
        id: &'a str,
    ) -> Result<Option<StopBoundary<'a>>, &'static str> {
        const INVALID: &str = "No matching user interruption for this execution";
        // A literal node named merger (or merge:...) has a separate attempt history.
        let same_node = |e: &&Execution| e.node == node;
        let (execution, merger) = match (
            self.executions.iter().rfind(same_node).filter(|e| e.id == id),
            self.mergers.iter().rfind(same_node).filter(|e| e.id == id),
        ) {
            (Some(e), None) if self.nodes.contains_key(node) && !self.stale_node_attempt(e) => (e, false),
            (None, Some(e)) if !self.superseded_execution_ids.contains(&e.id) => {
                if let Some(target) = node.strip_prefix("merge:") {
                    if self.nodes.get(target).is_none_or(|n| n.revision != e.revision.max(1)) {
                        return Err(INVALID);
                    }
                }
                (e, true)
            }
            _ => return Err(INVALID),
        };
        let mut started = None;
        let mut stopped = None;
        let mut terminal = None;
        for event in &self.events {
            let (error, bytes) = match &event.kind {
                EventKind::Started { execution, .. } | EventKind::MergerStarted { execution }
                    if execution.id == id =>
                {
                    if execution.node != node
                        || execution.status != "running"
                        || merger != matches!(event.kind, EventKind::MergerStarted { .. })
                        || started.replace(event.sequence).is_some()
                    {
                        return Err(INVALID);
                    }
                    continue;
                }
                EventKind::ExecutionStopRequested { execution_ids }
                    if execution_ids.contains(&execution.id) =>
                {
                    if terminal.is_some() {
                        return Err(INVALID);
                    }
                    stopped.get_or_insert(event.sequence);
                    continue;
                }
                EventKind::Failed { execution_id: Some(owner), node: name, error, output_bytes, .. }
                    if owner == id =>
                {
                    if merger || name != node {
                        return Err(INVALID);
                    }
                    (error, *output_bytes)
                }
                EventKind::MergerFailed { execution_id, error, output_bytes, .. } if execution_id == id => {
                    if !merger {
                        return Err(INVALID);
                    }
                    (error, *output_bytes)
                }
                EventKind::Finished { execution_id, .. } | EventKind::MergerFinished { execution_id, .. }
                    if execution_id == id =>
                {
                    return Err(INVALID);
                }
                _ => continue,
            };
            if !error.user_interrupted() || terminal.replace((event.sequence, bytes)).is_some() {
                return Err(INVALID);
            }
        }
        let started = started.ok_or(INVALID)?;
        let stopped = stopped.filter(|seq| *seq > started).ok_or(INVALID)?;
        match (execution.status.as_str(), terminal) {
            ("running", None) => Ok(None),
            ("failed", Some((terminal, bytes))) if terminal > stopped && bytes == execution.output_bytes => {
                Ok(Some(StopBoundary { node, execution_id: id, started, stopped, terminal, bytes }))
            }
            _ => Err(INVALID),
        }
    }

    /// A stopped process cannot confirm removal like clear_queue can. Require
    /// an unambiguous admission before the first stop, plus a committed queue
    /// disposition by the terminal barrier. A reply may race the stop itself.
    pub(crate) fn queued_at_stop(&self, boundary: StopBoundary<'_>) -> Vec<String> {
        let StopBoundary { node, execution_id, started, stopped, terminal, .. } = boundary;
        let target = DeliveryTarget::Execution(execution_id);
        let withdrawn = self.withdrawn_steer_sequences();
        let mut deliveries = Deliveries::default();
        let mut ambiguous = BTreeSet::new();
        for event in &self.events {
            let Some((key, status)) = event.kind.delivery() else {
                continue;
            };
            if key.target != target {
                continue;
            }
            // Ordinary replay ignores impossible transitions. Here even an
            // ignored contradiction must disqualify the affected identity.
            if !deliveries.observe(event, key, status, &withdrawn)
                || event.sequence <= started
                || event.sequence >= terminal
                || matches!(event.kind, EventKind::NodeSteerStatus { error: Some(_), .. })
            {
                ambiguous.insert(key.request_id);
            }
        }
        deliveries.records.into_iter()
            .filter(|record| {
                let id = record.key.request_id;
                record.status == DeliveryStatus::Queued
                    && record.submission.sequence < stopped
                    && matches!(&record.submission.kind, EventKind::Steered { node: owner, .. } if owner == node)
                    && !id.is_empty()
                    && !ambiguous.contains(id)
            })
            .map(|record| record.key.request_id.to_owned())
            .collect()
    }
}

impl DeliveryKey<'_> {
    pub(crate) fn status(self, state: &Snapshot) -> Option<DeliveryStatus> {
        state.deliveries().status(self)
    }

    pub(crate) fn failure(self, state: &Snapshot) -> Option<&str> {
        if self.status(state)? != DeliveryStatus::Failed {
            return None;
        }
        let event = state
            .events
            .iter()
            .rev()
            .find(|e| e.kind.delivery() == Some((self, DeliveryStatus::Failed)))?;
        match &event.kind {
            EventKind::NodeSteerStatus { error, .. }
            | EventKind::PlannerSteerStatus { error, .. } => {
                Some(error.as_deref().unwrap_or("Pi rejected this message"))
            }
            _ => None,
        }
    }
}

impl<'a> Deliveries<'a> {
    fn observe(
        &mut self,
        event: &'a Event,
        key: DeliveryKey<'a>,
        status: DeliveryStatus,
        withdrawn: &BTreeSet<i64>,
    ) -> bool {
        if status != DeliveryStatus::Submitted {
            return self.lookup(key).is_some_and(|record| record.apply(status));
        }
        // A repeated admission cannot reopen the request or give a second timeout a slot.
        let std::collections::hash_map::Entry::Vacant(slot) = self.index.entry(key) else {
            return false;
        };
        slot.insert(self.records.len());
        self.records.push(DeliveryRecord {
            key,
            submission: event,
            // Sequence-only withdrawals predate per-request statuses.
            status: if withdrawn.contains(&event.sequence) {
                DeliveryStatus::Withdrawn
            } else {
                status
            },
        });
        true
    }

    pub(crate) fn status(&self, key: DeliveryKey<'_>) -> Option<DeliveryStatus> {
        Some(self.records[*self.index.get(&key)?].status)
    }

    fn lookup(&mut self, key: DeliveryKey<'_>) -> Option<&mut DeliveryRecord<'a>> {
        self.records.get_mut(*self.index.get(&key)?)
    }

    /// Decisions already prepared by the caller precede evidence extracted
    /// at commit. Only durable admissions can have sent an RPC.
    pub(crate) fn with_receipts(mut self, batch: &[EventKind]) -> Self {
        for (key, status) in batch.iter().filter_map(EventKind::delivery) {
            if let Some(record) = self.lookup(key) {
                record.apply(status);
            }
        }
        self
    }

    /// Advance immediately so a second frame in this transaction sees the
    /// first one. The Snapshot itself changes only after the SQLite commit.
    pub(crate) fn transition(
        &mut self,
        key: DeliveryKey<'_>,
        evidence: DeliveryEvidence<'_>,
    ) -> Option<EventKind> {
        self.lookup(key)?.transition(evidence)
    }

    pub(crate) fn finish(&mut self, target: DeliveryTarget<&str>, batch: &mut Vec<EventKind>) {
        for record in self
            .records
            .iter_mut()
            .rev()
            .filter(|r| r.key.target == target)
        {
            batch.extend(record.transition(DeliveryEvidence::MissingReply));
        }
    }

    /// Recheck proven removals against the admission boundary and current
    /// status together, even if the owner settled during a live RPC.
    pub(crate) fn withdraw(
        &mut self,
        target: DeliveryTarget<&str>,
        through_sequence: i64,
        cleared: impl IntoIterator<Item = RemovedInput>,
    ) -> (Vec<EventKind>, Vec<RecalledMessage>) {
        let mut events = Vec::new();
        let mut messages = Vec::new();
        let mut sequences = BTreeSet::new();
        for input in cleared {
            let (id, fallback) = match input {
                RemovedInput::Request(id) => (Some(id), None),
                RemovedInput::Reported {
                    request_id,
                    message,
                } => (request_id, Some(message)),
            };
            let Some(id) = id else {
                messages.extend(fallback);
                continue;
            };
            // Only genuinely anonymous Pi input may use the returned body.
            // An unknown ID might belong to a different attempt.
            let Some(record) = self.lookup(target.request(&id)) else {
                continue;
            };
            let sent = record.submission;
            if sent.sequence > through_sequence {
                continue;
            }
            let Some(change) = record.advance(DeliveryStatus::Withdrawn, None, None) else {
                continue;
            };
            let (text, images) = match &sent.kind {
                EventKind::Steered {
                    instruction,
                    images,
                    ..
                } => {
                    sequences.insert(sent.sequence);
                    (instruction, images)
                }
                EventKind::PlannerSteerSubmitted {
                    instruction,
                    images,
                    ..
                } => (instruction, images),
                _ => unreachable!("only a submission creates a delivery"),
            };
            events.push(change);
            messages.push(RecalledMessage {
                text: text.clone(),
                images: images.clone(),
            });
        }
        if let DeliveryTarget::Execution(id) = target {
            if !sequences.is_empty() {
                events.push(EventKind::SteersWithdrawn {
                    execution_id: id.into(),
                    message_sequences: sequences.into_iter().collect(),
                });
            }
        }
        (events, messages)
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
}

#[cfg(test)]
mod tests {
    use super::*;

    fn append(state: &mut Snapshot, kind: EventKind) {
        let sequence = state.events.len() as i64 + 1;
        state.events.push(Event {
            kind,
            sequence,
            timestamp: 1,
        });
    }

    fn admit(state: &mut Snapshot, target: DeliveryTarget<&str>) {
        append(
            state,
            match target {
                DeliveryTarget::Planner(id) => EventKind::PlannerSteerSubmitted {
                    receipt_in_metadata: true,
                    planning_id: id.into(),
                    request_id: "same".into(),
                    instruction: "original".into(),
                    images: None,
                },
                DeliveryTarget::Execution(id) => EventKind::Steered {
                    execution_id: id.into(),
                    node: "task".into(),
                    request_id: Some("same".into()),
                    instruction: "original".into(),
                    images: None,
                },
            },
        );
    }

    #[test]
    fn delivery_permutations_preserve_identity_and_exclusive_outcomes_on_replay() {
        use DeliveryStatus::*;
        // Every length-four sequence, including repeats. Compare the staged
        // writer and replay to an independent first-reply / actual-object oracle.
        let observations = [
            (Unknown, Some(DeliveryEvidence::MissingReply)),
            (Queued, Some(DeliveryEvidence::Queued)),
            (Accepted, Some(DeliveryEvidence::Accepted)),
            (Handled, Some(DeliveryEvidence::Handled)),
            (Failed, Some(DeliveryEvidence::Failed(Some("rejected")))),
            (
                Consumed,
                Some(DeliveryEvidence::Consumed {
                    user_turn_offset: Some(42),
                }),
            ),
            (Withdrawn, None),
        ];
        let planner = DeliveryTarget::Planner("owner");
        let worker = DeliveryTarget::Execution("owner");
        for (target, other) in [(planner, worker), (worker, planner)] {
            let key = target.request("same");
            for mut code in 0..observations.len().pow(4) {
                let mut state = Snapshot::default();
                admit(&mut state, target);
                admit(&mut state, other);
                let mut staged = state.deliveries();
                let mut expected = Submitted;
                let mut changes = vec![];
                for _ in 0..4 {
                    let (observation, evidence) = observations[code % observations.len()];
                    code /= observations.len();
                    let before = expected;
                    expected = match (expected, observation) {
                        (Withdrawn | Consumed, _) => expected,
                        (_, Consumed) => Consumed,
                        (Failed | Handled, _) => expected,
                        (_, Withdrawn) => Withdrawn,
                        (Submitted | Unknown, reply) => reply,
                        _ => expected,
                    };
                    let start = changes.len();
                    if let Some(evidence) = evidence {
                        changes.extend(staged.transition(key, evidence));
                    } else {
                        let (events, messages) =
                            staged.withdraw(target, 1, [RemovedInput::Request("same".into())]);
                        let recalled = expected != before;
                        assert_eq!(messages.len(), usize::from(recalled));
                        if recalled {
                            assert_eq!(messages[0].text, "original");
                        }
                        let referenced = recalled && target == worker;
                        assert_eq!(events.len(), messages.len() + usize::from(referenced));
                        if referenced {
                            assert!(matches!(&events[1], EventKind::SteersWithdrawn {
                                execution_id, message_sequences
                            } if execution_id == "owner" && message_sequences == &[1]));
                        }
                        changes.extend(events);
                    }
                    let change = changes.get(start);
                    assert_eq!(
                        change.and_then(EventKind::delivery),
                        (before != expected).then_some((key, expected))
                    );
                    if let Some(EventKind::PlannerSteerStatus {
                        user_turn_offset, ..
                    }) = change
                    {
                        assert_eq!(*user_turn_offset, (expected == Consumed).then_some(42));
                    }
                    assert_eq!(staged.status(key), Some(expected));
                    assert_eq!(staged.status(other.request("same")), Some(Submitted));
                }
                for change in changes {
                    append(&mut state, change);
                }
                assert_eq!(key.status(&state), Some(expected));
                assert_eq!(other.request("same").status(&state), Some(Submitted));
            }
        }
    }

    #[test]
    fn unsolicited_receipts_cannot_seed_a_request_and_missing_replies_expire_once() {
        let mut state = Snapshot::default();
        let planner = DeliveryTarget::Planner("plan");
        let worker = DeliveryTarget::Execution("plan");
        let key = worker.request("same");
        admit(&mut state, planner);
        append(
            &mut state,
            EventKind::NodeSteerStatus {
                execution_id: "plan".into(),
                request_id: "same".into(),
                status: DeliveryStatus::Queued,
                error: None,
            },
        );
        let mut staged = state.deliveries();
        for foreign in [
            key,
            DeliveryTarget::Planner("other").request("same"),
            planner.request("other"),
        ] {
            assert!(staged
                .transition(
                    foreign,
                    DeliveryEvidence::Consumed {
                        user_turn_offset: None
                    }
                )
                .is_none());
        }
        admit(&mut state, worker);
        admit(&mut state, worker);
        let mut staged = state.deliveries();
        let mut changes = vec![];
        staged.finish(worker, &mut changes);
        staged.finish(worker, &mut changes);
        assert!(staged
            .transition(key, DeliveryEvidence::MissingReply)
            .is_none());
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].delivery(), Some((key, DeliveryStatus::Unknown)));
        append(&mut state, changes.pop().unwrap());
        state.deliveries().finish(worker, &mut changes);
        assert!(changes.is_empty());
    }

    #[test]
    fn stopped_queue_requires_one_consistent_pre_stop_admission_and_final_queue_receipt() {
        use DeliveryStatus::*;
        let owner = DeliveryTarget::Execution("worker");
        let status = |status| EventKind::NodeSteerStatus {
            execution_id: "worker".into(),
            request_id: "same".into(),
            status,
            error: None,
        };
        let mut state = Snapshot::default();
        admit(&mut state, owner);
        append(&mut state, status(Unknown));
        append(&mut state, status(Queued)); // a late reply can settle uncertainty
        let stop = StopBoundary {
            execution_id: "worker", node: "task", started: 0, stopped: 2, terminal: 5, bytes: 1,
        };
        let queue = |s: &Snapshot| s.queued_at_stop(stop);
        assert_eq!(queue(&state), ["same"]);
        assert!(state.queued_at_stop(StopBoundary { node: "other", ..stop }).is_empty());
        assert!(state.queued_at_stop(StopBoundary { terminal: 3, ..stop }).is_empty());
        for contradiction in [Failed, Handled, Accepted, Consumed, Withdrawn, Unknown] {
            let mut log = state.clone();
            append(&mut log, status(contradiction));
            assert!(queue(&log).is_empty(), "{contradiction:?}");
        }
        admit(&mut state, owner);
        assert!(queue(&state).is_empty());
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
