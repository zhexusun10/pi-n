//! A ranked window belongs to one observation. Restrict it before quoting
//! private work, then admit alternatives only under a limited disk budget.
use crate::model::RunPhase;
use super::{prioritize, Decision, DispatchMode, Node, NodeState, Snapshot};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Path {
    Wait,
    Dag,
    Serial,
}

pub(crate) fn route(
    state: &Snapshot,
    mode: DispatchMode,
    result_active: bool,
) -> Path {
    let serial = !state.planner_workspaces();
    let publication_only = mode == DispatchMode::PublicationOnly;
    let publishing = publishing(state);
    if !state.approved
        || result_active
        || state.paused
        || matches!(state.phase, RunPhase::PublicationFailed | RunPhase::Completed)
        || (publishing && (serial || state.stop_requested))
        || (publication_only
            && (serial
                || !state.scheduling_in_progress()
                || state.stop_requested))
    {
        Path::Wait
    } else if serial {
        Path::Serial
    } else {
        Path::Dag
    }
}

pub(crate) fn publishing(state: &Snapshot) -> bool {
    state.phase.publishing()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DispatchTarget {
    Serial,
    SharedSource,
    Private,
}

/// Direct always uses source. Compile binds each candidate independently.
pub(crate) enum Placement {
    Serial,
    Dag(BTreeSet<String>),
}

impl Placement {
    pub fn target(&self, node: &str) -> DispatchTarget {
        match self {
            Self::Serial => DispatchTarget::Serial,
            Self::Dag(ids) if ids.contains(node) => DispatchTarget::Private,
            Self::Dag(_) => DispatchTarget::SharedSource,
        }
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

pub(crate) fn admission_heads(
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
        if target == DispatchTarget::SharedSource {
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

pub(crate) struct Window {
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

pub(crate) fn ordinary(node: &NodeState) -> bool {
    node.status == "waiting"
        && !node.continuation
        && !node.human_instruction
        && node.feedback_continuation.is_none()
        && node.edit_execution_id.is_none()
}

pub(crate) fn serial_settled(
    state: &Snapshot,
    mode: DispatchMode,
    active: bool,
    pending: bool,
    dispatched: bool,
) -> bool {
    !state.paused && mode == DispatchMode::Normal && !publishing(state)
        && !pending && state.pending_feedback.is_empty() && !dispatched && !active
        && !matches!(state.phase, RunPhase::Completed | RunPhase::NeedsAttention)
}
