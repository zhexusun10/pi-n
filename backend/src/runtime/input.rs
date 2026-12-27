//! Bind a node's model input independently of its physical workspace. The
//! worker and the durable Started transaction must receive the same turn.
use super::plan::{InputPlan, SessionPlan};
use super::*;
use crate::session_branch;
use std::io::Seek;

pub(super) enum InputSource {
    /// A previous dispatch claimed these messages but never delivered them.
    Bound {
        replay_of: String,
        text: String,
        images: Option<Vec<ImageAttachment>>,
        opening: bool,
        literal_slash: bool,
    },
    Feedback {
        rebase: bool,
    },
    UnstartedFollowup,
    FailedBeforeSession,
    NewSession,
    ExistingSession,
}

pub(super) struct BoundInput {
    replay_of: Option<String>,
    pub task: String,
    pub literal_slash: bool,
    pub images: Option<Vec<ImageAttachment>>,
    pub mode: InputPlan,
}

#[cfg(test)]
#[test]
fn dispatch_requires_a_recorded_cursor_or_explicit_read_failure() {
    let mut event = serde_json::json!({
        "type":"node_input_bound","execution_id":"worker","instruction":"test"
    });
    assert!(serde_json::from_value::<EventKind>(event.clone()).is_err());
    for value in [serde_json::json!(null), serde_json::json!(0), serde_json::json!(17)] {
        event["session_bytes"] = value;
        let current = serde_json::from_value::<EventKind>(event.clone()).unwrap();
        assert_eq!(serde_json::to_value(current).unwrap(), event);
    }
}

/// The Run owns the input and its identity. Pi owns the delivery evidence.
/// In particular, starting another attempt is not proof of a new user turn.
#[derive(Clone, Copy)]
pub(super) struct DispatchInput<'a> {
    pub replay_of: Option<&'a str>,
    session_bytes: Option<u64>,
    prepared: bool,
    pub text: &'a str,
    pub images: Option<&'a [ImageAttachment]>,
    pub literal_slash: bool,
}

impl DispatchInput<'_> {
    pub fn matches(&self, text: &str, images: Option<&[ImageAttachment]>, literal: bool) -> bool {
        self.text == text && self.images == images && self.literal_slash == literal
    }
}

