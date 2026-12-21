//! Edits change the active branch without rewriting historical events or
//! Pi logs. Store the delta once, when the selected leaf is known.
use super::{Event, EventKind, Snapshot};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PlannerPrefix {
    pub planning_id: String,
    /// Extension-generated inline users need not have a queue receipt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// Exclusive byte cursor in this attempt's original planner.jsonl.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_offset: Option<u64>,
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

#[derive(Default)]
pub(crate) struct PlannerBranch {
    pub removed_planning_ids: BTreeSet<String>,
    pub removed_input_sequences: BTreeSet<i64>,
    pub prefixes: BTreeMap<String, PlannerPrefix>,
}

impl PlannerBranch {
    pub(crate) fn planning_active(&self, planning_id: &str) -> bool {
        !self.removed_planning_ids.contains(planning_id)
    }

    pub(crate) fn input_active(&self, sequence: i64) -> bool {
        !self.removed_input_sequences.contains(&sequence)
    }

    /// None means the complete log. Pre-cursor edits sometimes recorded a
    /// prefix without a boundary: none of those bytes are safe to replay.
    pub(crate) fn end_offset(&self, planning_id: &str) -> Option<u64> {
        if !self.planning_active(planning_id) {
            return Some(0);
        }
        self.prefixes.get(planning_id).map(|p| p.end_offset.unwrap_or(0))
    }

    pub(crate) fn apply(&mut self, cut: &PlannerCut) {
        self.removed_planning_ids.extend(cut.removed_planning_ids.iter().cloned());
        self.removed_input_sequences.extend(&cut.removed_input_sequences);
        if let Some(prefix) = &cut.prefix {
            // Replay can only shorten a prefix, never resurrect a suffix.
            if self.end_offset(&prefix.planning_id).is_none_or(|end| prefix.end_offset.unwrap_or(0) < end) {
                self.prefixes.insert(prefix.planning_id.clone(), prefix.clone());
            }
        }
    }
}

impl Snapshot {
    pub(crate) fn planner_branch(&self) -> PlannerBranch {
        let mut branch = PlannerBranch::default();
        for (index, event) in self.events.iter().enumerate() {
            if let EventKind::PlannerConversationEdited {
                planner_cut,
                first_turn,
                ..
            } = &event.kind
            {
                if let Some(cut) = planner_cut {
                    branch.apply(cut);
                } else if *first_turn {
                    // An old opening edit has an unambiguous boundary even
                    // before Planner cuts existed. No text matching is needed.
                    if let Some(cut) = branch.cut(&self.events[..index], PlannerEditTarget::Opening)
                    {
                        branch.apply(&cut);
                    }
                }
            }
        }
        branch
    }
}

/// An execution can be superseded as runnable work and still own part of
/// the conversation. Keep the cursor and its receipt set indivisible.
struct ExecutionPrefix {
    node: String,
    index: usize,
    end: usize,
    steers: Option<HashSet<i64>>,
}

#[derive(Default)]
pub(crate) struct ExecutionBranch {
    prefixes: HashMap<String, ExecutionPrefix>,
}

impl Snapshot {
    pub(crate) fn execution_branch(&self) -> ExecutionBranch {
        let mut branch = ExecutionBranch::default();
        for event in &self.events {
            branch.observe(self, event.sequence, &event.kind);
        }
        branch
    }
}

impl ExecutionBranch {
    /// Also used by streaming search, which discards each event after
    /// projection. Execution order, not a wall clock or Pi session ID,
    /// orders the ancestors: a workspace fork can continue in a new file.
    pub(crate) fn observe(&mut self, state: &Snapshot, sequence: i64, kind: &EventKind) {
        match kind {
            EventKind::ConversationEdited {
                nodes, target, from_execution_id, from_output_offset, first_turn,
                retained_steer_sequences, ..
            } => {
                let Some(index) = state.executions.iter()
                    .position(|e| e.id == *from_execution_id && e.node == *target)
                else { return };
                self.prefixes.retain(|_, p| p.index <= index || !nodes.contains(&p.node));
                let end = if *first_turn { 0 } else { from_output_offset.unwrap_or(0) };
                let previous = self.prefixes.get(from_execution_id);
                if previous.is_some_and(|p| p.end < end) {
                    return;
                }
                // A shorter cut cannot grant a new receipt or refer to a
                // future submission. A legacy cut alone has no receipt index.
                let prior = previous.and_then(|p| p.steers.as_ref());
                let steers = match retained_steer_sequences {
                    Some(ids) => Some(ids.iter().copied().filter(|id| {
                        *id < sequence && prior.is_none_or(|set| set.contains(id))
                    }).collect()),
                    None if prior.is_some() => Some(HashSet::new()),
                    None => None,
                };
                self.prefixes.insert(from_execution_id.clone(), ExecutionPrefix {
                    node: target.clone(), index, end, steers,
                });
            }
            EventKind::Started { execution, fresh_restart: true, .. } => {
                self.prefixes.retain(|_, p| p.node != execution.node);
            }
            EventKind::GraphRevised { graph, invalidated, .. } => {
                self.invalidate(graph.as_ref(), invalidated);
            }
            EventKind::ManualGraphRevised { graph, invalidated, .. }
            | EventKind::DraftEdited { graph, invalidated: Some(invalidated), .. } => {
                self.invalidate(Some(graph), invalidated);
            }
            _ => {}
        }
    }

    fn invalidate(&mut self, graph: Option<&super::Graph>, invalidated: &[String]) {
        self.prefixes.retain(|_, p| !invalidated.contains(&p.node)
            && graph.is_none_or(|graph| graph.nodes.iter().any(|n| n.id == p.node)));
    }

    pub(crate) fn retained_end(&self, id: &str) -> Option<usize> {
        self.prefixes.get(id).map(|p| p.end).filter(|&end| end > 0)
    }

    pub(crate) fn steer_active(&self, superseded: &HashSet<&str>, id: &str, sequence: i64) -> bool {
        !superseded.contains(id) || self.prefixes.get(id).is_some_and(|p| p.end > 0
            && p.steers.as_ref().is_some_and(|ids| ids.contains(&sequence)))
    }

    /// Only a reader with the original log can reconstruct a pre-index cut.
    /// Never fall back from an explicit empty set to text or submission order.
    pub(crate) fn resolve_legacy(&mut self, mut read: impl FnMut(&str, usize) -> HashSet<i64>) {
        for (id, prefix) in &mut self.prefixes {
            if prefix.end > 0 && prefix.steers.is_none() {
                prefix.steers = Some(read(id, prefix.end));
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

impl PlannerBranch {
    pub(crate) fn cut(
        &self,
        events: &[Event],
        target: PlannerEditTarget<'_>,
    ) -> Option<PlannerCut> {
        let mut starts = HashMap::new();
        let mut inputs = HashMap::new();
        let mut edits = Vec::new();
        let mut pending_edit = None;
        for event in events {
            if let Some(plan) = event.planner_id() {
                if self.planning_active(plan) {
                    starts
                        .entry(plan)
                        .or_insert_with(|| (event.sequence, pending_edit.take()));
                }
            }
            if !self.input_active(event.sequence) {
                continue;
            }
            match &event.kind {
                EventKind::PlannerSteerSubmitted {
                    planning_id,
                    request_id,
                    ..
                } => {
                    inputs.insert((planning_id.as_str(), request_id.as_str()), event.sequence);
                }
                EventKind::PlannerConversationEdited { .. } => {
                    pending_edit = Some(event.sequence);
                    edits.push(event.sequence);
                }
                _ => {}
            }
        }
        let mut cut = PlannerCut::default();
        let start = match target {
            PlannerEditTarget::Opening => i64::MIN,
            PlannerEditTarget::Replacement(sequence) => sequence,
            PlannerEditTarget::Attempt(plan) => {
                let &(first, replacement) = starts.get(plan)?;
                replacement.unwrap_or(first)
            }
            PlannerEditTarget::Inline { planning_id: plan, request_id, end_offset, retained } => {
                if self.end_offset(plan).is_some_and(|end| end_offset >= end)
                    || request_id.is_some_and(|id| !inputs.contains_key(&(plan, id)) || retained.contains(id))
                {
                    return None;
                }
                cut.prefix = Some(PlannerPrefix {
                    planning_id: plan.into(),
                    request_id: request_id.map(str::to_owned),
                    end_offset: Some(end_offset),
                });
                // A later Steer may overtake an earlier Follow-up. The
                // retained parent chain also excludes unconsumed messages.
                for (&(owner, id), &sequence) in &inputs {
                    if owner == plan && !retained.contains(id) {
                        cut.removed_input_sequences.insert(sequence);
                    }
                }
                starts.get(plan)?.0
            }
        };
        for (plan, (sequence, _)) in starts {
            if sequence >= start
                && !cut
                    .prefix
                    .as_ref()
                    .is_some_and(|row| row.planning_id == plan)
            {
                cut.removed_planning_ids.insert(plan.into());
            }
        }
        for ((plan, _), sequence) in inputs {
            if cut.removed_planning_ids.contains(plan) {
                cut.removed_input_sequences.insert(sequence);
            }
        }
        // An edit is durable before the replacement starts. It remains an
        // input even when preflight fails and no attempt follows it.
        cut.removed_input_sequences
            .extend(edits.into_iter().filter(|&seq| seq >= start));
        Some(cut)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert_eq!(branch.end_offset("plan"), None);
        for (cursor, expected) in [(Some(20), 20), (Some(9), 9), (Some(10), 9), (None, 0), (Some(4), 0)] {
            branch.apply(&cut(cursor));
            assert_eq!(branch.end_offset("plan"), Some(expected));
        }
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
