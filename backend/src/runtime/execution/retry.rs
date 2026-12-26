//! Evidence for resuming a conversation is independent of the evidence for
//! retaining its files. Neither is valid beyond this admission pass.
use super::*;

#[derive(Default)]
pub(super) struct RetryEvidence<'a> {
    pub fallback_anchor: Option<&'a Execution>,
    pub edit_retry: Option<(&'a Execution, &'a NodeSessionCut)>,
    pub unstarted_bound_input: bool,
    pub failed_before_session: bool,
    pub initial_recovery: bool,
}

impl Runtime {
    pub(super) fn retry_evidence<'a>(
        &'a self,
        request: &Request<'_>,
        previous: &'a Execution,
        continuation: bool,
        retry_turn: bool,
    ) -> Result<RetryEvidence<'a>, String> {
        let node = &self.state.nodes[&request.node.id];
        let mut evidence = RetryEvidence::default();
        let edit = (retry_turn && node.feedback_continuation.is_none())
            .then(|| self.retry_edit_writer(previous))
            .flatten();
        if !self.node_session_missing(previous) {
            evidence.unstarted_bound_input = retry_turn
                && node.feedback_continuation.is_none()
                && node.edit_execution_id.is_none()
                && self.bound_input_pending(previous)?;
            // A missing or replaced marker cannot turn an undelivered
            // replacement into a Continue against an unrelated session.
            evidence.edit_retry = edit.filter(|_| !self.execution_has_session_activity(previous));
            return Ok(evidence);
        }

        let same_session =
            |e: &Execution| e.node == previous.node && e.session_id == previous.session_id;
        if self.node_session_has_activity(previous) {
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
        if retry_turn || request.feedback_undelivered {
            evidence.fallback_anchor = self.retry_anchor(request, node);
        }
        let stopped = self.state.execution_stop_requests.contains(&previous.id);
        // Direct can lose the host after Prepared but before Pi creates
        // its first session. With only startup evidence, recover the bound
        // opening just as for an explicit Stop, never an empty continuation.
        let interrupted_opening = continuation
            && (stopped || request.target == DispatchTarget::Serial)
            && !node.human_instruction
            && node
                .feedback_workspace
                .as_ref()
                .is_none_or(|input| input.additional_sources.is_empty())
            // A graph revision starts a fresh session. Activity on its retired
            // predecessor is not evidence that this opening reached Pi.
            && !self.state.executions.iter().any(|e| {
                e.node == previous.node
                    && !same_session(e)
                    && !self.state.superseded_execution_ids.contains(&e.id)
                    && (e.status == "completed" || self.execution_has_session_activity(e))
            });
        let mut interrupted = stopped;
        let mut preparation_interrupted = false;
        for event in self.state.events.iter().rev() {
            if let EventKind::Failed {
                execution_id: Some(id),
                error,
                ..
            } = &event.kind
            {
                if id == &previous.id {
                    interrupted |= error.kind().interrupted();
                    preparation_interrupted |= error.input_pending || matches!(
                        error.kind(),
                        FailureKind::HostInterrupted | FailureKind::WorkspaceDisk | FailureKind::ProcessInterrupted
                    );
                }
            }
        }
        let failed_opening = node.human_instruction && previous.status == "failed";
        let preparation_only = (preparation_interrupted
            || self
                .state
                .config
                .as_ref()
                .is_some_and(|c| c.environment.is_some()))
            && self.state.execution_is_preparation_only(previous);
        // Prepared seals files, not the first Pi turn. If the host stopped
        // between those steps, the missing-session and activity checks above
        // let a DAG retry recover its exact bound input instead of an empty Continue.
        let interrupted_dag_launch = preparation_interrupted && self.state.planner_workspaces();
        let needs_initial = failed_opening
            || preparation_only
            || (continuation && (!interrupted || interrupted_dag_launch));
        let restart = needs_initial
            && !self.state.executions.iter().any(|e| {
                e.node == previous.node
                    && !self.state.superseded_execution_ids.contains(&e.id)
                    && (e.status == "completed"
                        || node.feedback_continuation.as_ref().is_some_and(|input| {
                            input.anchor_execution_id == e.id
                                && !same_session(e)
                                && (self.execution_has_session_activity(e)
                                    || !self.node_session_missing(e))
                        }))
            });
        evidence.failed_before_session = restart && failed_opening;
        evidence.initial_recovery = interrupted_opening || restart;
        Ok(evidence)
    }

    fn bound_input_pending(&self, previous: &Execution) -> Result<bool, String> {
        // Recheck after settlement, including terminal events from before
        // input_pending existed. Don't turn damaged evidence into Continue.
        let interrupted = self.state.events.iter().rev().any(|event| matches!(&event.kind,
            EventKind::Failed { execution_id: Some(id), error, .. }
                if id == &previous.id && (error.input_pending || error.kind().interrupted())));
        if interrupted && self.prepared_input_unread(previous)? {
            return Ok(true);
        }
        let resumed = self.state.events.iter().rev().any(|e| matches!(&e.kind,
            EventKind::Started { execution, fresh_restart: false, .. } if execution.id == previous.id));
        let bound = self.state.events.iter().rev().any(|e| matches!(&e.kind,
            EventKind::NodeInputBound { execution_id, .. } if execution_id == &previous.id));
        if !resumed || !bound {
            return Ok(false);
        }
        if previous.pid.is_none() && self.state.execution_is_preparation_only(previous) {
            return Ok(true);
        }
        // Older edits have a durable cut even without a byte boundary.
        Ok(self.state.events.iter().rev().any(|e| matches!(&e.kind,
            EventKind::ConversationEdited { target, .. } if target == &previous.node))
            && !self.execution_has_session_activity(previous)
            && self.node_session_directory(previous).is_ok_and(|directory| {
                crate::session_branch::edit_awaits_input(&directory, &previous.session_id)
            }))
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
