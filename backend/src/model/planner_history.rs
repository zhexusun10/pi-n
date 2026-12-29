//! Edits change the active branch without rewriting historical events or
//! Pi logs. Store the delta once, when the selected leaf is known.
use super::{DeliveryHistory, Event, EventKind, ImageAttachment, Snapshot};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, HashSet};

mod projection;
pub(crate) use projection::{ExecutionHistoryFacts, ExecutionWindow, PlannerHistoryFacts, PlannerReplacement};

#[derive(Clone, Debug, Serialize, Deserialize, ts_rs::TS)]
pub struct PlannerPrefix {
    pub planning_id: String,
    // Extension-generated inline users need not have a queue receipt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub request_id: Option<String>,
    // Exclusive byte cursor in this attempt's original planner.jsonl.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "number", optional)]
    pub end_offset: Option<u64>,
}

impl PlannerPrefix {
    fn extent(&self) -> LogExtent<u64> {
        self.end_offset.map_or(LogExtent::Unavailable, LogExtent::Bounded)
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PlannerCut {
    /// Entire attempts, excluding any attempt with a retained prefix.
    pub removed_planning_ids: BTreeSet<String>,
    /// Exact submission and replacement events, including pending inputs.
    pub removed_input_sequences: BTreeSet<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix: Option<PlannerPrefix>,
}

/// A candidate cut is computed before touching the Pi session. Only a cut
/// with its own reserved replacement can be persisted as an edit.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ReservedPlannerCut {
    #[serde(flatten)]
    pub cut: PlannerCut,
    pub(crate) replacement: PlannerInput,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PlannerInput {
    #[serde(deserialize_with = "super::delivery_identity")]
    pub(crate) planning_id: String,
    #[serde(deserialize_with = "super::delivery_identity")]
    pub(crate) request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) session_cut: Option<super::NodeSessionCut>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) images: Option<Vec<ImageAttachment>>,
}

impl PlannerCut {
    pub(crate) fn reserve_replacement(
        self, request_id: String, images: Option<Vec<ImageAttachment>>,
        session_cut: Option<super::NodeSessionCut>,
    ) -> ReservedPlannerCut {
        ReservedPlannerCut {
            cut: self,
            replacement: PlannerInput {
                planning_id: uuid::Uuid::new_v4().to_string(),
                request_id,
                session_cut,
                images,
            },
        }
    }

    #[cfg(test)]
    pub(crate) fn for_attempt(self, id: &str) -> ReservedPlannerCut {
        let mut reserved = self.reserve_replacement(format!("request-{id}"), None, None);
        reserved.replacement.planning_id = id.into();
        reserved
    }
}

pub(crate) struct PendingPlannerEdit<'a> {
    pub(crate) sequence: i64,
    pub(crate) instruction: &'a str,
    pub(crate) literal_slash: bool,
    pub(crate) input: &'a PlannerInput,
}

/// An unavailable cursor proves no bytes, not even a certified zero-byte
/// boundary. Declaration order makes intersection a minimum.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub(crate) enum LogExtent<T> {
    Unavailable,
    Bounded(T),
    Complete,
}

impl<T: Default> LogExtent<T> {
    /// Adapt to readers for which no limit means the entire raw log.
    pub(crate) fn limit(self) -> Option<T> {
        match self {
            Self::Complete => None,
            Self::Bounded(end) => Some(end),
            Self::Unavailable => Some(T::default()),
        }
    }
}

/// Feed either the reduced event stream or the Run's durable events. Never
/// retain a graph, attachment, event body or output to reconstruct a branch.
#[derive(Default)]
pub(crate) struct ConversationBranch {
    pub(crate) planner: PlannerBranch,
    pub(crate) executions: ExecutionBranch,
}

impl ConversationBranch {
    pub(crate) fn observe(&mut self, event: &Event) {
        self.planner.observe(event);
        self.executions.observe(event);
    }
}

