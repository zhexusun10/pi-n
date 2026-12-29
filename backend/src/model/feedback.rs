//! Reconcile applied DAG verdicts with the execution identities kept by a revision.
use super::*;

/// Only DAG verdicts spend feedback budget or pin a reviewer's private input.
/// Keep the flattened V1 field names stable for checkpoints.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct FeedbackState {
    #[serde(rename = "feedbackDependencies", default, skip_serializing_if = "BTreeMap::is_empty")]
    pub dependencies: BTreeMap<String, BTreeSet<String>>,
    #[serde(rename = "feedbackCounts")]
    pub counts: BTreeMap<String, usize>,
    #[serde(rename = "pendingFeedback", default, skip_serializing_if = "Vec::is_empty")]
    pub pending: Vec<PendingFeedback>,
}

impl FeedbackState {
    pub(super) fn queue(&mut self, feedback: &PendingFeedback) {
        if !self.pending.iter().any(|item| item.execution_id == feedback.execution_id) {
            self.pending.push(feedback.clone());
        }
    }

    pub(super) fn resolve(&mut self, execution_id: &str) {
        self.pending.retain(|item| item.execution_id != execution_id);
    }

    pub(super) fn verdict(&mut self, from: &str, to: &str, accepted: bool) {
        if !accepted {
            *self.counts.entry(feedback_key(from, to)).or_default() += 1;
        }
    }
}

/// Positions refer to the immutable execution list for this one projection.
/// A Planner preview need not clone the Run, transcript or queued images.
#[derive(Default)]
struct WithdrawalPlan {
    changes: BTreeMap<String, Restoration>,
    abandoned: Vec<String>,
}

pub(crate) enum FeedbackPreview<'a> {
    Waiting,
    Completed(&'a Execution),
}

struct Restoration {
    anchor: Option<usize>,
    next: AfterWithdrawal,
}

enum AfterWithdrawal {
    Repair(String),
    Restart,
    Followup,
    Completed,
}

impl Restoration {
    fn new(node: &NodeState, previous: Option<(usize, &Execution)>, remaining: Option<String>) -> Self {
        let next = if let Some(instruction) = remaining {
            AfterWithdrawal::Repair(instruction)
        } else if previous.is_none_or(|(_, e)| e.after.is_none()) {
            AfterWithdrawal::Restart
        } else if node.pending_messages.is_empty() && node.feedback_claims.is_empty() {
            AfterWithdrawal::Completed
        } else {
            AfterWithdrawal::Followup
        };
        Self { anchor: previous.map(|(i, _)| i), next }
    }

    fn retains_result(&self) -> bool {
        matches!(self.next, AfterWithdrawal::Completed | AfterWithdrawal::Followup)
    }
}

impl NodeState {
    /// Executions are appended at Started. Every pinned reviewer ran after
    /// the result it reviewed and before the first repair attempt. Even a
    /// superseded repair spent its round, so stop at any target execution.
    pub(super) fn refund_unstarted_feedback(
        &self,
        target: &str,
        executions: &[Execution],
        counts: &mut BTreeMap<String, usize>,
        withdrawn: impl Fn(&str) -> bool,
    ) {
        if self.feedback_inputs.is_empty() {
            return;
        }
        for sender in executions.iter().rev().take_while(|e| e.node != target) {
            if !self.feedback_inputs.contains_key(&sender.id) || !withdrawn(&sender.id) {
                continue;
            }
            let key = feedback_key(&sender.node, target);
            if let Some(count) = counts.get_mut(&key) {
                if *count > 1 {
                    *count -= 1;
                } else {
                    counts.remove(&key);
                }
            }
        }
    }

    /// A withdrawn repair's bound prompt includes obsolete reviewer text.
    /// Restore only its undelivered user turns, before any later messages.
    pub(super) fn restore_feedback_claims(&mut self) {
        if !self.feedback_claims.is_empty() {
            self.feedback_claims.append(&mut self.pending_messages);
            self.pending_messages = std::mem::take(&mut self.feedback_claims);
        }
    }

