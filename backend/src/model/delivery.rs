//! Durable delivery belongs to a single Planner attempt or execution.
//! The mailbox translates Pi frames. These rules also apply to local
//! timeouts, queue actions and replay, none of which need a Pi frame.
use super::{Event, EventKind, Execution, RecalledMessage, Snapshot};
use serde::{Deserialize, Serialize};
use std::borrow::Borrow;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::hash::Hash;

mod projection;
mod stop;
use stop::Stops;
pub(crate) use projection::{DeliveryDisplay, DeliveryFacts, DeliveryProjection, DeliveryRow, StoppedQueueOwner};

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
/// still binds the actual attempt and selection.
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
#[derive(Serialize, Deserialize)]
pub(crate) enum RemovedInput {
    Request(String),
    Anonymous(RecalledMessage),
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
                request_id: id,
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

    // A pending steer is still user input.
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
    pub(crate) fn includes(&self, sequence: i64) -> bool {
        self.records.get(&sequence).is_some_and(DeliveryRecord::included)
    }

    // False rejects an impossible delivery event from read projections.
    fn observe<'a>(&mut self, sequence: i64, kind: &'a EventKind, event: E) -> bool
    where
        Id: From<&'a str>,
    {
        let Some((key, status)) = kind.delivery() else { return true };
        if status != DeliveryStatus::Submitted {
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
        // Reserve both identities before admitting a submission. A duplicate
        // cannot acquire a fresh sequence even if a cut hides the original.
        let std::collections::btree_map::Entry::Vacant(record) = self.records.entry(sequence) else {
            return false;
        };
        let ids = self.requests.entry(target.clone().queue()).or_default();
        let std::collections::hash_map::Entry::Vacant(slot) = ids.entry(key.request_id.into()) else {
            return false;
        };
        slot.insert(sequence);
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
}

/// One pass over the two role histories, not a scan for every queued input.
/// IDs must be unique across roles; node names need only be unique within one.
struct DeliveryWriters<'a> {
    planner: Option<&'a str>,
    executions: HashMap<&'a str, Writer<'a>>,
}

#[derive(Clone, Copy)]
struct Writer<'a> {
    execution: &'a Execution,
    merger: bool,
    stopped: bool,
}

impl<'a> DeliveryWriters<'a> {
    fn new(state: &'a Snapshot) -> Self {
        let superseded: HashSet<_> = state.superseded_execution_ids.iter().map(String::as_str).collect();
        let stopped: HashSet<_> = state.execution_stop_requests.iter().map(String::as_str).collect();
        let mut seen = HashSet::new();
        let mut executions = HashMap::new();
        for (history, merger) in [(&state.executions, false), (&state.mode.compile_view().mergers, true)] {
            let mut latest = HashMap::new();
            for writer in history.iter().rev() {
                let id = writer.id.as_str();
                let actor = writer.actor();
                let unique = seen.insert(id);
                if !unique { executions.remove(id); }
                let live = writer.status == "running" && !superseded.contains(id);
                if let Some(&newer) = latest.get(&actor) {
                    // An older running attempt makes the latest one ambiguous.
                    if live { executions.remove(newer); }
                    continue;
                }
                latest.insert(actor, id);
                // Stop fences live RPC immediately, but a draining writer or
                // its terminal failure may still own the original draft slot.
                let interrupted = stopped.contains(id);
                if !unique || superseded.contains(id)
                    || !(live || interrupted && writer.status == "failed") { continue; }
                let current = match (&writer.merger_target, merger) {
                    (Some(super::MergerTarget::Publication), true) => true,
                    (Some(super::MergerTarget::Node(target)), true) => state.nodes.get(target)
                        .is_some_and(|n| n.revision == writer.revision),
                    (None, false) => state.nodes.get(&writer.node).is_some_and(|n| {
                        n.revision == writer.revision && (interrupted || n.status == crate::model::NodePhase::Running)
                    }),
                    _ => false,
                };
                if current {
                    executions.insert(id, Writer { execution: writer, merger, stopped: interrupted });
                }
            }
        }
        Self { planner: state.delivery_planner(), executions }
    }

