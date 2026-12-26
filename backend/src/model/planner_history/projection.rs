//! Compact, deterministic decisions for snapshot readers. Use the same
//! admitted events, branch and byte extents as search and re-editing. Never
//! copy prompts or logs, and never use a browser projection to authorize a write.
use super::{EventKind, ExecutionBranch, LogExtent, PlannerBranch, PlannerPrefix, Snapshot};
use serde::Serialize;
use std::collections::{BTreeSet, HashMap, HashSet};
use ts_rs::TS;

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlannerReplacement {
    #[ts(type = "number")]
    sequence: i64,
    planning_id: String,
}

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlannerHistoryFacts {
    removed_planning_ids: BTreeSet<String>,
    #[ts(type = "number[]")]
    removed_input_sequences: BTreeSet<i64>,
    prefixes: Vec<PlannerPrefix>,
    replacements: Vec<PlannerReplacement>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(type = "number", optional)]
    pending_edit_sequence: Option<i64>,
    #[ts(type = "number[]")]
    unresolved_edits: Vec<i64>,
}

impl PlannerBranch {
    pub(crate) fn facts(mut self, state: &Snapshot) -> PlannerHistoryFacts {
        let mut replacements = Vec::new();
        let mut unresolved_edits = Vec::new();
        for turn in &self.turns {
            // Retiring a replacement does not undo the cut it made in
            // the preceding log. That log may still need row-level clipping.
            if turn.unresolved {
                unresolved_edits.push(turn.sequence);
            }
            if !turn.replacement || !self.input_active(turn.sequence) {
                continue;
            }
            if let Some(attempt) = &turn.attempt {
                if self.planning_active(&attempt.id) {
                    replacements.push(PlannerReplacement {
                        sequence: turn.sequence,
                        planning_id: attempt.id.clone(),
                    });
                }
            }
        }
        if let Some(opening) = self.legacy_opening {
            // Retirement of an old log is different from retirement of a
            // submission. A later message may reuse the old planning ID.
            for (id, &index) in &self.by_id {
                if self.turns[index].sequence < opening {
                    self.removed_planning_ids.insert(id.clone());
                    self.prefixes.remove(id);
                }
            }
            for event in state.events.iter().take_while(|e| e.sequence < opening) {
                if matches!(
                    event.kind,
                    EventKind::PlannerConversationEdited { .. }
                        | EventKind::PlannerSteerSubmitted { .. }
                        | EventKind::ConversationBranched { .. }
                ) {
                    self.removed_input_sequences.insert(event.sequence);
                }
            }
        }
        let mut prefixes: Vec<_> = self.prefixes.into_values().collect();
        prefixes.sort_unstable_by(|a, b| a.planning_id.cmp(&b.planning_id));
        PlannerHistoryFacts {
            removed_planning_ids: self.removed_planning_ids,
            removed_input_sequences: self.removed_input_sequences,
            prefixes,
            replacements,
            pending_edit_sequence: state.pending_planner_edit().map(|pending| pending.sequence),
            unresolved_edits,
        }
    }
}

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExecutionWindow {
    execution_id: String,
    #[ts(type = "number")]
    edit_sequence: i64,
    #[ts(type = "number")]
    end_offset: usize,
    editable: bool,
}

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExecutionHistoryFacts {
    // Older removals did not always update supersededExecutionIds.
    retired_ids: BTreeSet<String>,
    #[ts(type = "number[]")]
    edit_sequences: Vec<i64>,
    #[ts(type = "number[]")]
    removed_input_sequences: Vec<i64>,
    prefixes: Vec<ExecutionWindow>,
}

// A cut may name a different writer after a fork. Index dispatch order
// once, rather than searching the execution list for every retained window.
#[derive(Default)]
struct Writers<'a> {
    attempts: HashMap<&'a str, (&'a crate::model::Execution, usize, usize)>,
    active: HashMap<&'a str, &'a str>,
    starts: HashMap<&'a str, i64>,
    latest: HashMap<&'a str, &'a str>,
}

impl<'a> Writers<'a> {
    fn new(state: &'a Snapshot, branch: &ExecutionBranch, superseded: &HashSet<&str>) -> Self {
        let mut writers = Self::default();
        if branch.prefixes.is_empty() {
            return writers;
        }
        let mut sessions = HashMap::new();
        for (position, attempt) in state.executions.iter().enumerate() {
            let session = sessions
                .entry(&attempt.node)
                .or_insert((&attempt.session_id, position));
            if session.0 != &attempt.session_id {
                *session = (&attempt.session_id, position);
            }
            writers
                .attempts
                .insert(&attempt.id, (attempt, position, session.1));
            if branch.extent(superseded, &attempt.id) == LogExtent::Complete {
                writers.active.insert(&attempt.node, &attempt.id);
            }
        }
        writers
    }

