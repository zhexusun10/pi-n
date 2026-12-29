//! Decide whether committed events have superseded an operation. Use the
//! same event predicates for exposing a revision and for validating a click.
//! Eligibility (e.g. whether a node may run) still belongs to the runtime.
use super::{Event, EventKind, RunPhase, Snapshot};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RunDecision<'a> {
    PlannerContinuation,
    PlannerEdit,
    NodeEdit(&'a str),
    Draft,
    Scheduling,
    DirectDispatch,
    Recovery(RecoveryAction<'a>),
}

/// Keep the operation and its owner together from decoding to dispatch.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RecoveryAction<'a> {
    Run,
    AfterIntervention,
    ResumeNode(&'a str),
    Resolve(&'a str),
    Publication,
}

impl Event {
    pub(super) fn changes_draft(&self) -> bool {
        self.changes_graph()
            || matches!(self.kind, EventKind::Rejected | EventKind::StopRequested
                | EventKind::PlannerReviewFinished { approval_required: true, .. })
    }

    pub(super) fn changes_graph(&self) -> bool {
        matches!(
            self.kind,
            EventKind::Created { .. }
                | EventKind::GraphRevised { .. }
                | EventKind::ManualGraphRevised { .. }
                | EventKind::NodeTaskUpdated { .. }
                | EventKind::ConversationEdited {
                    first_turn: true,
                    ..
                }
                | EventKind::PlannerConversationEdited {
                    first_turn: true,
                    ..
                }
                | EventKind::DraftEdited { .. }
        )
    }

    pub(super) fn result_generation(&self) -> Option<&str> {
        match &self.kind {
            EventKind::ResultExecutionFailed { generation, .. } => Some(generation),
            EventKind::ResultExecutionFinished { descriptor } => Some(&descriptor.result.generation),
            _ => None,
        }
    }

    pub(super) fn scheduling_event(&self) -> bool {
        matches!(self.kind, EventKind::Paused { .. }
            | EventKind::StopRequested
            | EventKind::DispatchPaused { .. }
            | EventKind::WorkspaceDiskPaused { .. }
            | EventKind::PublicationFailed { .. }
            | EventKind::ResultExecutionStarted { .. })
            || self.result_generation().is_some()
    }

    pub(crate) fn changes_scheduling(&self, state: &Snapshot) -> bool {
        // Only the effective generation owns this decision. An earlier
        // hold is already fenced by the more recent scheduling event.
        self.scheduling_event() && RunDecision::Scheduling.latest(state)
            .is_some_and(|e| e.sequence == self.sequence)
    }
}

fn changed_node(state: &Snapshot, revision: &super::Graph, node: &str) -> bool {
    revision.nodes.iter().find(|item| item.id == node)
        != state.mode.compile_view().graph.nodes.iter().find(|item| item.id == node)
}

impl RunDecision<'_> {
    /// Read the current owner, including for scheduling holds and saved approval.
    pub(crate) fn latest(self, state: &Snapshot) -> Option<&Event> {
        let position = match self {
            Self::Draft => state.indexes.review_history.read(&state.events).draft,
            Self::Scheduling => state.indexes.review_history.read(&state.events).scheduling,
            Self::PlannerContinuation => state.indexes.review_history.read(&state.events).graph,
            _ => return state.events.iter().rev().find(|event| self.replaced_by(state, event)),
        };
        position.and_then(|i| state.events.get(i))
    }

    /// Check just the suffix under the Run lock. An empty history has cursor
    /// zero, which also addresses Direct before the first dispatch.
    pub(crate) fn is_current(self, state: &Snapshot, seen: i64) -> bool {
        if matches!(self, Self::Draft | Self::PlannerContinuation | Self::Scheduling) {
            return seen >= 0 && seen <= state.event_cursor()
                && self.latest(state).is_none_or(|e| e.sequence <= seen);
        }
        seen >= 0
            && seen <= state.event_cursor()
            && !state
                .events
                .iter()
                .rev()
                .take_while(|event| event.sequence > seen)
                .any(|event| self.replaced_by(state, event))
    }

    fn replaced_by(self, state: &Snapshot, event: &Event) -> bool {
        match self {
            // A failed Planner turn retains its inputs across scheduling holds.
            Self::PlannerContinuation => event.changes_graph(),
            // Timestamp, offset and version selectors are relative to the
            // branch the editor saw. Identical text cannot restore that branch.
            Self::PlannerEdit => matches!(event.kind, EventKind::PlannerConversationEdited { .. }),
            Self::NodeEdit(node) => match &event.kind {
                EventKind::ConversationEdited { target, nodes, .. } => {
                    target == node || nodes.iter().any(|name| name == node)
                }
                EventKind::Invalidated { target, replaces_sequence: Some(_), .. }
                | EventKind::NodeTaskUpdated { node: target, .. } => target == node,
                // Draft edits with no execution history can have an empty
                // invalidation list. A delete/recreate or A -> B -> A still
                // retires the original editor even when the final text matches.
                EventKind::DraftEdited {
                    graph, invalidated, ..
                } => {
                    invalidated
                        .as_ref()
                        .is_some_and(|names| names.iter().any(|name| name == node))
                        || changed_node(state, graph, node)
                }
                EventKind::GraphRevised {
                    graph: Some(graph),
                    invalidated,
                    ..
                }
                | EventKind::ManualGraphRevised {
                    graph, invalidated, ..
                } => {
                    invalidated.iter().any(|name| name == node) || changed_node(state, graph, node)
                }
                EventKind::GraphRevised {
                    graph: None,
                    invalidated,
                    ..
                } => invalidated.iter().any(|name| name == node),
                _ => false,
            },
            // Rejecting or reopening review replaces the proposal even if
            // the graph itself hasn't changed. Renames preserve it.
            Self::Draft => event.changes_draft(),
            Self::Scheduling => event.changes_scheduling(state),
            // A startup Stop can cross Started, but cannot move to a new
            // scheduling intent, even when the slot number is unchanged.
            Self::DirectDispatch => {
                event.changes_scheduling(state)
                    || matches!(
                        event.kind,
                        EventKind::RecoveryQueued { .. }
                            | EventKind::Invalidated { .. }
                            | EventKind::ConversationEdited { .. }
                            | EventKind::DraftEdited { .. }
                            | EventKind::NodeTaskUpdated { .. }
                            | EventKind::NodeMessaged { .. }
                            | EventKind::Steered { .. }
                    )
            }
            Self::Recovery(action) => action.replaced_by(state, event),
        }
    }
}

impl Snapshot {
    pub(crate) fn event_cursor(&self) -> i64 {
        self.events.last().map_or(0, |event| event.sequence)
    }

    pub(crate) fn has_version(&self) -> bool {
        // Control versions are transported as JavaScript numbers.
        super::PlanningSummary::valid_id(&self.run_id)
            && (1..=9_007_199_254_740_991).contains(&self.event_cursor())
    }

    /// A public decision needs a real observation of this Run. Sequence
    /// numbers are global: being between two events is not proof of a view.
    pub(crate) fn observed(&self, owner: &str, seen: i64) -> bool {
        self.has_version() && owner == self.run_id && seen > 0
            && self.events.binary_search_by_key(&seen, |e| e.sequence).is_ok()
    }

    pub(crate) fn awaiting_approval(&self) -> bool {
        matches!(self.entry, super::RunEntry::Compile { approved: false })
            && self.phase == RunPhase::AwaitingApproval
    }

    pub(crate) fn approval_sequence(&self) -> Option<i64> {
        if !self.awaiting_approval() || !self.has_version()
            || self.indexes.review_history.read(&self.events).turn.late_planner
            || self.mode.compile_view().planning.as_ref().and_then(|p| p.run_id.as_deref())
                .is_some_and(|owner| owner != self.run_id)
        {
            return None;
        }
        RunDecision::Draft.latest(self).map(|event| event.sequence).filter(|&s| s > 0)
    }
}

impl RecoveryAction<'_> {
    fn includes(self, name: &str) -> bool {
        match self {
            Self::Run => true,
            Self::ResumeNode(node) | Self::Resolve(node) => node == name,
            Self::AfterIntervention | Self::Publication => false,
        }
    }

    fn replaced_by(self, state: &Snapshot, event: &Event) -> bool {
        match &event.kind {
            EventKind::StopRequested | EventKind::PublicationFailed { .. } => true,
            // Independent workers can progress during a write-back retry.
            _ if self == Self::Publication => false,
            // A stale Run command cannot take over a live Planner.
            EventKind::PlannerReviewStarted { .. } if self == Self::Run => true,
            _ if event.changes_scheduling(state) => true,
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
            | EventKind::WorkspaceResolved { nodes, .. } => nodes.iter().any(|name| self.includes(name)),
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
                .mode.compile_view().mergers
                .iter()
                .rev()
                .find(|merger| merger.id == *execution_id)
                .and_then(|merger| merger.merger_node())
                .is_some_and(|node| self.includes(node)),
            _ => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decision_versions_distinguish_replacement_from_unrelated_progress() {
        use RecoveryAction::*;
        use RunDecision::*;
        let resume = Recovery(Run);
        let retry = Recovery(ResumeNode("a"));
        let resolve = Recovery(Resolve("a"));
        let automatic = Recovery(AfterIntervention);
        let publication = Recovery(Publication);
        let all = [
            PlannerEdit,
            NodeEdit("a"),
            NodeEdit("b"),
            PlannerContinuation,
            Draft,
            Scheduling,
            DirectDispatch,
            resume,
            retry,
            resolve,
            Recovery(ResumeNode("b")),
            automatic,
            publication,
        ];
        let schedule = vec![
            Scheduling,
            DirectDispatch,
            resume,
            retry,
            resolve,
            Recovery(ResumeNode("b")),
            automatic,
        ];
        let cases = [
            (
                EventKind::ConversationRenamed {
                    title: "untouched".into(),
                },
                vec![],
            ),
            (EventKind::Rejected, vec![Draft]),
            (
                EventKind::PlannerReviewFinished {
                    planning: Default::default(),
                    approval_required: true,
                },
                vec![Draft],
            ),
            (
                EventKind::NodeTaskUpdated {
                    node: "a".into(),
                    task: "replace".into(),
                },
                vec![
                    NodeEdit("a"),
                    PlannerContinuation,
                    Draft,
                    DirectDispatch,
                    resume,
                    retry,
                    resolve,
                ],
            ),
            (
                EventKind::DispatchPaused {
                    error: "busy".into(),
                },
                schedule.clone(),
            ),
            (
                EventKind::WorkspaceDiskPaused {
                    path: "/workspace".into(),
                    required_bytes: 1,
                    available_bytes: None,
                },
                schedule.clone(),
            ),
            (EventKind::Paused { paused: true }, schedule.clone()),
            (EventKind::Paused { paused: false }, schedule),
            (
                EventKind::StopRequested,
                vec![
                    Draft,
                    Scheduling,
                    DirectDispatch,
                    resume,
                    retry,
                    resolve,
                    Recovery(ResumeNode("b")),
                    automatic,
                    publication,
                ],
            ),
            (
                EventKind::PlannerConversationEdited {
                    first_turn: true,
                    instruction: "same".into(),
                    old_instruction: "same".into(),
                    literal_slash: false,
                    selected_version: None,
                    from_message_timestamp: None,
                    from_occurrence: None,
                    planner_cut: crate::model::PlannerCut::default().for_attempt("next"),
                },
                vec![PlannerEdit, PlannerContinuation, Draft],
            ),
            (
                EventKind::ConversationEdited {
                    first_turn: false,
                    instruction: "same".into(),
                    old_instruction: "same".into(),
                    literal_slash: false,
                    selected_version: None,
                    nodes: vec!["a".into()],
                    target: "a".into(),
                    from_execution_id: "attempt".into(),
                    from_event_sequence: 1,
                    from_output_offset: Some(4),
                    retained_steer_sequences: vec![],
                    source_direct: false,
                    images: None,
                    writer_execution_id: None,
                    session_cut: None,
                },
                vec![NodeEdit("a"), DirectDispatch, resume, retry, resolve],
            ),
            (
                EventKind::RecoveryQueued {
                    nodes: vec!["a".into()],
                    continuation_nodes: vec![],
                    resume_failed: true,
                    source_direct_nodes: vec![],
                },
                vec![DirectDispatch, resume, retry, resolve],
            ),
            (
                EventKind::PublicationFailed {
                    error: "delivery".into(),
                },
                vec![
                    Scheduling,
                    DirectDispatch,
                    resume,
                    retry,
                    resolve,
                    Recovery(ResumeNode("b")),
                    automatic,
                    publication,
                ],
            ),
        ];
        for (kind, replaced) in cases {
            let mut state = Snapshot::default();
            state.events = vec![
                Event {
                    sequence: 1,
                    timestamp: 99,
                    kind: EventKind::ConversationRenamed {
                        title: "view".into(),
                    },
                },
                Event {
                    sequence: 2,
                    timestamp: 2,
                    kind,
                },
                Event {
                    sequence: 3,
                    timestamp: 1,
                    kind: EventKind::ConversationRenamed {
                        title: "later".into(),
                    },
                },
            ];
            for decision in all {
                let changed = replaced.contains(&decision);
                assert_eq!(
                    decision.latest(&state).map(|e| e.sequence),
                    changed.then_some(2),
                    "{decision:?} after {:?}",
                    state.events[1].kind
                );
                assert_eq!(decision.is_current(&state, 1), !changed);
                assert!(decision.is_current(&state, 2));
                assert!(!decision.is_current(&state, -1));
                assert!(!decision.is_current(&state, 4));
            }
        }
    }
}
