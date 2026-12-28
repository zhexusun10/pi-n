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
    Feedback,
    UnstartedFollowup,
    FailedBeforeSession,
    NewSession,
    ExistingSession,
}

/// A launch owns exactly one operation. Feedback authorization refers to
/// the worker; the stable user receipt always refers to the turn.
#[derive(Clone, Debug)]
pub(super) enum Dispatch {
    Continue,
    User(String),
    Feedback(String),
}

impl Job {
    pub fn turn_id(&self) -> Option<&str> {
        match &self.dispatch {
            Dispatch::Continue => None,
            Dispatch::User(id) | Dispatch::Feedback(id) => Some(id),
        }
    }

    pub fn is_continuation(&self) -> bool {
        matches!(self.dispatch, Dispatch::Continue)
    }

    pub(super) fn execution_input(&self) -> engine::ExecutionInput<'_> {
        match &self.dispatch {
            Dispatch::Continue => engine::ExecutionInput::Continue,
            Dispatch::User(turn_id) => engine::ExecutionInput::NodeTurn {
                text: &self.task, literal_slash: self.literal_slash, turn_id,
            },
            Dispatch::Feedback(turn_id) => engine::ExecutionInput::Feedback {
                text: &self.task, delivery_id: &self.execution.id, turn_id,
            },
        }
    }
}

pub(super) struct BoundInput {
    channel: NodeChannel,
    replay_of: Option<String>,
    pub task: String,
    pub literal_slash: bool,
    pub images: Option<Vec<ImageAttachment>>,
    pub mode: InputPlan,
}

#[cfg(test)]
#[test]
fn dispatch_requires_identity_and_a_recorded_cursor_or_absent_writer() {
    let mut event = serde_json::json!({
        "type":"node_input_bound","node":"task","execution_id":"worker","instruction":"test",
        "turn_id":Uuid::new_v4(), "channel":"user"
    });
    assert!(serde_json::from_value::<EventKind>(event.clone()).is_err());
    let mut missing = event.clone();
    missing["session_bytes"] = serde_json::Value::Null;
    missing.as_object_mut().unwrap().remove("turn_id");
    assert!(serde_json::from_value::<EventKind>(missing).is_err());
    for value in [serde_json::json!(null), serde_json::json!(0), serde_json::json!(17)] {
        event["session_bytes"] = value;
        let current = serde_json::from_value::<EventKind>(event.clone()).unwrap();
        assert_eq!(serde_json::to_value(current).unwrap(), event);
    }
}