impl Runtime {
    pub(super) fn node_input_binding(&self, id: &str) -> Option<DispatchInput<'_>> {
        let mut prepared = false;
        self.state.events.iter().rev().find_map(|event| match &event.kind {
            EventKind::Prepared { execution_id, .. } if execution_id == id => {
                prepared = true;
                None
            }
            EventKind::NodeInputBound {
                execution_id, instruction, images, literal_slash, replay_of, session_bytes,
            } if execution_id == id => Some(DispatchInput {
                prepared,
                session_bytes: *session_bytes,
                text: instruction,
                images: images.as_deref(),
                literal_slash: *literal_slash,
                replay_of: replay_of.as_deref(),
            }),
            _ => None,
        })
    }

    pub(super) fn replay_node_input(&self, previous: &Execution, opening: bool) -> Result<InputSource, String> {
        let input = self.node_input_binding(&previous.id)
            .ok_or("Missing durable node input binding; cannot recover this attempt")?;
        Ok(InputSource::Bound {
            replay_of: previous.id.clone(),
            text: input.text.to_owned(),
            images: input.images.map(<[_]>::to_vec),
            literal_slash: input.literal_slash,
            opening,
        })
    }

    fn input_session(&self, execution: &Execution) -> Result<Option<session_branch::Session>, String> {
        let directory = self.node_session_directory(execution)?;
        let session = session_branch::find_session_file(&directory, &execution.session_id)?;
        if let Some((_, _, header)) = &session {
            session_branch::validate_node_binding(header, &self.state.run_id, execution)?;
        }
        Ok(session)
    }

    fn session_body_bytes(&self, execution: &Execution) -> Option<u64> {
        let (_, mut reader, _) = self.input_session(execution).ok()??;
        let size = reader.get_ref().metadata().ok()?.len();
        size.checked_sub(reader.stream_position().ok()?)
    }

    /// Prepared seals files, not the prompt. A user entry can be durable
    /// before the first output flush. Only a proven empty suffix permits replay.
    pub(super) fn prepared_input_unread(&self, execution: &Execution) -> Result<bool, String> {
        // Continue has no binding. Preparation-only failures never launched Pi.
        let Some(input) = self.node_input_binding(&execution.id).filter(|input| input.prepared) else {
            return Ok(false);
        };
        if self.execution_has_session_activity(execution) {
            return Ok(false);
        }
        self.input_delivered(execution, input.session_bytes)
            .map(|delivered| !delivered)
            .map_err(|error| format!("Cannot verify Pi input delivery for {}: {error}", execution.node))
    }

    fn input_delivered(&self, execution: &Execution, cursor: Option<u64>) -> Result<bool, String> {
        let Some((_, reader, header)) = self.input_session(execution)? else {
            // A fork can stop before its file exists, but a lost writer with
            // prior activity must never become a new conversation.
            if self.state.node_session_origin(execution).id == execution.id
                || !self.node_session_has_activity(execution)
            {
                return Ok(false);
            }
            return Err("Missing Pi session with previous activity".into());
        };
        if let Some(cursor) = cursor {
            return session_branch::input_delivered(reader, cursor);
        }

        // A transient session read failure at admission leaves the cursor unknown.
        // Require exact evidence of the prior deliveries in this writer.
        let mut prior = Vec::new();
        for previous in self.state.executions.iter()
            .take_while(|e| e.id != execution.id)
            .filter(|e| e.node == execution.node && e.session_id == execution.session_id)
        {
            prior.extend(self.edit_users(previous, None)?);
        }
        let inherited = header["piNInheritedEntries"].as_u64().unwrap_or(0);
        session_branch::verify_uncursored_input(reader, inherited, &prior)
    }

    /// The RPC result, not the provider diagnosis, tells us whether to
    /// check for a rejected prompt. Interrupted launches use the same proof.
    /// Unreadable evidence keeps the claim pending but cannot authorize edits.
    pub(super) fn settle_node_input(
        &self, node: &str, id: &str, output_bytes: usize, error: &mut ExecutionFailure,
    ) {
        let check_delivery = error.prompt_rejected || error.kind().interrupted() || self.feedback_interrupts(node);
        let conflict = error.kind() == FailureKind::WorkspaceConflict;
        if !check_delivery && !conflict {
            return;
        }
        let Some(execution) = self.state.executions.iter().rev()
            .find(|e| e.id == id && e.node == node && e.output_bytes == output_bytes)
        else {
            error.settle_input(false, None);
            return;
        };
        let unread = if check_delivery { self.prepared_input_unread(execution) } else { Ok(false) };
        // A pre-launch composition block has no Prepared cursor to inspect.
        // Both kinds of tip edit must pin the actual writer before Failed.
        let blocked = conflict && self.state.is_standalone(execution)
            && self.state.node_session_origin(execution).id != execution.id
            && self.node_input_binding(id).is_some_and(|input| !input.prepared);
        let seal = if (blocked || matches!(unread, Ok(true))) && !self.state.stale_node_attempt(execution) {
            self.node_session_directory(execution).and_then(|dir| {
                session_branch::writer_seal(&dir, &execution.session_id, Path::new(&execution.worktree))
            }).ok()
        } else {
            None
        };
        error.settle_input(unread.unwrap_or(true), seal);
    }

    pub(super) fn input_failure(&self, execution: &Execution) -> Option<&ExecutionFailure> {
        self.state.events.iter().rev().find_map(|event| match &event.kind {
            EventKind::Failed { execution_id: Some(id), error, .. } if id == &execution.id => Some(error),
            _ => None,
        })
    }

    pub(super) fn input_was_unread(&self, execution: &Execution) -> bool {
        self.input_failure(execution).is_some_and(|error| error.input_pending)
    }

    /// Recheck the actual append window at admission: a late user row wins
    /// over a pending failure, and a damaged writer permits neither choice.
    pub(super) fn bound_input_pending(&self, previous: &Execution, retrying_edit: bool) -> Result<bool, String> {
        if previous.pid.is_none() && self.state.execution_is_preparation_only(previous) {
            return Ok(self.node_input_binding(&previous.id).is_some()
                && self.state.events.iter().rev().any(|e| matches!(&e.kind,
                    EventKind::Started { execution, fresh_restart: false, .. } if execution.id == previous.id)));
        }
        if self.input_was_unread(previous) || retrying_edit {
            return self.prepared_input_unread(previous);
        }
        Ok(false)
    }

    /// Only an explicit replay can transfer delivery. A Continue, another
    /// equal-text prompt, a different session or an intervening cut ends it.
    pub(super) fn input_replays<'a>(
        &'a self, anchor: &'a Execution,
    ) -> impl Iterator<Item = (&'a Execution, DispatchInput<'a>)> {
        let retired = &self.state.superseded_execution_ids;
        let saved = retired.contains(&anchor.id);
        self.state.executions.iter()
            .skip_while(move |e| e.id != anchor.id).skip(1)
            .filter(move |e| e.node == anchor.node)
            .scan(anchor, move |previous, next| {
                if previous.status != "failed" || next.session_id != previous.session_id
                    || retired.contains(&next.id) != saved
                {
                    return None;
                }
                let input = self.node_input_binding(&next.id)?;
                if input.replay_of != Some(previous.id.as_str()) {
                    return None;
                }
                *previous = next;
                Some((next, input))
            })
    }

    pub(super) fn empty_opening_session(&self, execution: &Execution) -> bool {
        self.input_was_unread(execution)
            && self.input_session(execution).is_ok_and(|session| {
                session.is_some_and(|(_, reader, _)| session_branch::input_delivered(reader, 0) == Ok(false))
            })
    }

    pub(super) fn bind_node_input(
        &self,
        node: &Node,
        mode: InputPlan,
        mut source: InputSource,
        recover_instruction: bool,
    ) -> Result<BoundInput, String> {
        let state = &self.state.nodes[&node.id];
        let (include_instruction, literal_instruction) = if state.instruction.is_empty()
            && state.instruction_images.is_none()
        {
            (false, false)
        } else {
            self.instruction_delivery(&node.id, &state.pending_messages, recover_instruction)
        };
        let feedback = state.feedback_continuation.as_ref();
        let delivered = feedback.is_some_and(|input| input.delivery_id.is_some());
        let mut images = match &mut source {
            InputSource::Bound { images, .. } => images.take(),
            InputSource::Feedback { .. } => feedback.and_then(|input| input.images.clone()),
            _ if include_instruction && !delivered => state.instruction_images.clone(),
            _ => None,
        }
        .unwrap_or_default();
        // Number queued attachments after any retained input. Read the queue
        // in place; cloning it here would duplicate every base64 attachment.
        let queued = state
            .pending_prompt_after_images(images.len())
            .map(|(text, extra)| {
                images.extend(extra.unwrap_or_default());
                text
            });
        let with_instruction = || match queued.as_deref() {
            Some(prompt) if include_instruction && !state.instruction.is_empty() => {
                format!("{}\n\n{prompt}", state.instruction)
            }
            Some(prompt) => prompt.to_owned(),
            None => state.instruction.clone(),
        };
        // Bind intent to the same input as the task, not the text of a prior
        // turn. A recovered attempt owns its original flag even after restart.
        let literal_slash = match &source {
            InputSource::Bound { literal_slash, .. } => *literal_slash,
            InputSource::NewSession | InputSource::FailedBeforeSession if self.is_serial() && state.edit_execution_id.is_none() => {
                self.state.planning.as_ref().is_some_and(|p| p.literal_slash)
            }
            _ if include_instruction && !state.instruction.is_empty() => literal_instruction,
            _ => state.pending_messages.first().is_some_and(|m| m.literal_slash),
        };
        let mut replay_of = None;
        let task = match source {
            InputSource::Bound { text, opening, replay_of: previous, .. } => {
                replay_of = Some(previous);
                match queued {
                    Some(prompt) if opening => format!("{text}\n{prompt}"),
                    Some(prompt) => format!("{text}\n\n{prompt}"),
                    None => text,
                }
            }
            InputSource::Feedback { rebase } => {
                let notice = feedback
                    .and_then(|input| input.instruction.as_deref())
                    .ok_or("Feedback continuation message is not configured")?;
                let prompt = match queued {
                    Some(prompt) => format!("{notice}\n\n{prompt}"),
                    None => notice.to_owned(),
                };
                if mode == InputPlan::RecoverInitial && rebase {
                    format!("{}\n\n{prompt}", node.task)
                } else {
                    prompt
                }
            }
            // An already delivered feedback notice is not part of a new human turn.
            _ if delivered && queued.is_some() => queued.unwrap(),
            InputSource::UnstartedFollowup => with_instruction(),
            InputSource::FailedBeforeSession => {
                let followup = with_instruction();
                if followup.is_empty() {
                    node.task.clone()
                } else if matches!(
                    self.state.pending_node_edit(&node.id),
                    Some(EventKind::ConversationEdited { first_turn: true, .. })
                ) {
                    // The writer may be a fork. Its origin cannot tell us
                    // whether the replacement already includes the task.
                    followup
                } else {
                    format!("{}\n{followup}", node.task)
                }
            }
            InputSource::NewSession | InputSource::ExistingSession => match queued.as_deref() {
                Some(prompt) if matches!(source, InputSource::NewSession) => {
                    format!("{}\n\n{prompt}", node.task)
                }
                Some(_) => with_instruction(),
                None if mode == InputPlan::Continue => String::new(),
                None if state.human_instruction
                    && has_message_content(&state.instruction, Some(&images)) =>
                {
                    state.instruction.clone()
                }
                None if state.instruction.is_empty() => node.task.clone(),
                None => format!("{}\n{}", node.task, state.instruction),
            },
        };
        Ok(BoundInput {
            replay_of,
            mode,
            literal_slash: literal_slash && task.starts_with('/'),
            task,
            images: (!images.is_empty()).then_some(images),
        })
    }
}

