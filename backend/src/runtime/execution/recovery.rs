//! Resolve one dispatch from the current Run, without changing it. An
//! execution can own a checkout even when its Pi fork was never written;
//! conversely, a feedback recheck inherits history but not the old slot.
use super::super::input::{InputSource, Reconciliation};
use super::retry::WriterEvidence;
use super::*;

/// The user's requested operation is independent of what the writer proves.
/// In particular, a Continue request can end up replaying an unread turn.
#[derive(Clone, Copy)]
enum Intent<'a> {
    Prompt,
    Edit,
    Feedback(&'a str),
    Continue,
    Retry,
}

enum History<'a> {
    Fresh,
    Resume(&'a Execution),
    Fork(&'a Execution),
}

/// A borrowed decision for this admission pass only. No PID, launch
/// capability, cloned prompt or mutable workspace is held here.
pub(super) struct Recovery<'a> {
    history: History<'a>,
    workspace: Option<&'a Execution>,
    pub(super) repaired_merger: Option<&'a Execution>,
    pub(super) continued_attempt: Option<usize>,
    pub(super) input: InputPlan<InputSource<'a>>,
    pub(super) late_receipt: Option<&'a Execution>,
    pub(super) writer_seal: Option<[u8; 20]>,
}

impl<'a> Recovery<'a> {
    pub(super) fn workspace_resume(&self) -> Option<&'a Execution> {
        self.workspace
    }

    /// Only placement can decide whether a reusable writer needs a fork.
    /// Resolve the session ID and directory together, from the same writer.
    pub(super) fn bind_session(
        &self,
        state: &Snapshot,
        worktree: &Path,
        workspace: &Workspace<'_>,
        home: Option<&str>,
    ) -> (SessionPlan, String) {
        let fork = match self.history {
            History::Fresh => {
                let id = home.map(str::to_owned).unwrap_or_else(|| Uuid::new_v4().to_string());
                return (SessionPlan::New, id);
            }
            History::Fork(anchor) => anchor,
            History::Resume(writer) => {
                let moved = !Runtime::same_workspace_path(Path::new(&writer.worktree), worktree)
                    || workspace.feedback.as_ref().is_some_and(|input| {
                        input.additional_sources.is_empty()
                            || !matches!(workspace.plan, WorkspacePlan::Retain(_))
                    });
                if !moved || matches!(self.input, InputPlan::RecoverInitial(_)) {
                    let origin = state.node_session_origin(writer);
                    return (SessionPlan::Existing(origin.id.clone()), writer.session_id.clone());
                }
                writer
            }
        };
        let mut source = fork.clone_without_output();
        source.id.clone_from(&state.node_session_origin(fork).id);
        (SessionPlan::Fork(Box::new(source)), Uuid::new_v4().to_string())
    }
}

fn intent<'a>(
    state: &'a NodeState, resolved_private: bool, pending_followup: bool, repaired: bool,
) -> Result<Intent<'a>, String> {
    if state.edit_execution_id.is_some() {
        if !state.human_instruction || state.feedback_continuation.is_some() {
            return Err("Conflicting pending edit and recovery directives".into());
        }
        return Ok(Intent::Edit);
    }
    if let Some(notice) = state.feedback_continuation.as_ref().filter(|notice| !notice.dispatched) {
        return Ok(Intent::Feedback(&notice.anchor_execution_id));
    }
    if (state.continuation || resolved_private) && !pending_followup {
        return Ok(Intent::Continue);
    }
    if pending_followup || repaired || state.feedback_continuation.is_some() {
        return Ok(Intent::Retry);
    }
    Ok(Intent::Prompt)
}

impl Runtime {
    fn recovery_writer(
        &self, node: &str, intent: Intent<'_>, resolved_private: bool,
    ) -> Result<Option<&Execution>, String> {
        let state = &self.state.nodes[node];
        let eligible = |e: &&Execution| {
            e.node == node && !self.state.superseded_execution_ids.contains(&e.id)
        };
        let anchor = |id: &str| self.state.executions.iter().filter(eligible).find(|e| e.id == id);
        if let Intent::Feedback(id) = intent {
            return anchor(id).map(Some).ok_or_else(|| "Feedback continuation history is unavailable".into());
        }
        if matches!(intent, Intent::Continue) || state.feedback_continuation.is_some() {
            return Ok(self.state.executions.iter().rev().filter(eligible).find(|e| {
                (e.status == "failed" || (resolved_private && e.status == "resolved"))
                    && e.completed_at.is_some()
            }));
        }
        if !state.human_instruction { return Ok(None); }
        let writer = self.state.node_edit_writer(node)
            .filter(|e| e.completed_at.is_some())
            .ok_or("No previous node session to continue")?;
        if let Some(input) = state.feedback_workspace.as_ref()
            .filter(|_| !matches!(intent, Intent::Edit) && self.node_session_missing(writer))
        {
            return anchor(&input.target_execution_id).map(Some)
                .ok_or_else(|| "Missing original target session".into());
        }
        Ok(Some(writer))
    }

