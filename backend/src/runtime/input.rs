//! Bind a node's model input independently of its physical workspace. The
//! worker and the durable Started transaction must receive the same turn.
use super::plan::{InputPlan, SessionPlan};
use super::*;
mod delivery;
pub(super) use delivery::Reconciliation;

#[derive(Clone, Copy)]
pub(super) enum InputSource<'a> {
    /// Borrow the journal entry until a physical slot is actually available.
    /// The same binding supplies the channel, payload and retry identity.
    Bound { owner: &'a str, input: DispatchInput<'a>, opening: bool },
    Feedback,
    FailedBeforeSession,
    NewSession,
    ExistingSession,
}

/// A launch owns exactly one operation. Feedback authorization refers to
/// the worker; the stable user receipt always refers to the turn.
#[derive(Clone, Debug)]
pub(super) enum Dispatch {
    User(String),
    Feedback(String),
}

impl Job {
    pub fn turn_id(&self) -> Option<&str> {
        match self.plan.input.turn()? {
            Dispatch::User(id) | Dispatch::Feedback(id) => Some(id),
        }
    }

    pub fn is_continuation(&self) -> bool {
        matches!(self.plan.input, InputPlan::Continue)
    }

    pub(super) fn execution_input(&self) -> engine::ExecutionInput<'_> {
        match self.plan.input.turn() {
            None => engine::ExecutionInput::Continue,
            Some(Dispatch::User(turn_id)) => engine::ExecutionInput::NodeTurn {
                text: &self.task, literal_slash: self.literal_slash, turn_id,
            },
            Some(Dispatch::Feedback(turn_id)) => engine::ExecutionInput::Feedback {
                text: &self.task, delivery_id: &self.execution.id, turn_id,
            },
        }
    }
}

pub(super) struct BoundInput<'a> {
    plan: InputPlan<InputSource<'a>>,
    pub task: String,
    pub literal_slash: bool,
    pub images: Option<Vec<ImageAttachment>>,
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

impl Runtime {
    pub(super) fn node_input_binding(&self, id: &str) -> Option<DispatchInput<'_>> {
        self.state.turn_input(id)
    }

    pub(super) fn replay_node_input<'a>(
        &'a self, previous: &'a Execution, opening: bool,
    ) -> Result<InputSource<'a>, String> {
        let input = self.node_input_binding(&previous.id)
            .ok_or("Missing durable node input binding; cannot recover this attempt")?;
        if !self.input_deferred(previous) {
            return Err("Cannot replay a node input without a deferred delivery decision".into());
        }
        Ok(InputSource::Bound { owner: &previous.id, input, opening })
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

    /// Only a fresh input may consult the instruction slot. A retry gets
    /// its complete payload and literal flag from the recorded turn instead.
    fn instruction_delivery(&self, node: &str) -> (bool, bool) {
        let state = &self.state.nodes[node];
        let repairing = !state.feedback_inputs.is_empty();
        let Some(directive) = self
            .state
            .events
            .iter()
            .rev()
            .find(|event| match &event.kind {
                EventKind::Invalidated {
                    target,
                    instruction,
                    images,
                    human,
                    ..
                } => target == node && (!repairing || !human)
                    && has_message_content(instruction, images.as_deref()),
                // Direct's opening images live on Routed, not Invalidated.
                // They belong to that dispatch, not a later empty Continue.
                EventKind::Routed { plan_type, images: Some(_) } => plan_type == "serial" && node == "task",
                EventKind::ConversationEdited { target, .. } => target == node,
                EventKind::FeedbackContinuationQueued { node: target, .. } => target == node,
                _ => false,
            })
        else {
            return (true, false);
        };
        let queued = state.pending_messages
            .iter()
            .any(|message| message.sequence == directive.sequence);
        let dispatched = self.state.events.iter().any(|event| event.sequence > directive.sequence
            && matches!(&event.kind, EventKind::Started { execution, .. }
                if execution.node == node && !self.state.superseded_execution_ids.contains(&execution.id)));
        let literal = matches!(&directive.kind,
            EventKind::ConversationEdited { literal_slash: true, .. }
            | EventKind::Invalidated { literal_slash: true, .. });
        (!queued && !dispatched, literal)
    }

    pub(super) fn bind_node_input<'a>(
        &self, node: &Node, plan: InputPlan<InputSource<'a>>,
    ) -> Result<BoundInput<'a>, String> {
        let state = &self.state.nodes[&node.id];
        let Some(&source) = plan.turn() else {
            if !state.pending_messages.is_empty() {
                return Err("Cannot claim queued messages with an empty continuation".into());
            }
            return Ok(BoundInput { plan, task: String::new(), images: None, literal_slash: false });
        };
        let (include_instruction, literal_instruction) = if matches!(source, InputSource::Bound { .. })
            || (state.instruction.is_empty() && state.instruction_images.is_none())
        {
            // A replay uses the immutable batch, not the current instruction slot.
            (false, false)
        } else {
            self.instruction_delivery(&node.id)
        };
        let feedback = state.feedback_continuation.as_ref();
        let dispatched = feedback.is_some_and(|notice| notice.dispatched);
        let mut images = match source {
            InputSource::Bound { input, .. } => input.images.map(<[_]>::to_vec),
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
            InputSource::Bound { input, .. } => input.literal_slash,
            InputSource::NewSession | InputSource::FailedBeforeSession if self.is_serial() && state.edit_execution_id.is_none() => {
                self.state.planning.as_ref().is_some_and(|p| p.literal_slash)
            }
            _ if include_instruction && !state.instruction.is_empty() => literal_instruction,
            _ => state.pending_messages.first().is_some_and(|m| m.literal_slash),
        };
        let task = match source {
            InputSource::Bound { input, opening, .. } => {
                let text = input.text;
                match queued {
                    Some(prompt) if opening => format!("{text}\n{prompt}"),
                    Some(prompt) => format!("{text}\n\n{prompt}"),
                    None => text.to_owned(),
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
                if matches!(plan, InputPlan::RecoverInitial(_)) {
                    format!("{}\n\n{prompt}", node.task)
                } else {
                    prompt
                }
            }
            // An already delivered feedback notice is not part of a new human turn.
            _ if dispatched && queued.is_some() => queued.unwrap(),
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
            plan,
            literal_slash: literal_slash && task.starts_with('/'),
            task,
            images: (!images.is_empty()).then_some(images),
        })
    }
}