impl Snapshot {
    /// A newer explicit edit supersedes an unstarted one. Only the attempt
    /// reserved by that edit can consume it, including after a process restart.
    pub(crate) fn pending_planner_edit(&self) -> Option<PendingPlannerEdit<'_>> {
        let index = self.indexes.review_history.read(&self.events).pending_edit?;
        let event = &self.events[index];
        let EventKind::PlannerConversationEdited {
            instruction, literal_slash, planner_cut: cut, ..
        } = &event.kind else { return None };
        let input = &cut.replacement;
        Some(PendingPlannerEdit { sequence: event.sequence, instruction, literal_slash: *literal_slash, input })
    }

    /// Continue can itself fail before delivery. Trace that exact chain back
    /// to its reservation, never a matching prompt from a different branch.
    /// A later edit can target that delivered row even after a successful retry.
    pub(crate) fn planner_edit_for_attempt<'a>(
        &'a self, mut attempt: &'a str,
    ) -> Option<(PendingPlannerEdit<'a>, Vec<&'a str>)> {
        let mut attempts = vec![attempt];
        for event in self.events.iter().rev() {
            if let Some(summary) = event.planning_summary().filter(|p| p.planning_id == attempt) {
                if let Some(previous) = summary.continued_from.as_deref() {
                    attempt = previous;
                    attempts.push(previous);
                }
            }
            let EventKind::PlannerConversationEdited {
                instruction, literal_slash, planner_cut: cut, ..
            } = &event.kind else { continue };
            let input = &cut.replacement;
            if input.planning_id == attempt {
                return Some((PendingPlannerEdit {
                    sequence: event.sequence, instruction, literal_slash: *literal_slash, input,
                }, attempts));
            }
        }
        None
    }

    pub(crate) fn planner_edit_claimed(&self, sequence: i64, id: &str) -> bool {
        let Some(index) = self.events.iter().position(|e| e.sequence == sequence) else { return false };
        matches!(&self.events[index].kind, EventKind::PlannerConversationEdited { planner_cut: cut, .. }
            if cut.replacement.planning_id == id)
            && self.events[index + 1..].iter().any(|e| matches!(
                &e.kind, EventKind::PlannerTurnProgress { planning } if planning.planning_id == id))
    }

    fn initial_executions(&self) -> ExecutionBranch {
        let mut branch = ExecutionBranch::default();
        // A partial history can start with executions already in the snapshot.
        if !self.executions.is_empty() {
            let first = self.events.iter().find_map(|event| match &event.kind {
                EventKind::Started { execution, .. } => Some(&execution.id),
                _ => None,
            });
            for (i, execution) in self.executions.iter().take_while(|e| Some(&e.id) != first).enumerate() {
                branch.start(&execution.node, &execution.id, i64::MIN + i as i64);
            }
        }
        branch
    }

    pub(crate) fn initial_conversation(&self) -> ConversationBranch {
        ConversationBranch { executions: self.initial_executions(), ..Default::default() }
    }

    // Admit before applying cuts: a duplicate after an edit must neither
    // resurrect its request nor claim the pending Planner replacement.
    pub(crate) fn prompt_submissions(&self) -> impl Iterator<Item = &Event> {
        let mut deliveries = DeliveryHistory::default();
        let mut inputs = Vec::new();
        let mut branch = self.initial_conversation();
        for event in &self.events {
            if deliveries.read(event) {
                branch.observe(event);
                if matches!(event.kind, EventKind::Steered { .. } | EventKind::MergerContinued { .. }
                    | EventKind::PlannerSteerSubmitted { .. })
                {
                    inputs.push(event);
                }
            }
        }
        let superseded = self.superseded_execution_ids.iter().map(String::as_str).collect();
        // Continuations are opening prompts, independent of live delivery.
        inputs.into_iter().filter(move |event| match &event.kind {
            EventKind::MergerContinued { execution_id, .. } =>
                branch.executions.steer_active(&superseded, execution_id, event.sequence),
            EventKind::Steered { execution_id, .. } => deliveries.includes(event.sequence)
                && branch.executions.steer_active(&superseded, execution_id, event.sequence),
            EventKind::PlannerSteerSubmitted { .. } => deliveries.includes(event.sequence)
                && branch.planner.input_active(event.sequence),
            _ => false,
        })
    }

    pub(crate) fn planner_branch(&self) -> PlannerBranch {
        let mut branch = PlannerBranch::default();
        let mut deliveries = DeliveryHistory::default();
        for event in &self.events {
            if !matches!(event.kind, EventKind::PlannerSteerSubmitted { .. }) || deliveries.read(event) {
                branch.observe(event);
            }
        }
        branch
    }

    pub(crate) fn execution_branch(&self) -> ExecutionBranch {
        let mut branch = self.initial_executions();
        for event in &self.events {
            branch.observe(event);
        }
        branch
    }
}