    pub(super) fn clear_feedback_inputs(&mut self) {
        self.feedback_inputs.clear();
        self.feedback_parts.clear();
        self.feedback_claims.clear();
    }

    pub(super) fn bind_feedback_inputs(&mut self, input: &FeedbackWorkspace) {
        for (index, source) in input.sources().enumerate() {
            if let Some(&bytes) = input.instruction_lengths.get(index) {
                self.feedback_parts
                    .push((source.source_execution_id.clone(), bytes));
            }
            self.feedback_inputs
                .insert(source.source_execution_id, source.head);
        }
    }

    /// This is restoration evidence, not dispatch permission. A follow-up
    /// keeps its prior result until Finished compares the new output.
    pub(super) fn retains_graph_result(&self) -> bool {
        self.status == NodePhase::Completed || self.baseline_head.is_some()
    }

    /// The repair owner and its provisional rechecks return to their own
    /// last result. A remaining review still owns its original instructions.
    fn restore_after_withdrawal(&mut self, previous: Option<&Execution>, next: AfterWithdrawal) {
        self.head = previous.and_then(|e| e.after.clone());
        self.result = previous.and_then(|e| e.result.clone());
        self.error = None;
        self.failure_kind = None;
        self.baseline_head = None;
        self.status = NodePhase::Dirty;
        if let AfterWithdrawal::Repair(instruction) = next {
            self.restore_feedback_claims();
            self.turn.retry(self.turn.intent(), SessionMode::Prompt);
            self.instruction = instruction;
            return;
        }
        self.clear_turn_directive();
        if matches!(next, AfterWithdrawal::Completed) {
            self.status = NodePhase::Completed;
        } else if matches!(next, AfterWithdrawal::Followup) {
            self.turn.followup();
            self.baseline_head = self.head.clone();
        }
    }

    /// Keep the original application order. Never parse separators in model text
    /// or let an older, unpartitioned prompt carry a withdrawn review forward.
    fn remaining_feedback(&self, retired: &BTreeSet<&str>) -> Option<String> {
        if self.feedback_parts.len() != self.feedback_inputs.len() {
            return None;
        }
        let mut rest = self.instruction.as_str();
        let mut kept = Vec::new();
        for (index, (id, bytes)) in self.feedback_parts.iter().enumerate() {
            if index > 0 {
                rest = rest.strip_prefix("\n\n")?;
            }
            let (part, tail) = rest.split_at_checked(*bytes)?;
            if !retired.contains(id.as_str()) {
                kept.push(part);
            }
            rest = tail;
        }
        (rest.is_empty() && !kept.is_empty()).then(|| kept.join("\n\n"))
    }
}

impl Snapshot {
    fn claim_owners(
        &self,
        released: impl Fn(&String, &NodeState) -> bool,
    ) -> Vec<&Execution> {
        self.nodes.iter()
            .filter(|(name, node)| !node.feedback_claims.is_empty() && released(name, node))
            .filter_map(|(name, _)| self.latest_attempt(name))
            .collect()
    }

    pub(crate) fn followup_claims(&self, producer: &str, head: &str) -> Vec<&Execution> {
        let Some(scope) = self.changed_dependents(producer, head) else {
            return Vec::new();
        };
        self.claim_owners(|name, _| scope.contains(name))
    }

