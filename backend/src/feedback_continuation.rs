//! Feedback rechecks retain conversation identity independently of file inputs.
use super::*;

#[path = "feedback_delivery.rs"]
mod delivery;
pub(super) use delivery::{feedback_receipt, record_feedback_input};

const SENDER_TEMPLATE: &str = "feedback-returned.md";
const AFFECTED_TEMPLATE: &str = "feedback-updated.md";

impl Runtime {
    pub(super) fn node_session_directory(&self, previous: &Execution) -> Result<PathBuf, String> {
        let origin = self.state.node_session_origin(previous);
        crate::session_branch::files::node_directory(&self.root, &origin.id)
    }

    pub(super) fn node_session_missing(&self, previous: &Execution) -> bool {
        // Errors (including a redirected or ambiguous file) are not proof
        // of pre-session failure. The strict resume/fork path reports them.
        matches!(
            self.node_session_directory(previous)
                .and_then(|dir| crate::session_branch::find_session_path(&dir, &previous.session_id)),
            Ok(None)
        )
    }

    /// A missing file can only prove failed preflight if *no* attempt in
    /// this session reached Pi, including superseded delivery attempts.
    pub(super) fn node_session_has_activity(&self, previous: &Execution) -> bool {
        self.state.node_turns.session_used(&previous.session_id)
    }

    /// Queue alongside invalidation, before any repair can dispatch. Never copy
    /// a parent's/sender's conversation into another node, or revive a lineage
    /// superseded by an edit. Nodes without an attempt still start normally.
    pub(super) fn feedback_continuations(
        &self,
        target: &str,
        senders: &BTreeSet<String>,
    ) -> Vec<EventKind> {
        let scope = downstream(&self.state.graph, target);
        let dag = self.state.planner_workspaces();
        scope
            .iter()
            .filter(|name| name.as_str() != target)
            .cloned()
            .filter_map(|node| {
                // A reviewer can also depend on a different repair. Keep its
                // own pending verdict request unless that repair invalidates
                // the target it reviewed as well.
                if let Some(notice) = self.state.nodes[&node]
                    .feedback_continuation
                    .as_ref()
                    .filter(|notice| {
                        dag && notice.sender
                            && !notice.dispatched
                            && !scope.contains(&notice.target)
                    })
                {
                    return Some(EventKind::FeedbackContinuationQueued {
                        node,
                        continuation: notice.clone(),
                    });
                }
                let previous = self.state.executions.iter().rev().find(|execution| {
                    execution.node == node
                        && execution.completed_at.is_some()
                        && !self.state.superseded_execution_ids.contains(&execution.id)
                })?;
                // Another feedback round can invalidate a recheck before its
                // fork was written. Keep the last real own-history anchor,
                // but never skip a missing session with model/tool activity.
                let unstarted = previous.status == "failed"
                    && (self.node_session_missing(previous) || self.empty_opening_session(previous))
                    && !self.node_session_has_activity(previous);
                let previous = if unstarted {
                    // Never queue a continuation pointing at a startup-killed
                    // execution whose session file was never created: if no
                    // earlier execution has a valid session, let the node start
                    // fresh instead of failing forever in `fork_session`.
                    self.state.executions.iter().rev().find(|execution| {
                        execution.node == node
                            && execution.session_id != previous.session_id
                            && execution.completed_at.is_some()
                            && !self.state.superseded_execution_ids.contains(&execution.id)
                            && !self.node_session_missing(execution)
                    })?
                } else {
                    previous
                };
                Some(EventKind::FeedbackContinuationQueued {
                    node,
                    continuation: FeedbackContinuation {
                        anchor_execution_id: previous.id.clone(),
                        target: target.into(),
                        sender: senders.contains(&previous.node),
                        instruction: None,
                        dispatched: false,
                    },
                })
            })
            .collect()
    }

    /// Resolve text only when fresh dependencies are ready, and persist it before
    /// Started. An unset template must not silently resend the original task.
    /// Runtime-owned overrides let wording be finalized without changing Rust;
    /// no prompt is ever loaded from an agent-writable project directory.
    pub(super) fn prepare_feedback_continuations(
        &mut self,
        ready: &[Node],
    ) -> Result<(), String> {
        let mut events = Vec::new();
        for node in ready {
            let Some(mut continuation) = self.state.nodes[&node.id].feedback_continuation.clone()
            else {
                continue;
            };
            if continuation.instruction.is_some() {
                continue;
            }
            let (filename, bundled) = if continuation.sender {
                (
                    SENDER_TEMPLATE,
                    include_str!("../resources/prompts/feedback-returned.md"),
                )
            } else {
                (
                    AFFECTED_TEMPLATE,
                    include_str!("../resources/prompts/feedback-updated.md"),
                )
            };
            let path = self.root.join("prompts").join(filename);
            let template = match fs::read_to_string(&path) {
                Ok(text) => text,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => bundled.into(),
                Err(error) => {
                    return Err(format!(
                        "Cannot read feedback continuation template {}: {error}",
                        path.display()
                    ))
                }
            };
            if template.trim().is_empty() {
                return Err(format!("Feedback continuation message is not configured: fill {} (or backend/resources/prompts/{filename}); the node's history is retained", path.display()));
            }
            continuation.instruction = Some(
                template
                    .trim()
                    .replace("{{node}}", &node.id)
                    .replace("{{target}}", &continuation.target),
            );
            events.push(EventKind::FeedbackContinuationQueued {
                node: node.id.clone(),
                continuation,
            });
        }
        if !events.is_empty() {
            self.emit_outputs(events)?;
        }
        Ok(())
    }
}
