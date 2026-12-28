//! Reconcile applied DAG verdicts with the execution identities kept by a revision.
use super::*;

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
        if head.is_empty() {
            return;
        }
        let Some(state) = self.nodes.get(node) else {
            return;
        };
        if state.feedback_inputs.is_empty() && self.feedback_dependencies.is_empty() {
            return;
        }
        let mut senders = BTreeSet::new();
        for (id, input) in &state.feedback_inputs {
            if !input.is_empty() && !self.published_heads.contains(input) {
                senders.insert(id.clone());
            }
        }
        for input in state.head.iter().chain(state.feedback_inputs.values()) {
            if let Some(inherited) = self.feedback_dependencies.get(input) {
                senders.extend(inherited.iter().cloned());
            }
        }
        if !senders.is_empty() {
            self.feedback_dependencies
                .entry(head.to_owned())
                .or_default()
                .extend(senders);
        }
    }

    /// Reviewers are downstream in the dependency graph. Removing or retasking
    /// one therefore does not invalidate its upstream target in RevisionDelta.
    /// Retract only outstanding repairs, never previously completed work.
    pub(super) fn reconcile_feedback_inputs(&mut self) {
        if self.superseded_execution_ids.is_empty()
            || !self
                .nodes
                .values()
                .any(|node| !node.feedback_inputs.is_empty())
        {
            return;
        }
        let retired: BTreeSet<_> = self
            .superseded_execution_ids
            .iter()
            .map(String::as_str)
            .collect();
        let mut abandoned = Vec::new();
        let mut withdrawn = BTreeSet::new();
        for (target, node) in &mut self.nodes {
            if !node
                .feedback_inputs
                .keys()
                .any(|id| retired.contains(id.as_str()))
            {
                continue;
            }

            // A failed or manually resolved repair may already have composed
            // the withdrawn files. Never retry that slot or its bound prompt.
            let mut previous = None;
            let mut started = false;
            for attempt in self
                .executions
                .iter()
                .rev()
                .filter(|e| e.node == *target)
            {
                let superseded = retired.contains(attempt.id.as_str());
                if !superseded && attempt.status == "completed" {
                    previous = Some(attempt);
                    break;
                }
                // An earlier revision may already have retired this repair.
                // Its writes still rule out restoring old downstream results.
                started = true;
                if !superseded {
                    abandoned.push(attempt.id.clone());
                }
            }
            let remaining = node.remaining_feedback(&retired);
            node.refund_unstarted_feedback(
                target,
                &self.executions,
                &mut self.feedback_counts,
                |id| remaining.is_none() || retired.contains(id),
            );
            node.head = previous.and_then(|e| e.after.clone());
            node.result = previous.and_then(|e| e.result.clone());
            node.baseline_head = None;
            node.error = None;
            node.failure_kind = None;
            node.continuation = false;
            if let Some(instruction) = remaining {
                node.restore_feedback_claims();
                node.feedback_inputs
                    .retain(|id, _| !retired.contains(id.as_str()));
                node.feedback_parts
                    .retain(|(id, _)| !retired.contains(id.as_str()));
                node.instruction = instruction;
                node.status = "dirty".into();
            } else {
                node.clear_turn_directive();
                if node.head.is_some() && node.pending_messages.is_empty() {
                    node.status = "completed".into();
                    if !started {
                        withdrawn.insert(target.clone());
                    }
                } else {
                    // User messages queued behind a verdict still own their turn.
                    node.human_instruction = node.head.is_some();
                    node.baseline_head = node.head.clone();
                    node.status = "dirty".into();
                }
            }
        }
        self.superseded_execution_ids.extend(abandoned);
        if !withdrawn.is_empty() {
            self.restore_withdrawn_rechecks(&withdrawn);
        }
    }

    /// A recheck is provisional until the repair runs. Walk parents first so
    /// a join cannot regain a result while a different input is still dirty.
    fn restore_withdrawn_rechecks(&mut self, withdrawn: &BTreeSet<String>) {
        // The notice names the most recent repair, which need not be the
        // last one withdrawn. Check all descendants of the released inputs.
        let scope = crate::compiler::DependencyIndex::children(&self.graph)
            .reachable(withdrawn.iter().map(String::as_str));
        let parents = crate::compiler::DependencyIndex::parents(&self.graph);
        for name in self
            .plan
            .iter()
            .flat_map(|p| p.execution_batches.iter().flatten())
        {
            let node = &self.nodes[name];
            let Some(recheck) = &node.feedback_continuation else {
                continue;
            };
            if !node.feedback_was_completed
                || node.status != "dirty"
                || recheck.dispatched
                || !scope.contains(name)
                || parents
                    .neighbors(name)
                    .iter()
                    .any(|&p| self.nodes[p].status != "completed")
            {
                continue;
            }
            let Some(anchor) = self.executions.iter().rev().find(|e| {
                e.id == recheck.anchor_execution_id
                    && e.node == *name
                    && e.status == "completed"
                    && !self.superseded_execution_ids.contains(&e.id)
            }) else {
                continue;
            };
            let node = self.nodes.get_mut(name).unwrap();
            node.clear_turn_directive();
            node.head = anchor.after.clone();
            node.result = anchor.result.clone();
            node.failure_kind = None;
            if node.pending_messages.is_empty() {
                node.status = "completed".into();
            } else {
                // Only the user turn remains. Compare its result as usual.
                node.human_instruction = true;
                node.baseline_head = node.head.clone();
            }
        }
    }
}