    pub(super) fn select_recovery(&self, request: &Request<'_>) -> Result<Recovery<'_>, String> {
        let node = &request.node.id;
        let state = &self.state.nodes[node];
        let resolved = self.retained_private_continuation(node)
            .is_some_and(|previous| previous.status == "resolved");
        let repaired_merger = (request.target == DispatchTarget::Private)
            .then(|| self.repaired_node_merger(node)).flatten();
        let intent = intent(state, resolved, self.state.node_has_pending_followup(node), repaired_merger.is_some())?;
        let previous = self.recovery_writer(node, intent, resolved)?;
        let mut decision = match previous {
            Some(writer) => {
                let retry = matches!(intent, Intent::Continue | Intent::Retry);
                let evidence = self.writer_evidence(request, writer, retry)?;
                self.recover_writer(writer, intent, evidence, state.pending_messages.is_empty())?
            }
            None => {
                if matches!(intent, Intent::Continue) && state.pending_messages.is_empty() {
                    return Err("Cannot continue without a retained Pi writer".into());
                }
                Recovery::new(History::Fresh, None, InputPlan::Prompt(InputSource::NewSession))
            }
        };
        // A user pause splits one attempt across worker IDs, even if that
        // worker stopped before Pi created the initial session.
        decision.continued_attempt = previous.filter(|writer| {
            matches!(intent, Intent::Continue) && self.state.execution_stop_requests.contains(&writer.id)
        }).map(|writer| writer.attempt);
        decision.repaired_merger = repaired_merger;
        Ok(decision)
    }

    fn recover_writer<'a>(
        &'a self,
        writer: &'a Execution,
        intent: Intent<'_>,
        evidence: WriterEvidence<'a>,
        queue_empty: bool,
    ) -> Result<Recovery<'a>, String> {
        use WriterEvidence::*;
        let feedback = matches!(intent, Intent::Feedback(_));
        let workspace = (!feedback).then_some(writer);
        let mut decision = match evidence {
            Opening { human } => {
                let input = match intent {
                    Intent::Feedback(_) => InputSource::Feedback,
                    Intent::Edit if human => InputSource::FailedBeforeSession,
                    Intent::Edit => InputSource::NewSession,
                    _ => self.replay_node_input(writer, human)?,
                };
                Recovery::new(History::Resume(writer), workspace, InputPlan::RecoverInitial(input))
            }
            Rebuild { anchor, seal } => {
                // The original failed attempt owns the payload and possibly
                // dirty files. Only the conversation comes from the anchor.
                let input = self.replay_node_input(writer, false)?;
                let mut retry = Recovery::new(History::Fork(anchor), workspace, InputPlan::Prompt(input));
                retry.writer_seal = seal;
                retry
            }
            Current { turn, edit_seal } => {
                let history = if feedback { History::Fork(writer) } else { History::Resume(writer) };
                let next = || match intent {
                    Intent::Feedback(_) => InputPlan::Prompt(InputSource::Feedback),
                    Intent::Continue if queue_empty => InputPlan::Continue,
                    _ => InputPlan::Prompt(InputSource::ExistingSession),
                };
                let (input, late, seal) = match turn {
                    Reconciliation::None => (next(), None, None),
                    Reconciliation::Received { seal, late_receipt } => (next(), late_receipt, Some(seal)),
                    Reconciliation::Replay { owner, seal } => {
                        (InputPlan::Prompt(self.replay_node_input(owner, false)?), None, Some(seal))
                    }
                };
                let mut current = Recovery::new(history, workspace, input);
                current.late_receipt = late;
                current.writer_seal = edit_seal.or(seal);
                current
            }
        };
        if matches!(intent, Intent::Edit) {
            let seal = self.pending_edit_seal(writer)?;
            // A writer appearing after a preflight-only edit cannot convert
            // the edit into an ordinary resume.
            if seal.is_none() && !matches!(decision.input, InputPlan::RecoverInitial(_))
                && self.input_deferred(writer) && !self.node_session_has_activity(writer)
                && !self.node_session_missing(writer)
            {
                return Err("Pi session appeared after edit validation".into());
            }
            decision.writer_seal = seal;
        }
        Ok(decision)
    }
}

impl<'a> Recovery<'a> {
    fn new(history: History<'a>, workspace: Option<&'a Execution>, input: InputPlan<InputSource<'a>>) -> Self {
        Self {
            history, workspace, input, repaired_merger: None, continued_attempt: None,
            late_receipt: None, writer_seal: None,
        }
    }
}