    fn writer(&self, node: &str, id: &str) -> Option<Writer<'a>> {
        self.executions.get(id).copied().filter(|w| w.execution.node == node)
    }

    fn role(&self, node: &str, id: &str) -> Option<bool> {
        self.writer(node, id).filter(|w| !w.stopped).map(|w| w.merger)
    }

    fn stopped(&self, node: &str, id: &str) -> Option<Writer<'a>> {
        self.writer(node, id).filter(|w| w.stopped)
    }

    fn owns(&self, submission: &EventKind) -> bool {
        match submission {
            EventKind::PlannerSteerSubmitted { planning_id, .. } => self.planner == Some(planning_id.as_str()),
            EventKind::Steered { execution_id, node, .. } => self.role(node, execution_id).is_some(),
            _ => false,
        }
    }
}

impl Snapshot {
    /// A registered RPC is additionally required at dispatch.
    pub(crate) fn current_delivery_writer(&self, node: &str, id: &str) -> Option<bool> {
        DeliveryWriters::new(self).role(node, id)
    }

    pub(crate) fn delivery_planner(&self) -> Option<&str> {
        let plan = self.current_planning()?;
        let id = plan.planning_id.as_str();
        (self.is_compile() && self.current_planning_id() == Some(id)
            && plan.status.as_deref() == Some("running")
            && plan.run_id.as_deref().is_none_or(|owner| owner == self.run_id)).then_some(id)
    }
}

impl DeliveryRecord<&str, &Event> {
    fn can_target(&self, writers: &DeliveryWriters<'_>) -> bool {
        self.status == DeliveryStatus::Queued && writers.owns(&self.submission.kind)
    }
}

impl<'a> History<'a> {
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
        let writer = DeliveryWriters::new(self).stopped(node, id).ok_or(INVALID)?;
        let mut stops = Stops::new(std::iter::once(id));
        for event in &self.events {
            stops.read(event);
        }
        let proof = stops.interrupted(writer).ok_or(INVALID)?;
        Ok(proof.terminal.map(|(terminal, bytes)| StopBoundary {
            node, execution_id: id, started: proof.started, stopped: proof.stopped, terminal, bytes,
        }))
    }

    /// Bind the actual admissions, not Pi's possibly rewritten text. A
    /// duplicate admission or contradictory receipt that replay ignored is
    /// still ambiguous for a draft. Unrelated later inputs are immaterial.
    pub(crate) fn withdrawal_admissions(
        &self,
        target: DeliveryTarget<&str>,
        node: Option<&str>,
        through: i64,
        removed: &[RemovedInput],
    ) -> Option<Vec<&Event>> {
        let mut ids = BTreeSet::new();
        for item in removed {
            if let RemovedInput::Request(id) = item {
                if id.is_empty() || !ids.insert(id.as_str()) {
                    return None;
                }
            }
        }
        let mut history = History::default();
        for event in &self.events {
            let Some((key, _)) = event.kind.delivery() else { continue };
            if key.target.queue() != target.queue() || !ids.contains(key.request_id) {
                continue;
            }
            if key.target != target || !history.read(event) {
                return None;
            }
        }
        let mut admissions = Vec::with_capacity(ids.len());
        for id in ids {
            let record = history.lookup(target.request(id))?;
            let sent = record.submission;
            if sent.sequence > through || !record.status.pending()
                || matches!(&sent.kind, EventKind::Steered { node: owner, .. } if Some(owner.as_str()) != node)
            {
                return None;
            }
            admissions.push(sent);
        }
        Some(admissions)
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
        kind.delivery().is_some_and(|(key, _)| key.target.queue() == self.queue())
    }
}

