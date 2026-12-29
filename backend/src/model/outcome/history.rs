//! Append-only evidence index. Store attempt keys and positions, never
//! duplicate graph or transcript payloads. Rebuilt with review
//! ownership, not when a browser, Hook or adapter asks for an outcome.
use super::super::{Event, EventKind, FailureKind, RunPhase, Snapshot};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(in crate::model) struct TurnHistory {
    terminal: Option<usize>,
    pub reply: Option<usize>,
    pub planner: Option<usize>,
    pub late_planner: bool,
    pub cut: Option<usize>,
    attempts: BTreeMap<String, Attempt>,
    pub delivered: bool,
    pub retired: BTreeSet<String>,
    // Node IDs are literal. A task named "merger" can run alongside
    // the publication Merger; neither start retires the other writer.
    // Each writer owns either its Started or its accepted failure until
    // replacement. Success removes only that writer, not a failed sibling.
    workers: BTreeMap<String, usize>,
    mergers: BTreeMap<String, usize>,
    result: Option<usize>,
    publication: Option<usize>,
    handoff: bool,
    settled: bool,
    stop_during_review: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Attempt {
    first: usize,
    closed: bool,
}

impl TurnHistory {
    /// A private recovery resets worker evidence, not the outstanding
    /// publication. Keep its receipt until another delivery takes ownership.
    pub(super) fn evidence<'a>(&self, state: &'a Snapshot) -> Option<&'a Event> {
        if let Some(index) = self.terminal {
            return state.events.get(index);
        }
        let publication = state.events.get(self.publication?)?;
        (state.phase == RunPhase::PublicationFailed
            && matches!(publication.kind, EventKind::PublicationFailed { .. }))
            .then_some(publication)
    }

    /// Settlement owns the sequence, not the failure. Select the last
    /// accepted failure still blocking this graph; a retry or an invalidation
    /// can retire it before the remaining branches finish.
    pub(super) fn worker_failure(&self, state: &Snapshot, terminal: &EventKind) -> Option<FailureKind> {
        use EventKind::*;
        match terminal {
            Failed { execution_id: Some(_), error, .. } | MergerFailed { error, .. } =>
                return Some(error.kind()),
            Settled => {}
            _ => return None,
        }
        let workers = self.workers.iter().filter_map(|(name, &index)| {
            let Failed { error, .. } = &state.events[index].kind else { return None };
            let node = state.nodes.get(name)?;
            (node.failure() == Some(error.kind()) && !node.dependency_blocked() && !node.admission_blocked())
                .then_some((index, error.kind()))
        });
        let mergers = self.mergers.iter().filter_map(|(name, &index)| {
            let MergerFailed { error, .. } = &state.events[index].kind else { return None };
            let node = state.nodes.get(name.strip_prefix("merge:")?)?;
            (node.status == "blocked" && !node.dependency_blocked() && !node.admission_blocked())
                .then_some((index, error.kind()))
        });
        workers.chain(mergers).max_by_key(|&(index, _)| index).map(|(_, kind)| kind)
    }

    /// A cut retires the preceding answer, including an empty or unavailable
    /// prefix. The replacement must first appear after this boundary.
    fn accept_planner(&mut self, events: &[Event], event: &Event) -> bool {
        use EventKind::*;
        let index = events.len();
        let Some(id) = event.planner_id().filter(|id| !id.is_empty()) else {
            return true;
        };
        if self.retired.contains(id) {
            return false;
        }
        let previous = self.planner.map(|i| &events[i]);
        let previous_first = previous.and_then(Event::planner_id)
            .and_then(|p| self.attempts.get(p)).map(|p| p.first);
        let attempt = self.attempts.entry(id.to_owned()).or_insert(Attempt {
            first: index, closed: false,
        });
        if self.cut.is_some_and(|cut| attempt.first <= cut) {
            return false;
        }
        if matches!(event.kind, PlannerSteerSubmitted { .. }) {
            return true;
        }
        // GraphRevised and its review verdict commit together. This is
        // one attempt, not two answers. Only the verdict closes review.
        let verdict = matches!(event.kind, PlannerReviewFinished { .. })
            && previous.is_some_and(|e| matches!(e.kind, GraphRevised { .. })
                && e.planner_id() == Some(id));
        if !verdict && (attempt.closed || previous_first.is_some_and(|p| p > attempt.first)) {
            return false;
        }
        attempt.closed = matches!(event.kind, PlanningFailed { .. } | PlannerTurnAborted { .. }
            | Created { .. } | GraphRevised { .. } | PlannerReviewFinished { .. });
        self.planner = Some(index);
        true
    }

    /// False means history only: neither a notification nor a new owner
    /// for review, continuation or approval.
    pub(in crate::model) fn observe(&mut self, events: &[Event], event: &Event) -> bool {
        use EventKind::*;
        let index = events.len();
        let accepted = self.accept_planner(events, event);
        if event.planning_summary().is_some() {
            self.late_planner = !accepted;
        }
        if !accepted {
            return false;
        }
        match &event.kind {
            PlannerConversationEdited { planner_cut, .. } => {
                self.cut = Some(index);
                self.retired.extend(planner_cut.cut.removed_planning_ids.iter().cloned());
                if let Some(prefix) = &planner_cut.cut.prefix {
                    self.retired.insert(prefix.planning_id.clone());
                }
                self.reset();
            }
            // Recovery takes ownership before Started. A new admission
            // block must not inherit the failure of the replaced writer.
            ConversationEdited { nodes, .. } | Invalidated { nodes, .. }
            | RecoveryQueued { nodes, .. } | WorkspaceResolved { nodes, .. }
            | ManualGraphRevised { invalidated: nodes, .. } => {
                for node in nodes {
                    self.workers.remove(node);
                    self.mergers.remove(&format!("merge:{node}"));
                }
                self.reset();
            }
            GraphRevised { graph, invalidated, .. } => {
                let current = |name: &str| !invalidated.iter().any(|id| id == name) &&
                    graph.as_ref().is_none_or(|g| g.nodes.iter().any(|n| n.id == name));
                self.workers.retain(|name, _| current(name));
                self.mergers.retain(|name, _| name.strip_prefix("merge:").is_none_or(current));
            }
            Started { execution, .. } => {
                self.workers.insert(execution.node.clone(), index);
                self.reset();
            }
            MergerStarted { execution } => {
                self.mergers.insert(execution.node.clone(), index);
                self.reset();
            }
            PlannerReviewStarted { .. } => self.stop_during_review = false,
            StopRequested => self.stop_during_review = true,
            // Imported replies are history. The next real dispatch may
            // publish a new answer, but this prefix never notifies.
            ConversationBranched { .. } => {
                self.reply = None;
                self.delivered = false;
            }
            DirectOpened { .. } | PlanningStarted { .. } | Approved { .. } | DraftEdited { .. }
            | NodeTaskUpdated { .. } => self.reset(),
            Finished { execution_id, .. } | MergerFinished { execution_id, .. }
            | Failed { execution_id: Some(execution_id), .. }
            | MergerFailed { execution_id, .. } => {
                let writers = if matches!(event.kind, MergerFinished { .. } | MergerFailed { .. }) {
                    &mut self.mergers
                } else {
                    &mut self.workers
                };
                let Some(owner) = writers.iter().find_map(|(name, &i)| {
                    let attempt = match (&events[i].kind, &event.kind) {
                        (Started { execution, .. }, Failed { node, .. }) if node == name => execution,
                        (Started { execution, .. }, Finished { .. })
                        | (MergerStarted { execution }, MergerFailed { .. } | MergerFinished { .. }) => execution,
                        _ => return None,
                    };
                    (&attempt.id == execution_id).then(|| name.clone())
                }) else { return false };
                if matches!(event.kind, Failed { .. } | MergerFailed { .. }) {
                    writers.insert(owner, index);
                } else {
                    writers.remove(&owner);
                }
            }
            BatchHandoffRequested { .. } => self.handoff = true,
            PublicationStarted { .. } => {
                self.publication = None;
                self.settled = false;
            }
            PublicationFailed { .. } => self.publication = Some(index),
            PublicationCompleted { head } => {
                if self.publication.is_some_and(|i| matches!(&events[i].kind,
                    PublicationCompleted { head: prior } if prior == head)) {
                    return false;
                }
                self.publication = Some(index);
                self.settled = !std::mem::take(&mut self.handoff);
            }
            ResultExecutionStarted { .. } if self.result.is_some() => return false,
            ResultExecutionStarted { .. } => {
                self.result = Some(index);
                self.settled = false;
            }
            Settled if self.settled => return false,
            Settled => self.settled = true,
            _ => {}
        }
        if let Some(generation) = event.result_generation() {
            if !self.result.is_some_and(|i| matches!(&events[i].kind,
                ResultExecutionStarted { input, .. } if input.generation == generation)) {
                return false;
            }
            self.result = None;
        }
        if event.kind.turn_evidence(self.stop_during_review) {
            self.terminal = Some(index);
            // A subsequent Settled closes this turn; it does not change
            // a recorded stop into an ordinary failure.
            if !matches!(event.kind, Settled) {
                self.delivered = matches!(event.kind,
                    PublicationCompleted { .. } | ResultExecutionFinished { .. });
            }
            match event.kind {
                Finished { .. } | MergerFinished { .. } | Created { .. }
                | GraphRevised { .. } | PlannerReviewFinished { .. } => self.reply = Some(index),
                PublicationCompleted { .. } | ResultExecutionFinished { .. } | Settled => {}
                _ => self.reply = None,
            }
        }
        true
    }

    fn reset(&mut self) {
        self.terminal = None;
        self.reply = None;
        self.delivered = false;
        self.settled = false;
    }
}