    // Presentation hint only. Pending, missing or ambiguous dispatch
    // evidence must not turn a historical prefix into an editable row.
    fn editable(&self, state: &Snapshot, branch: &ExecutionBranch, event: &super::Event) -> bool {
        let EventKind::ConversationEdited {
            target,
            from_execution_id: id,
            writer_execution_id,
            session_cut,
            ..
        } = &event.kind
        else {
            return false;
        };
        if !state
            .nodes
            .get(target)
            .is_some_and(|node| node.edit_execution_id.is_none())
        {
            return false;
        }
        let writer = writer_execution_id.as_ref().unwrap_or(id);
        let Some(&active) = self.active.get(target.as_str()) else {
            return false;
        };
        let Some(&(source, source_pos, _)) = self.attempts.get(id.as_str()) else {
            return false;
        };
        let Some(&(bound, writer_pos, session)) = self.attempts.get(writer.as_str()) else {
            return false;
        };
        let Some(&(_, live_pos, live_session)) = self.attempts.get(active) else {
            return false;
        };
        if writer_execution_id.is_some()
            && (session_cut.is_none()
                || writer_pos <= source_pos
                || bound.session_id == source.session_id
                || self.latest.get(target.as_str()) != Some(&writer.as_str()))
        {
            return false;
        }
        // Only a later dispatch in the writer's uninterrupted session counts.
        source.node == *target
            && bound.node == *target
            && !bound.session_id.trim().is_empty()
            && session == live_session
            && writer_pos < live_pos
            && self
                .starts
                .get(id.as_str())
                .zip(self.starts.get(writer.as_str()))
                .is_some_and(|(source, writer)| source <= writer && *writer < event.sequence)
            && branch
                .position(active)
                .is_some_and(|start| start > event.sequence)
    }
}

impl ExecutionBranch {
    pub(crate) fn facts(self, state: &Snapshot) -> ExecutionHistoryFacts {
        let superseded: HashSet<_> = state
            .superseded_execution_ids
            .iter()
            .map(String::as_str)
            .collect();
        let retired_ids = self
            .order
            .iter()
            .filter(|(id, order)| order.is_none() && !superseded.contains(id.as_str()))
            .map(|(id, _)| id.clone())
            .collect();
        let visible = self.visible_inputs(state, &superseded);
        let mut writers = Writers::new(state, &self, &superseded);
        let mut edit_sequences = Vec::new();
        let mut removed_input_sequences = Vec::new();
        let mut prefixes = Vec::new();
        for event in &state.events {
            let seq = event.sequence;
            let active = match &event.kind {
                EventKind::Started { execution, .. } if !self.prefixes.is_empty() => {
                    writers.latest.insert(&execution.node, &execution.id);
                    writers.starts.insert(&execution.id, seq);
                    continue;
                }
                EventKind::ConversationEdited {
                    from_execution_id: id,
                    ..
                } => {
                    if let Some(p) = self.prefixes.get(id).filter(|p| p.edit_sequence == seq) {
                        let end_offset = p.extent.limit().unwrap_or_default();
                        prefixes.push(ExecutionWindow {
                            execution_id: id.clone(),
                            edit_sequence: seq,
                            end_offset,
                            editable: end_offset > 0 && writers.editable(state, &self, event),
                        });
                    }
                    let active = visible.contains(&seq);
                    if active {
                        edit_sequences.push(seq);
                    }
                    active
                }
                EventKind::NodeMessaged { .. } | EventKind::Invalidated { human: true, .. } => {
                    visible.contains(&seq)
                }
                EventKind::Steered { execution_id, .. }
                | EventKind::MergerContinued { execution_id, .. } => {
                    // A pre-index prefix still needs its bounded original log
                    // to match user rows. Never guess across the first cut.
                    match self.prefixes.get(execution_id) {
                        Some(p)
                            if p.steers.is_none()
                                && matches!(p.extent, LogExtent::Bounded(end) if end > 0) =>
                        {
                            seq < p.before
                        }
                        _ => self.steer_visible(&superseded, &visible, execution_id, seq),
                    }
                }
                _ => continue,
            };
            if !active {
                removed_input_sequences.push(seq);
            }
        }
        ExecutionHistoryFacts {
            retired_ids,
            edit_sequences,
            removed_input_sequences,
            prefixes,
        }
    }
}
