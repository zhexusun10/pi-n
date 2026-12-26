//! Immutable DAG planning. Repository identity, executable paths and probe
//! ownership are facts provided by the executor. No filesystem or event writes.
use super::{
    batch, prioritize, Decision, DependencyIndex, DispatchMode, EventKind, Node, Snapshot,
};
use std::collections::BTreeSet;

type Ids = BTreeSet<String>;

/// A running probe holds physical resources even after an edit. Only a
/// matching observation can claim rank, a sealed input, or a backfill quote.
#[derive(Default)]
pub(in crate::runtime) struct Probes {
    pub busy: bool,
    pub capturing: bool,
    pub initializing: bool,
    pub overlap: bool,
    pub preparing: Ids,
    pub reserved: Ids,
    pub sealed: Ids,
    pub quote: Option<Quote>,
}

#[derive(Default)]
pub(in crate::runtime) struct Quote {
    pub selected: Ids,
    pub alternatives: Ids,
    pub sealed_fallback: bool,
}

impl Quote {
    fn restrict(&self, window: &mut batch::Window, private: &Ids) {
        if !window
            .ready
            .iter()
            .any(|node| private.contains(&node.id) && self.selected.contains(&node.id))
        {
            return;
        }
        // Promoted alternatives still belong to the original quote. A
        // newly ready, unmeasured sibling waits until the next refill.
        let promoted = window.ready.extract_if(.., |node| {
            private.contains(&node.id) && self.alternatives.contains(&node.id)
        });
        window.alternatives.splice(..0, promoted);
        window
            .ready
            .retain(|node| !private.contains(&node.id) || self.selected.contains(&node.id));
        window
            .alternatives
            .retain(|node| !private.contains(&node.id) || self.alternatives.contains(&node.id));
    }
}

/// Planner runs in source. Rejecting its candidate does not roll back its
/// writes. Both pending probes and future private checkouts need a new base;
/// an already prepared retry keeps its original inputs.
pub(in crate::runtime) fn invalidates_source_snapshot(kind: &EventKind) -> bool {
    matches!(
        kind,
        EventKind::GraphRevised { .. }
            | EventKind::ManualGraphRevised { .. }
            | EventKind::PlannerTurnAborted { .. }
    )
}

#[derive(Default)]
struct SourceEpoch {
    // Shared results completed after the last snapshot are not in its tree.
    changed: BTreeSet<String>,
    revised: bool,
}

impl SourceEpoch {
    fn since_snapshot(state: &Snapshot) -> Self {
        let mut finished = BTreeSet::new();
        let mut revised = false;
        for event in state.events.iter().rev() {
            match &event.kind {
                EventKind::SourceSnapshotted { .. } | EventKind::PublicationCompleted { .. } => {
                    break
                }
                EventKind::Finished {
                    execution_id, head, ..
                } if head.is_empty() => {
                    finished.insert(execution_id);
                }
                kind if invalidates_source_snapshot(kind) => {
                    revised = true;
                }
                _ => {}
            }
        }
        let changed = state
            .executions
            .iter()
            .filter(|execution| finished.contains(&execution.id))
            .map(|execution| execution.node.clone())
            .collect();
        Self { changed, revised }
    }
}

pub(in crate::runtime) struct Demand {
    pub scope: Ids,
    pub consumers: Vec<String>,
}

/// A live Planner can approve unaffected deliveries without launching nodes.
#[derive(Debug, PartialEq, Eq)]
pub(in crate::runtime) enum Terminals {
    Wait,
    All,
    Unaffected(Ids),
}

pub(in crate::runtime) fn terminals(
    state: &Snapshot,
    mode: DispatchMode,
    active: bool,
    editing: &Ids,
) -> Terminals {
    if active
        || state.executions.iter().any(|e| e.status == "running")
        || state.paused
        || state.stop_requested
        || !state.pending_feedback.is_empty()
        || mode == DispatchMode::DeferPublication
    {
        return Terminals::Wait;
    }
    if editing.is_empty() && state.nodes.values().all(|node| node.status == "completed") {
        return Terminals::All;
    }
    // An unchanged ancestor of a discarded terminal is not a deliverable
    // result. Follow-up failures can also invalidate completed descendants.
    let unavailable = DependencyIndex::children(&state.graph).reachable(
        state
            .nodes
            .iter()
            .filter(|(id, node)| node.status != "completed" || editing.contains(*id))
            .map(|(id, _)| id.as_str()),
    );
    let terminals = state
        .plan
        .iter()
        .flat_map(|plan| &plan.terminals)
        .filter(|id| !unavailable.contains(*id))
        .map(String::as_str);
    Terminals::Unaffected(DependencyIndex::parents(&state.graph).reachable(terminals))
}

