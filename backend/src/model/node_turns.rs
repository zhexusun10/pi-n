//! Pure projection of node turns. Only the journal owns payload bytes.
//! Execution IDs locate attempts; receipt identity and delivery belong to
//! the immutable turn. Neither worker failures nor workspace state is input.
use super::{DirectOrigin, Event, EventKind, Execution, ImageAttachment, Snapshot, WorkbenchInput};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeChannel {
    User,
    Feedback,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum InputDelivery {
    Pending,
    Observed,
    Deferred { decision: usize },
    Delivered,
    Completed,
}

/// A journal claim is a requirement, never a live launch capability.
#[derive(Clone, Copy)]
pub(crate) enum OpeningClaim<'a> {
    Home(WorkbenchInput),
    Saved { session: &'a str, ticket: &'a str },
}

#[derive(Clone, Debug)]
struct Turn {
    node: String,
    channel: NodeChannel,
    payload: usize,
    // Original Invalidated position. Retries never claim the queue again.
    saved_call: Option<usize>,
    owner: String,
    delivery: InputDelivery,
    observed: bool,
}

#[derive(Clone, Debug)]
struct Attempt {
    turn_id: Uuid,
    binding: usize,
    prepared: bool,
    next: Option<String>,
}

/// A continuation may run under another execution ID without taking the
/// previous dispatch's claim. Keep the active owner per Pi session.
#[derive(Clone, Debug, Default)]
pub struct NodeTurns {
    turns: BTreeMap<Uuid, Turn>,
    attempts: BTreeMap<String, Attempt>,
    active: BTreeMap<String, String>,
    positions: BTreeMap<String, usize>,
    continuations: BTreeMap<String, String>,
    activity: BTreeSet<String>,
    last_progress: BTreeMap<String, usize>,
    // Event position, never a second copy of a prompt or a process handle.
    prepared_calls: BTreeMap<String, usize>,
    // Original journal positions, independent of the visible branch and
    // actual delivery attempt. None marks contradictory durable evidence.
    planner_requests: BTreeMap<String, Option<usize>>,
    node_requests: BTreeMap<String, Option<usize>>,
    pending_binding: Option<usize>,
    error: Option<&'static str>,
}

#[derive(Clone, Copy)]
pub(crate) struct DispatchInput<'a> {
    pub turn_id: Uuid,
    pub channel: NodeChannel,
    pub session_bytes: Option<u64>,
    pub prepared: bool,
    /// The payload came from a suspended Pi invocation, not a typed prompt.
    pub native: bool,
    pub replay_of: Option<&'a str>,
    pub text: &'a str,
    pub images: Option<&'a [ImageAttachment]>,
    pub literal_slash: bool,
}

impl DispatchInput<'_> {
    pub fn matches(&self, text: &str, images: Option<&[ImageAttachment]>, literal: bool) -> bool {
        self.text == text && self.images == images && self.literal_slash == literal
    }
}

impl EventKind {
    fn request_owner(&self) -> Option<(bool, &str)> {
        match self {
            Self::PlannerSteerSubmitted { request_id, .. } => Some((true, request_id)),
            Self::Steered { request_id, .. }
            | Self::MergerContinued { request_id, .. }
            | Self::Invalidated { request_id: Some(request_id), human: true, .. }
            | Self::NodeMessaged { request_id: Some(request_id), .. } => Some((false, request_id)),
            _ => None,
        }
    }
}

impl NodeTurns {
    pub(crate) fn check(&self) -> Result<(), String> {
        if self.pending_binding.is_some() {
            return Err("Node input has no matching start".into());
        }
        self.error.map_or(Ok(()), |error| Err(error.into()))
    }

