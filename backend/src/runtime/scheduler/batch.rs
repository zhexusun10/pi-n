//! A ranked window belongs to one observation. Restrict it before quoting
//! private work, then admit alternatives only under a limited disk budget.
use super::{prioritize, Config, Decision, DispatchMode, Node, NodeState, Snapshot};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::runtime) enum Path {
    Wait,
    Dag,
    Recorded {
        publishing: bool,
        current_only: bool,
    },
}

pub(in crate::runtime) fn route(
    state: &Snapshot,
    mode: DispatchMode,
    serial: bool,
    result_active: bool,
) -> Path {
    let dag = !serial && state.planner_workspaces();
    let current_only = mode == DispatchMode::CurrentPrivateBatch;
    let publishing = publishing(state);
    if !state.approved
        || result_active
        || state.paused
        || matches!(state.phase.as_str(), "publication_failed" | "completed")
        || (publishing && state.stop_requested)
        || (current_only
            && ((!dag && state.private_batch.is_empty())
                || !state.scheduling_in_progress()
                || state.stop_requested))
    {
        Path::Wait
    } else if dag {
        Path::Dag
    } else {
        Path::Recorded {
            publishing,
            current_only,
        }
    }
}

pub(in crate::runtime) fn publishing(state: &Snapshot) -> bool {
    matches!(state.phase.as_str(), "publishing" | "merging")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::runtime) enum DispatchTarget {
    Serial,
    SharedSource,
    Private,
}

/// A historical group has a single binding. A DAG has one binding per
/// candidate, including each lower-ranked alternative in the disk quote.
pub(in crate::runtime) enum Placement {
    Recorded(DispatchTarget),
    Dag(BTreeSet<String>),
}

impl Placement {
    pub fn target(&self, node: &str) -> DispatchTarget {
        match self {
            Self::Recorded(target) => *target,
            Self::Dag(ids) if ids.contains(node) => DispatchTarget::Private,
            Self::Dag(_) => DispatchTarget::SharedSource,
        }
    }

    pub fn legacy_private(&self) -> bool {
        matches!(self, Self::Recorded(DispatchTarget::Private))
    }
}

pub(super) enum Input<'a> {
    Parent(&'a str),
    FeedbackSender(&'a str),
}

/// Publication demand, shared backfill eligibility and the admission
/// recheck must agree about every input, including non-edge feedback.
pub(super) fn pending_inputs<'a>(
    state: &'a Snapshot,
    parents: &'a [String],
    node: &str,
) -> impl Iterator<Item = (Input<'a>, &'a String)> {
    let deps = parents.iter().filter_map(|parent| {
        state.nodes[parent]
            .head
            .as_ref()
            .map(|head| (Input::Parent(parent), head))
    });
    let feedback = state.nodes[node]
        .feedback_inputs
        .iter()
        .map(|(id, head)| (Input::FeedbackSender(id), head));
    deps.chain(feedback)
        .filter(|(_, head)| state.needs_writeback(head))
}

pub(in crate::runtime) fn admission_heads(
    state: &Snapshot,
    parents: &[String],
    node: &str,
    target: DispatchTarget,
) -> Result<Vec<String>, String> {
    if parents.iter().any(|id| state.nodes[id].head.is_none()) {
        return Err("Ready node has no completed parent head".into());
    }
    if target == DispatchTarget::Serial {
        return Ok(parents
            .iter()
            .filter_map(|id| state.nodes[id].head.clone())
            .collect());
    }
    let mut heads = Vec::new();
    for (source, head) in pending_inputs(state, parents, node) {
        if target == DispatchTarget::SharedSource && state.planner_workspaces() {
            return Err(
                "Cannot start a shared consumer before its private inputs are published".into(),
            );
        }
        if matches!(source, Input::Parent(_)) || !heads.contains(head) {
            heads.push(head.clone());
        }
    }
    Ok(heads)
}

pub(in crate::runtime) struct Window {
    pub ready: Vec<Node>,
    pub alternatives: Vec<Node>,
    pub slots: usize,
    pub parents: BTreeMap<String, Vec<String>>,
}

impl Window {
    pub fn ranked(mut decision: Decision) -> Self {
        let alternatives = decision
            .ready
            .split_off(decision.slots.min(decision.ready.len()));
        Self {
            ready: decision.ready,
            alternatives,
            slots: decision.slots,
            parents: decision.parents,
        }
    }