    /// Identify claims that an invalidation can put back in the queue.
    /// A removed reviewer can withdraw a repair even when its upstream
    /// target is outside the graph revision's downstream invalidation set.
    pub(crate) fn restoring_claims(&self, event: &EventKind) -> Vec<&Execution> {
        let (scope, retained, revision) = match event {
            EventKind::ConversationEdited { target, nodes, from_execution_id, .. } => {
                // The edited conversation is cut, not replayed. But retiring
                // its verdict can restore claims on a different repair owner.
                if !self.nodes.values().any(|node| {
                    !node.feedback_claims.is_empty() && !node.feedback_inputs.is_empty()
                }) {
                    return Vec::new();
                }
                let Some((_, retired)) = self.edit_branch(target, from_execution_id, nodes) else {
                    return Vec::new();
                };
                return self.claim_owners(|name, node| {
                    !nodes.contains(name)
                        && retired.iter().any(|id| node.feedback_inputs.contains_key(id))
                });
            }
            EventKind::Invalidated { nodes, target, source_direct: false, .. } =>
                (nodes, Some(target), None),
            EventKind::GraphRevised { graph, invalidated, .. } =>
                (invalidated, None, graph.as_ref()),
            EventKind::ManualGraphRevised { graph, invalidated, .. }
            | EventKind::DraftEdited { graph, invalidated: Some(invalidated), .. } =>
                (invalidated, None, Some(graph)),
            _ => return Vec::new(),
        };
        self.claim_owners(|name, node| {
            if retained == Some(name) {
                return false;
            }
            scope.contains(name) || revision.is_some_and(|graph| node.feedback_inputs.keys().any(|id| {
                self.turn_execution(id).is_some_and(|source| {
                    scope.contains(&source.node) || !graph.nodes.iter().any(|n| n.id == source.node)
                })
            }))
        })
    }

    /// A private repair can include files from a reverse edge, even though
    /// publication only names the repaired head. Preserve those origins on
    /// later edits of the same unpublished result as well.
    pub(super) fn record_feedback_dependencies(&mut self, node: &str, head: &str) {
        if !self.is_compile() || head.is_empty() {
            return;
        }
        let Some(state) = self.nodes.get(node) else {
            return;
        };
        if state.feedback_inputs.is_empty() && self.mode.compile_view().feedback.dependencies.is_empty() {
            return;
        }
        let mut senders = BTreeSet::new();
        for (id, input) in &state.feedback_inputs {
            if !input.is_empty() && !self.mode.compile_view().published.heads.contains(input) {
                senders.insert(id.clone());
            }
        }
        for input in state.head.iter().chain(state.feedback_inputs.values()) {
            if let Some(inherited) = self.mode.compile_view().feedback.dependencies.get(input) {
                senders.extend(inherited.iter().cloned());
            }
        }
        if !senders.is_empty() {
            self.mode.compile_mut().feedback.dependencies
                .entry(head.to_owned())
                .or_default()
                .extend(senders);
        }
    }

