//! A turn's intent governs its incoming edges and review protocol. A retry
//! keeps the intent of its own attempt, even across workspace changes.
use super::{Event, EventKind, FailureKind, NodePhase, NodeState, PendingNodeMessage, RunPhase, Snapshot};
use std::collections::BTreeSet;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum TurnIntent {
    /// A regular Direct or DAG turn. Standalone denotes a detached DAG follow-up.
    #[default]
    Scheduled,
    Standalone,
}

impl TurnIntent {
    pub(super) fn from_standalone(standalone: bool) -> Self {
        if standalone {
            Self::Standalone
        } else {
            Self::Scheduled
        }
    }
}

impl NodeState {
    /// `source_direct` is the persisted spelling from before private follow-ups.
    /// Admission takes the entire queue. Replay may claim only a subset.
    pub(crate) fn pending_intent(&self) -> TurnIntent {
        TurnIntent::from_standalone(
            self.turn.intent() == TurnIntent::Standalone || self.pending_messages.iter().any(|m| m.source_direct),
        )
    }

    pub(super) fn claim_turn(&mut self, sequences: Option<&[i64]>, dag: bool) -> TurnIntent {
        let sequences = sequences.unwrap_or_default();
        let mut standalone = self.turn.claim() == TurnIntent::Standalone;
        let messages = self.pending_messages.extract_if(.., |message| {
            let take = sequences.contains(&message.sequence);
            standalone |= take && message.source_direct;
            take
        });
        if dag || !self.feedback_inputs.is_empty() {
            self.feedback_claims.extend(messages);
        } else {
            messages.for_each(drop);
        }
        TurnIntent::from_standalone(standalone)
    }

    pub(crate) fn admission_blocked(&self) -> bool {
        self.status == NodePhase::Blocked && self.failure() == Some(FailureKind::Admission)
    }

    pub(crate) fn dependency_blocked(&self) -> bool {
        self.status == NodePhase::Blocked && self.failure() == Some(FailureKind::UpstreamBlocked)
    }
}

impl Event {
    pub(super) fn queued_node_message(&self, target: &str) -> Option<PendingNodeMessage> {
        let EventKind::NodeMessaged {
            node,
            instruction,
            images,
            literal_slash,
            queued: true,
            ..
        } = &self.kind
        else {
            return None;
        };
        (node == target).then(|| PendingNodeMessage {
            sequence: self.sequence,
            literal_slash: *literal_slash,
            instruction: instruction.clone(),
            images: images.clone(),
            source_direct: false,
        })
    }
}

impl Snapshot {
    /// Only a changed in-graph follow-up invalidates its consumers. Shared
    /// writers have no commit to compare; standalone turns have no baseline.
    /// Some(empty) still means the producer's own publication is obsolete.
    pub(crate) fn changed_dependents(&self, node: &str, head: &str) -> Option<BTreeSet<String>> {
        if !self.is_compile() { return None; }
        let baseline = self.nodes.get(node)?.baseline_head.as_deref()?;
        if baseline == head && !head.is_empty() {
            return None;
        }
        let mut descendants = self.affected_nodes(node);
        descendants.remove(node);
        Some(descendants)
    }

    /// A history cut retires only scoped attempts at or after the anchor,
    /// in dispatch order. Receipt reconciliation and replay must agree on
    /// which reviewers lose ownership, even for equal timestamps.
    pub(super) fn edit_branch(
        &self,
        target: &str,
        from: &str,
        nodes: &[String],
    ) -> Option<(&super::Execution, Vec<String>)> {
        let index = self.executions.iter().position(|e| e.id == from && e.node == target)?;
        let retired = self.executions[index..].iter()
            .filter(|e| nodes.contains(&e.node) && !self.superseded_execution_ids.contains(&e.id))
            .map(|e| e.id.clone())
            .collect();
        Some((&self.executions[index], retired))
    }

    /// A completed intermediate result is provisional while an upstream turn
    /// may still change it. Dispatch and targeted retries must agree on which
    /// graph inputs are usable. Standalone turns don't consume graph inputs.
    pub(crate) fn unready_graph_inputs(&self) -> BTreeSet<&str> {
        let compiled = self.compiled_graph();
        let completed = |id: &str| {
            self.nodes
                .get(id)
                .is_some_and(|node| node.status == NodePhase::Completed)
        };
        let mut unready = BTreeSet::new();
        // The graph owns membership. A missing projection cannot prove
        // completion or make a dependency disappear from a recovery hint.
        let mut pending: Vec<_> = compiled
            .graph()
            .nodes
            .iter()
            .filter(|node| !completed(&node.id))
            .map(|node| node.id.as_str())
            .collect();
        while let Some(parent) = pending.pop() {
            for child in compiled.children(parent) {
                let child = child.as_str();
                // Unfinished children are already roots of this walk.
                if unready.insert(child) && completed(child) {
                    pending.push(child);
                }
            }
        }
        unready
    }