// A saved edit is already an input. Only its reserved attempt may claim
// that prompt, not an unrelated attempt that happens to appear next.
struct PlannerTurn {
    sequence: i64,
    timestamp: u64,
    reserved: Option<String>,
    opening: bool,
    prompt: Option<String>,
    attempt: Option<PlannerAttempt>,
}

struct PlannerAttempt {
    id: String,
    timestamp: u64,
    review: bool,
    continuation: bool,
    submissions: Vec<i64>,
}

#[derive(Default)]
pub(crate) struct PlannerBranch {
    turns: Vec<PlannerTurn>,
    by_id: HashMap<String, usize>,
    pending: Option<usize>,
    removed_planning_ids: BTreeSet<String>,
    removed_input_sequences: BTreeSet<i64>,
    prefixes: HashMap<String, PlannerPrefix>,
    opening: Option<i64>,
}

impl PlannerBranch {
    pub(crate) fn planning_active(&self, id: &str) -> bool {
        !self.removed_planning_ids.contains(id)
    }

    pub(crate) fn input_active(&self, sequence: i64) -> bool {
        !self.removed_input_sequences.contains(&sequence)
    }

    fn extent(&self, id: &str) -> LogExtent<u64> {
        if !self.planning_active(id) {
            return LogExtent::Unavailable;
        }
        self.prefixes.get(id).map_or(LogExtent::Complete, PlannerPrefix::extent)
    }

    pub(crate) fn end_offset(&self, id: &str) -> Option<u64> {
        self.extent(id).limit()
    }

    pub(crate) fn logs(&self) -> impl Iterator<Item = (&str, u64, LogExtent<u64>)> {
        self.turns.iter().filter_map(|turn| {
            let attempt = turn.attempt.as_ref()?;
            self.planning_active(&attempt.id).then(|| {
                (attempt.id.as_str(), attempt.timestamp, self.extent(&attempt.id))
            })
        })
    }

    fn followup(&self, turn: &PlannerTurn) -> bool {
        // A first sighting can itself be a subsequently removed Steer.
        // It orders the attempt but does not own that attempt's goal.
        !turn.opening && (turn.reserved.is_none() || self.input_active(turn.sequence))
            && turn.attempt.as_ref().is_none_or(|a| {
                !a.review && !a.continuation && self.planning_active(&a.id)
            })
    }

    pub(crate) fn followups(&self) -> impl Iterator<Item = (i64, u64, &str)> {
        self.turns.iter().filter(|t| self.followup(t)).filter_map(|t| {
            Some((t.sequence, t.timestamp, t.prompt.as_deref()?))
        })
    }

    fn observe(&mut self, event: &Event) {
        let Event { sequence, timestamp, kind } = event;
        if let EventKind::PlannerConversationEdited {
            first_turn, instruction, planner_cut, ..
        } = kind {
            if *first_turn {
                self.opening = Some(*sequence);
            }
            self.apply(&planner_cut.cut);
            self.pending = Some(self.turns.len());
            self.turns.push(PlannerTurn {
                sequence: *sequence, timestamp: *timestamp, opening: *first_turn,
                reserved: Some(planner_cut.replacement.planning_id.clone()),
                prompt: (!*first_turn).then(|| instruction.clone()), attempt: None,
            });
            return;
        }

        // Before the graph exists even a new user follow-up emits PlanningStarted
        // and eventually Created. Only the first attempt owns the opening goal.
        if matches!(kind, EventKind::PlanningStarted { .. } | EventKind::Created { .. }) {
            self.opening.get_or_insert(*sequence);
        }
        let Some(id) = event.planner_id().filter(|id| !id.is_empty()) else { return };
        if self.removed_planning_ids.contains(id) {
            if matches!(kind, EventKind::PlannerSteerSubmitted { .. }) {
                self.removed_input_sequences.insert(*sequence);
            }
            return;
        }
        let review = matches!(kind, EventKind::PlannerReviewStarted { .. } | EventKind::PlannerReviewFinished { .. });
        let index = if let Some(&index) = self.by_id.get(id) {
            index
        } else {
            let reserved = self.pending.filter(|&i| {
                let turn = &self.turns[i];
                !review && self.input_active(turn.sequence) && turn.reserved.as_deref() == Some(id)
            });
            let index = if let Some(index) = reserved {
                self.pending = None;
                index
            } else {
                self.turns.push(PlannerTurn {
                    sequence: *sequence, timestamp: *timestamp, reserved: None, opening: false,
                    prompt: None, attempt: None,
                });
                self.turns.len() - 1
            };
            self.by_id.insert(id.to_owned(), index);
            self.turns[index].attempt = Some(PlannerAttempt {
                id: id.to_owned(), timestamp: *timestamp,
                review, continuation: false, submissions: Vec::new(),
            });
            index
        };
        let turn = &mut self.turns[index];
        let attempt = turn.attempt.as_mut().unwrap();
        attempt.review |= review;
        turn.opening |= turn.reserved.is_none() && self.opening == Some(*sequence);
        if matches!(kind, EventKind::PlannerSteerSubmitted { .. }) {
            attempt.submissions.push(*sequence);
        }
        if let Some(summary) = event.planning_summary().filter(|summary| summary.planning_id == id) {
            attempt.continuation |= summary.continued_from.is_some();
            if !turn.opening && !attempt.review && turn.prompt.is_none() {
                turn.prompt.clone_from(&summary.goal);
                turn.timestamp = *timestamp;
            }
        }
    }