impl BoundInput {
    pub(super) fn start_events(
        &self,
        runtime: &Runtime,
        execution: &Execution,
        session: &SessionPlan<String, Box<Execution>>,
    ) -> (Vec<EventKind>, Option<String>) {
        let state = &runtime.state.nodes[&execution.node];
        let mut events = Vec::new();
        let mut feedback_delivery_id = None;
        if self.mode != InputPlan::Continue {
            // A fork copies exactly the source body but replaces its header.
            // Do not count a previous turn (even one with identical text) as
            // evidence that the new prompt reached Pi.
            let session_bytes = match session {
                SessionPlan::New => Some(0),
                SessionPlan::Existing(_) if self.mode == InputPlan::RecoverInitial => Some(0),
                SessionPlan::Existing(_) => runtime.session_body_bytes(execution),
                SessionPlan::Fork(writer) => runtime.session_body_bytes(writer),
            };
            events.push(EventKind::NodeInputBound {
                execution_id: execution.id.clone(),
                replay_of: self.replay_of.clone(),
                session_bytes,
                literal_slash: self.literal_slash,
                instruction: self.task.clone(),
                images: self.images.clone(),
            });
            if let Some(input) = &state.feedback_continuation {
                // Pin the exact accepted payload and its delivery identity in
                // the same transaction that claims queued human messages.
                feedback_delivery_id = Some(execution.id.clone());
                events.push(EventKind::FeedbackContinuationQueued {
                    node: execution.node.clone(),
                    continuation: FeedbackContinuation {
                        instruction: Some(self.task.clone()),
                        images: self.images.clone(),
                        delivery_id: feedback_delivery_id.clone(),
                        anchor_execution_id: input.anchor_execution_id.clone(),
                        target: input.target.clone(),
                        sender: input.sender,
                        dispatched: input.dispatched,
                    },
                });
            }
        }
        events.push(EventKind::Started {
            execution: execution.clone(),
            message_sequences: Some(
                state
                    .pending_messages
                    .iter()
                    .map(|msg| msg.sequence)
                    .collect(),
            ),
            fresh_restart: matches!(session, SessionPlan::New),
        });
        (events, feedback_delivery_id)
    }
}
