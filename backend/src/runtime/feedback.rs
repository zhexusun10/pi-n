//! Runtime feedback operations.
use super::*;

impl Runtime {
    pub fn apply_feedback(&mut self, from: &str, output: &str) -> Result<(), String> {
        let source = self
            .state
            .executions
            .iter()
            .rev()
            .find(|execution| {
                execution.node == from
                    && execution.status == "completed"
                    && !self.state.superseded_execution_ids.contains(&execution.id)
            })
            .ok_or("Feedback source has no completed execution")?;
        if self.state.is_standalone(source) {
            return Ok(());
        }
        let accepted = !engine::feedback(output)?;
        if self.state.events.iter().any(|event| matches!(&event.kind, EventKind::FeedbackResolved { execution_id, .. } if execution_id == &source.id)) {
            return Ok(());
        }
        let pending = if let Some(pending) = self
            .state
            .pending_feedback
            .iter()
            .find(|pending| pending.execution_id == source.id)
        {
            pending.clone()
        } else {
            let edge = self
                .state
                .graph
                .edges
                .iter()
                .find(|edge| edge.feedback && edge.from == from)
                .ok_or("No feedback edge")?;
            let target = &self.state.nodes[&edge.to];
            PendingFeedback {
                execution_id: source.id.clone(),
                from: from.into(),
                to: edge.to.clone(),
                source_head: source
                    .after
                    .clone()
                    .ok_or("Feedback source has no result")?,
                target_head: target.head.clone(),
                target_revision: target.revision,
                target_execution_id: self
                    .reviewed_execution(&source.id, &edge.to)
                    .map(|target| target.id.clone()),
                accepted,
                output_offset: 0,
                output_bytes: output.len(),
            }
        };
        self.resolve_feedback(&pending, Some(output))
    }

    pub(crate) fn drain_feedback(&mut self) -> Result<(), String> {
        for pending in self.state.pending_feedback.clone() {
            self.resolve_feedback(&pending, None)?;
        }
        Ok(())
    }

    /// Executions are appended in dispatch order. Pin the target that existed
    /// when this sender started, not its movable head after directory handoff.
    pub(super) fn reviewed_execution(&self, source: &str, target: &str) -> Option<&Execution> {
        let index = self
            .state
            .executions
            .iter()
            .position(|execution| execution.id == source)?;
        self.state.executions[..index]
            .iter()
            .rev()
            .find(|execution| {
                execution.node == target
                    && execution.status == "completed"
                    && execution.completed_at.is_some()
                    && !self.state.superseded_execution_ids.contains(&execution.id)
            })
    }

    pub(super) fn feedback_request_is_current(&self, pending: &PendingFeedback) -> bool {
        self.state
            .graph
            .edges
            .iter()
            .any(|edge| edge.feedback && edge.from == pending.from && edge.to == pending.to)
            && self.state.nodes.get(&pending.from).is_some_and(|node| {
                node.status == "completed" && node.head.as_deref() == Some(&pending.source_head)
            })
            && self.state.nodes.get(&pending.to).is_some_and(|node| {
                node.revision == pending.target_revision
                    && pending.target_execution_id.as_ref().is_some_and(|id| {
                        node.status == "completed"
                            && self
                                .latest_node_execution(&pending.to)
                                .is_some_and(|execution| {
                                    execution.id == *id && execution.status == "completed"
                                })
                    })
            })
            && !self
                .state
                .superseded_execution_ids
                .contains(&pending.execution_id)
    }