    /// A revision retires the affected writers, including removed nodes.
    /// Unaffected nodes retain their parents, so their existing topological
    /// order is also valid for preview. Only commit may refund or requeue.
    pub(crate) fn preview_feedback_withdrawals(
        &self, affected: &BTreeSet<String>,
    ) -> BTreeMap<String, FeedbackPreview<'_>> {
        if affected.is_empty() || !self.nodes.values().any(|n| !n.feedback_inputs.is_empty()) {
            return BTreeMap::new();
        }
        let retired = self.superseded_execution_ids.iter().map(String::as_str)
            .chain(self.executions.iter().filter(|e| affected.contains(&e.node)).map(|e| e.id.as_str()))
            .collect();
        self.plan_withdrawals(&retired, affected).changes.into_iter().map(|(name, change)| {
            let status = match (change.next, change.anchor) {
                (AfterWithdrawal::Completed, Some(i)) => FeedbackPreview::Completed(&self.executions[i]),
                _ => FeedbackPreview::Waiting,
            };
            (name, status)
        }).collect()
    }

    pub(super) fn reconcile_feedback_inputs(&mut self) {
        if self.superseded_execution_ids.is_empty()
            || !self.nodes.values().any(|node| !node.feedback_inputs.is_empty())
        {
            return;
        }
        let retired = self.superseded_execution_ids.iter().map(String::as_str).collect();
        let plan = self.plan_withdrawals(&retired, &BTreeSet::new());
        for (name, change) in plan.changes {
            let node = self.nodes.get_mut(&name).unwrap();
            let partial = matches!(change.next, AfterWithdrawal::Repair(_));
            node.refund_unstarted_feedback(
                &name, &self.executions, &mut self.mode.compile_mut().feedback.counts,
                |id| !partial || retired.contains(id),
            );
            if partial {
                node.feedback_inputs.retain(|id, _| !retired.contains(id.as_str()));
                node.feedback_parts.retain(|(id, _)| !retired.contains(id.as_str()));
            }
            node.restore_after_withdrawal(change.anchor.map(|i| &self.executions[i]), change.next);
        }
        self.superseded_execution_ids.extend(plan.abandoned);
    }

    /// Reviewers are downstream of their repair target. The forward
    /// revision delta alone cannot account for a withdrawn reverse input.
    fn plan_withdrawals(
        &self, retired: &BTreeSet<&str>, affected: &BTreeSet<String>,
    ) -> WithdrawalPlan {
        let mut plan = WithdrawalPlan::default();
        let mut withdrawn = BTreeSet::new();
        // Commit waits for affected writers. A preview can arrive before
        // they drain: a live repair is neither failed nor safe to abandon.
        let live = self.occupied_nodes();
        let targets: BTreeSet<_> = self.nodes.iter()
            .filter(|(name, node)| {
                !affected.contains(*name) && !live.contains(name.as_str())
                    && node.feedback_inputs.keys().any(|id| retired.contains(id.as_str()))
            })
            .map(|(name, _)| name.as_str())
            .collect();
        if targets.is_empty() {
            return plan;
        }

        // Index just the last surviving result and the exact recheck anchors.
        // read_graph runs under the Run lock; never rescan the execution log
        // per downstream node on a wide graph.
        let mut previous = BTreeMap::new();
        let mut started = BTreeSet::new();
        let mut anchors = BTreeMap::new();
        for (index, attempt) in self.executions.iter().enumerate().rev() {
            let name = attempt.node.as_str();
            let superseded = retired.contains(attempt.id.as_str());
            let completed = !superseded && attempt.status == "completed";
            if completed && self.nodes.get(name).and_then(|n| n.turn.feedback_continuation())
                .is_some_and(|recheck| recheck.anchor_execution_id == attempt.id)
            {
                anchors.insert(name, (index, attempt));
            }
            if !targets.contains(name) || previous.contains_key(name) {
                continue;
            }
            if completed {
                previous.insert(name, (index, attempt));
            } else {
                // Even a superseded repair may have written files. Never
                // restore its consumers or reuse a partially composed slot.
                started.insert(name);
                if !superseded {
                    plan.abandoned.push(attempt.id.clone());
                }
            }
        }
        for target in targets {
            let node = &self.nodes[target];
            let change = Restoration::new(node, previous.get(target).copied(), node.remaining_feedback(retired));
            if !started.contains(target) && change.retains_result() {
                withdrawn.insert(target);
            }
            plan.changes.insert(target.to_owned(), change);
        }
        if withdrawn.is_empty() {
            return plan;
        }

        // Walk parents first. A join can retain its result through an
        // ordinary question, but not through an outstanding repair.
        let compiled = self.compiled_graph();
        let scope = compiled.child_index().reachable(withdrawn);
        for name in compiled.plan().into_iter().flat_map(|p| p.execution_batches.iter().flatten()) {
            let node = &self.nodes[name];
            let Some(recheck) = node.turn.feedback_continuation() else { continue };
            if !node.turn.has_completed_anchor() || node.status != NodePhase::Dirty || recheck.dispatched
                || !scope.contains(name) || affected.contains(name)
                || compiled.parents(name).iter().any(|p| {
                    let p = p.as_str();
                    affected.contains(p) || !plan.changes.get(p).map_or_else(
                        || self.nodes[p].retains_graph_result(), Restoration::retains_result,
                    )
                })
            {
                continue;
            }
            if let Some(&anchor) = anchors.get(name.as_str()) {
                plan.changes.insert(name.clone(), Restoration::new(node, Some(anchor), None));
            }
        }
        plan
    }
}
