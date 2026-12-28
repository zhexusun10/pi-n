//! Evidence for resuming a conversation is independent of the evidence for
//! retaining its files. Neither is valid beyond this admission pass.
use super::*;

#[derive(Default)]
pub(super) struct RetryEvidence<'a> {
    pub fallback_anchor: Option<&'a Execution>,
    pub edit_retry: Option<(&'a Execution, &'a NodeSessionCut)>,
    pub input: Reconciliation<'a>,
    pub failed_before_session: bool,
    pub initial_recovery: bool,
}

impl Runtime {
    pub(super) fn retry_evidence<'a>(
        &'a self,
        request: &Request<'_>,
        previous: &'a Execution,
        retry_turn: bool,
    ) -> Result<RetryEvidence<'a>, String> {
        let node = &self.state.nodes[&request.node.id];
        let mut evidence = RetryEvidence::default();
        let edit = (retry_turn && node.feedback_continuation.is_none())
            .then(|| self.retry_edit_writer(previous))
            .flatten();
        if !self.node_session_missing(previous) {
            if retry_turn {
                evidence.input = self.reconcile_turn(previous)?;
            }
            // A missing or replaced marker cannot turn an undelivered
            // replacement into a Continue against an unrelated session.
            evidence.edit_retry = edit.filter(|_| !self.state.node_turns.observed(&previous.id));
            return Ok(evidence);
        }

        let same_session =
            |e: &Execution| e.node == previous.node && e.session_id == previous.session_id;
        if self.node_session_has_activity(previous) {
            if retry_turn && matches!(previous.status.as_str(), "failed" | "resolved") {
                return Err("Cannot resume node session: Pi writer with previous activity is missing".into());
            }
            evidence.edit_retry = edit;
            return Ok(evidence);
        }
        // A failure before fork creation must retry the edited writer,
        // never the last non-superseded attempt or a blank session.
        if let Some((writer, cut)) = edit {
            evidence.edit_retry = Some((writer, cut));
            evidence.fallback_anchor = Some(writer);
            return Ok(evidence);
        }
        if retry_turn {
            if self.input_deferred(previous) && !self.turn_pending_at_writer(previous)? {
                return Err("Pi writer changed while planning recovery".into());
            }
            evidence.fallback_anchor = self.retry_anchor(request, node);
        }
        // No writer and no prior activity: an unconsumed binding owns the
        // opening. A missing established conversation must never become a
        // fresh session. Workspace and feedback anchors remain independent.
        let opening = self.input_deferred(previous)
            && !self.state.executions.iter().any(|e| {
                e.node == previous.node
                    && !same_session(e)
                    && !self.state.superseded_execution_ids.contains(&e.id)
                    && (e.status == "completed"
                        || node.feedback_continuation.as_ref().is_some_and(|input| {
                            input.anchor_execution_id == e.id
                                && (self.state.node_turns.observed(&e.id)
                                    || !self.node_session_missing(e))
                        }))
            });
        evidence.failed_before_session = opening && node.human_instruction;
        evidence.initial_recovery = opening && evidence.fallback_anchor.is_none();
        Ok(evidence)
    }

    /// Only an uninterrupted chain of failed launches can retry a cut.
    /// A later turn or a from-zero dispatch owns a different conversation.
    fn retry_edit_writer(&self, previous: &Execution) -> Option<(&Execution, &NodeSessionCut)> {
        let node = &previous.node;
        let mut attempts = self.state.executions.iter().rev().filter(|e| &e.node == node);
        for event in self.state.events.iter().rev() {
            match &event.kind {
                EventKind::Started { execution, fresh_restart, .. } if &execution.node == node => {
                    let attempt = attempts.next()?;
                    if *fresh_restart || attempt.id != execution.id
                        || !matches!(attempt.status.as_str(), "failed" | "resolved")
                        || attempt.revision != previous.revision
                    {
                        return None;
                    }
                }
                EventKind::Invalidated { nodes, .. } if nodes.contains(node) => return None,
                EventKind::ConversationEdited {
                    target, writer_execution_id, from_execution_id, session_cut, ..
                } if target == node => {
                    let id = writer_execution_id.as_ref().unwrap_or(from_execution_id);
                    return Some((attempts.find(|e| &e.id == id)?, session_cut.as_ref()?));
                }
                _ => {}
            }
        }
        None
    }

    /// A failed fork can retry from its original own-history anchor, not
    /// another writer's conversation or the transient failed fork itself.
    fn retry_anchor(&self, request: &Request<'_>, node: &NodeState) -> Option<&Execution> {
        let executions = &self.state.executions;
        let anchor = if let Some(input) = &node.feedback_continuation {
            executions
                .iter()
                .find(|e| e.id == input.anchor_execution_id && e.node == request.node.id)
        } else if let Some(input) = &node.feedback_workspace {
            executions
                .iter()
                .find(|e| e.id == input.target_execution_id)
        } else if node.pending_intent() == TurnIntent::Standalone || node.human_instruction {
            executions.iter().rev().find(|e| {
                e.node == request.node.id
                    && e.status == "completed"
                    && !self.state.superseded_execution_ids.contains(&e.id)
            })
        } else {
            None
        };
        anchor.filter(|e| {
            (e.status == "completed" || node.feedback_continuation.is_some())
                && !self.state.superseded_execution_ids.contains(&e.id)
                && !self.node_session_missing(e)
        })
    }

    /// History follows the original session directory. A fresh workspace may
    /// need a fork; retaining a prepared workspace normally resumes in place.
    pub(super) fn bind_session(
        &self,
        node: &str,
        recovery: &Recovery<'_>,
        worktree: &Path,
        workspace: &Workspace<'_>,
    ) -> Session {
        let Some(previous) = recovery.fallback_anchor.or(recovery.resume) else {
            return Session::New;
        };
        debug_assert_eq!(previous.node, node);
        let origin = self.state.node_session_origin(previous);
        let fork = recovery.fallback_anchor.is_some()
            || (recovery.input_mode != InputPlan::RecoverInitial
                && (recovery.feedback_rebase
                    || !Self::same_workspace_path(Path::new(&previous.worktree), worktree)
                    || workspace.feedback.as_ref().is_some_and(|input| {
                        input.additional_sources.is_empty()
                            || !matches!(workspace.plan, WorkspacePlan::Retain(_))
                    })));
        if !fork {
            return Session::Existing(origin.id.clone());
        }
        let mut source = previous.clone_without_output();
        source.id.clone_from(&origin.id);
        Session::Fork(Box::new(source))
    }

    /// A preparation-only retry can fail before emitting Prepared. Look back
    /// through this session's unfinished attempts in the same physical slot,
    /// never across a completed result, edit, or feedback rebase.
    pub(super) fn retained_input(
        &self,
        request: &Request<'_>,
        recovery: &Recovery<'_>,
    ) -> Option<Execution> {
        let previous = recovery.workspace_resume()?;
        let node = &self.state.nodes[&request.node.id];
        if request.target != DispatchTarget::Private
            || !matches!(previous.status.as_str(), "failed" | "resolved")
            || node.edit_execution_id.is_some()
            || node
                .feedback_workspace
                .as_ref()
                .is_some_and(|input| input.additional_sources.is_empty())
            || Self::same_workspace_path(Path::new(&previous.worktree), request.repository)
        {
            return None;
        }
        // Index the evidence once, not once per interrupted attempt. A manual
        // resolution supplies the input head, not a publishable node result.
        let mut prepared = BTreeMap::new();
        for event in self.state.events.iter().rev() {
            match &event.kind {
                EventKind::WorkspaceResolved {
                    execution_id, head, ..
                } => {
                    prepared
                        .entry(execution_id)
                        .or_insert(None)
                        .get_or_insert(head);
                }
                EventKind::Prepared { execution_id, .. } => {
                    prepared.entry(execution_id).or_insert(None);
                }
                EventKind::Started { execution, .. }
                    if execution.id == previous.id
                        && prepared.contains_key(&previous.id)
                        && !self.state.superseded_execution_ids.contains(&previous.id) =>
                {
                    break
                }
                _ => {}
            }
        }
        let attempts = self.state.executions.iter().rev().filter(|e| {
            e.node == previous.node
                && e.session_id == previous.session_id
                && !self.state.superseded_execution_ids.contains(&e.id)
                && Self::same_workspace_path(Path::new(&e.worktree), Path::new(&previous.worktree))
        });
        for attempt in attempts.take_while(|e| matches!(e.status.as_str(), "failed" | "resolved")) {
            if let Some(resolved) = prepared.get(&attempt.id) {
                let mut retained = attempt.clone_without_output();
                if let Some(head) = resolved {
                    retained.before.clone_from(head);
                }
                return Some(retained);
            }
        }
        None
    }
}