    fn resolve_feedback(
        &mut self,
        pending: &PendingFeedback,
        output: Option<&str>,
    ) -> Result<(), String> {
        // drain_feedback iterates a snapshot; a previous batch may already have
        // resolved this entry. Never invalidate or consume its budget twice.
        if self.state.events.iter().any(|event| matches!(&event.kind,
            EventKind::FeedbackResolved { execution_id, .. } if execution_id == &pending.execution_id)) {
            return Ok(());
        }
        if !self.feedback_request_is_current(pending) {
            return self.emit(EventKind::FeedbackResolved {
                execution_id: pending.execution_id.clone(),
                disposition: "superseded".into(),
            });
        }
        let mut batch = self
            .state
            .pending_feedback
            .iter()
            .filter(|candidate| {
                candidate.execution_id == pending.execution_id
                    || candidate.to == pending.to
                        && candidate.target_execution_id == pending.target_execution_id
                        && candidate.target_revision == pending.target_revision
                        && self.feedback_request_is_current(candidate)
            })
            .cloned()
            .collect::<Vec<_>>();
        if !batch
            .iter()
            .any(|candidate| candidate.execution_id == pending.execution_id)
        {
            batch.push(pending.clone());
        }
        // A verdict that will apply makes every running execution in its scope
        // doomed: the repair recomputes them from the target's corrected
        // result. Stop them now instead of letting them finish into a
        // discarded result. Their failures settle on the driver before the
        // next pass re-runs this resolution, so the settle barrier below then
        // holds nothing and the repair dispatches immediately.
        let mut doomed = BTreeSet::new();
        for member in &batch {
            // Only a <FEEDBACK> verdict invalidates its scope; an <ACCEPT>
            // leaves every running result valid and must not stop anything.
            if !member.accepted {
                doomed.extend(self.feedback_scope(&member.from));
            }
        }
        // An in-flight handoff must keep its producers until its exact
        // receipt commits. Other branches may resolve feedback independently.
        if !doomed.is_empty()
            && self.state.batch_handoff.is_some()
            && self.state.publication.as_ref().is_some_and(|publication| {
                self.state.executions.iter().any(|e| {
                    doomed.contains(&e.node)
                        && e.after
                            .as_ref()
                            .is_some_and(|head| publication.heads.contains(head))
                })
            })
        {
            return Ok(());
        }
        let stopped: Vec<(String, String)> = if doomed.is_empty() {
            Vec::new()
        } else {
            self.state
                .executions
                .iter()
                .filter(|execution| {
                    execution.status == "running" && doomed.contains(&execution.node)
                })
                .map(|execution| (execution.node.clone(), execution.id.clone()))
                .collect()
        };
        let stopped_mergers: Vec<(String, String)> = if doomed.is_empty() {
            Vec::new()
        } else {
            self.state
                .mergers
                .iter()
                .filter(|merger| {
                    merger.status == "running"
                        && merger
                            .node
                            .strip_prefix("merge:")
                            .is_some_and(|target| doomed.contains(target))
                })
                .map(|merger| (merger.node.clone(), merger.id.clone()))
                .collect()
        };
        if !stopped.is_empty() || !stopped_mergers.is_empty() {
            for (node, execution_id) in &stopped {
                eprintln!(
                    "[Pi^n] [Feedback] Stopping node '{node}': a queued <FEEDBACK> verdict invalidates its in-flight result",
                );
                crate::process_control::stop_owner(&crate::process_control::execution_owner(
                    &self.state.run_id,
                    node,
                    execution_id,
                ))?;
            }
            for (merger_node, merger_id) in &stopped_mergers {
                eprintln!(
                    "[Pi^n] [Feedback] Stopping merger '{merger_node}': a queued <FEEDBACK> verdict invalidates its in-flight resolution",
                );
                crate::process_control::stop_merger(merger_id)?;
            }
            return Ok(());
        }
        // Only already-dispatched work can hold this barrier when a verdict
        // will actually invalidate its scope. Pure acceptances and exhausted
        // verdicts invalidate nothing and must resolve immediately rather than
        // blocking ready descendants behind unrelated running siblings.
        if !doomed.is_empty()
            && batch
                .iter()
                .any(|candidate| self.feedback_source_busy(&candidate.from))
        {
            return Ok(());
        }
        // Legacy delivery releases a whole batch. DAG feedback only waits for
        // writers in the invalidated scope above, never for unrelated peers.
        if !doomed.is_empty()
            && !self.state.private_batch.is_empty()
            && !self.state.planner_workspaces()
        {
            let mut rework = doomed;
            for other in &self.state.pending_feedback {
                if !other.accepted
                    && other.to != pending.to
                    && self.feedback_request_is_current(other)
                {
                    rework.extend(self.feedback_scope(&other.from));
                }
            }
            if self.state.private_batch.iter().any(|id| {
                !rework.contains(id)
                    && self
                        .state
                        .nodes
                        .get(id)
                        .is_some_and(|node| node.status != "completed")
            }) {
                return Ok(());
            }
        }
        let mut events = Vec::new();
        let mut instructions = Vec::new();
        let mut sources = Vec::new();
        let mut applied_senders = BTreeSet::new();
        for member in &batch {
            let edge = self
                .state
                .graph
                .edges
                .iter()
                .find(|edge| edge.feedback && edge.from == member.from && edge.to == member.to)
                .ok_or("No feedback edge")?;
            let disposition;
            if !member.accepted && !self.feedback_budget_available(edge) {
                disposition = "exhausted";
                events.push(EventKind::FeedbackExhausted {
                    from: member.from.clone(),
                    to: member.to.clone(),
                    execution_id: member.execution_id.clone(),
                    count: self
                        .state
                        .feedback_counts
                        .get(&crate::model::feedback_key(&member.from, &member.to))
                        .copied()
                        .unwrap_or(0),
                    limit: self
                        .state
                        .config
                        .as_ref()
                        .ok_or("Missing config")?
                        .max_feedback
                        .min(MAX_FEEDBACK),
                });
            } else {
                disposition = if member.accepted {
                    "accepted"
                } else {
                    "applied"
                };
                events.push(EventKind::Feedback {
                    from: member.from.clone(),
                    to: member.to.clone(),
                    accepted: member.accepted,
                });
                if !member.accepted {
                    let stored;
                    let current = output.filter(|_| member.execution_id == pending.execution_id);
                    let text = if let Some(current) = current {
                        current
                    } else {
                        stored = self
                            .store
                            .execution_log_page(
                                &self.state.run_id,
                                &member.execution_id,
                                member.output_offset,
                                member.output_bytes,
                            )?
                            .content;
                        if stored.len() != member.output_bytes {
                            return Err("Feedback output range is incomplete".into());
                        }
                        &stored
                    };
                    let body = engine::feedback_body(text)?;
                    let source = self
                        .state
                        .executions
                        .iter()
                        .find(|execution| execution.id == member.execution_id)
                        .ok_or("Missing feedback execution")?;
                    instructions.push(format!("Feedback:\n{body}"));
                    applied_senders.insert(member.from.clone());
                    sources.push(FeedbackSource {
                        source_execution_id: source.id.clone(),
                        worktree: source.worktree.clone(),
                        head: member.source_head.clone(),
                    });
                }
            }
            events.push(EventKind::FeedbackResolved {
                execution_id: member.execution_id.clone(),
                disposition: disposition.into(),
            });
        }
        if !sources.is_empty() {
            let source = sources.remove(0);
            let target = self
                .state
                .executions
                .iter()
                .rev()
                .find(|execution| {
                    execution.node == pending.to
                        && execution.completed_at.is_some()
                        && pending
                            .target_execution_id
                            .as_ref()
                            .is_some_and(|id| execution.id == *id)
                })
                .ok_or("Missing feedback target session")?;
            // Only applied verdicts contribute inputs. DAGs consume the
            // sealed commits; legacy batches publish before every repair.
            let bind_inputs = !self.batch_workspaces() || self.state.planner_workspaces();
            let scope = downstream(&self.state.graph, &pending.to);
            // A late session append can win after the worker settled. Commit
            // that observation with invalidation so replay never reads files
            // and cannot both inherit and enqueue the same user turn.
            for name in &scope {
                if name == &pending.to || self.state.nodes[name].feedback_claims.is_empty() {
                    continue;
                }
                if let Some(attempt) = self.state.latest_attempt(name) {
                    if self.input_was_unread(attempt) && !self.prepared_input_unread(attempt)? {
                        events.push(EventKind::NodeInputDelivered {
                            execution_id: attempt.id.clone(),
                        });
                    }
                }
            }
            events.push(EventKind::Invalidated {
                nodes: scope.into_iter().collect(),
                target: pending.to.clone(),
                instruction: instructions.join("\n\n"),
                literal_slash: false,
                human: false,
                request_id: None,
                images: None,
                workspace: bind_inputs.then_some(FeedbackWorkspace {
                    source_execution_id: source.source_execution_id,
                    target_execution_id: target.id.clone(),
                    worktree: source.worktree,
                    head: source.head,
                    additional_sources: sources,
                    instruction_lengths: if self.state.planner_workspaces()
                        && instructions.len() > 1
                    {
                        instructions.iter().map(String::len).collect()
                    } else {
                        Vec::new()
                    },
                }),
                shared_workspace: false,
                source_direct: false,
            });
        }
        if !applied_senders.is_empty() {
            events.extend(self.feedback_continuations(&pending.to, &applied_senders));
        }
        // Pin all inputs and conversation anchors, consume per-edge budgets,
        // remove all requests and invalidate once in one transaction. Restart
        // cannot split the batch.
        self.emit_outputs(events)
    }
}