impl DeliveryKey<'_> {
    // Single-request checks need at most one slot.
    fn record<'a>(self, events: &'a [Event]) -> Option<DeliveryRecord<&'a str, &'a Event>> {
        let mut history = History::default();
        for event in events {
            if event.kind.delivery().is_some_and(|(key, _)| {
                key.request_id == self.request_id && key.target.queue() == self.target.queue()
            }) {
                history.read(event);
            }
        }
        history.records.into_values().next().filter(|record| record.target == self.target)
    }

    pub(crate) fn status(self, state: &Snapshot) -> Option<DeliveryStatus> {
        Some(self.record(&state.events)?.status)
    }

    // The caller holds the live writer lock. A pending or lost reply can
    // be reconciled by a whole-queue drain, but never grants a targeted RPC.
    pub(crate) fn queued_for(self, state: &Snapshot, node: Option<&str>) -> bool {
        self.record(&state.events).is_some_and(|record| {
            record.can_target(&DeliveryWriters::new(state)) && match &record.submission.kind {
                EventKind::Steered { node: owner, .. } => node == Some(owner.as_str()),
                EventKind::PlannerSteerSubmitted { .. } => node.is_none(),
                _ => false,
            }
        })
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
            if let Some((key, status)) = kind.delivery() {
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
            let id = match input {
                RemovedInput::Request(id) => id,
                RemovedInput::Anonymous(message) => {
                    messages.push(message);
                    continue;
                }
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
                    identity: crate::model::InputIdentity::fixture(crate::model::InputAction::SteerPlanner),
                    receipt_in_metadata: true,
                    planning_id: id.into(),
                    request_id: "same".into(),
                    instruction: "original".into(),
                    images: None,
                },
                DeliveryTarget::Execution(id) => EventKind::Steered {
                    identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
                    execution_id: id.into(),
                    node: "task".into(),
                    request_id: "same".into(),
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
    fn delivery_projection_grants_only_live_confirmed_queues_and_keeps_late_evidence() {
        use crate::model::{NodeState, PlanningSummary};
        use serde_json::json;
        let mut state = Snapshot {
            lifecycle: crate::model::RunState::fixture("planning", false),
            mode: crate::model::CompileState {
                planning_id: Some("plan".into()),
                planning: Some(PlanningSummary {
                    planning_id: "plan".into(), status: Some("running".into()), ..Default::default()
                }),
                ..Default::default()
            }.into(),
            ..Default::default()
        };
        state.nodes.insert("task".into(), NodeState {
            status: "running".into(), revision: 1, ..Default::default()
        });
        let worker: Execution = serde_json::from_value(json!({
            "id":"worker", "sessionId":"s", "node":"task", "attempt":1, "revision":1,
            "worktree":"project", "before":"", "status":"running", "startedAt":1
        })).unwrap();
        state.executions.push(worker.clone());
        append(&mut state, EventKind::Started {
            execution: worker.clone(), message_sequences: None, fresh_restart: false,
        });
        state.mode.compile_mut().mergers.push(Execution {
            id: "merge".into(), merger_target: Some(crate::model::MergerTarget::Publication), ..worker
        });
        for target in [DeliveryTarget::Planner("plan"), DeliveryTarget::Execution("worker"),
            DeliveryTarget::Execution("merge")] {
            admit(&mut state, target);
        }
        let rows = |s: &Snapshot| crate::snapshot_view::snapshot_metadata(s).unwrap()["deliveryFacts"]["rows"].take();
        let request = DeliveryTarget::Execution("worker").request("same");
        assert_eq!(rows(&state)[1]["display"], "submitted");
        assert!(!request.queued_for(&state, Some("task")));
        let receipt = |id: &str, status| EventKind::NodeSteerStatus {
            execution_id: id.into(), request_id: "same".into(), status, error: None,
        };
        append(&mut state, receipt("worker", DeliveryStatus::Unknown));
        append(&mut state, receipt("merge", DeliveryStatus::Queued));
        append(&mut state, EventKind::PlannerSteerStatus {
            planning_id: "plan".into(), request_id: "same".into(), status: DeliveryStatus::Queued,
            error: None, user_turn_offset: None,
        });
        assert_eq!(rows(&state), json!([
            {"submission":2,"receipt":7,"display":"queued"}, {"submission":3,"receipt":5},
            {"submission":4,"receipt":6,"display":"queued"}
        ]));
        assert!(!request.queued_for(&state, Some("task")));
        append(&mut state, receipt("worker", DeliveryStatus::Queued));
        assert_eq!(rows(&state)[1]["display"], "queued");
        assert!(request.queued_for(&state, Some("task")));
        assert!(!request.queued_for(&state, Some("other")));
        let planner = DeliveryTarget::Planner("plan").request("same");
        let merger = DeliveryTarget::Execution("merge").request("same");
        assert!(planner.queued_for(&state, None));
        assert!(merger.queued_for(&state, Some("task")));
        let mut ambiguous = state.clone();
        ambiguous.executions.push(Execution { id: "newer".into(), ..state.executions[0].clone() });
        assert_eq!(ambiguous.current_delivery_writer("task", "worker"), None);
        assert_eq!(ambiguous.current_delivery_writer("task", "newer"), None);
        assert_eq!(ambiguous.current_delivery_writer("task", "merge"), Some(true));
        ambiguous.superseded_execution_ids.push("worker".into());
        assert_eq!(ambiguous.current_delivery_writer("task", "newer"), Some(false));
        ambiguous.mode.compile_mut().mergers[0].id = "newer".into();
        assert_eq!(ambiguous.current_delivery_writer("task", "newer"), None);
        state.execution_stop_requests.push("worker".into());
        let queues = |s: &Snapshot| crate::snapshot_view::snapshot_metadata(s).unwrap()
            ["deliveryFacts"]["stoppedQueues"].take();
        assert_eq!(queues(&state), json!([]), "the checkpoint alone cannot prove a stop");
        append(&mut state, EventKind::ExecutionStopRequested { execution_ids: vec!["worker".into()] });
        assert_eq!(queues(&state), json!([{ "node": "task", "executionId": "worker", "merger": false }]));
        state.mode.compile_mut().planning.as_mut().unwrap().status = Some("failed".into());
        assert!(!request.queued_for(&state, Some("task")));
        assert!(!planner.queued_for(&state, None));
        assert!(merger.queued_for(&state, Some("task")));
        let stopped = rows(&state);
        assert_eq!(stopped[0], json!({"submission":2,"receipt":7}));
        assert_eq!(stopped[1], json!({"submission":3,"receipt":8}));
        assert_eq!(stopped[2]["display"], "queued");
        state.superseded_execution_ids.push("merge".into());
        assert!(!merger.queued_for(&state, Some("task")));
        append(&mut state, receipt("worker", DeliveryStatus::Consumed));
        assert_eq!(rows(&state)[1]["display"], "consumed");
        assert!(!request.queued_for(&state, Some("task")));
        assert_eq!(rows(&state)[2], json!({"submission":4,"receipt":6}));
        assert_eq!(queues(&state), json!([]));
        append(&mut state, EventKind::Steered {
            identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
            execution_id: "worker".into(), node: "task".into(), request_id: "after".into(),
            instruction: "too late".into(), images: None,
        });
        assert_eq!(queues(&state), json!([]), "no recovery candidate for input after Stop");
    }

    #[test]
    fn withdrawal_references_never_replace_a_request_receipt() {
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
            identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
            execution_id: "other".into(), node: "task".into(), request_id: "later".into(),
            instruction: "original".into(), images: None,
        });
        assert_eq!(owner.request("same").status(&state), Some(Consumed));
        assert_eq!(other.request("same").status(&state), Some(Submitted));
        assert!(state.withdrawn_steer_sequences().is_empty());
        let view = crate::snapshot_view::snapshot_metadata(&state).unwrap();
        assert_eq!(view["deliveryFacts"], serde_json::json!({
            "withdrawnSequences": [], "stoppedQueues": [],
            "rows": [{"submission":1, "receipt":4, "display":"consumed"}, {"submission":2}, {"submission":7}],
        }));
        let references = EventKind::SteersWithdrawn {
            execution_id: "other".into(), message_sequences: vec![2, 7, 7],
        };
        let mut staged = state.deliveries().with_receipts(std::slice::from_ref(&references));
        assert_eq!(staged.status(other.request("same")), Some(Submitted));
        append(&mut state, references);
        assert_eq!(other.request("same").status(&state), Some(Submitted));
        assert!(state.withdrawn_steer_sequences().is_empty());
        let recall = EventKind::NodeSteerStatus {
            execution_id: "other".into(), request_id: "same".into(), status: Withdrawn, error: None,
        };
        let mut staged = state.deliveries().with_receipts(std::slice::from_ref(&recall));
        assert!(staged.transition(other.request("same"), DeliveryEvidence::Queued).is_none());
        assert_eq!(staged.status(owner.request("same")), Some(Consumed));
        append(&mut state, recall);
        append(&mut state, EventKind::NodeSteerStatus {
            execution_id: "other".into(), request_id: "same".into(), status: Consumed, error: None,
        });
        assert_eq!(other.request("same").status(&state), Some(Withdrawn));
        assert_eq!(state.withdrawn_steer_sequences(), BTreeSet::from([2]));
        let view = crate::snapshot_view::snapshot_metadata(&state).unwrap();
        assert_eq!(view["deliveryFacts"], serde_json::json!({
            "withdrawnSequences": [2], "stoppedQueues": [],
            "rows": [{"submission":1, "receipt":4, "display":"consumed"}, {"submission":2, "receipt":9}, {"submission":7}],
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