    /// Only passive messages claimed by this exact opening can accompany a
    /// task edit. Never pick up subsequent steers or other turns by text.
    pub(crate) fn claimed_task_messages(&self, start: i64, id: &str) -> Vec<PendingNodeMessage> {
        let event = |seq: i64| {
            self.events
                .binary_search_by_key(&seq, |e| e.sequence)
                .ok()
                .map(|i| &self.events[i])
        };
        // The cut is the delivering Started. Earlier unstarted attempts
        // claimed the prefix of its input, each only once.
        let Ok(end) = self.events.binary_search_by_key(&start, |e| e.sequence) else {
            return Vec::new();
        };
        let EventKind::Started {
            execution: last, ..
        } = &self.events[end].kind
        else {
            return Vec::new();
        };
        let mut messages = Vec::new();
        for entry in self.events[..=end].iter().rev() {
            let EventKind::Started {
                execution,
                message_sequences,
                ..
            } = &entry.kind
            else {
                continue;
            };
            if execution.node != last.node {
                continue;
            }
            if execution.session_id != last.session_id {
                break;
            }
            let Some(claims) = message_sequences else {
                return Vec::new();
            };
            for &seq in claims.iter().rev() {
                let Some(message) = event(seq).and_then(|e| e.queued_node_message(&last.node))
                else {
                    return Vec::new();
                };
                messages.push(message);
            }
            if execution.id == id {
                messages.reverse();
                return messages;
            }
        }
        Vec::new()
    }

    pub(crate) fn scheduling_in_progress(&self) -> bool {
        self.phase == RunPhase::Running
            || (self.phase == RunPhase::Followup
                && self.plan_type() == Some("graph")
                && self.is_compile())
    }

    /// Only unfinished graph work can keep a turn on a completed node in the graph.
    pub(crate) fn only_standalone_work(&self) -> bool {
        self.mode.compile_view().feedback.pending.is_empty()
            && self
                .nodes
                .iter()
                .all(|(name, node)| match node.status {
                    NodePhase::Waiting | NodePhase::Dirty => node.pending_intent() == TurnIntent::Standalone,
                    NodePhase::Blocked if node.dependency_blocked() => false,
                    // Admission can block before Started claims the question.
                    // In that case the previous attempt belongs to an older turn.
                    NodePhase::Blocked if node.pending_intent() == TurnIntent::Standalone => true,
                    NodePhase::Completed
                        if node
                            .head
                            .as_ref()
                            .is_none_or(|head| !self.mode.compile_view().published.needs_writeback(head)) =>
                    {
                        true
                    }
                    _ => self
                        .latest_attempt(name)
                        .is_some_and(|e| self.is_standalone(e)),
                })
    }

    /// Pause and resume overwrite the Run phase. Look for settlement of this
    /// graph generation before classifying a new question on a different node.
    fn after_graph_delivery(&self) -> bool {
        if self.phase == RunPhase::Completed {
            return true;
        }
        if !self.only_standalone_work() {
            return false;
        }
        if !self.is_compile()
            && matches!(self.phase, RunPhase::Followup | RunPhase::NeedsAttention)
        {
            return true;
        }
        self.events
            .iter()
            .rev()
            .find_map(|event| match &event.kind {
                EventKind::Settled => Some(true),
                EventKind::Started { execution, .. } if !self.is_standalone(execution) => {
                    Some(false)
                }
                EventKind::GraphRevised { graph: Some(_), .. }
                | EventKind::ManualGraphRevised { .. }
                | EventKind::DraftEdited { .. } => Some(false),
                _ => None,
            })
            .unwrap_or(false)
    }

    pub(crate) fn message_intent(&self, node: &str) -> TurnIntent {
        let turn = &self.nodes[node];
        if turn.pending_intent() == TurnIntent::Standalone {
            return TurnIntent::Standalone;
        }
        let standalone = match turn.status {
            NodePhase::Completed => self.after_graph_delivery(),
            NodePhase::Failed | NodePhase::Running | NodePhase::Blocked if !turn.dependency_blocked() => self
                .latest_attempt(node)
                .is_some_and(|e| self.is_standalone(e)),
            _ => false,
        };
        TurnIntent::from_standalone(standalone)
    }
}