    /// Validate the entire admission transaction before touching SQLite.
    /// No copies of history, prompts or attachment bytes are needed.
    pub(crate) fn validate_commit(
        &self,
        events: &[EventKind],
        executions: &[Execution],
    ) -> Result<(), String> {
        use EventKind::*;
        self.check()?;
        let mut starts = BTreeSet::new();
        let mut sessions = BTreeSet::new();
        let mut parents = BTreeSet::new();
        for (i, event) in events.iter().enumerate() {
            match event {
                NodeInputBound { .. } | NodeInputRetried { .. } => {
                    let Some(Started { execution, .. }) = events.get(i + 1) else {
                        return Err("Node input has no matching start".into());
                    };
                    let (_, _, parent) = self.validate_binding(event, execution, executions)?;
                    if let Some(parent) = parent {
                        if !parents.insert(parent) {
                            return Err("Two dispatches cannot replay the same input".into());
                        }
                    }
                }
                Started {
                    execution,
                    message_sequences,
                    ..
                } => {
                    let prior = i.checked_sub(1).and_then(|index| events.get(index));
                    self.validate_start(execution, message_sequences.as_deref(), prior)?;
                    if self.positions.contains_key(&execution.id)
                        || !starts.insert(&execution.id)
                        || !sessions.insert(&execution.session_id)
                    {
                        return Err("Duplicate node execution or concurrent session writer".into());
                    }
                }
                _ => {}
            }
        }
        if !parents.is_empty()
            && events.iter().any(|event| match event {
                NodeInputDelivered { execution_id }
                | NodeInputObserved { execution_id }
                | Finished { execution_id, .. } => parents.contains(execution_id.as_str()),
                _ => false,
            })
        {
            return Err("Cannot acknowledge and replay the same input".into());
        }
        Ok(())
    }

