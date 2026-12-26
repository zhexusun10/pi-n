//! Indexed recovery eligibility shared by controls and browser projections.
//! Dispatch rechecks physical ownership when claiming the slot.
use super::*;

/// Recovery belongs to the latest attempt, not to the text projected on a
/// card. Index once for a whole graph, including after checkpoint replay.
struct RecoveryIndex<'a> {
    latest: BTreeMap<&'a str, &'a Execution>,
    active: BTreeMap<&'a str, &'a Execution>,
    running: BTreeSet<&'a str>,
    own_blocks: BTreeSet<&'a str>,
    managed_preparation: BTreeSet<&'a str>,
}

enum BlockOrigin<'a> {
    Attempt { id: &'a str, conflict: bool },
    Merger,
}

/// Event evidence is rebuilt from the ordered log. Do not infer the current
/// owner from a checkpoint's displayed error or the last failed row alone.
struct FailureHistory<'a> {
    prepared: BTreeSet<&'a str>,
    failures: BTreeMap<&'a str, FailureKind>,
    blocks: BTreeMap<&'a str, BlockOrigin<'a>>,
}

impl<'a> FailureHistory<'a> {
    fn new(state: &'a Snapshot) -> Self {
        // A Merger may block its node after a restart, without an adjacent
        // Failed/Blocked pair. Only its latest, matching revision can own it.
        let mut seen = BTreeSet::new();
        let mut mergers = BTreeMap::new();
        for merger in state.mergers.iter().rev() {
            let Some(name) = merger.node.strip_prefix("merge:") else {
                continue;
            };
            if seen.insert(name)
                && merger.status == "failed"
                && state
                    .nodes
                    .get(name)
                    .is_some_and(|node| merger.revision == 0 || merger.revision == node.revision)
            {
                mergers.insert(merger.id.as_str(), name);
            }
        }
        let mut prepared = BTreeSet::new();
        let mut failures = BTreeMap::new();
        let mut blocks = BTreeMap::new();
        let mut previous: Option<&EventKind> = None;
        for event in &state.events {
            match &event.kind {
                EventKind::Started { execution, .. } => {
                    blocks.remove(execution.node.as_str());
                }
                EventKind::Prepared { execution_id, .. } => {
                    prepared.insert(execution_id.as_str());
                }
                EventKind::Failed {
                    execution_id: Some(id),
                    error,
                    ..
                } => {
                    failures.insert(id.as_str(), error.kind());
                }
                EventKind::Blocked { node, error } => {
                    // An admission or upstream block supersedes older evidence,
                    // even when its diagnostic happens to be byte-identical.
                    blocks.remove(node.as_str());
                    if let Some(EventKind::Failed {
                        node: owner,
                        execution_id: Some(id),
                        error: failure,
                        ..
                    }) = previous
                    {
                        if owner == node && error.kind() != FailureKind::UpstreamBlocked {
                            blocks.insert(
                                node.as_str(),
                                BlockOrigin::Attempt {
                                    id,
                                    conflict: failure.kind() == FailureKind::WorkspaceConflict
                                        && error.kind() == FailureKind::WorkspaceConflict,
                                },
                            );
                        }
                    }
                }
                EventKind::MergerFailed { execution_id, .. } => {
                    if let Some(name) = mergers.remove(execution_id.as_str()) {
                        blocks.insert(name, BlockOrigin::Merger);
                    }
                }
                _ => {}
            }
            previous = Some(&event.kind);
        }
        Self {
            prepared,
            failures,
            blocks,
        }
    }

    fn preparation_only(&self, execution: &Execution) -> bool {
        execution.output_bytes == 0
            && (self.failures.get(execution.id.as_str()) == Some(&FailureKind::SessionStart)
                || !self.prepared.contains(execution.id.as_str()))
    }
}