    fn apply(&mut self, cut: &PlannerCut) {
        for id in &cut.removed_planning_ids {
            if self.removed_planning_ids.insert(id.clone()) {
                self.prefixes.remove(id);
                if let Some(&index) = self.by_id.get(id) {
                    let turn = &self.turns[index];
                    self.removed_input_sequences.extend(&turn.attempt.as_ref().unwrap().submissions);
                    if turn.reserved.is_some() {
                        self.removed_input_sequences.insert(turn.sequence);
                    }
                }
            }
        }
        self.removed_input_sequences.extend(&cut.removed_input_sequences);
        if let Some(prefix) = &cut.prefix {
            let id = &prefix.planning_id;
            if prefix.extent() < self.extent(id) {
                self.prefixes.insert(id.clone(), prefix.clone());
            }
        }
    }

    fn suffix(&self, start: i64) -> PlannerCut {
        let mut cut = PlannerCut::default();
        // A reservation owns its input position even if an unrelated
        // attempt appears between the edit and its admission.
        for turn in self.turns.iter().rev().take_while(|turn| turn.sequence >= start) {
            if let Some(a) = turn.attempt.as_ref().filter(|a| self.planning_active(&a.id)) {
                cut.removed_planning_ids.insert(a.id.clone());
                cut.removed_input_sequences.extend(a.submissions.iter().copied().filter(|&s| self.input_active(s)));
            }
            if turn.reserved.is_some() && self.input_active(turn.sequence) {
                cut.removed_input_sequences.insert(turn.sequence);
            }
        }
        cut
    }

    pub(crate) fn cut(
        &self,
        events: &[Event],
        target: PlannerEditTarget<'_>,
    ) -> Option<PlannerCut> {
        let start = match target {
            PlannerEditTarget::Opening => i64::MIN,
            PlannerEditTarget::Replacement(sequence) => sequence,
            PlannerEditTarget::Attempt(id) => {
                if !self.planning_active(id) {
                    return None;
                }
                self.turns[*self.by_id.get(id)?].sequence
            }
            PlannerEditTarget::Inline { planning_id: plan, request_id, end_offset, retained } => {
                if self.end_offset(plan).is_some_and(|end| end_offset >= end) {
                    return None;
                }
                let turn = &self.turns[*self.by_id.get(plan)?];
                let attempt = turn.attempt.as_ref()?;
                let mut cut = self.suffix(turn.sequence.checked_add(1)?);
                cut.prefix = Some(PlannerPrefix {
                    planning_id: plan.into(),
                    request_id: request_id.map(str::to_owned),
                    end_offset: Some(end_offset),
                });
                // Only an authoring edit needs the request strings. A Steer
                // can overtake a Follow-up, so use the retained parent chain.
                let mut found = request_id.is_none();
                for &sequence in &attempt.submissions {
                    if !self.input_active(sequence) {
                        continue;
                    }
                    let index = events.binary_search_by_key(&sequence, |e| e.sequence).ok()?;
                    let EventKind::PlannerSteerSubmitted { request_id: id, .. } = &events[index].kind else { return None };
                    if !retained.contains(id) {
                        found |= request_id == Some(id);
                        cut.removed_input_sequences.insert(sequence);
                    }
                }
                return found.then_some(cut);
            }
        };
        Some(self.suffix(start))
    }
}

