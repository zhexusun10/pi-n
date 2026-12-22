//! Durable delivery belongs to a single Planner attempt or execution.
//! The mailbox translates Pi frames. These rules also apply to local
//! timeouts, queue actions and replay, none of which need a Pi frame.
use super::{Event, EventKind, Execution, RecalledMessage, Snapshot};
use serde::{Deserialize, Serialize};
use std::borrow::Borrow;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::hash::Hash;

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

impl<T> DeliveryTarget<T> {
    // Planner retries reserve the ID across revisions. The receipt still
    // has to name the admitting attempt. Workers have independent queues.
    fn queue(self) -> Option<T> {
        match self {
            Self::Execution(id) => Some(id),
            Self::Planner(_) => None,
        }
    }
}

impl<T: Borrow<str>> DeliveryTarget<T> {
    pub(crate) fn borrowed(&self) -> DeliveryTarget<&str> {
        match self {
            Self::Planner(id) => DeliveryTarget::Planner(id.borrow()),
            Self::Execution(id) => DeliveryTarget::Execution(id.borrow()),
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

struct DeliveryRecord<Id, E> {
    target: DeliveryTarget<Id>,
    submission: E,
    status: DeliveryStatus,
    receipt: Option<E>,
}

impl<Id, E> DeliveryRecord<Id, E> {
    fn apply(&mut self, status: DeliveryStatus, receipt: Option<E>) -> bool {
        if !self.status.accepts(status) {
            return false;
        }
        self.status = status;
        self.receipt = receipt;
        true
    }

    // A pending (including legacy, unacknowledged) steer is still user input.
    fn included(&self) -> bool {
        !self.status.excluded_from_prompt()
    }
}

impl DeliveryRecord<&str, &Event> {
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
        let (key, _) = self.submission.kind.delivery()?;
        if !self.apply(status, None) {
            return None;
        }
        let request_id = key.request_id.to_owned();
        let error = error.map(str::to_owned);
        Some(match key.target {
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

/// Entries are keyed by the original submission, never a receipt or message
/// body. Search owns only IDs and sequence numbers; a Run borrows the events.
pub(crate) struct DeliveryLog<Id, E> {
    requests: HashMap<Option<Id>, HashMap<Id, i64>>,
    records: BTreeMap<i64, DeliveryRecord<Id, E>>,
}

impl<Id, E> Default for DeliveryLog<Id, E> {
    fn default() -> Self {
        Self { requests: HashMap::new(), records: BTreeMap::new() }
    }
}

pub(crate) type DeliveryIndex = DeliveryLog<Box<str>, i64>;
pub(crate) type History<'a> = DeliveryLog<&'a str, &'a Event>;

impl<Id: Eq + Hash + Clone + Borrow<str>, E: Copy> DeliveryLog<Id, E> {
    fn withdraw_sequences(
        &mut self,
        owner: &str,
        sequences: impl Iterator<Item = i64>,
        receipt: Option<E>,
    ) {
        for sequence in sequences {
            let Some(record) = self.records.get_mut(&sequence) else { continue };
            if matches!(&record.target, DeliveryTarget::Execution(id) if id.borrow() == owner) {
                record.apply(DeliveryStatus::Withdrawn, receipt);
            }
        }
    }

    pub(crate) fn includes(&self, sequence: i64) -> bool {
        self.records.get(&sequence).is_some_and(DeliveryRecord::included)
    }

    // False rejects an impossible delivery event from read projections.
    // Sequence batches can be mixed; consult the accepted records per ID.
    fn observe<'a>(&mut self, sequence: i64, kind: &'a EventKind, event: E) -> bool
    where
        Id: From<&'a str>,
    {
        let (target, request) = match kind {
            EventKind::SteersWithdrawn { execution_id, message_sequences } => {
                // Older writers emitted only these references. Apply them at
                // receipt time; a later recall cannot preempt consumption.
                let earlier = message_sequences.iter().copied().filter(|&seq| seq < sequence);
                self.withdraw_sequences(execution_id, earlier, Some(event));
                return true;
            }
            EventKind::Steered { execution_id, request_id: None, .. } => {
                (DeliveryTarget::Execution(execution_id.as_str().into()), None)
            }
            _ => {
                let Some((key, status)) = kind.delivery() else { return true };
                if !matches!(kind, EventKind::Steered { .. } | EventKind::PlannerSteerSubmitted { .. }) {
                    return self.requests.get(&key.target.queue().map(Id::from))
                        .and_then(|ids| ids.get(key.request_id))
                        .filter(|&&seq| seq < sequence)
                        .and_then(|seq| self.records.get_mut(seq))
                        .is_some_and(|record| record.target.borrowed() == key.target && record.apply(status, Some(event)));
                }
                let target = match key.target {
                    DeliveryTarget::Planner(id) => DeliveryTarget::Planner(id.into()),
                    DeliveryTarget::Execution(id) => DeliveryTarget::Execution(id.into()),
                };
                (target, Some(key.request_id))
            }
        };
        // Reserve both identities before admitting a submission. A duplicate
        // cannot acquire a fresh sequence even if a cut hides the original.
        let std::collections::btree_map::Entry::Vacant(record) = self.records.entry(sequence) else {
            return false;
        };
        if let Some(id) = request {
            let ids = self.requests.entry(target.clone().queue()).or_default();
            let std::collections::hash_map::Entry::Vacant(slot) = ids.entry(id.into()) else {
                return false;
            };
            slot.insert(sequence);
        }
        record.insert(DeliveryRecord {
            target, submission: event, status: DeliveryStatus::Submitted, receipt: None,
        });
        true
    }
}

impl DeliveryIndex {
    pub(crate) fn push(&mut self, sequence: i64, kind: &EventKind) -> bool {
        self.observe(sequence, kind, sequence)
    }

    pub(crate) fn execution_requests(&self, id: &str) -> Option<&HashMap<Box<str>, i64>> {
        self.requests.get(&Some(id.into()))
    }
}

/// Browser read model, not additional delivery events. Both receipt forms
/// have already passed the same owner and transition checks at this point.
#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeliveryFacts {
    #[ts(type = "number[]")]
    withdrawn_sequences: Vec<i64>,
    queue_owners: BTreeSet<String>,
}

impl<'a> History<'a> {
    pub(crate) fn facts(&self) -> DeliveryFacts {
        let mut withdrawn_sequences = Vec::new();
        let mut queue_owners = BTreeSet::new();
        for (&sequence, row) in &self.records {
            let DeliveryTarget::Execution(id) = row.target else { continue };
            if row.status == DeliveryStatus::Withdrawn {
                withdrawn_sequences.push(sequence);
            } else if matches!(row.status, DeliveryStatus::Submitted | DeliveryStatus::Queued | DeliveryStatus::Unknown)
                && matches!(row.submission.kind, EventKind::Steered { request_id: Some(_), .. })
            {
                // An accepted prompt is not a pending queue entry. Anonymous
                // legacy rows cannot be addressed by the recovery protocol.
                queue_owners.insert(id.to_owned());
            }
        }
        DeliveryFacts { withdrawn_sequences, queue_owners }
    }

    pub(crate) fn read(&mut self, event: &'a Event) -> bool {
        self.observe(event.sequence, &event.kind, event)
    }

    pub(crate) fn read_target(&mut self, events: &'a [Event], target: DeliveryTarget<&str>) {
        for event in events {
            if target.owns(&event.kind) {
                self.read(event);
            }
        }
    }

    pub(crate) fn submissions(self) -> impl Iterator<Item = (&'a Event, Option<&'a Event>)> {
        self.records.into_values().filter(DeliveryRecord::included)
            .map(|record| (record.submission, record.receipt))
    }

    pub(crate) fn withdrawn(&self, owner: &str, sequence: i64) -> bool {
        self.records.get(&sequence).is_some_and(|record|
            record.target == DeliveryTarget::Execution(owner) && record.status == DeliveryStatus::Withdrawn)
    }

    fn lookup(&mut self, key: DeliveryKey<'_>) -> Option<&mut DeliveryRecord<&'a str, &'a Event>> {
        let sequence = self.requests.get(&key.target.queue())?.get(key.request_id)?;
        self.records.get_mut(sequence).filter(|record| record.target == key.target)
    }
}

/// A transaction may see several receipts, but usually for just one attempt.
/// Load each admitted owner once. Nothing survives the Run lock or a commit.
pub(crate) struct Deliveries<'a> {
    events: &'a [Event],
    history: History<'a>,
}

impl Snapshot {
    pub(crate) fn deliveries(&self) -> Deliveries<'_> {
        Deliveries { events: &self.events, history: History::default() }
    }

    #[cfg(test)]
    pub(crate) fn withdrawn_steer_sequences(&self) -> BTreeSet<i64> {
        let mut history = History::default();
        for event in &self.events {
            history.read(event);
        }
        history.records.into_iter()
            .filter(|(_, record)| matches!(record.target, DeliveryTarget::Execution(_))
                && record.status == DeliveryStatus::Withdrawn)
            .map(|(sequence, _)| sequence)
            .collect()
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
        let mut history = History::default();
        let mut ambiguous = BTreeSet::new();
        for event in &self.events {
            if !target.owns(&event.kind) {
                continue;
            }
            let accepted = history.read(event);
            let Some((key, _)) = event.kind.delivery() else { continue };
            // Ordinary replay ignores impossible transitions. Here even an
            // ignored contradiction must disqualify the affected identity.
            if !accepted
                || event.sequence <= started
                || event.sequence >= terminal
                || matches!(event.kind, EventKind::NodeSteerStatus { error: Some(_), .. })
            {
                ambiguous.insert(key.request_id);
            }
        }
        history.records.into_values().filter_map(|record| {
            let (key, _) = record.submission.kind.delivery()?;
            let id = key.request_id;
            (record.status == DeliveryStatus::Queued
                && record.submission.sequence < stopped
                && matches!(&record.submission.kind, EventKind::Steered { node: owner, .. } if owner == node)
                && !id.is_empty()
                && !ambiguous.contains(id))
                .then(|| id.to_owned())
        }).collect()
    }
}

impl DeliveryTarget<&str> {
    fn owns(self, kind: &EventKind) -> bool {
        match kind {
            EventKind::Steered { execution_id, .. } | EventKind::SteersWithdrawn { execution_id, .. } => {
                self == DeliveryTarget::Execution(execution_id.as_str())
            }
            _ => kind.delivery().is_some_and(|(key, _)| key.target.queue() == self.queue()),
        }
    }
}

impl DeliveryKey<'_> {
    // Single-request checks need at most one slot, but still replay the
    // owner's sequence receipts in order through the same fold.
    fn record<'a>(self, events: &'a [Event]) -> Option<DeliveryRecord<&'a str, &'a Event>> {
        let mut history = History::default();
        for event in events {
            if event.kind.delivery().is_some_and(|(key, _)| {
                key.request_id == self.request_id && key.target.queue() == self.target.queue()
            }) || matches!(&event.kind, EventKind::SteersWithdrawn { .. } if self.target.owns(&event.kind))
            {
                history.read(event);
            }
        }
        history.records.into_values().next().filter(|record| record.target == self.target)
    }