    /// Apply disk backfill after choosing isolation. A short disk quote
    /// cannot retroactively turn a private cohort into shared work.
    pub fn apply_budget(&mut self, state: &Snapshot, limited: bool) {
        if !limited {
            return;
        }
        if self.alternatives.is_empty() {
            prioritize(state, &mut self.ready, 1);
        } else {
            self.ready.append(&mut self.alternatives);
        }
    }
}

pub(in crate::runtime) fn ordinary(node: &NodeState) -> bool {
    node.status == "waiting"
        && !node.continuation
        && !node.human_instruction
        && node.feedback_continuation.is_none()
        && node.edit_execution_id.is_none()
}

/// Placement and ownership facts are collected outside this module. In
/// particular, recognizing a retained retry can require resolving a directory.
#[derive(Default)]
pub(in crate::runtime) struct Recorded {
    pub retained: BTreeSet<String>,
    pub source_recovery: BTreeSet<String>,
    pub during_publication: BTreeSet<String>,
    pub pipeline: BTreeMap<String, bool>,
    pub pipeline_enabled: bool,
    pub first_layer: Option<Vec<String>>,
}

impl Recorded {
    pub fn select(
        self,
        state: &Snapshot,
        mut decision: Decision,
        serial: bool,
        current_only: bool,
    ) -> Window {
        let slots = decision.slots;
        let ready = &mut decision.ready;
        let publishing = publishing(state);
        if publishing {
            ready.retain(|node| self.during_publication.contains(&node.id));
        } else if current_only {
            ready.retain(|node| state.private_batch.contains(&node.id));
        }
        // A retained retry owns its original files before any new batch.
        let retained = ready.iter().any(|node| self.retained.contains(&node.id));
        if retained {
            ready.retain(|node| self.retained.contains(&node.id));
        }
        let held = !state.private_batch.is_empty();
        if !serial && !publishing && held {
            // Unfinished cohorts can admit independent descendants. A
            // completed one can postpone delivery only for a linear chain.
            let forks = state
                .config
                .as_ref()
                .is_some_and(Config::strict_isolation_enabled)
                || state
                    .private_batch
                    .iter()
                    .any(|id| state.nodes[id].status != "completed");
            ready.retain(|node| {
                state.private_batch.contains(&node.id)
                    || retained
                    || (self.pipeline_enabled
                        && self
                            .pipeline
                            .get(&node.id)
                            .is_some_and(|linear| forks || *linear))
            });
            if ready
                .iter()
                .any(|node| self.source_recovery.contains(&node.id))
            {
                ready.retain(|node| self.source_recovery.contains(&node.id));
            }
        } else if !serial && !publishing && !retained {
            // Restrict to a single topology layer only if the layer itself
            // still qualifies for isolation under the same worker cap.
            if let Some(layer) = &self.first_layer {
                let count = ready
                    .iter()
                    .filter(|node| layer.contains(&node.id))
                    .take(slots)
                    .count();
                if state
                    .config
                    .as_ref()
                    .is_some_and(|config| config.isolates_batch(count))
                {
                    ready.retain(|node| layer.contains(&node.id));
                }
            }
        }
        prioritize(state, ready, slots);
        if !held || !self.pipeline_enabled || retained || slots == 0 {
            decision.ready.truncate(slots);
        }
        let mut window = Window::ranked(decision);
        window.alternatives.retain(|node| {
            let candidate = &state.nodes[&node.id];
            ordinary(candidate) && candidate.feedback_workspace.is_none()
        });
        window
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(in crate::runtime) enum Completion {
    Wait,
    CheckDelivery,
    Settle,
}

pub(in crate::runtime) fn recorded_completion(
    state: &Snapshot,
    mode: DispatchMode,
    active: bool,
    pending: bool,
    dispatched: bool,
) -> Completion {
    if state.paused
        || mode != DispatchMode::Normal
        || publishing(state)
        || pending
        || !state.pending_feedback.is_empty()
        || dispatched
        || active
        || matches!(state.phase.as_str(), "completed" | "needs_attention")
    {
        Completion::Wait
    } else if state.private_batch.is_empty() {
        Completion::Settle
    } else {
        Completion::CheckDelivery
    }
}