    /// Only a new payload can own new queue entries. A continuation
    /// carries no payload; a retry references exactly the old payload.
    fn validate_start(
        &self,
        execution: &Execution,
        claims: Option<&[i64]>,
        prior: Option<&EventKind>,
    ) -> Result<(), &'static str> {
        let claims_input = claims.is_some_and(|ids| !ids.is_empty());
        match prior {
            Some(EventKind::NodeInputBound {
                replay_of: Some(_), ..
            }) if !claims_input => return Err("An expanded node turn requires new queue entries"),
            Some(EventKind::NodeInputBound { .. }) => {}
            _ if claims_input => return Err("A node queue claim requires a new bound turn"),
            _ => {}
        }
        if let Some(owner) = self.active.get(&execution.session_id) {
            let attempt = &self.attempts[owner];
            if self.turns[&attempt.turn_id].node != execution.node {
                return Err("Cannot transfer an active Pi writer to another node");
            }
        }
        Ok(())
    }

    /// A retry may fork into an unused writer, but may never jump to a
    /// different established conversation or resurrect a retired owner.
    fn validate_binding<'a>(
        &self,
        event: &'a EventKind,
        execution: &Execution,
        executions: &[Execution],
    ) -> Result<(Uuid, NodeChannel, Option<&'a str>), &'static str> {
        let (node, id, parent, turn_id, channel) = match event {
            EventKind::NodeInputBound {
                node,
                execution_id,
                turn_id,
                replay_of,
                channel,
                ..
            } => (
                node,
                execution_id,
                replay_of.as_deref(),
                turn_id,
                Some(*channel),
            ),
            EventKind::NodeInputRetried {
                node,
                execution_id,
                turn_id,
                replay_of,
                ..
            } => (node, execution_id, Some(replay_of.as_str()), turn_id, None),
            _ => return Err("Expected node input binding"),
        };
        if node != &execution.node
            || id != &execution.id
            || self.positions.contains_key(id)
            || node.is_empty()
            || id.is_empty()
            || turn_id.is_nil()
            || self.turns.contains_key(turn_id) != channel.is_none()
        {
            return Err("Invalid or duplicate node turn binding");
        }
        let Some(parent) = parent else {
            return Ok((*turn_id, channel.ok_or("Missing node input channel")?, None));
        };
        let source = self
            .attempts
            .get(parent)
            .ok_or("Missing original node input binding")?;
        let turn = self.owned(parent).ok_or("Missing original node turn")?;
        let previous = self
            .positions
            .get(parent)
            .and_then(|i| executions.get(*i))
            .filter(|e| e.id == parent)
            .ok_or("Missing original node execution")?;
        if turn.node != *node
            || turn.observed
            || channel.map_or(source.turn_id != *turn_id, |ch| ch != turn.channel)
            || self
                .active
                .get(&previous.session_id)
                .is_none_or(|owner| owner != parent)
            || self
                .active
                .get(&execution.session_id)
                .is_some_and(|owner| owner != parent)
            || !matches!(turn.delivery, InputDelivery::Deferred { .. })
        {
            return Err("Invalid node turn replay edge");
        }
        Ok((*turn_id, turn.channel, Some(parent)))
    }

    fn append(&mut self, history: &[Event], event: &EventKind, executions: &[Execution]) {
        use EventKind::*;
        let position = history.len();
        if let Some((planner, request)) = event.request_owner() {
            let requests = if planner { &mut self.planner_requests } else { &mut self.node_requests };
            requests.entry(request.to_owned())
                .and_modify(|owner| *owner = None)
                .or_insert(Some(position));
        }
        if self.pending_binding.is_some() && !matches!(event, Started { .. }) {
            self.error = Some("Node input has no matching start");
            return;
        }
        match event {
            Invalidated { target, prepared_session: Some(_), .. } => {
                self.prepared_calls.insert(target.clone(), position);
            }
            NodeInputBound { .. } | NodeInputRetried { .. } => {
                self.pending_binding = Some(position)
            }
            Started {
                execution,
                fresh_restart,
                message_sequences,
            } => {
                let prior = self
                    .pending_binding
                    .and_then(|index| history.get(index))
                    .map(|e| &e.kind);
                if let Err(error) =
                    self.validate_start(execution, message_sequences.as_deref(), prior)
                {
                    self.error = Some(error);
                    return;
                }
                let slot = self.positions.len();
                if executions.get(slot).is_none_or(|e| e.id != execution.id)
                    || self.positions.contains_key(&execution.id)
                {
                    self.error = Some("Invalid node execution order");
                    return;
                }
                if let Some(binding) = self.pending_binding.take() {
                    let Some(event) = history.get(binding) else {
                        self.error = Some("Missing node input binding");
                        return;
                    };
                    let (turn_id, channel, parent) =
                        match self.validate_binding(&event.kind, execution, executions) {
                            Ok(binding) => binding,
                            Err(error) => {
                                self.error = Some(error);
                                return;
                            }
                        };
                    if let Some(parent) = parent {
                        self.attempts.get_mut(parent).unwrap().next = Some(execution.id.clone());
                    }
                    let turn = self.turns.entry(turn_id).or_insert_with(|| Turn {
                        node: execution.node.clone(),
                        channel,
                        payload: binding,
                        saved_call: self.prepared_calls.get(&execution.node).copied().filter(|&index| {
                            message_sequences.as_ref().is_some_and(|ids| ids.contains(&history[index].sequence))
                        }),
                        owner: execution.id.clone(),
                        delivery: InputDelivery::Pending,
                        observed: false,
                    });
                    turn.owner.clone_from(&execution.id);
                    turn.delivery = InputDelivery::Pending;
                    self.attempts.insert(
                        execution.id.clone(),
                        Attempt {
                            turn_id,
                            binding,
                            prepared: false,
                            next: None,
                        },
                    );
                    self.active
                        .insert(execution.session_id.clone(), execution.id.clone());
                } else if *fresh_restart {
                    self.active.remove(&execution.session_id);
                } else if let Some(owner) = self.active.get(&execution.session_id) {
                    // Continue advances the turn without taking a payload.
                    self.continuations
                        .insert(execution.id.clone(), owner.clone());
                }
                self.positions.insert(execution.id.clone(), slot);
            }
            Prepared { execution_id, .. } => {
                if let Some(attempt) = self.attempts.get_mut(execution_id) {
                    attempt.prepared = true;
                }
            }
            NodeInputObserved { execution_id }
            | NodeInputDeferred { execution_id, .. }
            | NodeInputDelivered { execution_id }
            | Finished { execution_id, .. } => {
                if !matches!(event, NodeInputDeferred { .. }) {
                    if let Some(&slot) = self.positions.get(execution_id) {
                        if let Some(execution) =
                            executions.get(slot).filter(|e| e.id == *execution_id)
                        {
                            let latest = self
                                .last_progress
                                .entry(execution.session_id.clone())
                                .or_insert(slot);
                            *latest = (*latest).max(slot);
                        }
                    }
                    self.activity.insert(execution_id.clone());
                }
                let owner = self.continuations.get(execution_id).unwrap_or(execution_id);
                let Some(attempt) = self.attempts.get(owner) else {
                    return;
                };
                let turn = self.turns.get_mut(&attempt.turn_id).unwrap();
                // A retired writer cannot settle its successor.
                if turn.owner != *owner || attempt.next.is_some() {
                    return;
                }
                match event {
                    NodeInputObserved { .. } => {
                        turn.observed = true;
                        if turn.delivery == InputDelivery::Pending {
                            turn.delivery = InputDelivery::Observed;
                        }
                    }
                    NodeInputDeferred { .. }
                        if !matches!(
                            turn.delivery,
                            InputDelivery::Completed | InputDelivery::Delivered
                        ) =>
                    {
                        turn.delivery = InputDelivery::Deferred { decision: position }
                    }
                    NodeInputDelivered { .. } if turn.delivery != InputDelivery::Completed => {
                        turn.delivery = InputDelivery::Delivered
                    }
                    Finished { .. } => turn.delivery = InputDelivery::Completed,
                    _ => {}
                }
            }
            _ => {}
        }
    }

    fn owned(&self, id: &str) -> Option<&Turn> {
        let attempt = self.attempts.get(id)?;
        let turn = self.turns.get(&attempt.turn_id)?;
        (turn.owner == id && attempt.next.is_none()).then_some(turn)
    }

    pub(crate) fn delivery(&self, id: &str) -> Option<&InputDelivery> {
        self.owned(id).map(|turn| &turn.delivery)
    }

    pub(crate) fn awaiting_progress(&self, id: &str) -> bool {
        self.positions.contains_key(id) && !self.activity.contains(id)
    }

    pub(crate) fn session_used(&self, id: &str) -> bool {
        self.last_progress.contains_key(id)
    }

    pub(crate) fn progress_since(&self, execution: &Execution) -> bool {
        let Some(&start) = self.positions.get(&execution.id) else {
            return false;
        };
        self.last_progress
            .get(&execution.session_id)
            .is_some_and(|latest| *latest >= start)
    }

    pub(crate) fn observed(&self, id: &str) -> bool {
        self.activity.contains(id) || self.owned(id).is_some_and(|turn| turn.observed)
    }
}

