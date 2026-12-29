//! Runtime feedback operations.
use super::*;
use crate::scheduler::feedback as policy;

impl Runtime {
    /// Synchronous callers may acknowledge a completed reviewer, but the
    /// callback is not a second authority for its text, target or verdict.
    pub fn apply_feedback(&mut self, from: &str, output: &str) -> Result<(), String> {
        let source = self.latest_node_execution(from)
            .ok_or("Feedback source has no completed execution")?;
        if self.state.is_standalone(source) || self.feedback_resolved(&source.id) {
            return Ok(());
        }
        let pending = self.state.mode.compile_view().feedback.pending.iter()
            .find(|item| item.execution_id == source.id && item.from == from)
            .ok_or("Feedback source has no committed verdict")?
            .clone();
        if self.feedback_output(&pending)? != output {
            return Err("Feedback callback differs from the committed reviewer output".into());
        }
        self.resolve_feedback([pending])
    }

    fn feedback_resolved(&self, id: &str) -> bool {
        self.state.events.iter().any(|event| matches!(&event.kind,
            EventKind::FeedbackResolved { execution_id, .. } if execution_id == id))
    }

    fn feedback_output(&self, pending: &PendingFeedback) -> Result<String, String> {
        let text = self.store.execution_log_page(
            &self.state.run_id, &pending.execution_id, pending.output_offset, pending.output_bytes,
        )?.content;
        if text.len() != pending.output_bytes {
            return Err("Feedback output range is incomplete".into());
        }
        let accepted = !engine::feedback(&text)?;
        if accepted != pending.accepted {
            return Err("Feedback verdict differs from the committed reviewer output".into());
        }
        Ok(text)
    }

    pub(crate) fn drain_feedback(&mut self) -> Result<(), String> {
        self.resolve_feedback(self.state.mode.compile_view().feedback.pending.clone())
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
        let Some(target) = pending.target_execution_id.as_deref() else { return false };
        // Empty source heads and identical private commits are common. A
        // replacement reviewer must never inherit its predecessor's verdict.
        self.state.latest_attempt(&pending.from).is_some_and(|sender| {
            sender.id == pending.execution_id && sender.status == "completed"
                && sender.after.as_ref() == Some(&pending.source_head)
                && !self.state.is_standalone(sender)
                && self.state.nodes.get(&pending.from).is_some_and(|node| {
                    node.revision == sender.revision && node.status == crate::model::NodePhase::Completed
                        && node.head.as_ref() == Some(&pending.source_head)
                })
        })
            && self.state.compiled_graph().feedback_target(&pending.from) == Some(pending.to.as_str())
            && self.state.nodes.get(&pending.to).is_some_and(|node| {
                node.status == crate::model::NodePhase::Completed && node.revision == pending.target_revision
            })
            // Directory handoff may move the target head, not the reviewed
            // execution. It must have preceded this sender and still be current.
            && self.latest_node_execution(&pending.to).is_some_and(|e| e.id == target)
            && self.reviewed_execution(&pending.execution_id, &pending.to).is_some_and(|e| e.id == target)
    }

    fn resolve_feedback(
        &mut self,
        requests: impl IntoIterator<Item = PendingFeedback>,
    ) -> Result<(), String> {
        // A synchronous receipt can arrive after Stop, outside the driver's
        // dispatch gate. Never let automatic Invalidated clear that decision.
        if self.state.mode.compile_view().feedback.pending.is_empty() || self.state.paused || self.state.stop_requested {
            return Ok(());
        }
        if let Some(reason) = self.publication_verification() {
            return Err(reason.to_owned());
        }
        // One pass can encounter several reviews of the same target. Even
        // when blocked on a writer, verify and signal that batch only once.
        // Stale entries never claim the current target's place in this pass.
        let mut visited = BTreeSet::new();
        for pending in requests {
            if !self.state.mode.compile_view().feedback.pending.iter().any(|p| p.execution_id == pending.execution_id) {
                continue;
            }
            if !self.feedback_request_is_current(&pending) {
                self.emit(EventKind::FeedbackResolved {
                    execution_id: pending.execution_id,
                    disposition: "superseded".into(),
                })?;
            } else if visited.insert(pending.to.clone()) {
                self.resolve_feedback_batch(&pending)?;
            }
        }
        Ok(())
    }