#[derive(Debug, PartialEq, Eq)]
pub(in crate::runtime) enum Delivery {
    Wait,
    Publish,
    Settle,
}

pub(in crate::runtime) fn delivery(
    state: &Snapshot,
    mode: DispatchMode,
    pending_heads: bool,
    quiescent: bool,
    capturing: bool,
) -> Delivery {
    if state.paused
        || state.stop_requested
        || mode == DispatchMode::DeferPublication
        || batch::publishing(state)
        || capturing
    {
        Delivery::Wait
    } else if pending_heads {
        Delivery::Publish
    } else if quiescent && mode == DispatchMode::Normal && state.phase != "needs_attention" {
        Delivery::Settle
    } else {
        Delivery::Wait
    }
}

pub(in crate::runtime) struct Ranked {
    decision: Decision,
    private: Ids,
    probes: Probes,
}

pub(in crate::runtime) fn rank(
    state: &Snapshot,
    mut decision: Decision,
    private: Ids,
    probes: Probes,
) -> Ranked {
    if probes.initializing {
        decision
            .ready
            .retain(|node| !private.contains(&node.id) || probes.preparing.contains(&node.id));
    }
    prioritize(state, &mut decision.ready, decision.slots);
    if decision.slots > 0 && decision.ready.len() > decision.slots && !probes.reserved.is_empty() {
        decision
            .ready
            .sort_by_key(|node| !probes.reserved.contains(&node.id));
    }
    Ranked {
        decision,
        private,
        probes,
    }
}

pub(in crate::runtime) struct WorkspaceFacts {
    pub source_running: bool,
    pub missing_base: bool,
    pub retained: Ids,
    pub retry_clear: Ids,
}

pub(in crate::runtime) enum Selection {
    Wait,
    CheckTerminals,
    Batch(Batch),
}

pub(in crate::runtime) struct Batch {
    pub window: batch::Window,
    pub private: Ids,
    pub capture: bool,
    pub sealed_fallback: bool,
    has_sealed_peers: bool,
    split_capture: bool,
}

impl Ranked {
    pub fn private(&self) -> &Ids {
        &self.private
    }

    /// Select only the commits needed by ready source consumers. Include their
    /// ancestors in the receipt so later consumers don't re-publish old inputs.
    /// Feedback invalidates the sender before repair: its sealed result is an
    /// additional input even though there is no forward edge to the target.
    pub fn demand(&self, state: &Snapshot, editing: &Ids) -> Demand {
        let Self {
            decision, private, ..
        } = self;
        let mut consumers = Vec::new();
        let mut needed = BTreeSet::new();
        let mut senders = BTreeSet::new();
        // During a live edit, a removed reader or a change to its placement
        // or inputs cancels that reader's demand. Keep unaffected requests.
        // An input outside the ranked slot window must not make an unrelated
        // consumer wait for its merge (or its conflict resolution).
        for node in decision.ready.iter().take(decision.slots) {
            if private.contains(&node.id) || editing.contains(&node.id) {
                continue;
            }
            // Multiple readers can request the same head. Track each reader
            // independently of whether it adds a new commit to the receipt.
            let mut requested = false;
            let parents = decision
                .parents
                .get(&node.id)
                .map_or(&[][..], Vec::as_slice);
            for (source, _) in batch::pending_inputs(state, parents, &node.id) {
                match source {
                    batch::Input::Parent(parent) => {
                        needed.insert(parent);
                    }
                    batch::Input::FeedbackSender(id) => {
                        senders.insert(id);
                    }
                }
                requested = true;
            }
            if requested {
                consumers.push(node.id.clone());
            }
        }
        if !senders.is_empty() {
            for execution in &state.executions {
                if senders.contains(execution.id.as_str())
                    && !state.superseded_execution_ids.contains(&execution.id)
                {
                    needed.insert(execution.node.as_str());
                }
            }
        }
        let scope = if needed.is_empty() {
            Ids::new()
        } else {
            DependencyIndex::parents(&state.graph).reachable(needed)
        };
        Demand { scope, consumers }
    }