impl Snapshot {
    /// Both SQL replay and the live reducer call this before retaining the
    /// event. The checkpoint contains executions, never cached event offsets.
    pub(crate) fn project_turn(&mut self, event: &EventKind) {
        self.node_turns
            .append(&self.events, event, &self.executions);
    }

    /// A request is scoped to a Run and input family. A branch edit, later
    /// execution or replay must never free its ID for a second submission.
    pub(crate) fn recorded_input(&self, planner: bool, request: &str) -> Result<Option<&Event>, String> {
        let requests = if planner { &self.node_turns.planner_requests } else { &self.node_turns.node_requests };
        let Some(position) = requests.get(request) else { return Ok(None) };
        let event = position.and_then(|i| self.events.get(i))
            .filter(|event| event.kind.request_owner() == Some((planner, request)))
            .ok_or("Ambiguous input request identity")?;
        Ok(Some(event))
    }

    /// A binding and Started are adjacent in one admission transaction.
    pub(crate) fn turn_admission(&self, id: &str) -> Option<(&Event, &Event)> {
        let index = self.node_turns.attempts.get(id)?.binding;
        let start = self.events.get(index + 1)?;
        matches!(&start.kind, EventKind::Started { execution, .. } if execution.id == id)
            .then_some((self.events.get(index)?, start))
    }

