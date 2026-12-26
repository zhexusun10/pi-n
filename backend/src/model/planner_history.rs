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
    /// The reserved attempt and its input commit in the same SQLite event as
    /// the cut. A missing reservation is a historical edit, never a new job.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) replacement: Option<PlannerInput>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct PlannerInput {
    pub(crate) planning_id: String,
    pub(crate) request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) marker: Option<(super::NodeSessionCut, String)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) images: Option<Vec<ImageAttachment>>,
}

impl PlannerCut {
    pub(crate) fn reserve_replacement(
        &mut self, request_id: String, images: Option<Vec<ImageAttachment>>,
        marker: Option<(super::NodeSessionCut, String)>,
    ) {
        self.replacement = Some(PlannerInput {
            planning_id: uuid::Uuid::new_v4().to_string(),
            request_id,
            marker,
            images,
        });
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
        let index = self.events.iter().rposition(|e| matches!(e.kind, EventKind::PlannerConversationEdited { .. }))?;
        let event = &self.events[index];
        let EventKind::PlannerConversationEdited {
            instruction, literal_slash, planner_cut: Some(cut), ..
        } = &event.kind else { return None };
        let input = cut.replacement.as_ref()?;
        if self.events[index + 1..].iter().any(|e| e.planning_summary().is_some_and(|p| p.planning_id == input.planning_id)) {
            return None;
        }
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
                instruction, literal_slash, planner_cut: Some(cut), ..
            } = &event.kind else { continue };
            if let Some(input) = cut.replacement.as_ref().filter(|input| input.planning_id == attempt) {
                return Some((PendingPlannerEdit {
                    sequence: event.sequence, instruction, literal_slash: *literal_slash, input,
                }, attempts));
            }
        }
        None
    }

    pub(crate) fn planner_edit_claimed(&self, sequence: i64, id: &str) -> bool {
        let Some(index) = self.events.iter().position(|e| e.sequence == sequence) else { return false };
        matches!(&self.events[index].kind, EventKind::PlannerConversationEdited { planner_cut: Some(cut), .. }
            if cut.replacement.as_ref().is_some_and(|input| input.planning_id == id))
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

// An edit is an input even if preflight fails. The next attempt owns that
// replacement, not a second copy of the prompt from a later summary.
struct PlannerTurn {
    sequence: i64,
    timestamp: u64,
    replacement: bool,
    reserved: Option<String>,
    unresolved: bool,
    opening: bool,
    prompt: Option<String>,
    attempt: Option<PlannerAttempt>,
}

struct PlannerAttempt {
    id: String,
    first: i64,
    timestamp: u64,
    created_at: Option<u64>,
    review: bool,
    continuation: bool,
    submissions: Vec<i64>,
}

#[derive(Default)]
pub(crate) struct PlannerBranch {
    turns: Vec<PlannerTurn>,
    by_id: HashMap<String, usize>,
    removed_planning_ids: BTreeSet<String>,
    removed_input_sequences: BTreeSet<i64>,
    prefixes: HashMap<String, PlannerPrefix>,
    opening: Option<i64>,
    legacy_opening: Option<i64>,
}

impl PlannerBranch {
    pub(crate) fn planning_active(&self, id: &str) -> bool {
        !self.removed_planning_ids.contains(id) && self.legacy_opening.is_none_or(|start| {
            self.by_id.get(id).is_none_or(|&i| self.turns[i].sequence >= start)
        })
    }

    pub(crate) fn input_active(&self, sequence: i64) -> bool {
        self.legacy_opening.is_none_or(|start| sequence >= start)
            && !self.removed_input_sequences.contains(&sequence)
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

    pub(crate) fn opening_sequence(&self) -> Option<i64> {
        self.opening
    }

    fn followup(&self, turn: &PlannerTurn) -> bool {
        // A first sighting can itself be a subsequently removed Steer.
        // It orders the attempt but does not own that attempt's goal.
        !turn.opening && (!turn.replacement || self.input_active(turn.sequence))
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
            first_turn, instruction, planner_cut, old_instruction, from_message_timestamp, ..
        } = kind {
            if *first_turn {
                self.opening = Some(*sequence);
            }
            let mut unresolved = false;
            if let Some(cut) = planner_cut {
                // Even an empty recorded delta is authoritative.
                self.apply(cut);
            } else if *first_turn {
                // An old opening cuts every preceding input and log. Later
                // submissions may reuse the label, but never its old bytes.
                self.legacy_opening = Some(*sequence);
            } else if let Some(start) = self.legacy_start(old_instruction, *from_message_timestamp) {
                self.apply(&self.suffix(start));
            } else {
                // Only these pre-cursor edits still need the reader's original log rows.
                unresolved = true;
            }
            self.turns.push(PlannerTurn {
                sequence: *sequence, timestamp: *timestamp, replacement: true, unresolved, opening: *first_turn,
                reserved: planner_cut.as_ref().and_then(|cut| cut.replacement.as_ref()).map(|r| r.planning_id.clone()),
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
            if review || !self.turns.last().is_some_and(|t| t.attempt.is_none() && self.input_active(t.sequence)
                && t.reserved.as_deref().is_none_or(|expected| expected == id)) {
                self.turns.push(PlannerTurn {
                    sequence: *sequence, timestamp: *timestamp, replacement: false, reserved: None, unresolved: false, opening: false,
                    prompt: None, attempt: None,
                });
            }
            let index = self.turns.len() - 1;
            self.by_id.insert(id.to_owned(), index);
            self.turns[index].attempt = Some(PlannerAttempt {
                id: id.to_owned(), first: *sequence, timestamp: *timestamp, created_at: None,
                review, continuation: false, submissions: Vec::new(),
            });
            index
        };
        let turn = &mut self.turns[index];
        let attempt = turn.attempt.as_mut().unwrap();
        attempt.review |= review;
        turn.opening |= !turn.replacement && self.opening == Some(*sequence);
        if matches!(kind, EventKind::PlannerSteerSubmitted { .. }) {
            attempt.submissions.push(*sequence);
        }
        if let Some(summary) = event.planning_summary().filter(|summary| summary.planning_id == id) {
            attempt.created_at = attempt.created_at.or(summary.created_at);
            attempt.continuation |= summary.continued_from.is_some();
            if !turn.opening && !attempt.review && turn.prompt.is_none() {
                turn.prompt.clone_from(&summary.goal);
                turn.timestamp = *timestamp;
            }
        }
    }

    /// Pre-cut events cannot identify an inline receipt or prove a Pi
    /// occurrence. Only a unique active goal/replacement can name a suffix.
    /// Timestamps can veto an impossible match, never reorder attempts.
    fn legacy_start(&self, old: &str, at: Option<u64>) -> Option<i64> {
        let target = legacy_prompt(old);
        let mut matches = self.turns.iter().filter(|t| {
            if !self.followup(t) {
                return false;
            }
            let created = t.attempt.as_ref().and_then(|a| a.created_at)
                .or_else(|| t.replacement.then_some(t.timestamp));
            !created.zip(at).is_some_and(|(start, at)| start > at)
                && t.prompt.as_deref().is_some_and(|text| {
                    text == old || (!target.is_empty() && legacy_prompt(text) == target)
                })
        });
        let first = matches.next()?;
        matches.next().is_none().then_some(first.sequence)
    }

    fn apply(&mut self, cut: &PlannerCut) {
        for id in &cut.removed_planning_ids {
            if self.removed_planning_ids.insert(id.clone()) {
                self.prefixes.remove(id);
                if let Some(&index) = self.by_id.get(id) {
                    let turn = &self.turns[index];
                    self.removed_input_sequences.extend(&turn.attempt.as_ref().unwrap().submissions);
                    if turn.replacement {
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
        for turn in self.turns.iter().rev() {
            if let Some(a) = &turn.attempt {
                if a.first < start {
                    break;
                }
                if self.planning_active(&a.id) {
                    cut.removed_planning_ids.insert(a.id.clone());
                    cut.removed_input_sequences.extend(a.submissions.iter().copied().filter(|&s| self.input_active(s)));
                }
            }
            if turn.sequence < start {
                break;
            }
            if turn.replacement && self.input_active(turn.sequence) {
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
                let attempt = self.turns[*self.by_id.get(plan)?].attempt.as_ref()?;
                let mut cut = self.suffix(attempt.first.checked_add(1)?);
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

/// Only the attachment prefix can differ between an old stored prompt and
/// its edit. Do not apply display/search normalization to quoted content.
fn legacy_prompt(mut text: &str) -> &str {
    loop {
        text = text.trim();
        let body = crate::attachment_mentions::strip_leading_managed_mentions(text);
        if body.len() < text.len() {
            text = body;
            continue;
        }
        let Some((name, rest)) = text.strip_prefix("<file name=\"").and_then(|s| s.split_once("\">"))
        else { return text };
        if name.is_empty() || name.contains('"') {
            return text;
        }
        let Some((_, rest)) = rest.split_once("</file>") else { return text };
        text = rest;
    }
}

/// An execution can be superseded as runnable work and still own part of
/// the conversation. The byte end, Pi entry end and receipt set travel together.
struct ExecutionPrefix {
    edit_sequence: i64,
    extent: LogExtent<usize>,
    entry_end: Option<usize>,
    before: i64,
    steers: Option<HashSet<i64>>,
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
                if let Some(target) = execution.node.strip_prefix("merge:") {
                    self.nodes
                        .entry(target.into())
                        .or_default()
                        .mergers
                        .push(execution.id.clone());
                }
            }
            // Pre-cursor edits can retain earlier anonymous *event text*.
            // Tagged Steers always need the receipt index or actual log rows.
            EventKind::Steered { node, request_id: None, .. }
            | EventKind::NodeMessaged { node, .. }
            | EventKind::Invalidated { target: node, human: true, .. } => {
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
                // A known empty prefix rules out even anonymous event text.
                // Keep that decision when a missing cursor precedes or follows
                // it, without granting any bytes or changing the Pi entry end.
                let empty = extent == LogExtent::Bounded(0);
                let previous = match self.prefixes.get_mut(from_execution_id) {
                    Some(p) if p.extent < extent => {
                        if empty {
                            p.steers = Some(HashSet::new());
                        }
                        return;
                    }
                    Some(p) => Some(&*p),
                    None => None,
                };
                let before = previous.map_or(sequence, |p| p.before);
                let prior = previous.and_then(|p| p.steers.as_ref());
                let steers = match retained_steer_sequences {
                    _ if empty => Some(HashSet::new()),
                    Some(ids) => Some(ids.iter().copied().filter(|id| {
                        *id < before && prior.is_none_or(|set| set.contains(id))
                    }).collect()),
                    None if prior.is_some() => Some(HashSet::new()),
                    None => None,
                };
                let entry_end = previous.and_then(|p| p.entry_end).into_iter()
                    .chain(session_cut.map(|cut| cut.entry_index)).min();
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

    /// A historical edit without a byte cursor may keep earlier anonymous
    /// submissions as text only. Never authorize a log read, a tagged receipt,
    /// a publication input or a known zero-byte cut using this fallback.
    pub(crate) fn steer_visible(&self, superseded: &HashSet<&str>, visible: &HashSet<i64>, id: &str, sequence: i64) -> bool {
        self.steer_active(superseded, id, sequence) || self.prefixes.get(id).is_some_and(|prefix| {
            prefix.extent == LogExtent::Unavailable && prefix.steers.is_none()
                && sequence < prefix.before && visible.contains(&sequence)
        })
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
            LogExtent::Bounded(_) => self.prefixes[id].steers.as_ref().is_some_and(|ids| ids.contains(&sequence)),
        }
    }

    /// Only a reader with the original log can reconstruct a pre-index cut.
    /// Never fall back from an explicit empty set to text or submission order.
    pub(crate) fn resolve_legacy(&mut self, mut read: impl FnMut(&str, usize) -> HashSet<i64>) {
        for (id, prefix) in &mut self.prefixes {
            let LogExtent::Bounded(end) = prefix.extent else { continue };
            if end > 0 && prefix.steers.is_none() {
                let mut ids = read(id, end);
                ids.retain(|&seq| seq < prefix.before);
                prefix.steers = Some(ids);
            }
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
    fn only_a_pre_cut_opening_allows_later_submissions_with_the_old_label() {
        for legacy in [true, false] {
            let send = |sequence| Event {
                sequence, timestamp: 1, kind: EventKind::PlannerSteerSubmitted {
                    planning_id: "plan".into(), request_id: format!("request-{sequence}"),
                    instruction: "same".into(), images: None, receipt_in_metadata: true,
                },
            };
            let edit = Event {
                sequence: 2, timestamp: 1, kind: EventKind::PlannerConversationEdited {
                    first_turn: true, old_instruction: "same".into(), instruction: "new".into(),
                    literal_slash: false, selected_version: None, from_message_timestamp: None,
                    from_occurrence: None, planner_cut: (!legacy).then(|| PlannerCut {
                        removed_planning_ids: BTreeSet::from(["plan".into()]), ..Default::default()
                    }),
                },
            };
            let state = Snapshot { events: vec![send(1), edit, send(3)], ..Default::default() };
            let branch = state.planner_branch();
            let view = crate::snapshot_view::snapshot_metadata(&state).unwrap();
            assert_eq!(view["plannerHistory"]["removedPlanningIds"], serde_json::json!(["plan"]));
            assert_eq!(view["plannerHistory"]["removedInputSequences"],
                if legacy { serde_json::json!([1]) } else { serde_json::json!([1, 3]) });
            assert!(!branch.input_active(1));
            assert_eq!(branch.input_active(3), legacy);
            assert!(!branch.planning_active("plan"));
            assert_eq!(branch.extent("plan"), LogExtent::Unavailable);
        }
    }

    #[test]
    fn retiring_a_replacement_preserves_the_legacy_cut_in_the_earlier_log() {
        let plan = |id: &str| EventKind::PlannerTurnAborted {
            planning: crate::model::PlanningSummary { planning_id: id.into(), ..Default::default() },
        };
        let edit = |old: &str, next: &str, planner_cut| EventKind::PlannerConversationEdited {
            literal_slash: false, first_turn: false, selected_version: None,
            old_instruction: old.into(), instruction: next.into(),
            from_message_timestamp: None, from_occurrence: None, planner_cut,
        };
        let events = [
            plan("first"), edit("inline", "intermediate", None), plan("middle"),
            edit("intermediate", "inline", Some(PlannerCut {
                removed_planning_ids: BTreeSet::from(["middle".into()]),
                removed_input_sequences: BTreeSet::from([2]), ..Default::default()
            })),
            plan("new"),
        ].into_iter().enumerate().map(|(i, kind)| Event { sequence: i as i64 + 1, timestamp: 1, kind }).collect();
        let state = Snapshot { events, ..Default::default() };
        let view = crate::snapshot_view::snapshot_metadata(&state).unwrap();
        let history = &view["plannerHistory"];
        assert_eq!(history["removedInputSequences"], serde_json::json!([2]));
        assert_eq!(history["replacements"], serde_json::json!([{"sequence":4,"planningId":"new"}]));
        assert_eq!(history["unresolvedEdits"], serde_json::json!([2]));
    }

    #[test]
    fn legacy_followup_needs_one_active_compatible_turn_not_a_clock_or_occurrence_guess() {
        let mut branch = PlannerBranch::default();
        let observe = |branch: &mut PlannerBranch, sequence, kind| {
            branch.observe(&Event { sequence, timestamp: sequence as u64 * 10, kind });
        };
        let attempt = |id: &str, created_at| EventKind::PlannerWorkspaceSelected {
            planning: crate::model::PlanningSummary {
                planning_id: id.into(), goal: Some("again".into()), created_at: Some(created_at),
                ..Default::default()
            },
        };
        let edit = |old: &str, next: &str, at| EventKind::PlannerConversationEdited {
            literal_slash: false, old_instruction: old.into(), instruction: next.into(),
            first_turn: false, selected_version: None, from_message_timestamp: at,
            from_occurrence: Some(0), planner_cut: None,
        };
        observe(&mut branch, 1, attempt("first", 20));
        observe(&mut branch, 2, attempt("second", 10));
        for (sequence, at) in [(3, None), (4, Some(9)), (5, Some(20))] {
            observe(&mut branch, sequence, edit("again", "pending", at));
            assert!(branch.planning_active("first") && branch.planning_active("second"));
        }
        // Only the second attempt could have started. Its suffix includes
        // all three failed replacements, but not the first, later-dated goal.
        observe(&mut branch, 6, edit("again", "pending", Some(12)));
        assert!(branch.planning_active("first") && !branch.planning_active("second"));
        assert!((3..=5).all(|seq| !branch.input_active(seq)));
        observe(&mut branch, 7, edit("pending", "changed", Some(55)));
        assert!(branch.input_active(6), "the pending edit did not yet exist");
        observe(&mut branch, 8, edit("pending", "latest", None));
        assert!(!branch.input_active(6) && !branch.input_active(7));
        assert_eq!(branch.followups().map(|(_, _, goal)| goal).collect::<Vec<_>>(), ["again", "latest"]);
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