    /// Capture only consumers that actually need a more recent source.
    /// Retained retries and sealed feedback use their original inputs.
    fn refreshes(&self, state: &Snapshot, facts: &WorkspaceFacts) -> Ids {
        let Self {
            decision,
            private,
            probes,
        } = self;
        let epoch = if private.is_empty() {
            SourceEpoch::default()
        } else {
            SourceEpoch::since_snapshot(state)
        };
        let missing_base = facts.missing_base;
        let mut refresh = BTreeSet::new();
        for id in private {
            if facts.retained.contains(id) {
                continue;
            }
            // Only a shared sender needs a live source boundary. Private
            // verdicts and rechecks have sealed inputs just like forward edges.
            let node = &state.nodes[id];
            let live_turn = node.human_instruction
                && node.feedback_continuation.is_none()
                && (node.feedback_inputs.is_empty()
                    || node.feedback_inputs.values().any(String::is_empty));
            if missing_base
                || epoch.revised
                || decision
                    .parents
                    .get(id)
                    .is_some_and(|parents| parents.iter().any(|p| epoch.changed.contains(p)))
                || ((live_turn || node.edit_execution_id.is_some()) && !probes.sealed.contains(id))
            {
                refresh.insert(id.clone());
            }
        }

        refresh
    }

    fn filter_writers(
        &mut self,
        state: &Snapshot,
        demands: &[String],
        facts: &WorkspaceFacts,
        refresh: &Ids,
    ) {
        let Self {
            decision,
            private,
            probes,
        } = self;
        let publishing = batch::publishing(state);
        let standalone = state
            .mergers
            .iter()
            .any(|e| e.node == "merger" && e.status == "running");
        let capturing = probes.capturing;
        let source_busy = capturing || publishing || standalone || facts.source_running;
        // Drain writers for a snapshot only when its consumer has a slot.
        // A lower-ranked private sibling cannot delay a shared critical path.
        let drain_for_capture = source_busy
            && decision
                .ready
                .iter()
                .take(decision.slots)
                .any(|node| refresh.contains(&node.id));
        let allow_source =
            !capturing && !publishing && !standalone && demands.is_empty() && !drain_for_capture;
        let protected = state
            .publication
            .as_ref()
            .filter(|_| publishing)
            .map_or(demands, |publication| publication.heads.as_slice());
        let missing_inputs = |id: &str| {
            let parents = decision.parents.get(id).map_or(&[][..], Vec::as_slice);
            batch::pending_inputs(state, parents, id).map(|(_, head)| head)
        };
        // Reserve only ranked work already being prepared. Count it before
        // filtering: a capture makes its own consumer temporarily ineligible,
        // and disk backfill must not spend that consumer's slot either.
        if publishing || probes.busy {
            let reserved = decision
                .ready
                .iter()
                .take(decision.slots)
                .filter(|node| {
                    if private.contains(&node.id) {
                        return probes.preparing.contains(&node.id)
                            && probes.reserved.contains(&node.id);
                    }
                    if !publishing {
                        return false;
                    }
                    let mut missing = missing_inputs(&node.id).peekable();
                    missing.peek().is_some() && missing.all(|head| protected.contains(head))
                })
                .count();
            decision.slots -= reserved;
        }
        decision.ready.retain(|node| {
            if !private.contains(&node.id) {
                // Disk backfill can look beyond the ranked window. Never
                // promote a shared job that still needs its own publication.
                return allow_source && missing_inputs(&node.id).next().is_none();
            }
            if probes.preparing.contains(&node.id) || (source_busy && refresh.contains(&node.id)) {
                return false;
            }
            if !publishing && protected.is_empty() {
                return true;
            }
            // A pending publication may integrate a conflict resolution.
            // Consumers of those inputs must wait for that exact result.
            let node_state = &state.nodes[&node.id];
            if missing_inputs(&node.id)
                .chain(node_state.head.iter())
                .any(|head| protected.contains(head))
            {
                return false;
            }
            // A fresh repair or recheck receives sealed files, not a failed
            // writer's directory. Retried turns still need the ownership gate.
            let sealed_feedback = !refresh.contains(&node.id)
                && (!node_state.feedback_inputs.is_empty()
                    || node_state.feedback_continuation.is_some());
            if node_state.continuation
                || node_state.edit_execution_id.is_some()
                || (node_state.human_instruction && !sealed_feedback)
                || facts.retained.contains(&node.id)
            {
                return facts.retry_clear.contains(&node.id);
            }
            true
        });
    }

