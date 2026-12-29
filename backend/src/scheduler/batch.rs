//! A ranked window belongs to one observation. Restrict it before quoting
//! private work, then admit alternatives only under a limited disk budget.
use crate::model::{Node, NodeState, Snapshot};
use super::dag::{prioritize, Decision};
use std::collections::{BTreeMap, BTreeSet};

pub(crate) fn publishing(state: &Snapshot) -> bool {
    state.phase.publishing()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DispatchTarget {
    Direct,
    SharedSource,
    Private,
}

/// Direct always uses source. Compile binds each candidate independently.
pub(crate) enum Placement {
    Direct,
    Dag { private: BTreeSet<String>, isolated_workspaces_enabled: bool },
}

impl Placement {
    pub fn isolated_workspaces_enabled(&self) -> Option<bool> {
        match self {
            Self::Direct => None,
            Self::Dag { isolated_workspaces_enabled, .. } => Some(*isolated_workspaces_enabled),
        }
    }

    pub fn target(&self, node: &str) -> DispatchTarget {
        match self {
            Self::Direct => DispatchTarget::Direct,
            Self::Dag { private, .. } if private.contains(node) => DispatchTarget::Private,
            Self::Dag { .. } => DispatchTarget::SharedSource,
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
        .filter(|(_, head)| state.published.needs_writeback(head))
}

pub(crate) fn admission_heads(
    state: &Snapshot,
    parents: &[String],
    node: &str,
    target: DispatchTarget,
) -> Result<Vec<String>, String> {
    if target == DispatchTarget::Direct {
        return if parents.is_empty() {
            Ok(Vec::new())
        } else {
            Err("A Direct slot cannot bind dependency inputs".into())
        };
    }
    if parents.iter().any(|id| state.nodes[id].head.is_none()) {
        return Err("Ready node has no completed parent head".into());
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