impl BoundInput<'_> {
    /// Choose the immutable batch exactly once. Neither the RPC adapter
    /// nor replay ever infers identity from a queue or execution ID.
    pub(super) fn start_events(
        &self,
        runtime: &Runtime,
        execution: &Execution,
        session: &SessionPlan,
    ) -> Result<(Vec<EventKind>, InputPlan<Dispatch>), String> {
        let state = &runtime.state.nodes[&execution.node];
        let mut events = Vec::new();
        // A continuation claims no payload, but still needs a real writer.
        // In particular, losing an uncreated fork's anchor cannot turn its
        // pending prompt into an empty Continue.
        let session_bytes = match (session, self.plan) {
            (SessionPlan::New, InputPlan::Continue) =>
                return Err("Cannot continue without a retained Pi writer".into()),
            (SessionPlan::New, _) | (SessionPlan::Existing(_), InputPlan::RecoverInitial(_)) => Some(0),
            (SessionPlan::Existing(_), _) => runtime.session_body_bytes(execution)?,
            (SessionPlan::Fork(writer), _) => runtime.session_body_bytes(writer)?,
        };
        let dispatch = self.plan.try_map(|source| {
            let (channel, retry) = match source {
                InputSource::Bound { owner, input, .. } => (input.channel, Some((owner, input))),
                InputSource::Feedback => (NodeChannel::Feedback, None),
                _ => (NodeChannel::User, None),
            };
            let id = match retry {
                Some((parent, input)) if state.pending_messages.is_empty() => {
                    if !input.matches(&self.task, self.images.as_deref(), self.literal_slash) {
                        return Err("Retry cannot replace an immutable node input".into());
                    }
                    events.push(EventKind::NodeInputRetried {
                        node: execution.node.clone(),
                        execution_id: execution.id.clone(),
                        turn_id: input.turn_id,
                        replay_of: parent.to_owned(),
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
                        replay_of: retry.map(|(owner, _)| owner.to_owned()),
                        session_bytes,
                        literal_slash: self.literal_slash,
                        instruction: self.task.clone(),
                        images: self.images.clone(),
                    });
                    id
                }
            };
            Ok(match channel {
                NodeChannel::User => Dispatch::User(id.to_string()),
                NodeChannel::Feedback => Dispatch::Feedback(id.to_string()),
            })
        })?;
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
