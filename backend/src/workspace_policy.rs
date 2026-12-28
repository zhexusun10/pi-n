//! Per-node workspace placement, recovery and physical slot ownership.
use super::*;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum NodeUpdate {
    Followup,
    HistoryEdit,
}

impl Runtime {
    /// A delivered commit is already in source. Only a private history cut
    /// can explicitly pin an older input in place of that delivered result.
    pub(super) fn private_input_head<'a>(&self, node: &'a NodeState) -> Option<&'a str> {
        node.head.as_deref().filter(|head| {
            self.state.needs_writeback(head)
                || (node.edit_execution_id.is_some() && !head.is_empty())
        })
    }

    pub(super) fn validate_graph_turn_workspace(
        &self,
        id: &str,
        update: NodeUpdate,
    ) -> Result<(), String> {
        let repository = resolve_repository(
            &self.root,
            self.state.config.as_ref().ok_or("Missing config")?,
        )?;
        let node = &self.state.nodes[id];
        // A reopened graph can have new work but no longer own the previous
        // publication's shadow. Dispatch will capture source for this turn.
        if update == NodeUpdate::Followup
            && node.status == "completed"
            && node.head.is_some()
            && self.private_input_head(node).is_none()
        {
            return Ok(());
        }
        let private = self.batch_workspaces() && self.state.graph.nodes.iter()
            .find(|n| n.id == id).is_some_and(|n| self.dag_private_workspace(n));
        if private && !workspace::is_standard_git(&repository) {
            workspace::check_shadow_base(&repository, self.latest_source_head())?;
        }
        Ok(())
    }

    pub(crate) fn batch_workspaces(&self) -> bool {
        self.state.planner_workspaces()
    }

    /// Undelivered private work remains bound until publication or invalidation.
    pub(super) fn dag_private_workspace(&self, node: &Node) -> bool {
        node.isolated_workspace == Some(true)
            || self.state.nodes[&node.id]
                .head
                .as_ref()
                .is_some_and(|head| self.state.needs_writeback(head))
            || self.retained_private_continuation(&node.id).is_some()
    }

    /// Recycling a slot and visiting it with Planner are different rights.
    /// Retain failed partial work against allocation without hiding it from repair.
    pub(super) fn allocation_workspace_reserved(&self, path: &Path, owner: Option<&str>) -> bool {
        let feedback_senders = self.state.resolved_feedback_sender_ids();
        (self.batch_workspaces()
            && self.state.executions.iter().any(|execution| {
                // A manual resolution belongs to the pending retry. Protect
                // its directory from sibling handoffs until that node resumes.
                if execution.status == "resolved"
                    && !self.state.superseded_execution_ids.contains(&execution.id)
                {
                    return Some(execution.node.as_str()) != owner
                        && Self::same_workspace_path(Path::new(&execution.worktree), path)
                        && self
                            .state
                            .workspace_owner(execution)
                            .is_some_and(|e| e.id == execution.id)
                        && self
                            .retained_private_continuation(&execution.node)
                            .is_some_and(|e| e.id == execution.id);
                }
                // Superseding an unfinished attempt does not restore the seal
                // of the previous owner, even when it was the same node.
                if matches!(execution.status.as_str(), "failed" | "resolved")
                    && self.state.superseded_execution_ids.contains(&execution.id)
                    && Self::same_workspace_path(Path::new(&execution.worktree), path)
                    && self
                        .state.workspace_owner(execution)
                        .is_some_and(|e| e.id == execution.id)
                {
                    return true;
                }
                let is_latest_completed = execution.status == "completed"
                    && self
                        .state
                        .executions
                        .iter()
                        .rev()
                        .find(|candidate| {
                            candidate.node == execution.node
                                && candidate.status == "completed"
                                && !self.state.superseded_execution_ids.contains(&candidate.id)
                        })
                        .is_some_and(|latest| latest.id == execution.id);
                let unpublished_active = is_latest_completed
                    && execution.after.as_ref().is_some_and(|head| {
                        !head.is_empty()
                            && !self.state.published_heads.contains(head)
                            && (self.state.nodes.get(&execution.node).is_some_and(|node| {
                                node.status == "completed"
                                    || node.head.as_deref() == Some(head.as_str())
                            }) || feedback_senders.contains(execution.id.as_str()))
                    });
                (execution.status == "failed" || unpublished_active)
                    && Some(execution.node.as_str()) != owner
                    && !self.state.superseded_execution_ids.contains(&execution.id)
                    && self.state.nodes.get(&execution.node).is_some_and(|node| {
                        node.status != "completed" || execution.status == "completed"
                    })
                    && Self::same_workspace_path(Path::new(&execution.worktree), path)
                    // A sealed producer blocks recycling, not the last writer
                    // resuming its own checkout after a physical handoff. Moving
                    // that writer would break a fixed environment.
                    && !(unpublished_active && owner.is_some_and(|node| {
                        self.state.workspace_owner(execution).is_some_and(|current| {
                            current.node == node && current.status == "completed"
                                && !self.state.superseded_execution_ids.contains(&current.id)
                        })
                    }))
            }))
            || self.workspace_reserved(path, owner)
    }

    /// A failed private preparation whose conflict was subsequently resolved by
    /// a `merge:<node>` continuation. Returns the completed Merger execution so
    /// the node stays in that private workspace and starts from its resolved
    /// merge commit instead of re-checking out `base` and hitting the conflict again.
    pub(super) fn repaired_node_merger(&self, node: &str) -> Option<&Execution> {
        let state = self.state.nodes.get(node)?;
        if state.status != "dirty"
            || state.edit_execution_id.is_some()
            || state
                .feedback_continuation
                .as_ref()
                .is_some_and(|input| !input.dispatched)
            || state.feedback_workspace.is_some()
        {
            return None;
        }
        let previous = self.state.latest_attempt(node)?;
        if previous.status != "failed" {
            return None;
        }
        let repository = resolve_repository(&self.root, self.state.config.as_ref()?).ok()?;
        if Self::same_workspace_path(Path::new(&previous.worktree), &repository) {
            return None;
        }
        let merger_node = format!("merge:{node}");
        for event in self.state.events.iter().rev() {
            match &event.kind {
                EventKind::MergerFinished {
                    execution_id, head, ..
                } if !head.is_empty() => {
                    if let Some(merger) = self.state.mergers.iter().find(|item| {
                        item.id == *execution_id
                            && item.node == merger_node
                            && item.status == "completed"
                            && item.after.as_deref() == Some(head.as_str())
                            && Self::same_workspace_path(
                                Path::new(&item.worktree),
                                Path::new(&previous.worktree),
                            )
                    }) {
                        return Some(merger);
                    }
                }
                EventKind::Started { execution, .. } if execution.node == node => return None,
                EventKind::Failed { node: n, .. } if n == node => return None,
                EventKind::Finished { execution_id, .. }
                    if self
                        .state
                        .executions
                        .iter()
                        .any(|e| e.id == *execution_id && e.node == node) =>
                {
                    return None;
                }
                EventKind::WorkspaceResolved { nodes, .. }
                | EventKind::Invalidated { nodes, .. }
                | EventKind::ConversationEdited { nodes, .. }
                    if nodes.iter().any(|n| n == node) =>
                {
                    return None;
                }
                EventKind::GraphRevised { invalidated, .. }
                | EventKind::ManualGraphRevised { invalidated, .. }
                    if invalidated.iter().any(|n| n == node) =>
                {
                    return None;
                }
                _ => {}
            }
        }
        None
    }

    /// Failure, interruption and manual input resolution are not task results.
    fn unfinished_private_execution(&self, node: &str) -> Option<&Execution> {
        if !self.batch_workspaces() {
            return None;
        }
        let state = self.state.nodes.get(node)?;
        if state
            .feedback_continuation
            .as_ref()
            .is_some_and(|input| !input.dispatched)
        {
            return None; // old partial files were invalidated, only history survives
        }
        let previous = self.state.latest_attempt(node)?;
        let queued =
            state.continuation || (state.human_instruction && !state.pending_messages.is_empty());
        let repaired_merger = self.repaired_node_merger(node).is_some();
        let failed = previous.status == "failed"
            && (queued
                || repaired_merger
                || state.status == "failed"
                || (state.status == "blocked" && self.state.node_has_own_blocked_failure(node)));
        let resolved = previous.status == "resolved"
            && self
                .state
                .events
                .iter()
                .rev()
                .find_map(|event| match &event.kind {
                    EventKind::WorkspaceResolved {
                        execution_id, head, ..
                    } if execution_id == &previous.id => Some(head),
                    _ => None,
                })
                .is_some_and(|head| {
                    state.head.as_ref() == Some(head) && !self.state.published_heads.contains(head)
                });
        // Ordinary completed/running source nodes have no private recovery to
        // validate. Reject them before touching the source binding or paths.
        if state.edit_execution_id.is_some() || !(failed || resolved) {
            return None;
        }
        let repository = resolve_repository(&self.root, self.state.config.as_ref()?).ok()?;
        (!Self::same_workspace_path(Path::new(&previous.worktree), &repository)).then_some(previous)
    }

    /// Recovery and new human turns stay private, even with only one member
    /// left. A resolved input also needs its node task to finish before delivery.
    pub(super) fn retained_private_continuation(&self, node: &str) -> Option<&Execution> {
        let previous = self.unfinished_private_execution(node)?;
        let state = self.state.nodes.get(node)?;
        (state.continuation
            || (state.human_instruction && !state.pending_messages.is_empty())
            || previous.status == "resolved"
            || self.repaired_node_merger(node).is_some())
            .then_some(previous)
    }

    /// A retained unfinished writer may run beside an already-started handoff
    /// only when neither its directory nor its execution is a publication input.
    /// Completed inputs, recovery capture, history edits and source writers stay
    /// behind the publication barrier. No isolation decision is made here.
    pub(super) fn private_continuation_during_publication(&self, node: &str) -> bool {
        self.unfinished_private_execution(node)
            .is_some_and(|previous| self.state.retry_during_publication(previous))
    }

    pub(super) fn private_continuation_clear_of(&self, node: &str, heads: &[String]) -> bool {
        self.unfinished_private_execution(node)
            .is_some_and(|previous| self.state.prepared_retry_clear_of(previous, heads, &[]))
    }

    pub(super) fn has_private_input(&self, parents: &[String]) -> bool {
        parents.iter().any(|parent| {
            self.state.nodes[parent].head.as_ref().is_some_and(|head| self.state.needs_writeback(head))
        })
    }

    /// This gates physical handoff, not dispatch. A reviewer can consume
    /// an unpublished seal, but cannot borrow its target's live checkout.
    pub(super) fn private_pipeline_candidate(&self, id: &str, parents: &[String]) -> bool {
        let node = &self.state.nodes[id];
        node.status == "waiting"
            && !node.continuation
            && !node.human_instruction
            && node.feedback_continuation.is_none()
            && node.edit_execution_id.is_none()
            && self.has_private_input(parents)
            && !self.state.graph.edges.iter().any(|edge| edge.feedback && edge.from == id)
    }

    pub(super) fn private_recovery_available(&self, ready: &[Node]) -> Result<bool, String> {
        for node in ready {
            if let Some(previous) = self.retained_private_continuation(&node.id) {
                if self
                    .state.workspace_owner(previous)
                    .is_none_or(|owner| owner.id != previous.id)
                {
                    return Err("Retained unfinished workspace was reassigned; refusing to resume another execution's files".into());
                }
                if self.path_is_running(Path::new(&previous.worktree)) {
                    return Ok(false);
                }
            }
        }
        Ok(true)
    }

    pub(super) fn include_pending_result(&self, heads: &mut BTreeSet<String>) {
        // A business entry is a separate writer: its accepted result advances
        // current code without rewriting any node execution's historical `after`.
        if let Some(result) = self
            .state
            .result_execution
            .as_ref()
            .filter(|execution| execution.status == "completed")
            .and_then(|execution| execution.result.as_ref())
        {
            let head = &result.code_ref;
            if !head.is_empty()
                && self.state.published_head.as_ref() != Some(head)
                && !self.state.published_heads.contains(head)
            {
                heads.insert(head.clone());
            }
        }
    }
}