/// Reconcile one turn at admission. A late receipt must be persisted with
/// the new attempt, even if that attempt itself fails before dispatch.
#[derive(Clone, Copy, Default)]
pub(super) enum Reconciliation<'a> {
    #[default]
    None,
    Replay { owner: &'a Execution, seal: [u8; 20] },
    Received { owner: &'a Execution, seal: [u8; 20], late: bool },
}

impl Runtime {
    pub(super) fn node_input_binding(&self, id: &str) -> Option<DispatchInput<'_>> {
        self.state.turn_input(id)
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

    fn session_body_bytes(&self, execution: &Execution) -> Result<Option<u64>, String> {
        let Some((_, mut reader, _)) = self.input_session(execution)? else {
            // The in-process fixture actuator has no Pi writer at all.
            #[cfg(feature = "fixture")]
            if self.state.config.as_ref().is_some_and(|c| c.engine == crate::fixture::ENGINE) {
                return Ok(None);
            }
            return Err("Cannot admit a node turn without its retained Pi writer".into());
        };
        let size = reader.get_ref().metadata().map_err(|e| e.to_string())?.len();
        let header = reader.stream_position().map_err(|e| e.to_string())?;
        let bytes = size.checked_sub(header).ok_or("Truncated Pi session header")?;
        Ok(Some(bytes))
    }

    /// The sole delivery proof for both channels. A user entry can be
    /// durable before the first output flush. Only a proven empty suffix
    /// permits replay, never a missing binding or a conflicting receipt.
    pub(super) fn turn_pending_at_writer(&self, execution: &Execution) -> Result<bool, String> {
        let input = self.node_input_binding(&execution.id).ok_or("Missing durable node input binding")?;
        let delivered = match input.channel {
            NodeChannel::User => self.input_delivered_at_cursor(execution, input),
            NodeChannel::Feedback => feedback_continuation::feedback_receipt(self, execution),
        }.map_err(|error| format!("Cannot verify Pi input delivery for {}: {error}", execution.node))?;
        // A lost append can leave exactly the old byte count. Worker
        // activity may veto a replay, but can never prove delivery.
        if !delivered && self.state.node_turns.observed(&execution.id) {
            return Err("Pi execution has activity without a matching turn receipt; refusing to resend".into());
        }
        Ok(!delivered)
    }

    pub(super) fn input_delivered_at_cursor(&self, execution: &Execution, input: DispatchInput<'_>) -> Result<bool, String> {
        let Some((_, reader, _)) = self.input_session(execution)? else {
            // A fork can stop before its file exists, but a lost writer with
            // prior activity must never become a new conversation.
            if self.state.node_session_origin(execution).id == execution.id
                || !self.node_session_has_activity(execution)
            {
                return Ok(false);
            }
            return Err("Missing Pi session with previous activity".into());
        };
        let id = input.turn_id.to_string();
        let turn = match input.channel {
            NodeChannel::User => session_branch::TurnReceipt::Node(&id),
            NodeChannel::Feedback => session_branch::TurnReceipt::Feedback(&id),
        };
        // A writer that did not exist at admission cannot establish which
        // entries predate this claim. Never reconstruct the cursor from logs.
        let cursor = input.session_bytes.ok_or("No recorded boundary for this Pi writer")?;
        session_branch::input_delivered(reader, cursor, Some(turn))
    }

    /// Use the same commit boundary for live failures, batched terminals
    /// and crash recovery. A receipt must never trail its Failed event.
    pub(super) fn with_input_decisions(&self, mut events: Vec<EventKind>) -> Result<Vec<EventKind>, String> {
        let mut observed = BTreeSet::new();
        let mut checked = BTreeSet::new();
        let mut decisions = Vec::new();
        for (index, event) in events.iter().enumerate() {
            match event {
                EventKind::Output { execution_id, text }
                    if self.state.node_turns.awaiting_progress(execution_id)
                        && !observed.contains(execution_id.as_str())
                        && engine::mailbox::turn_progress(text) =>
                {
                    observed.insert(execution_id.as_str());
                    decisions.push((index, EventKind::NodeInputObserved { execution_id: execution_id.clone() }));
                }
                EventKind::Failed { node, execution_id: Some(id), .. } => {
                    if let Some(decision) = self.settle_node_input(node, id, observed.contains(id.as_str())) {
                        decisions.push((index, decision));
                    }
                }
                _ => {
                    // A late Pi append must win before an invalidation can
                    // restore the same user message into a different batch.
                    for writer in self.state.restoring_claims(event) {
                        if checked.insert(&writer.id) {
                            if let Some(receipt) = self.late_claim_receipt(writer)? {
                                decisions.push((index, receipt));
                            }
                        }
                    }
                }
            }
        }
        for (index, decision) in decisions.into_iter().rev() {
            events.insert(index, decision);
        }
        Ok(events)
    }

    fn late_claim_receipt(&self, writer: &Execution) -> Result<Option<EventKind>, String> {
        if self.input_deferred(writer) && !self.turn_pending_at_writer(writer)? {
            return Ok(Some(EventKind::NodeInputDelivered { execution_id: writer.id.clone() }));
        }
        Ok(None)
    }

    /// A successful parent follow-up can itself restore child claims. Check
    /// them before choosing the worker terminal so an unreadable receipt
    /// cannot leave a finished worker recorded as running.
    pub(super) fn followup_receipts(&self, node: &str, head: &str) -> Result<Vec<EventKind>, String> {
        let mut receipts = Vec::new();
        for writer in self.state.followup_claims(node, head) {
            let receipt = self.late_claim_receipt(writer).map_err(|error| {
                format!("Cannot invalidate downstream node '{}': {error}", writer.node)
            })?;
            if let Some(receipt) = receipt {
                receipts.push(receipt);
            }
        }
        Ok(receipts)
    }

    /// Bindings are pending until Pi consumes the opening. The workspace
    /// gate determines whether dispatch was possible, not whether it ran.
    /// If the writer is unavailable, defer without granting edit authority.
    fn settle_node_input(&self, node: &str, id: &str, observed: bool) -> Option<EventKind> {
        let execution = self.state.turn_execution(id).filter(|e| e.node == node)?;
        let input = self.node_input_binding(id)?;
        let unread = match self.turn_pending_at_writer(execution) {
            Ok(value) => value,
            Err(_) => return Some(EventKind::NodeInputDeferred {
                execution_id: id.to_owned(), writer_seal: None,
            }),
        };
        if !unread {
            return Some(EventKind::NodeInputDelivered { execution_id: id.to_owned() });
        }
        let writer_seal = if !observed && !self.state.stale_node_attempt(execution)
            && (input.prepared || self.state.is_standalone(execution))
        {
            self.seal_input_writer(execution).ok()
        } else {
            None
        };
        Some(EventKind::NodeInputDeferred { execution_id: id.to_owned(), writer_seal })
    }

    fn seal_input_writer(&self, owner: &Execution) -> Result<[u8; 20], String> {
        session_branch::writer_seal(
            &self.node_session_directory(owner)?, &owner.session_id, Path::new(&owner.worktree),
        ).map_err(|error| format!("Cannot verify Pi input delivery for {}: {error}", owner.node))
    }

    pub(super) fn pending_writer_seal(&self, execution: &Execution) -> Option<&[u8; 20]> {
        self.state.deferred_seal(&execution.id).ok().flatten()
    }

    pub(super) fn input_deferred(&self, execution: &Execution) -> bool {
        matches!(self.state.node_turns.delivery(&execution.id), Some(InputDelivery::Deferred { .. }))
    }

    /// The projected owner survives empty continuations. Only the original
    /// writer may corroborate a receipt or authorize another dispatch.
    pub(super) fn reconcile_turn(&self, previous: &Execution) -> Result<Reconciliation<'_>, String> {
        let Some(owner) = self.state.active_input(previous)? else {
            return Ok(Reconciliation::None);
        };
        let delivery = self.state.node_turns.delivery(&owner.id)
            .ok_or("Missing active turn delivery state")?;
        let seal = match delivery {
            InputDelivery::Completed => return Ok(Reconciliation::None),
            InputDelivery::Delivered => None,
            InputDelivery::Deferred { .. } => self.state.deferred_seal(&owner.id)?.copied(),
            InputDelivery::Pending | InputDelivery::Observed => {
                return Err("Failed turn is missing its delivery decision".into());
            }
        };
        if self.node_input_binding(&owner.id).is_none() {
            return Err("Missing durable node input binding; cannot recover this attempt".into());
        }
        let current = self.seal_input_writer(owner)?;
        if self.turn_pending_at_writer(owner)? {
            if matches!(delivery, InputDelivery::Delivered) {
                return Err("Pi session lost a confirmed turn receipt; cannot safely continue".into());
            }
            Ok(Reconciliation::Replay { owner, seal: seal.unwrap_or(current) })
        } else {
            Ok(Reconciliation::Received {
                owner, seal: current, late: matches!(delivery, InputDelivery::Deferred { .. }),
            })
        }
    }

    pub(super) fn input_replays<'a>(
        &'a self, anchor: &'a Execution,
    ) -> impl Iterator<Item = (&'a Execution, DispatchInput<'a>)> {
        let retired = &self.state.superseded_execution_ids;
        let saved = retired.contains(&anchor.id);
        let mut previous = anchor;
        std::iter::from_fn(move || {
            let next = self.state.next_input(previous)?;
            if next.session_id != previous.session_id || next.node != previous.node
                || retired.contains(&next.id) != saved
            {
                return None;
            }
            let input = self.node_input_binding(&next.id)?;
            if input.replay_of != Some(previous.id.as_str()) { return None; }
            previous = next;
            Some((next, input))
        })
    }

    pub(super) fn empty_opening_session(&self, execution: &Execution) -> bool {
        self.input_deferred(execution)
            && self.input_session(execution).is_ok_and(|session| {
                session.is_some_and(|(_, reader, _)| session_branch::input_delivered(reader, 0, None) == Ok(false))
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
        let dispatched = feedback.is_some_and(|notice| notice.dispatched);
        let mut images = match &mut source {
            InputSource::Bound { images, .. } => images.take(),
            _ if include_instruction && !dispatched => state.instruction_images.clone(),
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
        let channel = if matches!(source, InputSource::Feedback) {
            NodeChannel::Feedback
        } else {
            NodeChannel::User
        };
        let task = match source {
            InputSource::Bound { text, opening, replay_of: previous, .. } => {
                replay_of = Some(previous);
                match queued {
                    Some(prompt) if opening => format!("{text}\n{prompt}"),
                    Some(prompt) => format!("{text}\n\n{prompt}"),
                    None => text,
                }
            }
            InputSource::Feedback => {
                let notice = feedback
                    .and_then(|input| input.instruction.as_deref())
                    .ok_or("Feedback continuation message is not configured")?;
                let prompt = match queued {
                    Some(prompt) => format!("{notice}\n\n{prompt}"),
                    None => notice.to_owned(),
                };
                if mode == InputPlan::RecoverInitial {
                    format!("{}\n\n{prompt}", node.task)
                } else {
                    prompt
                }
            }
            // An already delivered feedback notice is not part of a new human turn.
            _ if dispatched && queued.is_some() => queued.unwrap(),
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
            channel,
            replay_of,
            mode,
            literal_slash: literal_slash && task.starts_with('/'),
            task,
            images: (!images.is_empty()).then_some(images),
        })
    }
}

impl BoundInput {
    /// Choose the immutable batch exactly once. Neither the RPC adapter
    /// nor replay ever infers identity from a queue or execution ID.
    pub(super) fn start_events(
        &self,
        runtime: &Runtime,
        execution: &Execution,
        session: &SessionPlan<String, Box<Execution>>,
    ) -> Result<(Vec<EventKind>, Dispatch), String> {
        let state = &runtime.state.nodes[&execution.node];
        let mut events = Vec::new();
        // A continuation claims no payload, but still needs a real writer.
        // In particular, losing an uncreated fork's anchor cannot turn its
        // pending prompt into an empty Continue.
        let session_bytes = match (session, self.mode) {
            (SessionPlan::New, InputPlan::Continue) =>
                return Err("Cannot continue without a retained Pi writer".into()),
            (SessionPlan::New, _) | (SessionPlan::Existing(_), InputPlan::RecoverInitial) => Some(0),
            (SessionPlan::Existing(_), _) => runtime.session_body_bytes(execution)?,
            (SessionPlan::Fork(writer), _) => runtime.session_body_bytes(writer)?,
        };
        let mut dispatch = Dispatch::Continue;
        if self.mode != InputPlan::Continue {
            let previous = self.replay_of.as_ref().map(|id| {
                runtime.node_input_binding(id).ok_or("Missing durable node input binding")
            }).transpose()?;
            let channel = previous.map_or(self.channel, |input| input.channel);
            let id = match (&self.replay_of, previous) {
                (Some(parent), Some(input)) if state.pending_messages.is_empty() => {
                    if !input.matches(&self.task, self.images.as_deref(), self.literal_slash) {
                        return Err("Retry cannot replace an immutable node input".into());
                    }
                    events.push(EventKind::NodeInputRetried {
                        node: execution.node.clone(),
                        execution_id: execution.id.clone(),
                        turn_id: input.turn_id,
                        replay_of: parent.clone(),
                        session_bytes,
                    });
                    input.turn_id
                }
                _ => {
                    let id = Uuid::new_v4();
                    events.push(EventKind::NodeInputBound {
                        node: execution.node.clone(),
                        execution_id: execution.id.clone(),
                        turn_id: id, channel,
                        replay_of: self.replay_of.clone(),
                        session_bytes,
                        literal_slash: self.literal_slash,
                        instruction: self.task.clone(),
                        images: self.images.clone(),
                    });
                    id
                }
            };
            dispatch = match channel {
                NodeChannel::User => Dispatch::User(id.to_string()),
                NodeChannel::Feedback => Dispatch::Feedback(id.to_string()),
            };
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
        Ok((events, dispatch))
    }
}