    pub(crate) fn status(self, state: &Snapshot) -> Option<DeliveryStatus> {
        Some(self.record(&state.events)?.status)
    }

    pub(crate) fn failure(self, state: &Snapshot) -> Option<&str> {
        let record = self.record(&state.events)?;
        if record.status != DeliveryStatus::Failed {
            return None;
        }
        match &record.receipt?.kind {
            EventKind::NodeSteerStatus { error, .. }
            | EventKind::PlannerSteerStatus { error, .. } => {
                Some(error.as_deref().unwrap_or("Pi rejected this message"))
            }
            _ => None,
        }
    }
}

impl<'a> Deliveries<'a> {
    fn for_target(&mut self, target: DeliveryTarget<&str>) -> &mut History<'a> {
        if !self.history.requests.contains_key(&target.queue()) {
            self.history.read_target(self.events, target);
        }
        &mut self.history
    }

    #[cfg(test)]
    pub(crate) fn status(&mut self, key: DeliveryKey<'_>) -> Option<DeliveryStatus> {
        Some(self.for_target(key.target).lookup(key)?.status)
    }

    /// Decisions already prepared by the caller precede evidence extracted
    /// at commit. Only durable admissions can have sent an RPC.
    pub(crate) fn with_receipts(mut self, batch: &[EventKind]) -> Self {
        for kind in batch {
            if let EventKind::SteersWithdrawn { execution_id, message_sequences } = kind {
                // All durable submissions precede this uncommitted batch.
                self.for_target(DeliveryTarget::Execution(execution_id))
                    .withdraw_sequences(execution_id, message_sequences.iter().copied(), None);
            } else if let Some((key, status)) = kind.delivery() {
                if let Some(record) = self.for_target(key.target).lookup(key) {
                    record.apply(status, None);
                }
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
        self.for_target(key.target).lookup(key)?.transition(evidence)
    }

    pub(crate) fn finish(&mut self, target: DeliveryTarget<&str>, batch: &mut Vec<EventKind>) {
        for record in self.for_target(target).records.values_mut().rev()
            .filter(|r| r.target == target)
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
        let history = self.for_target(target);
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
            let Some(record) = history.lookup(target.request(&id)) else {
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

impl Snapshot {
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
        let end = self.events.partition_point(|e| e.sequence <= event.sequence);
        let Some(record) = key.record(&self.events[..end]) else { return };
        if record.receipt.is_some_and(|e| e.sequence == event.sequence) {
            let elapsed = super::now().saturating_sub(record.submission.timestamp);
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
                let mut raw = state.clone();
                let mut expected = Submitted;
                let mut receipt = None;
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
                    // Replay even the observations the writer must reject.
                    append(&mut raw, match (target, observation) {
                        (DeliveryTarget::Planner(id), status) => EventKind::PlannerSteerStatus {
                            planning_id: id.into(), request_id: "same".into(), status,
                            user_turn_offset: None, error: None,
                        },
                        (DeliveryTarget::Execution(id), Withdrawn) => EventKind::SteersWithdrawn {
                            execution_id: id.into(), message_sequences: vec![1],
                        },
                        (DeliveryTarget::Execution(id), status) => EventKind::NodeSteerStatus {
                            execution_id: id.into(), request_id: "same".into(), status, error: None,
                        },
                    });
                    if before != expected {
                        receipt = Some(raw.events.last().unwrap().sequence);
                    }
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

                let mut streamed = DeliveryIndex::default();
                for event in &raw.events {
                    streamed.push(event.sequence, &event.kind);
                }
                let record = key.record(&raw.events).unwrap();
                assert_eq!(record.status, expected);
                assert_eq!(record.receipt.map(|e| e.sequence), receipt);
                assert_eq!(streamed.records[&1].receipt, receipt);
                assert_eq!(streamed.records[&1].status, expected);
                assert!(streamed.includes(2));
                let visible: Vec<_> = raw.prompt_submissions().map(|e| e.sequence).collect();
                assert_eq!(visible, if streamed.includes(1) { vec![1, 2] } else { vec![2] });
            }
        }
    }

    #[test]
    fn delivery_failure_uses_only_the_accepted_receipt() {
        use DeliveryStatus::*;
        let owner = DeliveryTarget::Planner("owner");
        let key = owner.request("same");
        let receipt = |status, error: Option<&str>| EventKind::PlannerSteerStatus {
            planning_id: "owner".into(),
            request_id: "same".into(),
            status,
            user_turn_offset: None,
            error: error.map(str::to_owned),
        };
        for error in [Some("first"), None] {
            let mut state = Snapshot::default();
            append(&mut state, receipt(Failed, Some("orphan")));
            admit(&mut state, owner);
            append(&mut state, receipt(Unknown, None));
            append(&mut state, receipt(Failed, error));
            admit(&mut state, owner);
            append(&mut state, receipt(Failed, Some("repeat")));
            assert_eq!(key.failure(&state), error.or(Some("Pi rejected this message")));
            append(&mut state, receipt(Consumed, None));
            append(&mut state, receipt(Failed, Some("too late")));
            assert_eq!(key.status(&state), Some(Consumed));
            assert_eq!(key.failure(&state), None);
        }
    }

    #[test]
    fn delivery_sequence_receipts_cannot_preempt_actual_consumption_or_claim_a_duplicate() {
        use DeliveryStatus::*;
        let owner = DeliveryTarget::Execution("owner");
        let other = DeliveryTarget::Execution("other");
        let mut state = Snapshot::default();
        admit(&mut state, owner);
        admit(&mut state, other);
        admit(&mut state, other);
        append(&mut state, EventKind::NodeSteerStatus {
            execution_id: "owner".into(), request_id: "same".into(), status: Consumed, error: None,
        });
        for (id, sequences) in [("owner", vec![1, 2, 3]), ("other", vec![3, 7])] {
            append(&mut state, EventKind::SteersWithdrawn {
                execution_id: id.into(), message_sequences: sequences,
            });
        }
        append(&mut state, EventKind::Steered {
            execution_id: "other".into(), node: "task".into(), request_id: None,
            instruction: "original".into(), images: None,
        });
        assert_eq!(owner.request("same").status(&state), Some(Consumed));
        assert_eq!(other.request("same").status(&state), Some(Submitted));
        assert!(state.withdrawn_steer_sequences().is_empty());
        let view = crate::snapshot_view::snapshot_metadata(&state).unwrap();
        assert_eq!(view["deliveryFacts"], serde_json::json!({
            "withdrawnSequences": [], "queueOwners": ["other"],
        }));
        let recall = EventKind::SteersWithdrawn {
            execution_id: "other".into(), message_sequences: vec![2, 7, 7],
        };
        let mut staged = state.deliveries().with_receipts(std::slice::from_ref(&recall));
        assert!(staged.transition(other.request("same"), DeliveryEvidence::Queued).is_none());
        assert_eq!(staged.status(owner.request("same")), Some(Consumed));
        append(&mut state, recall);
        append(&mut state, EventKind::NodeSteerStatus {
            execution_id: "other".into(), request_id: "same".into(), status: Consumed, error: None,
        });
        assert_eq!(other.request("same").status(&state), Some(Withdrawn));
        assert_eq!(state.withdrawn_steer_sequences(), BTreeSet::from([2, 7]));
        let view = crate::snapshot_view::snapshot_metadata(&state).unwrap();
        assert_eq!(view["deliveryFacts"], serde_json::json!({
            "withdrawnSequences": [2, 7], "queueOwners": [],
        }));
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
        for contradiction in [Queued, Failed, Handled, Accepted, Consumed, Withdrawn, Unknown] {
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