    pub(crate) fn turn_input(&self, id: &str) -> Option<DispatchInput<'_>> {
        let attempt = self.node_turns.attempts.get(id)?;
        let turn = self.node_turns.turns.get(&attempt.turn_id)?;
        let EventKind::NodeInputBound {
            turn_id,
            channel,
            instruction,
            images,
            literal_slash,
            ..
        } = &self.events.get(turn.payload)?.kind
        else {
            return None;
        };
        if turn_id != &attempt.turn_id {
            return None;
        }
        let (session_bytes, replay_of) = match &self.events.get(attempt.binding)?.kind {
            EventKind::NodeInputBound {
                execution_id,
                session_bytes,
                replay_of,
                ..
            } if execution_id == id => (*session_bytes, replay_of.as_deref()),
            EventKind::NodeInputRetried {
                execution_id,
                session_bytes,
                replay_of,
                ..
            } if execution_id == id => (*session_bytes, Some(replay_of.as_str())),
            _ => return None,
        };
        // Authorization must survive a Delivered decision. opening_claim()
        // deliberately returns nothing once the launch has been consumed.
        let native = turn.saved_call.is_some() || (self.direct_origin() == Some(DirectOrigin::HomePrepared)
            && self.executions.first().and_then(|first| self.node_turns.attempts.get(&first.id))
                .is_some_and(|first| first.turn_id == *turn_id));
        Some(DispatchInput {
            turn_id: *turn_id,
            channel: *channel,
            prepared: attempt.prepared,
            native,
            session_bytes,
            replay_of,
            text: instruction,
            images: images.as_deref(),
            literal_slash: *literal_slash,
        })
    }

    /// The initial Direct input follows retry edges, not the most recent
    /// execution. Later prepared calls use the original message claim.
    pub(crate) fn opening_claim(&self, node: &str) -> Option<(OpeningClaim<'_>, Option<&Execution>)> {
        if let Some((session, ticket, owner)) = self.prepared_call(node) {
            return Some((OpeningClaim::Saved { session, ticket }, owner));
        }
        if node != "task" { return None; }
        let claim = OpeningClaim::Home(self.direct_origin()?.workbench_input()?);
        let Some(mut owner) = self.executions.first() else {
            return Some((claim, None));
        };
        while let Some(next) = self.next_input(owner) { owner = next; }
        match self.node_turns.delivery(&owner.id) {
            Some(InputDelivery::Delivered | InputDelivery::Completed) => None,
            _ => Some((claim, Some(owner))),
        }
    }

    /// Follow the original queue claim, including retries that reference
    /// the immutable turn without taking its messages a second time.
    pub(crate) fn prepared_call(&self, node: &str) -> Option<(&str, &str, Option<&Execution>)> {
        let position = *self.node_turns.prepared_calls.get(node)?;
        let event = self.events.get(position)?;
        let EventKind::Invalidated {
            prepared_session: Some(session), request_id: Some(ticket), target, ..
        } = &event.kind else { return None };
        let state = self.nodes.get(node)?;
        if target != node { return None; }
        if state.pending_messages.iter().any(|m| m.sequence == event.sequence) {
            return Some((session, ticket, None));
        }
        let owner = self.latest_attempt(node)?;
        let turn = self.node_turns.owned(&owner.id)?;
        if matches!(turn.delivery, InputDelivery::Completed | InputDelivery::Delivered) { return None; }
        (turn.saved_call == Some(position)).then_some((session, ticket, Some(owner)))
    }

    pub(crate) fn deferred_seal(&self, id: &str) -> Result<Option<&[u8; 20]>, String> {
        let Some(InputDelivery::Deferred { decision }) = self.node_turns.delivery(id) else {
            return Ok(None);
        };
        match self.events.get(*decision).map(|e| &e.kind) {
            Some(EventKind::NodeInputDeferred {
                execution_id,
                writer_seal,
            }) if execution_id == id => Ok(writer_seal.as_ref()),
            _ => Err("Missing durable turn delivery decision".into()),
        }
    }

    pub(crate) fn turn_execution(&self, id: &str) -> Option<&Execution> {
        self.executions
            .get(*self.node_turns.positions.get(id)?)
            .filter(|e| e.id == id)
    }

    pub(crate) fn active_input(&self, previous: &Execution) -> Result<Option<&Execution>, String> {
        self.node_turns.check()?;
        let Some(id) = self.node_turns.active.get(&previous.session_id) else {
            return Ok(None);
        };
        if self
            .node_turns
            .continuations
            .get(&previous.id)
            .unwrap_or(&previous.id)
            != id
        {
            return Ok(None);
        }
        let owner = self
            .turn_execution(id)
            .ok_or("Missing input owner execution")?;
        if owner.node != previous.node
            || owner.revision != previous.revision
            || self.superseded_execution_ids.contains(id)
        {
            return Ok(None);
        }
        Ok(Some(owner))
    }

    pub(crate) fn next_input(&self, owner: &Execution) -> Option<&Execution> {
        let next = self.node_turns.attempts.get(&owner.id)?.next.as_deref()?;
        self.turn_execution(next)
    }
}
