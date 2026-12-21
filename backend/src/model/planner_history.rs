//! A Planner edit changes the active branch without rewriting historical
//! events or Pi logs. Store the delta once, when the selected leaf is known.
use super::{DeliveryStatus, Event, EventKind, Snapshot};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PlannerPrefix {
    pub planning_id: String,
    pub request_id: String,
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
    pub(crate) fn apply(&mut self, cut: &PlannerCut) {
        self.removed_planning_ids
            .extend(cut.removed_planning_ids.iter().cloned());
        self.removed_input_sequences
            .extend(&cut.removed_input_sequences);
        if let Some(prefix) = &cut.prefix {
            self.prefixes
                .insert(prefix.planning_id.clone(), prefix.clone());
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

/// The session reader establishes the selected user. The Run owns attempts,
/// submissions and their relationship to prior edits.
pub(crate) enum PlannerEditTarget<'a> {
    Opening,
    Attempt(&'a str),
    Steer {
        request_id: &'a str,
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
                if !self.removed_planning_ids.contains(plan) {
                    starts
                        .entry(plan)
                        .or_insert_with(|| (event.sequence, pending_edit.take()));
                }
            }
            if self.removed_input_sequences.contains(&event.sequence) {
                continue;
            }
            match &event.kind {
                EventKind::PlannerSteerSubmitted {
                    planning_id,
                    request_id,
                    ..
                } => {
                    inputs.insert(request_id.as_str(), (planning_id.as_str(), event.sequence));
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
            PlannerEditTarget::Attempt(plan) => {
                let &(first, replacement) = starts.get(plan)?;
                replacement.unwrap_or(first)
            }
            PlannerEditTarget::Steer {
                request_id,
                retained,
            } => {
                let &(plan, _) = inputs.get(request_id)?;
                let end_offset = events.iter().rev().find_map(|event| match &event.kind {
                    EventKind::PlannerSteerStatus {
                        planning_id,
                        request_id: id,
                        status: DeliveryStatus::Consumed,
                        user_turn_offset,
                        ..
                    } if planning_id == plan && id == request_id => *user_turn_offset,
                    _ => None,
                });
                cut.prefix = Some(PlannerPrefix {
                    planning_id: plan.into(),
                    request_id: request_id.into(),
                    end_offset,
                });
                // A later Steer may overtake an earlier Follow-up. The
                // retained parent chain also excludes unconsumed messages.
                for (&id, &(owner, sequence)) in &inputs {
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
        for (plan, sequence) in inputs.into_values() {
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