/// An execution can be superseded as runnable work and still own part of
/// the conversation. The byte end, Pi entry end and receipt set travel together.
struct ExecutionPrefix {
    edit_sequence: i64,
    extent: LogExtent<usize>,
    entry_end: Option<usize>,
    before: i64,
    steers: HashSet<i64>,
}

#[derive(Default)]
struct NodeHistory {
    attempts: Vec<String>,
    // Composition attempts belong to this graph input, not to a task
    // literally named "merge:<id>" or to the publication Merger.
    mergers: Vec<String>,
    inputs: Vec<i64>,
    // Only pending messages and explicit claims cross a revision boundary.
    reset: i64,
}

#[derive(Default)]
pub(crate) struct ExecutionBranch {
    // A retired position cannot be used as a new anchor after a reset.
    order: HashMap<String, Option<i64>>,
    nodes: HashMap<String, NodeHistory>,
    prefixes: HashMap<String, ExecutionPrefix>,
    // A later cut can retire the attempt that claimed a queued message.
    claims: HashMap<i64, Vec<i64>>,
}

impl ExecutionBranch {
    fn start(&mut self, node: &str, id: &str, sequence: i64) {
        self.order.insert(id.into(), Some(sequence));
        self.nodes.entry(node.into()).or_default().attempts.push(id.into());
    }

    fn observe(&mut self, event: &Event) {
        let sequence = event.sequence;
        match &event.kind {
            EventKind::Started { execution, fresh_restart, message_sequences } => {
                if *fresh_restart {
                    self.reset(&execution.node, sequence);
                }
                self.start(&execution.node, &execution.id, sequence);
                if let Some(claims) = message_sequences.as_ref().filter(|ids| !ids.is_empty()) {
                    self.claims.insert(sequence, claims.clone());
                }
            }
            EventKind::MergerStarted { execution } => {
                self.order.insert(execution.id.clone(), Some(sequence));
                if let Some(target) = execution.merger_node() {
                    self.nodes
                        .entry(target.into())
                        .or_default()
                        .mergers
                        .push(execution.id.clone());
                }
            }
            EventKind::Invalidated { target, human: true, replaces_sequence, .. } => {
                let inputs = &mut self.nodes.entry(target.clone()).or_default().inputs;
                if let Some(previous) = replaces_sequence {
                    if inputs.last() != Some(previous) { return; }
                    inputs.pop();
                }
                inputs.push(sequence);
            }
            EventKind::NodeMessaged { node, .. } => {
                self.nodes.entry(node.clone()).or_default().inputs.push(sequence);
            }
            EventKind::ConversationEdited {
                nodes, target, from_execution_id, from_event_sequence, from_output_offset, first_turn,
                retained_steer_sequences, session_cut, ..
            } => {
                if !nodes.is_empty() && !nodes.contains(target) {
                    return;
                }
                let Some(index) = self.position(from_execution_id) else { return };
                let Some(history) = self.nodes.get_mut(target) else { return };
                if history.attempts.binary_search_by_key(&Some(index), |id| self.order[id]).is_err() {
                    return;
                }
                history.inputs.truncate(history.inputs.partition_point(|seq| seq < from_event_sequence));
                history.inputs.push(sequence);
                // Execution order, not wall time or Pi session ID, orders
                // the ancestors. A workspace fork continues in a new file.
                for node in nodes {
                    self.retire(node, Some(index));
                    if node != target {
                        // An upstream edit abandons descendant inputs since
                        // the anchor Started, not the target's earlier claim.
                        if let Some(child) = self.nodes.get_mut(node) {
                            child.inputs.truncate(child.inputs.partition_point(|&seq| seq < index));
                        }
                    }
                }
                let extent = if *first_turn {
                    LogExtent::Bounded(0)
                } else {
                    from_output_offset.map_or(LogExtent::Unavailable, LogExtent::Bounded)
                };
                let previous = self.prefixes.get(from_execution_id);
                if previous.is_some_and(|p| p.extent < extent) {
                    return;
                }
                let before = previous.map_or(sequence, |p| p.before);
                let steers = if matches!(extent, LogExtent::Bounded(end) if end > 0) {
                    retained_steer_sequences.iter().copied().filter(|id| {
                        *id < before && previous.is_none_or(|p| p.steers.contains(id))
                    }).collect()
                } else {
                    HashSet::new()
                };
                let entry_end = previous.and_then(|p| p.entry_end).into_iter()
                    .chain(session_cut.as_ref().map(|cut| cut.entry_index)).min();
                self.prefixes.insert(from_execution_id.clone(), ExecutionPrefix {
                    edit_sequence: sequence, extent, before, steers, entry_end,
                });
            }
            EventKind::GraphRevised { graph, invalidated, .. } => {
                self.invalidate(graph.as_ref(), invalidated, sequence);
            }
            EventKind::ManualGraphRevised { graph, invalidated, .. } => {
                self.invalidate(Some(graph), invalidated, sequence);
            }
            EventKind::DraftEdited { graph, invalidated, .. } => {
                self.invalidate(Some(graph), invalidated.as_deref().unwrap_or_default(), sequence);
            }
            _ => {}
        }
    }