    pub fn select(
        mut self,
        state: &Snapshot,
        mode: DispatchMode,
        demands: &[String],
        facts: WorkspaceFacts,
        retry_sealed: bool,
    ) -> Selection {
        let busy = self.probes.busy;
        let idle = || {
            if busy {
                Selection::Wait
            } else {
                Selection::CheckTerminals
            }
        };
        if mode == DispatchMode::CurrentPrivateBatch {
            return idle();
        }
        if self.decision.slots == 0 || state.stop_requested || state.paused {
            return Selection::Wait;
        }
        let refresh = self.refreshes(state, &facts);
        self.filter_writers(state, demands, &facts, &refresh);
        let Self {
            mut decision,
            private,
            probes,
        } = self;
        if decision.slots == 0 {
            return Selection::Wait;
        }
        if decision.ready.is_empty() {
            return idle();
        }
        // Retry against already sealed peers before applying the slot cap.
        let sealed = |node: &Node| private.contains(&node.id) && !refresh.contains(&node.id);
        let has_sealed_peers = decision.ready.iter().any(sealed);
        let sealed_fallback = has_sealed_peers
            && (retry_sealed
                || probes
                    .quote
                    .as_ref()
                    .is_some_and(|quote| quote.sealed_fallback));
        if sealed_fallback {
            decision.ready.retain(|node| !refresh.contains(&node.id));
        }
        let mut window = batch::Window::ranked(decision);
        if let Some(quote) = probes.quote {
            quote.restrict(&mut window, &private);
        }
        if window.ready.is_empty() {
            return Selection::Wait;
        }
        let capture = window.ready.iter().any(|node| refresh.contains(&node.id));
        // A sealed peer can run during capture. Ask for one refill only
        // when the executor actually launches the independent capture.
        let split_capture = capture && probes.overlap && window.ready.iter().any(sealed);
        if split_capture {
            window
                .ready
                .retain(|node| !private.contains(&node.id) || refresh.contains(&node.id));
        }
        window.alternatives.retain(|node| {
            !private.contains(&node.id)
                || (batch::ordinary(&state.nodes[&node.id])
                    && (capture || !refresh.contains(&node.id)))
        });
        Selection::Batch(Batch {
            window,
            private,
            capture,
            has_sealed_peers,
            sealed_fallback,
            split_capture,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::runtime) enum Fallback {
    RetrySealed,
    SharedOnly,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::runtime) enum ProbeResult {
    Ready { limited: bool },
    Pending { shared: bool, capture: bool },
    Fallback(Fallback),
}

pub(in crate::runtime) enum Action {
    Wait,
    Refill,
    RetrySealed,
    Admit(Batch),
}

impl Batch {
    pub fn has_private(&self) -> bool {
        self.window
            .ready
            .iter()
            .any(|node| self.private.contains(&node.id))
    }

    /// A sealed peer has priority over a shared alternative. Once capture
    /// succeeds and only environment setup remains, do not repeat the pin.
    pub fn fallback(&self, capturing: bool) -> Option<Fallback> {
        if capturing && self.has_sealed_peers {
            return Some(Fallback::RetrySealed);
        }
        self.window
            .ready
            .iter()
            .chain(&self.window.alternatives)
            .any(|node| !self.private.contains(&node.id))
            .then_some(Fallback::SharedOnly)
    }

    pub fn resolve(mut self, state: &Snapshot, probe: ProbeResult) -> Action {
        let window = &mut self.window;
        match probe {
            ProbeResult::Ready { limited } => window.apply_budget(state, limited),
            ProbeResult::Fallback(Fallback::RetrySealed) => return Action::RetrySealed,
            ProbeResult::Fallback(Fallback::SharedOnly)
            | ProbeResult::Pending { shared: true, .. } => {
                // A failed probe can admit lower-ranked shared alternatives.
                // A running probe still owns its original window.
                if probe == ProbeResult::Fallback(Fallback::SharedOnly) {
                    window.ready.append(&mut window.alternatives);
                }
                window.ready.retain(|node| !self.private.contains(&node.id));
                window.ready.truncate(window.slots);
                if window.ready.is_empty() {
                    return Action::Wait;
                }
                self.capture = false;
            }
            ProbeResult::Pending { capture: true, .. } if self.split_capture => {
                return Action::Refill
            }
            ProbeResult::Pending { .. } => return Action::Wait,
        }
        Action::Admit(self)
    }
}
