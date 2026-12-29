//! Pending feedback is part of eligibility, even before it has a durable
//! verdict. The same per-edge budget governs scheduling and applying a review.
use crate::model::{Edge, Snapshot, MAX_FEEDBACK};
use std::collections::BTreeSet;

pub(crate) fn budget_available(state: &Snapshot, edge: &Edge) -> bool {
    let limit = state
        .mode.compile_view().config
        .as_ref()
        .map(|config| config.max_feedback.min(MAX_FEEDBACK))
        .unwrap_or(0);
    state
        .mode.compile_view().feedback.counts
        .get(&crate::model::feedback_key(&edge.from, &edge.to))
        .copied()
        .unwrap_or(0)
        < limit
}

/// A feedback verdict can only invalidate the target and its dependency
/// descendants while budget remains. A shared ancestor's other branches
/// are safe to schedule, and an exhausted edge cannot invalidate anything.
pub(crate) fn scope(state: &Snapshot, source: &str) -> BTreeSet<String> {
    let graph = state.compiled_graph();
    graph.feedback_edge(source)
        .filter(|edge| budget_available(state, edge))
        .map(|edge| graph.downstream(&edge.to))
        .unwrap_or_default()
}

pub(crate) fn scope_has_running(state: &Snapshot, scope: &BTreeSet<String>) -> bool {
    // A failed inline Merger can mark a node blocked before the enclosing
    // execution returns. Its physical writer still owns the slot.
    state.live_graph_writers().any(|(node, _)| node.is_some_and(|id| scope.contains(id)))
        || scope.iter().any(|id| state.nodes.get(id).is_some_and(|n| n.status == crate::model::NodePhase::Running))
}

pub(super) fn held_nodes(
    state: &Snapshot,
    pending_sources: &[&str],
) -> BTreeSet<String> {
    let queued = state.mode.compile_view().feedback.pending.iter().map(|item| item.from.as_str());
    let pending: BTreeSet<_> = pending_sources.iter().copied().chain(queued).collect();
    // Consumers of a pending review must not start on a stale verdict,
    // even if the target has no remaining feedback budget.
    if pending.is_empty() {
        return BTreeSet::new();
    }
    // A possible future rejection is not a dependency. Only hold the
    // affected subgraph once a verdict can actually invalidate it.
    let rejected = state
        .mode.compile_view().feedback.pending
        .iter()
        .filter(|item| !item.accepted)
        .map(|item| item.from.as_str())
        .chain(pending_sources.iter().copied())
        .collect::<BTreeSet<_>>();
    let graph = state.compiled_graph();
    let targets = rejected.into_iter()
        .filter_map(|source| graph.feedback_edge(source))
        .filter(|edge| budget_available(state, edge));
    graph.child_index().reachable(
        pending
            .into_iter()
            .chain(targets.map(|edge| edge.to.as_str())),
    )
}
