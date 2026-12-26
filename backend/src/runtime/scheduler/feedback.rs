//! Pending feedback is part of eligibility, even before it has a durable
//! verdict. The same per-edge budget governs scheduling and applying a review.
use crate::compiler::downstream;
use crate::model::{Edge, Snapshot, MAX_FEEDBACK};
use std::collections::BTreeSet;

pub(in crate::runtime) fn budget_available(state: &Snapshot, edge: &Edge) -> bool {
    let limit = state
        .config
        .as_ref()
        .map(|config| config.max_feedback.min(MAX_FEEDBACK))
        .unwrap_or(0);
    state
        .feedback_counts
        .get(&crate::model::feedback_key(&edge.from, &edge.to))
        .copied()
        .unwrap_or(0)
        < limit
}

/// A feedback verdict can only invalidate the target and its dependency
/// descendants while budget remains. A shared ancestor's other branches
/// are safe to schedule, and an exhausted edge cannot invalidate anything.
pub(in crate::runtime) fn scope(state: &Snapshot, source: &str) -> BTreeSet<String> {
    state
        .graph
        .edges
        .iter()
        .filter(|edge| edge.feedback && edge.from == source && budget_available(state, edge))
        .flat_map(|edge| downstream(&state.graph, &edge.to))
        .collect()
}

pub(in crate::runtime) fn scope_has_running(state: &Snapshot, scope: &BTreeSet<String>) -> bool {
    scope.iter().any(|name| {
        state
            .nodes
            .get(name)
            .is_some_and(|state| state.status == "running")
    }) || state.mergers.iter().any(|merger| {
        merger.status == "running"
            && merger
                .node
                .strip_prefix("merge:")
                .is_some_and(|target| scope.contains(target))
    })
}

pub(super) fn held_nodes(
    state: &Snapshot,
    children: &crate::compiler::DependencyIndex<'_>,
    pending_sources: &[&str],
) -> BTreeSet<String> {
    let queued = state.pending_feedback.iter().map(|item| item.from.as_str());
    let pending: BTreeSet<_> = pending_sources.iter().copied().chain(queued).collect();
    // Consumers of a pending review must not start on a stale verdict,
    // even if the target has no remaining feedback budget.
    if state.planner_workspaces() {
        if pending.is_empty() {
            return BTreeSet::new();
        }
        // A possible future rejection is not a dependency. Only hold the
        // affected subgraph once a verdict can actually invalidate it.
        let rejected = state
            .pending_feedback
            .iter()
            .filter(|item| !item.accepted)
            .map(|item| item.from.as_str())
            .chain(pending_sources.iter().copied())
            .collect::<BTreeSet<_>>();
        let targets = state.graph.edges.iter().filter(|edge| {
            edge.feedback && rejected.contains(edge.from.as_str()) && budget_available(state, edge)
        });
        return children.reachable(
            pending
                .into_iter()
                .chain(targets.map(|edge| edge.to.as_str())),
        );
    }
    let mut busy = children.reachable(pending.iter().copied());
    // A private verdict can outlive its last running writer while an
    // unrelated peer retries. Never refill its invalidated branch.
    let held_targets: BTreeSet<_> = state
        .pending_feedback
        .iter()
        .filter(|item| !item.accepted)
        .map(|item| item.to.as_str())
        .collect();
    let mut checked = BTreeSet::new();
    for edge in state.graph.edges.iter().filter(|edge| edge.feedback) {
        let unresolved = pending.contains(edge.from.as_str())
            || state.nodes.get(&edge.from).is_some_and(|node| {
                matches!(node.status.as_str(), "waiting" | "dirty" | "running")
            });
        // Check budgets per sender, but walk a shared target only once.
        if unresolved && budget_available(state, edge) && checked.insert(&edge.to) {
            let scope = children.reachable([edge.to.as_str()]);
            if held_targets.contains(edge.to.as_str()) || scope_has_running(state, &scope) {
                busy.extend(scope);
            }
        }
    }
    busy
}