    // Pop only this node's abandoned suffix. Each attempt is retired once.
    fn retire(&mut self, node: &str, after: Option<i64>) {
        let Some(history) = self.nodes.get_mut(node) else { return };
        while history.attempts.last().is_some_and(|id| self.order[id] > after) {
            let id = history.attempts.pop().unwrap();
            self.prefixes.remove(&id);
            self.order.insert(id, None);
        }
    }

    fn reset(&mut self, node: &str, sequence: i64) {
        self.retire(node, None);
        if let Some(history) = self.nodes.get_mut(node) {
            history.reset = sequence;
        }
    }

    // A new Pi session alone need not replace the graph inputs: a node
    // can start fresh after its Merger has repaired the workspace.
    fn retire_mergers(&mut self, node: &str) {
        if let Some(history) = self.nodes.get_mut(node) {
            for id in history.mergers.drain(..) {
                self.order.insert(id, None);
            }
        }
    }

    fn invalidate(&mut self, graph: Option<&super::Graph>, invalidated: &[String], sequence: i64) {
        // Invalidation keeps pending input for the revised task. Removal
        // drops the entire node, even if its name is later reused.
        for node in invalidated {
            self.reset(node, sequence);
            self.retire_mergers(node);
        }
        if let Some(graph) = graph {
            let keep: HashSet<_> = graph.nodes.iter().map(|node| node.id.as_str()).collect();
            let removed: Vec<_> = self.nodes.keys().filter(|id| !keep.contains(id.as_str())).cloned().collect();
            for node in removed {
                self.retire(&node, None);
                self.retire_mergers(&node);
                self.nodes.remove(&node);
            }
        }
    }

    pub(crate) fn position(&self, id: &str) -> Option<i64> {
        self.order.get(id).copied().flatten()
    }

    /// Resolve after all edits. Before the first surviving dispatch (or a
    /// reset), only an explicit claim on this branch or the node's pending
    /// queue can keep an input. A superseded log with a cut is still an anchor.
    pub(crate) fn visible_inputs(&self, state: &Snapshot, superseded: &HashSet<&str>) -> HashSet<i64> {
        let mut visible = HashSet::new();
        for (node, history) in &self.nodes {
            let Some(&first_input) = history.inputs.first() else { continue };
            let mut boundary = history.reset;
            let mut claimed = HashSet::new();
            for id in &history.attempts {
                if superseded.contains(id.as_str()) && !self.prefixes.contains_key(id) {
                    continue;
                }
                let Some(start) = self.position(id) else { continue };
                if boundary == 0 {
                    boundary = start;
                }
                if first_input >= boundary {
                    break;
                }
                if let Some(ids) = self.claims.get(&start) {
                    claimed.extend(ids.iter().copied().filter(|&seq| seq < boundary));
                }
            }
            if first_input < boundary {
                if let Some(owner) = state.nodes.get(node) {
                    claimed.extend(owner.pending_messages.iter().map(|m| m.sequence));
                }
            }
            visible.extend(history.inputs.iter().copied().filter(|seq| *seq >= boundary || claimed.contains(seq)));
        }
        visible
    }

