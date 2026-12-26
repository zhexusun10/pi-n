//! Indexed recovery eligibility shared by controls and browser projections.
//! Dispatch rechecks physical ownership when claiming the slot.
use super::*;

/// A recovery command addresses a particular pause or failure, not the
/// latest one that happens to exist by the time the command acquires the lock.
#[derive(Clone, Copy)]
pub(crate) enum RecoveryTarget<'a> {
    Run,
    AfterIntervention,
    Node(&'a str),
    Publication,
}

impl RecoveryTarget<'_> {
    fn includes(self, name: &str) -> bool {
        match self {
            Self::Run => true,
            Self::Node(node) => node == name,
            Self::AfterIntervention | Self::Publication => false,
        }
    }

    pub(crate) fn unchanged_since(self, state: &Snapshot, seen: i64) -> bool {
        state.unchanged_since(seen, |event| match &event.kind {
            EventKind::StopRequested | EventKind::PublicationFailed { .. } => true,
            // A write-back retry owns only its failed receipt. Independent
            // private workers can make progress without replacing it.
            _ if matches!(self, Self::Publication) => false,
            EventKind::Paused { .. }
            | EventKind::DispatchPaused { .. }
            | EventKind::WorkspaceDiskPaused { .. } => true,
            EventKind::ExecutionStopRequested { .. } => {
                matches!(self, Self::Run | Self::AfterIntervention)
            }
            // An accepted edit or message *is* a replacement turn. Its implicit
            // resume only releases the pause and recovers interrupted work;
            // it never retries ordinary failures or needs the old turn intact.
            EventKind::Failed { error, .. } if matches!(self, Self::AfterIntervention) => {
                error.kind().interrupted()
            }
            _ if matches!(self, Self::AfterIntervention) => false,
            // Explicit Continue chooses interrupted work before other failures.
            // Consuming the original interruption can change that choice even
            // without a new failure or a second click on Continue.
            EventKind::RecoveryQueued { nodes, .. }
            | EventKind::Invalidated { nodes, .. }
            | EventKind::ConversationEdited { nodes, .. }
            | EventKind::WorkspaceResolved { nodes, .. }
            | EventKind::PlannerWorkspaceSnapshotted {
                invalidated: nodes,
                detached: false,
                ..
            } => nodes.iter().any(|name| self.includes(name)),
            EventKind::GraphRevised {
                graph: Some(_),
                invalidated,
                ..
            }
            | EventKind::ManualGraphRevised { invalidated, .. } => {
                matches!(self, Self::Run) || invalidated.iter().any(|name| self.includes(name))
            }
            EventKind::NodeTaskUpdated { node, .. }
            | EventKind::Failed { node, .. }
            | EventKind::Blocked { node, .. } => self.includes(node),
            EventKind::MergerFinished { execution_id, .. }
            | EventKind::MergerFailed { execution_id, .. } => state
                .mergers
                .iter()
                .rev()
                .find(|merger| merger.id == *execution_id)
                .and_then(|merger| merger.node.strip_prefix("merge:"))
                .is_some_and(|node| self.includes(node)),
            _ => false,
        })
    }
}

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

pub(super) fn project(state: &Snapshot) -> (bool, BTreeSet<String>) {
    if state.paused_direct_task() {
        return (true, BTreeSet::from(["task".into()]));
    }
    let publishing = matches!(state.phase.as_str(), "publishing" | "merging");
    let dag = state.planner_workspaces();
    if !state.approved
        || matches!(state.phase.as_str(), "completed" | "publication_failed")
        || (publishing && (!dag || state.stop_requested || state.paused))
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
