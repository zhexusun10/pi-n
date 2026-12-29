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
    failed: BTreeSet<&'a str>,
    interrupted: BTreeSet<&'a str>,
}

#[derive(Clone, Copy)]
enum BlockOrigin<'a> {
    Attempt { id: &'a str, conflict: bool },
    Merger { id: &'a str },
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
                    .is_some_and(|node| merger.revision == node.revision)
            {
                mergers.insert(merger.id.as_str(), name);
            }
        }
        let mut prepared = BTreeSet::new();
        let mut failures = BTreeMap::new();
        let mut blocks = BTreeMap::new();
        let positions = state.indexes.review_history.read(&state.events);
        for &i in &positions.recovery {
            match &state.events[i].kind {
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
                    }) = state.events[..i].last().map(|e| &e.kind)
                    {
                        if owner == node
                            && !matches!(error.kind(), FailureKind::UpstreamBlocked | FailureKind::Admission)
                        {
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
                        blocks.insert(name, BlockOrigin::Merger { id: execution_id });
                    }
                }
                _ => {}
            }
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
        if !state.is_direct() {
            for edge in state.graph.edges.iter().filter(|edge| !edge.feedback) {
                let parent = state.nodes.get(&edge.from).map(|node| node.status.as_str());
                if matches!(parent, Some("failed" | "blocked")) {
                    failed_dependencies.insert(edge.to.as_str());
                }
            }
        }
        let history = FailureHistory::new(state);
        let managed = !state.is_direct()
            && state.config.as_ref().is_some_and(|config| config.environment.is_some());
        let mut own_blocks = BTreeSet::new();
        let mut failed = BTreeSet::new();
        let mut interrupted = BTreeSet::new();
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
            if node.status == "failed" {
                failed.insert(name);
                if node.is_user_paused() {
                    interrupted.insert(name);
                }
                continue;
            }
            let own = match history.blocks.get(name) {
                Some(BlockOrigin::Attempt { id, conflict }) => {
                    *id == execution.id && (*conflict || (managed && preparation))
                }
                Some(BlockOrigin::Merger { .. }) => {
                    preparation
                        && (state.is_standalone(execution) || !failed_dependencies.contains(name))
                }
                None => false,
            };
            if own {
                own_blocks.insert(name);
                if history.failures.get(execution.id.as_str()).is_some_and(|kind| kind.interrupted()) {
                    interrupted.insert(name);
                }
            }
        }
        Self {
            latest,
            active,
            running,
            own_blocks,
            managed_preparation,
            failed,
            interrupted,
        }
    }

    fn roots(&self) -> BTreeSet<String> {
        self.failed.iter().chain(&self.own_blocks).chain(&self.managed_preparation)
            .map(|name| (*name).to_owned()).collect()
    }
}

impl Snapshot {
    /// Workspace eligibility only. This is never evidence of Pi delivery.
    pub fn execution_is_preparation_only(&self, execution: &Execution) -> bool {
        matches!(execution.status.as_str(), "failed" | "resolved")
            && FailureHistory::new(self).preparation_only(execution)
    }

