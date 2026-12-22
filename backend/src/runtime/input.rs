//! Bind a node's model input independently of its physical workspace. The
//! worker and the durable Started transaction must receive the same turn.
use super::plan::InputPlan;
use super::*;

pub(super) enum InputSource {
    /// A previous dispatch claimed these messages but never delivered them.
    Bound {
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
    pub task: String,
    pub literal_slash: bool,
    pub images: Option<Vec<ImageAttachment>>,
    pub mode: InputPlan,
}

impl Runtime {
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
        let task = match source {
            InputSource::Bound { text, opening, .. } => match queued {
                Some(prompt) if opening => format!("{text}\n{prompt}"),
                Some(prompt) => format!("{text}\n\n{prompt}"),
                None => text,
            },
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
        state: &NodeState,
        execution: &Execution,
        fresh_restart: bool,
    ) -> (Vec<EventKind>, Option<String>) {
        let mut events = Vec::new();
        let mut feedback_delivery_id = None;
        if self.mode != InputPlan::Continue {
            events.push(EventKind::NodeInputBound {
                execution_id: execution.id.clone(),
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
            fresh_restart,
        });
        (events, feedback_delivery_id)
    }
}