    pub(crate) fn extent(&self, superseded: &HashSet<&str>, id: &str) -> LogExtent<usize> {
        if let Some(prefix) = self.prefixes.get(id) {
            prefix.extent
        } else if superseded.contains(id) || self.order.get(id) == Some(&None) {
            LogExtent::Unavailable
        } else {
            LogExtent::Complete
        }
    }

    pub(crate) fn retained_end(&self, id: &str) -> Option<usize> {
        self.prefixes.get(id)?.extent.limit().filter(|&end| end > 0)
    }

    pub(crate) fn retained_entry_end(&self, id: &str) -> Option<usize> {
        self.prefixes.get(id)?.entry_end
    }

    pub(crate) fn steer_active(&self, superseded: &HashSet<&str>, id: &str, sequence: i64) -> bool {
        match self.extent(superseded, id) {
            LogExtent::Complete => true,
            LogExtent::Bounded(0) | LogExtent::Unavailable => false,
            LogExtent::Bounded(_) => self.prefixes[id].steers.contains(&sequence),
        }
    }
}

/// The session reader establishes the selected user. The Run owns attempts,
/// submissions and their relationship to prior edits.
pub(crate) enum PlannerEditTarget<'a> {
    Opening,
    Attempt(&'a str),
    Replacement(i64),
    Inline {
        planning_id: &'a str,
        request_id: Option<&'a str>,
        end_offset: u64,
        retained: &'a HashSet<String>,
    },
}