    fn resolve_feedback_batch(&mut self, pending: &PendingFeedback) -> Result<(), String> {
        let batch = self
            .state
            .mode.compile_view().feedback.pending
            .iter()
            .filter(|candidate| {
                candidate.execution_id == pending.execution_id
                    || candidate.to == pending.to
                        && candidate.target_execution_id == pending.target_execution_id
                        && candidate.target_revision == pending.target_revision
                        && self.feedback_request_is_current(candidate)
            });
        let mut doomed = BTreeSet::new();
        let mut events = Vec::new();
        let mut instructions = Vec::new();
        let mut sources = Vec::new();
        let mut applied_senders = BTreeSet::new();
        // Check every current member, including acceptances and exhausted
        // edges, before signalling any writer or committing any decision.
        // A callback only acknowledges its own output, not the whole batch.
        for member in batch {
            let text = self.feedback_output(member)?;
            let edge = self
                .state
                .compiled_graph()
                .feedback_edge(&member.from)
                .filter(|edge| edge.to == member.to)
                .ok_or("No feedback edge")?;
            let disposition;
            if !member.accepted && !policy::budget_available(&self.state, edge) {
                disposition = "exhausted";
                events.push(EventKind::FeedbackExhausted {
                    from: member.from.clone(),
                    to: member.to.clone(),
                    execution_id: member.execution_id.clone(),
                    count: self
                        .state
                        .mode.compile_view().feedback.counts
                        .get(&crate::model::feedback_key(&member.from, &member.to))
                        .copied()
                        .unwrap_or(0),
                    limit: self
                        .state
                        .mode.compile_view().config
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
                    doomed.extend(policy::scope(&self.state, &member.from));
                    let body = engine::feedback_body(&text)?;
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
        // An in-flight handoff must keep its producers until its exact
        // receipt commits. Other branches may resolve feedback independently.
        if !doomed.is_empty()
            && self.state.mode.compile_view().batch_handoff.is_some()
            && self.state.mode.compile_view().publication.as_ref().is_some_and(|publication| {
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
        if !doomed.is_empty() && policy::scope_has_running(&self.state, &doomed) {
            for (target, writer) in self.state.live_graph_writers() {
                let Some(node) = target.filter(|name| doomed.contains(*name)) else { continue };
                // A task named "merge:x" still owns its literal node. Only
                // a composition Merger is mapped to a different target.
                if node == writer.node {
                    crate::process_control::stop_owner(&crate::process_control::execution_owner(
                        &self.state.run_id, node, &writer.id,
                    ))?;
                } else {
                    crate::process_control::stop_merger(&writer.id)?;
                }
            }
            return Ok(());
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
            events.push(EventKind::Invalidated {
                identity: None,
                replaces_sequence: None,
                prepared_session: None,
                nodes: doomed.into_iter().collect(),
                target: pending.to.clone(),
                instruction: instructions.join("\n\n"),
                literal_slash: false,
                human: false,
                request_id: None,
                images: None,
                workspace: Some(FeedbackWorkspace {
                    source_execution_id: source.source_execution_id,
                    target_execution_id: target.id.clone(),
                    worktree: source.worktree,
                    head: source.head,
                    additional_sources: sources,
                    instruction_lengths: if instructions.len() > 1 {
                        instructions.iter().map(String::len).collect()
                    } else {
                        Vec::new()
                    },
                }),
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
    pub fn feedback_source_busy(&self, source: &str) -> bool {
        let scope = policy::scope(&self.state, source);
        policy::scope_has_running(&self.state, &scope)
    }
}