impl<'a> RecoveryIndex<'a> {
    fn new(state: &'a Snapshot) -> Self {
        let superseded: BTreeSet<_> = state
            .superseded_execution_ids
            .iter()
            .map(String::as_str)
            .collect();
        let mut latest = BTreeMap::new();
        let mut active = BTreeMap::new();
        let mut running = BTreeSet::new();
        for execution in &state.executions {
            latest.insert(execution.node.as_str(), execution);
            if !superseded.contains(execution.id.as_str()) {
                active.insert(execution.node.as_str(), execution);
            }
            if execution.status == "running" {
                running.insert(execution.node.as_str());
            }
        }
        let mut failed_dependencies = BTreeSet::new();
        for edge in state.graph.edges.iter().filter(|edge| !edge.feedback) {
            let parent = state.nodes.get(&edge.from).map(|node| node.status.as_str());
            if matches!(parent, Some("failed" | "blocked")) {
                failed_dependencies.insert(edge.to.as_str());
            }
        }
        let history = FailureHistory::new(state);
        let managed = state
            .config
            .as_ref()
            .is_some_and(|config| config.environment.is_some());
        let mut own_blocks = BTreeSet::new();
        // Admission failures have no Started/Failed pair. Do not attribute
        // them to an older attempt (which might even have completed).
        let mut managed_preparation: BTreeSet<_> = state
            .nodes
            .iter()
            .filter(|(_, node)| node.admission_blocked())
            .map(|(name, _)| name.as_str())
            .collect();
        for (&name, execution) in &active {
            let Some(node) = state.nodes.get(name) else {
                continue;
            };
            if execution.status != "failed"
                || !matches!(node.status.as_str(), "failed" | "blocked")
                || node.dependency_blocked()
                || node.admission_blocked()
            {
                continue;
            }
            let preparation = history.preparation_only(execution);
            if managed && preparation && node.status == "failed" {
                managed_preparation.insert(name);
            }
            if node.status != "blocked" {
                continue;
            }
            let own = match history.blocks.get(name) {
                Some(BlockOrigin::Attempt { id, conflict }) => {
                    *id == execution.id && (*conflict || (managed && preparation))
                }
                Some(BlockOrigin::Merger) => {
                    preparation
                        && (state.is_standalone(execution) || !failed_dependencies.contains(name))
                }
                None => false,
            };
            if own {
                own_blocks.insert(name);
            }
        }
        Self {
            latest,
            active,
            running,
            own_blocks,
            managed_preparation,
        }
    }
}

impl Snapshot {
    pub fn node_has_own_blocked_failure(&self, name: &str) -> bool {
        self.nodes
            .get(name)
            .is_some_and(|node| node.status == "blocked" && !node.dependency_blocked())
            && RecoveryIndex::new(self).own_blocks.contains(name)
    }

    pub(crate) fn own_blocked_failures(&self) -> BTreeSet<&str> {
        if self
            .nodes
            .values()
            .any(|node| node.status == "blocked" && !node.dependency_blocked())
        {
            RecoveryIndex::new(self).own_blocks
        } else {
            BTreeSet::new()
        }
    }

    pub fn preparation_failed_nodes(&self) -> Vec<String> {
        let index = RecoveryIndex::new(self);
        index
            .own_blocks
            .union(&index.managed_preparation)
            .map(|name| (*name).to_owned())
            .collect()
    }
}

pub(super) fn project(state: &Snapshot, planner: &super::PlannerProjection<'_>) -> (bool, BTreeSet<String>) {
    if state.phase == RunPhase::Completed {
        return (planner.can_resume_review(), BTreeSet::new());
    }
    if state.paused_direct_task() {
        return (true, BTreeSet::from(["task".into()]));
    }
    let publishing = state.phase.publishing();
    let dag = state.planner_workspaces();
    if !state.approved
        || state.phase == RunPhase::PublicationFailed
        || (publishing && (!dag || state.stop_requested || state.paused))
        // Healthy work has no retry roots. In particular, never scan the
        // failure history on every progress tick of an ordinary execution.
        || !state.nodes.values().any(|node| matches!(node.status.as_str(), "failed" | "blocked"))
    {
        return (false, BTreeSet::new());
    }
    let index = RecoveryIndex::new(state);
    let candidates: BTreeSet<_> = state
        .nodes
        .iter()
        .filter_map(|(name, node)| {
            (node.admission_blocked()
                || (node.status == "failed"
                    && index
                        .active
                        .get(name.as_str())
                        .is_some_and(|e| e.status == "failed"))
                || index.own_blocks.contains(name.as_str()))
            .then(|| name.clone())
        })
        .collect();
    let can_resume = state.recovery_is_idle() && !candidates.is_empty();
    if candidates.is_empty() || (state.paused && state.graph.nodes.len() != 1) {
        return (can_resume, BTreeSet::new());
    }
    let children = crate::compiler::DependencyIndex::children(&state.graph);
    let unready = state.unready_graph_inputs(&children);
    let mergers: Vec<_> = state
        .mergers
        .iter()
        .filter(|merger| merger.status == "running")
        .collect();
    let nodes = candidates
        .into_iter()
        .filter(|name| {
            let node = &state.nodes[name];
            let previous = index
                .active
                .get(name.as_str())
                .filter(|_| !node.admission_blocked());
            !index.running.contains(name.as_str())
                && (!unready.contains(name.as_str())
                    || previous.map_or_else(
                        || node.pending_intent() == TurnIntent::Standalone,
                        |e| state.is_standalone(e),
                    ))
                && (!publishing || previous.is_some_and(|e| state.retry_during_publication(e)))
                && !mergers.iter().any(|merger| {
                    (!dag && state.isolated_workspaces != Some(true))
                        || merger.node == format!("merge:{name}")
                        || index.latest.get(name.as_str()).is_some_and(|execution| {
                            crate::path_identity::same_path(
                                std::path::Path::new(&execution.worktree),
                                std::path::Path::new(&merger.worktree),
                            )
                        })
                })
        })
        .collect();
    (can_resume, nodes)
}