impl Runtime {
    fn feedback_budget_available(&self, edge: &Edge) -> bool {
        let limit = self
            .state
            .config
            .as_ref()
            .map(|config| config.max_feedback.min(MAX_FEEDBACK))
            .unwrap_or(0);
        self.state
            .feedback_counts
            .get(&crate::model::feedback_key(&edge.from, &edge.to))
            .copied()
            .unwrap_or(0)
            < limit
    }

    /// A feedback verdict can only invalidate the target and its dependency
    /// descendants while budget remains. A shared ancestor's other branches
    /// are safe to schedule, and an exhausted edge cannot invalidate anything.
    fn feedback_scope(&self, source: &str) -> BTreeSet<String> {
        self.state
            .graph
            .edges
            .iter()
            .filter(|edge| {
                edge.feedback && edge.from == source && self.feedback_budget_available(edge)
            })
            .flat_map(|edge| downstream(&self.state.graph, &edge.to))
            .collect()
    }

    pub(super) fn feedback_interrupts(&self, node: &str) -> bool {
        self.state.pending_feedback.iter().any(|pending| {
            !pending.accepted && self.feedback_request_is_current(pending)
                && self.feedback_scope(&pending.from).contains(node)
        })
    }

    fn scope_has_running(&self, scope: &BTreeSet<String>) -> bool {
        scope.iter().any(|name| {
            self.state
                .nodes
                .get(name)
                .is_some_and(|state| state.status == "running")
        }) || self.state.mergers.iter().any(|merger| {
            merger.status == "running"
                && merger
                    .node
                    .strip_prefix("merge:")
                    .is_some_and(|target| scope.contains(target))
        })
    }