    /// A preparation failure and its Merger can both record the same
    /// conflict. A replacement block can revoke both without another Started.
    /// Manual resolution, edits and Merger continuations use the same owner.
    fn composition_origin(&self, name: &str) -> Option<BlockOrigin<'_>> {
        let node = self.nodes.get(name)?;
        if !matches!(node.status.as_str(), "failed" | "blocked")
            || node.dependency_blocked() || node.admission_blocked()
        {
            return None;
        }
        let history = FailureHistory::new(self);
        let origin = *history.blocks.get(name)?;
        if let BlockOrigin::Attempt { id, .. } = origin {
            let writer = self.latest_attempt(name)?;
            if writer.id != id || self.stale_node_attempt(writer)
                || history.failures.get(id) != Some(&FailureKind::WorkspaceConflict)
            {
                return None;
            }
        }
        Some(origin)
    }

    pub(crate) fn owns_composition_block(&self, writer: &Execution) -> bool {
        matches!(self.composition_origin(&writer.node),
            Some(BlockOrigin::Attempt { id, conflict: true }) if id == writer.id)
    }

    pub(crate) fn owns_merger_conflict(&self, name: &str, merger: &Execution) -> bool {
        match self.composition_origin(name) {
            Some(BlockOrigin::Merger { id }) => id == merger.id,
            // The enclosing worker may have closed after the Merger. Its
            // dispatch and slot must still be checked against the Merger.
            Some(BlockOrigin::Attempt { conflict, .. }) => conflict,
            None => false,
        }
    }

    fn retry_workspace_clear(
        &self, name: &str, previous: Option<&Execution>, latest: Option<&Execution>,
        check: WorkspaceCheck,
    ) -> bool {
        (!self.phase.publishing()
            || previous.is_some_and(|e| self.retry_beside_publication(e, check)))
            && !self.mergers.iter().filter(|m| m.status == "running").any(|merger| {
                merger.node.strip_prefix("merge:") == Some(name)
                    || latest.is_some_and(|execution| check.same(
                        std::path::Path::new(&execution.worktree),
                        std::path::Path::new(&merger.worktree),
                    ))
            })
    }

    pub(crate) fn retry_workspace_available(&self, name: &str) -> bool {
        if self.is_direct() {
            return name == "task" && !self.activity_facts().has_active_executions();
        }
        self.retry_workspace_clear(name, self.latest_attempt(name),
            self.executions.iter().rev().find(|e| e.node == name), WorkspaceCheck::Physical)
    }

    /// Check the recorded owner before reserving any irreversible Git work.
    /// Physical ownership and the sealed base are still checked at use.
    pub(crate) fn resolution_target(&self, name: &str) -> Result<&Execution, &'static str> {
        let activity = self.activity_facts();
        if !self.has_version() || !self.approved() || activity.planner_running
            // A failed publication has no writer. Its pinned heads stay
            // frozen while a different private conflict is resolved.
            || activity.has_active_executions() || activity.publishing
            || self.result_writer_active() || self.pending_planner_edit().is_some()
            || !self.nodes.get(name).is_some_and(|n| {
                n.status == "blocked" && !n.dependency_blocked() && !n.admission_blocked()
            })
        {
            return Err("Pause first and select a blocked node");
        }
        let execution = self.executions.iter().rev().find(|e| e.node == name)
            .filter(|e| e.status == "failed" && !self.stale_node_attempt(e))
            .ok_or("No current failed workspace to resolve")?;
        match self.composition_origin(name) {
            Some(BlockOrigin::Attempt { id, .. }) if id == execution.id => Ok(execution),
            Some(BlockOrigin::Merger { .. }) if self.node_has_own_blocked_failure(name) => Ok(execution),
            _ => Err("No recorded workspace conflict for this attempt"),
        }
    }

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

    pub fn interrupted_nodes(&self) -> Vec<String> {
        RecoveryIndex::new(self).interrupted.into_iter().map(str::to_owned).collect()
    }

    pub fn failed_retry_nodes(&self) -> Vec<String> {
        RecoveryIndex::new(self).failed.into_iter().map(str::to_owned).collect()
    }

    pub(crate) fn recovery_roots(&self) -> Vec<String> {
        RecoveryIndex::new(self).roots().into_iter().collect()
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

pub(super) fn project(
    state: &Snapshot, activity: RunActivityFacts,
) -> (bool, BTreeSet<String>) {
    if !state.has_version() || !state.execution_admitted() || state.phase == RunPhase::Completed {
        return (false, BTreeSet::new());
    }
    if state.is_direct() {
        if activity.has_active_executions() {
            return (false, BTreeSet::new());
        }
        let resumable = state.paused_direct_task()
            || (state.nodes.get("task").is_some_and(|node| matches!(node.status.as_str(), "failed" | "blocked"))
                && RecoveryIndex::new(state).roots().contains("task"));
        return if resumable {
            (true, BTreeSet::from(["task".into()]))
        } else {
            (false, BTreeSet::new())
        };
    }
    if state.result_writer_active() || state.pending_planner_edit().is_some()
        || activity.planner_running || state.phase == RunPhase::Planning
        || state.phase == RunPhase::PublicationFailed
        || (state.phase.publishing() && (state.stop_requested || state.paused))
        // Healthy work has no retry roots. In particular, never scan the
        // failure history on every progress tick of an ordinary execution.
        || !state.nodes.values().any(|node| matches!(node.status.as_str(), "failed" | "blocked"))
    {
        return (false, BTreeSet::new());
    }
    let index = RecoveryIndex::new(state);
    let candidates = index.roots();
    let can_resume = state.recovery_is_idle() && !candidates.is_empty();
    if candidates.is_empty() || (state.paused && state.graph.nodes.len() != 1) {
        return (can_resume, BTreeSet::new());
    }
    let children = crate::compiler::DependencyIndex::children(&state.graph);
    let unready = state.unready_graph_inputs(&children);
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
                && state.retry_workspace_clear(name, previous.copied(),
                    index.latest.get(name.as_str()).copied(), WorkspaceCheck::Recorded)
        })
        .collect();
    (can_resume, nodes)
}
