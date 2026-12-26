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
                doomed.extend(scheduler::feedback::scope(&self.state, &member.from));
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
                    rework.extend(scheduler::feedback::scope(&self.state, &other.from));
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
            if !member.accepted && !scheduler::feedback::budget_available(&self.state, edge) {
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
    pub(super) fn feedback_interrupts(&self, node: &str) -> bool {
        self.state.pending_feedback.iter().any(|pending| {
            !pending.accepted
                && self.feedback_request_is_current(pending)
                && scheduler::feedback::scope(&self.state, &pending.from).contains(node)
        })
    }

    pub fn feedback_source_busy(&self, source: &str) -> bool {
        let scope = scheduler::feedback::scope(&self.state, source);
        scheduler::feedback::scope_has_running(&self.state, &scope)
    }
}