impl Event {
    /// Stopped or failed attempts may never commit a graph. A submission can
    /// also arrive before the first durable summary of its revision.
    pub(crate) fn planner_id(&self) -> Option<&str> {
        match &self.kind {
            EventKind::Created {
                planning_id: Some(id),
                ..
            }
            | EventKind::GraphRevised {
                planning_id: id, ..
            }
            | EventKind::PlannerSteerSubmitted {
                planning_id: id, ..
            } => Some(id),
            _ => self.planning_summary().map(|p| p.planning_id.as_str()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_cut_retires_later_submissions_reusing_a_removed_label() {
        let send = |sequence| Event {
            sequence, timestamp: 1, kind: EventKind::PlannerSteerSubmitted {
                identity: crate::model::InputIdentity::fixture(crate::model::InputAction::SteerPlanner),
                planning_id: "plan".into(), request_id: format!("request-{sequence}"),
                instruction: "same".into(), images: None, receipt_in_metadata: true,
            },
        };
        let edit = Event {
            sequence: 2, timestamp: 1, kind: EventKind::PlannerConversationEdited {
                first_turn: true, old_instruction: "same".into(), instruction: "new".into(),
                literal_slash: false, from_message_timestamp: None,
                from_occurrence: None, planner_cut: PlannerCut {
                    removed_planning_ids: BTreeSet::from(["plan".into()]), ..Default::default()
                }.for_attempt("replacement"),
            },
        };
        let state = Snapshot {
            lifecycle: crate::model::RunState::fixture("planning", false),
            events: vec![send(1), edit, send(3)],
            ..Default::default()
        };
        let branch = state.planner_branch();
        let view = crate::snapshot_view::snapshot_metadata(&state).unwrap();
        assert_eq!(view["plannerHistory"]["removedPlanningIds"], serde_json::json!(["plan"]));
        assert_eq!(view["plannerHistory"]["removedInputSequences"],
            serde_json::json!([1, 3]));
        assert!(!branch.input_active(1));
        assert!(!branch.input_active(3));
        assert!(!branch.planning_active("plan"));
        assert_eq!(branch.extent("plan"), LogExtent::Unavailable);
    }

    #[test]
    fn only_the_reserved_attempt_can_claim_an_edit_across_an_unrelated_summary() {
        let summary = |sequence, id: &str| Event {
            sequence, timestamp: 1, kind: EventKind::PlannerTurnAborted {
                planning: crate::model::PlanningSummary { planning_id: id.into(), ..Default::default() },
            },
        };
        let edit = Event {
            sequence: 2, timestamp: 1, kind: EventKind::PlannerConversationEdited {
                first_turn: false, old_instruction: "same".into(), instruction: "new".into(),
                literal_slash: false, from_message_timestamp: None,
                from_occurrence: None, planner_cut: PlannerCut::default().for_attempt("reserved"),
            },
        };
        let mut state = Snapshot {
            lifecycle: crate::model::RunState::fixture("planning", false),
            events: vec![summary(1, "first"), edit, summary(3, "other")],
            ..Default::default()
        };
        assert_eq!(state.pending_planner_edit().unwrap().sequence, 2);
        state.events.push(summary(4, "reserved"));
        let view = crate::snapshot_view::snapshot_metadata(&state).unwrap();
        assert_eq!(view["plannerHistory"]["replacements"], serde_json::json!([
            {"sequence": 2, "planningId": "reserved"}
        ]));
        assert!(state.pending_planner_edit().is_none());
        let cut = state.planner_branch().cut(&state.events, PlannerEditTarget::Attempt("other")).unwrap();
        assert_eq!(cut.removed_planning_ids, BTreeSet::from(["other".into()]));
        assert!(cut.removed_input_sequences.is_empty());
    }

    #[test]
    fn planner_edits_and_steers_reject_missing_evidence() {
        for mut event in [
            serde_json::json!({"type":"planner_conversation_edited","first_turn":true,
                "old_instruction":"same","instruction":"new"}),
            serde_json::json!({"type":"planner_conversation_edited","first_turn":true,
                "old_instruction":"same","instruction":"new",
                "planner_cut":{"removed_planning_ids":[],"removed_input_sequences":[]}}),
            serde_json::json!({"type":"planner_conversation_edited","first_turn":true,
                "old_instruction":"same","instruction":"new",
                "planner_cut":{"removed_planning_ids":[],"removed_input_sequences":[],
                    "replacement":{"request_id":"edit","planning_id":""}}}),
            serde_json::json!({"type":"steered","execution_id":"node","node":"task",
                "request_id":"","instruction":"same"}),
            serde_json::json!({"type":"planner_steer_submitted","planning_id":"plan",
                "request_id":"request","instruction":"same"}),
        ] {
            assert!(serde_json::from_value::<EventKind>(event.clone()).is_err());
            if event["type"] == "planner_steer_submitted" {
                event["receipt_in_metadata"] = serde_json::json!(false);
                assert!(serde_json::from_value::<EventKind>(event).is_err());
            }
        }
    }

    #[test]
    fn edit_history_rejects_unsupported_selectors() {
        let mut edit = serde_json::json!({
            "type":"conversation_edited", "target":"task", "nodes":["task"],
            "instruction":"replacement", "old_instruction":"original", "first_turn":true,
            "from_execution_id":"attempt", "from_event_sequence":1, "retained_steer_sequences":[]
        });
        assert!(serde_json::from_value::<EventKind>(edit.clone()).is_ok());
        edit["selected_version"] = 0.into();
        assert!(serde_json::from_value::<EventKind>(edit).is_err());
    }

    #[test]
    fn planner_branch_never_reopens_an_unavailable_or_shortened_prefix() {
        let mut branch = PlannerBranch::default();
        let cut = |end_offset| PlannerCut {
            prefix: Some(PlannerPrefix {
                planning_id: "plan".into(),
                request_id: Some("receipt".into()),
                end_offset,
            }),
            ..Default::default()
        };
        assert_eq!(branch.extent("plan"), LogExtent::Complete);
        assert_eq!(branch.end_offset("plan"), None);
        for (cursor, expected) in [(Some(20), 20), (Some(9), 9), (Some(10), 9), (None, 0), (Some(4), 0)] {
            branch.apply(&cut(cursor));
            assert_eq!(branch.end_offset("plan"), Some(expected));
        }
        let mut zero = PlannerBranch::default();
        zero.apply(&cut(Some(0)));
        assert_eq!(zero.extent("plan"), LogExtent::Bounded(0));
        zero.apply(&cut(None));
        assert_eq!(zero.extent("plan"), LogExtent::Unavailable);
        assert_eq!(branch.extent("plan"), LogExtent::Unavailable);
        assert_eq!(branch.end_offset("plan"), Some(0));
        assert!(branch.planning_active("plan"));
        branch.apply(&PlannerCut {
            removed_planning_ids: BTreeSet::from(["plan".into()]),
            removed_input_sequences: BTreeSet::from([1]),
            ..Default::default()
        });
        assert!(!branch.planning_active("plan"));
        assert!(!branch.input_active(1));
        assert_eq!(branch.end_offset("plan"), Some(0));
    }
}
