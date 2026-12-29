//! Evidence for resuming a conversation is independent of the evidence for
//! retaining its files. Neither is valid beyond this admission pass.
use super::super::input::Reconciliation;
use super::*;

/// Evidence about one selected writer, before workspace placement. A
/// not-yet-created fork is not an empty opening in its source conversation.
pub(super) enum WriterEvidence<'a> {
    Current { turn: Reconciliation<'a>, edit_seal: Option<[u8; 20]> },
    Opening { human: bool },
    Rebuild { anchor: &'a Execution, seal: Option<[u8; 20]> },
}

impl Runtime {
    pub(super) fn writer_evidence<'a>(
        &'a self,
        request: &Request<'_>,
        previous: &'a Execution,
        retry_turn: bool,
    ) -> Result<WriterEvidence<'a>, String> {
        let node = &self.state.nodes[&request.node.id];
        let edit = (retry_turn && node.turn.feedback_continuation().is_none())
            .then(|| self.retry_edit_writer(previous))
            .flatten();
        let missing = self.node_session_missing(previous);
        if !missing || self.node_session_has_activity(previous) {
            if missing && retry_turn && matches!(previous.status.as_str(), "failed" | "resolved") {
                return Err("Cannot resume node session: Pi writer with previous activity is missing".into());
            }
            let turn = if retry_turn && !missing {
                self.reconcile_turn(previous)?
            } else {
                Reconciliation::None
            };
            // An edit marker can narrow the seal even when the turn has a
            // receipt of its own. Verify both before authorizing any replay.
            let edit_seal = if let Some((writer, cut)) = edit
                .filter(|_| missing || !self.state.indexes.node_turns.observed(&previous.id))
            {
                let fork = (previous.session_id != writer.session_id).then_some(previous);
                let dir = fork.map(|e| self.node_session_directory(e)).transpose()?;
                Some(crate::session_branch::verify_edit_retry(
                    &self.node_session_directory(writer)?, writer, cut, dir.as_deref().zip(fork),
                )?)
            } else {
                None
            };
            return Ok(WriterEvidence::Current { turn, edit_seal });
        }

        // No file or prior activity. A failed edit fork still belongs to
        // its exact cut; it must never pick a later writer or a blank slot.
        if let Some((writer, cut)) = edit {
            let seal = crate::session_branch::verify_edit_retry(
                &self.node_session_directory(writer)?, writer, cut, None,
            )?;
            return Ok(WriterEvidence::Rebuild { anchor: writer, seal: Some(seal) });
        }
        if retry_turn {
            if self.input_deferred(previous) && !self.turn_pending_at_writer(previous)? {
                return Err("Pi writer changed while planning recovery".into());
            }
            if let Some(anchor) = self.retry_anchor(request, node) {
                if anchor.node != previous.node {
                    return Err("Recovery session belongs to another node".into());
                }
                return Ok(WriterEvidence::Rebuild { anchor, seal: None });
            }
        }

        // A missing established conversation must never become a fresh
        // opening. Only an unconsumed turn without an older writer qualifies.
        let opening = self.input_deferred(previous)
            && !self.state.executions.iter().any(|e| {
                e.node == previous.node && e.session_id != previous.session_id
                    && !self.state.superseded_execution_ids.contains(&e.id)
                    && (e.status == "completed"
                        || node.turn.feedback_continuation().is_some_and(|input| {
                            input.anchor_execution_id == e.id
                                && (self.state.indexes.node_turns.observed(&e.id)
                                    || !self.node_session_missing(e))
                        }))
            });
        if opening {
            return Ok(WriterEvidence::Opening { human: node.turn.human_instruction() });
        }
        // Keep the ordinary strict writer check at the admission boundary.
        Ok(WriterEvidence::Current { turn: Reconciliation::None, edit_seal: None })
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
        let anchor = if let Some(input) = node.turn.feedback_continuation() {
            executions
                .iter()
                .find(|e| e.id == input.anchor_execution_id && e.node == request.node.id)
        } else if let Some(input) = &node.feedback_workspace {
            executions
                .iter()
                .find(|e| e.id == input.target_execution_id)
        } else if node.pending_intent() == TurnIntent::Standalone || node.turn.human_instruction() {
            executions.iter().rev().find(|e| {
                e.node == request.node.id
                    && e.status == "completed"
                    && !self.state.superseded_execution_ids.contains(&e.id)
            })
        } else {
            None
        };
        anchor.filter(|e| {
            (e.status == "completed" || node.turn.feedback_continuation().is_some())
                && !self.state.superseded_execution_ids.contains(&e.id)
                && !self.node_session_missing(e)
        })
    }

}