    pub(super) fn busy_feedback_nodes(
        &self,
        children: &crate::compiler::DependencyIndex<'_>,
        pending_sources: &[&str],
    ) -> BTreeSet<String> {
        let queued = self
            .state
            .pending_feedback
            .iter()
            .map(|item| item.from.as_str());
        let pending: BTreeSet<_> = pending_sources.iter().copied().chain(queued).collect();
        // Consumers of a pending review must not start on a stale verdict,
        // even if the target has no remaining feedback budget.
        if self.state.planner_workspaces() {
            if pending.is_empty() {
                return BTreeSet::new();
            }
            // A possible future rejection is not a dependency. Only hold the
            // affected subgraph once a verdict can actually invalidate it.
            let rejected = self
                .state
                .pending_feedback
                .iter()
                .filter(|item| !item.accepted)
                .map(|item| item.from.as_str())
                .chain(pending_sources.iter().copied())
                .collect::<BTreeSet<_>>();
            let targets = self.state.graph.edges.iter().filter(|edge| {
                edge.feedback
                    && rejected.contains(edge.from.as_str())
                    && self.feedback_budget_available(edge)
            });
            return children.reachable(
                pending
                    .into_iter()
                    .chain(targets.map(|edge| edge.to.as_str())),
            );
        }
        let mut busy = children.reachable(pending.iter().copied());
        // A private verdict can outlive its last running writer while an
        // unrelated peer retries. Never refill its invalidated branch.
        let held_targets: BTreeSet<_> = self
            .state
            .pending_feedback
            .iter()
            .filter(|item| !item.accepted)
            .map(|item| item.to.as_str())
            .collect();
        let mut checked = BTreeSet::new();
        for edge in self.state.graph.edges.iter().filter(|edge| edge.feedback) {
            let unresolved = pending.contains(edge.from.as_str())
                || self.state.nodes.get(&edge.from).is_some_and(|node| {
                    matches!(node.status.as_str(), "waiting" | "dirty" | "running")
                });
            // Check budgets per sender, but walk a shared target only once.
            if unresolved && self.feedback_budget_available(edge) && checked.insert(&edge.to) {
                let scope = children.reachable([edge.to.as_str()]);
                if held_targets.contains(edge.to.as_str()) || self.scope_has_running(&scope) {
                    busy.extend(scope);
                }
            }
        }
        busy
    }

    pub fn feedback_source_busy(&self, source: &str) -> bool {
        self.scope_has_running(&self.feedback_scope(source))
    }
}
