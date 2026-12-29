//! A reservation pins a specific RPC instance while the Run commits a receipt.
//! Dropping an unsent reservation never writes to Pi or leaves a handoff lease.
use super::*;
use crate::api_contract::StreamingBehavior;
use crate::model::{DeliveryEvidence, DeliveryKey, DeliveryTarget, EventKind, Snapshot};

pub(crate) const ACK_WINDOW: Duration = Duration::from_secs(10);

// Pi owns prompt admission and the steer/followUp lanes. Its prompt RPC
// carries an opaque string. Escape the reserved prefix at this boundary so
// even an exact copy of a control frame is delivered as ordinary user text.
use crate::execution_contract::{Command as RpcFrame, CONTROL_PREFIX as PREFIX, RESERVED};

impl RpcFrame<'_> {
    pub(super) fn encode(&self) -> String {
        format!("{PREFIX}{}", serde_json::to_string(self).expect("serializable RPC frame"))
    }

    pub(super) fn command(&self) -> Value {
        serde_json::json!({"type": "prompt", "message": self.encode()})
    }
}

/// A prompt response acknowledges admission. Only the exact marked user
/// object at message_start proves consumption. The second, persistent ID
/// belongs to Planner sessions only.
pub(crate) fn receipt<'a>(
    target: DeliveryTarget<&'a str>,
    frame: &'a Value,
    user_turn_offset: Option<u64>,
) -> Option<(DeliveryKey<'a>, DeliveryEvidence<'a>)> {
    use DeliveryEvidence::*;
    use crate::transcript::{Disposition, Kind};
    match crate::transcript::kind(frame) {
        Kind::Admission => {
            let key = target.request(frame["id"].as_str()?);
            let evidence = match crate::transcript::prompt_reply(frame)? {
                Err(error) => Failed(error),
                Ok(Disposition::Queued) => Queued,
                Ok(Disposition::Handled) => Handled,
                Ok(Disposition::Started) => Accepted,
            };
            Some((key, evidence))
        }
        Kind::MessageStart if frame["message"]["role"] == "user" => {
            let id = frame["piNRequestId"].as_str()?;
            let planner_id = frame["message"].get("piNPlannerSteerId");
            match target {
                DeliveryTarget::Planner(_) => {
                    if planner_id?.as_str()? != id || uuid::Uuid::parse_str(id).is_err() {
                        return None;
                    }
                }
                DeliveryTarget::Execution(_) if planner_id.is_some() => return None,
                DeliveryTarget::Execution(_) => {}
            }
            Some((target.request(id), Consumed { user_turn_offset }))
        }
        _ => None,
    }
}

/// OutputBuffer writes JSONL, interspersed with diagnostics. The terminal
/// display suffix from Runtime::finish is arbitrary assistant text, not RPC.
pub(crate) fn receipt_frames(text: &str) -> impl Iterator<Item = Value> + '_ {
    crate::transcript::record_lines(text)
        .filter(|line| {
            line.trim_start().starts_with('{')
                && ((line.contains("\"piNRequestId\"") && line.contains("\"message_start\""))
                    || (line.contains("\"command\"")
                        && line.contains("\"response\"")
                        && line.contains("\"prompt\"")))
        })
        .filter_map(|line| serde_json::from_str(line).ok())
}

/// Reduce typed Pi lifecycle signals before appending the stream. The
/// journal records the first observation, not a PID, byte count or error.
/// Progress can only forbid a blind resend; Pi is the receipt authority.
pub(crate) fn turn_progress(text: &str) -> bool {
    use crate::transcript::{kind, Kind};
    crate::transcript::record_lines(text).any(|line| {
        let Ok(frame) = serde_json::from_str::<Value>(line) else { return false };
        match kind(&frame) {
            Kind::MessageEnd => matches!(frame["message"]["role"].as_str(),
                Some("user" | "assistant" | "toolResult")),
            Kind::MessageStart => frame["message"]["role"] == "assistant",
            Kind::MessageDelta | Kind::ToolStarted | Kind::ToolProgress | Kind::ToolOutcome => true,
            _ => false,
        }
    })
}

/// Execution output and the evidence it carries share one SQLite transaction.
/// Planner streams arrive through a separate reader that uses the same decoder.
pub(crate) fn with_delivery_evidence(
    state: &Snapshot,
    mut batch: Vec<EventKind>,
) -> Vec<EventKind> {
    // The common streaming batch has neither receipts nor a terminal event.
    let stage = || state.deliveries().with_receipts(&batch);
    let mut deliveries = None;
    let mut evidence = Vec::new();
    for event in &batch {
        match event {
            EventKind::Output { execution_id, text } => {
                let target = DeliveryTarget::Execution(execution_id.as_str());
                for frame in receipt_frames(text) {
                    if let Some((key, receipt)) = receipt(target, &frame, None) {
                        evidence.extend(
                            deliveries
                                .get_or_insert_with(stage)
                                .transition(key, receipt),
                        );
                    }
                }
            }
            EventKind::Finished { execution_id, .. }
            | EventKind::Failed {
                execution_id: Some(execution_id),
                ..
            }
            | EventKind::MergerFinished { execution_id, .. }
            | EventKind::MergerFailed { execution_id, .. } => {
                deliveries
                    .get_or_insert_with(stage)
                    .finish(DeliveryTarget::Execution(execution_id), &mut evidence);
            }
            _ => {}
        }
    }
    if !evidence.is_empty() {
        // Follow previously staged decisions without separating terminal
        // events from their feedback/block barriers.
        let at = batch
            .iter()
            .rposition(|kind| kind.delivery().is_some())
            .map_or(0, |i| i + 1);
        batch.splice(at..at, evidence);
    }
    batch
}

pub(crate) fn queue_action(request_id: &str, send_now: bool) -> Value {
    let frame = if send_now {
        RpcFrame::Send { request_id }
    } else {
        RpcFrame::Withdraw { request_id }
    };
    frame.command()
}

pub(super) fn rpc_prompt(input: ExecutionInput<'_>) -> std::borrow::Cow<'_, str> {
    match input {
        ExecutionInput::Text { text, literal_slash: false } if !text.starts_with(RESERVED) => text.into(),
        ExecutionInput::Text { text, literal_slash } =>
            RpcFrame::Text { text, literal: literal_slash }.encode().into(),
        ExecutionInput::NodeTurn { text, literal_slash, turn_id } =>
            RpcFrame::NodeTurn { text, literal: literal_slash, turn_id }.encode().into(),
        ExecutionInput::PlannerTurn { text, literal_slash, note, turn_id } =>
            RpcFrame::PlannerTurn { text, literal: literal_slash, note: note.unwrap_or_default(), turn_id }.encode().into(),
        ExecutionInput::PlannerReview { text, turn_id } => RpcFrame::PlannerReview { text, turn_id }.encode().into(),
        ExecutionInput::MergerTurn { text, literal_slash, turn_id } =>
            RpcFrame::MergerTurn { text, literal: literal_slash, turn_id }.encode().into(),
        ExecutionInput::Feedback { text, delivery_id, turn_id } =>
            RpcFrame::Feedback { text, delivery_id, turn_id }.encode().into(),
        ExecutionInput::Continue => RpcFrame::Continue {}.encode().into(),
    }
}

pub(crate) struct Reservation {
    lease: RpcLease,
    command: String,
}

/// Pin the exact registration before preparing a prompt. In particular,
/// resolving Planner attachments writes files and must not race idle release.
pub(crate) struct InputSlot {
    lease: RpcLease,
    planner: bool,
}

#[cfg(test)]
impl Reservation {
    pub(crate) fn node(
        execution: &str,
        instruction: &str,
        literal: bool,
        images: Option<&[crate::model::ImageAttachment]>,
        id: &str,
        behavior: StreamingBehavior,
    ) -> Result<Self, String> {
        let inactive = "Node execution is no longer accepting messages";
        let bound = execution_registration(execution)?.ok_or(inactive)?;
        let slot = InputSlot::execution(&bound, id)?.ok_or(inactive)?;
        Ok(slot.queued(instruction, literal, images, behavior))
    }
}

impl InputSlot {
    pub(crate) fn planner(bound: &PlannerRegistration, id: &str) -> Result<Option<Self>, String> {
        Self::claim(RpcTarget::Planner(bound), id, None)
    }

    pub(crate) fn execution(
        bound: &ExecutionRegistration,
        request_id: &str,
    ) -> Result<Option<Self>, String> {
        Self::claim(RpcTarget::Execution(bound), request_id, None)
    }

    pub(super) fn claim(
        target: RpcTarget<'_>,
        id: &str,
        reply: Option<mpsc::Sender<Result<Value, String>>>,
    ) -> Result<Option<Self>, String> {
        Ok(target.reserve(id, reply)?.map(|lease| Self {
            lease, planner: matches!(target, RpcTarget::Planner(_)),
        }))
    }

    #[cfg(test)]
    pub(crate) fn queued(
        self,
        instruction: &str,
        literal: bool,
        images: Option<&[crate::model::ImageAttachment]>,
        behavior: StreamingBehavior,
    ) -> Reservation {
        self.queued_with_context(instruction, literal, images, behavior, None)
    }

    pub(crate) fn queued_with_context(
        self,
        instruction: &str,
        literal: bool,
        images: Option<&[crate::model::ImageAttachment]>,
        behavior: StreamingBehavior,
        rework: Option<&str>,
    ) -> Reservation {
        let id = self.lease.id.as_ref();
        let frame = match rework {
            Some(note) => RpcFrame::PlannerRework { text: instruction, literal, note, request_id: id },
            None => RpcFrame::Queue { text: instruction, literal, request_id: id, planner: self.planner },
        };
        let message = frame.encode();
        self.prompt(&message, images, behavior)
    }

    pub(super) fn prompt(
        self, message: &str, images: Option<&[crate::model::ImageAttachment]>, behavior: StreamingBehavior,
    ) -> Reservation {
        let mut command = serde_json::json!({
            "id": self.lease.id.as_ref(), "type": "prompt", "message": message,
            "streamingBehavior": behavior,
        });
        if let Some(images) = images.filter(|items| !items.is_empty()) {
            command["images"] = crate::model::ImageAttachment::rpc_payload(images);
        }
        Reservation { lease: self.lease, command: command.to_string() }
    }
}

impl Reservation {
    pub(crate) fn send(self) -> Result<(), String> {
        self.lease.enqueue(self.command)
    }

    #[cfg(all(test, feature = "fixture"))]
    pub(super) fn wait(self, rx: mpsc::Receiver<Result<Value, String>>) -> Result<(), String> {
        self.lease.enqueue(self.command)?;
        rx.recv_timeout(ACK_WINDOW)
            .map_err(|_| "Node did not acknowledge the steer request")??;
        Ok(())
    }
}

/// Exercise a process closing its pipe after reservation, without racing a child.
#[cfg(all(test, feature = "fixture"))]
pub(crate) fn closed_input(owner: String, planner_run: Option<String>) -> impl Drop {
    closed_pipe(owner, planner_run, None)
}

#[cfg(all(test, feature = "fixture"))]
pub(crate) fn closed_execution_input(owner: String, run: &str) -> impl Drop {
    closed_pipe(owner, None, Some(run.to_owned()))
}

#[cfg(all(test, feature = "fixture"))]
fn closed_pipe(owner: String, planner_run: Option<String>, execution_run_id: Option<String>) -> impl Drop {
    let (id, planning_id) = match &planner_run {
        Some(run) => (planner_rpc_id(run), Some(owner)),
        None => (owner, None),
    };
    let rpc = NodeRpc {
        sender: mpsc::channel().0,
        pending: Default::default(),
        instance: uuid::Uuid::new_v4().to_string(),
        ui: Default::default(),
        planning_id,
        revision_run_id: None,
        run_id: planner_run,
        execution_run_id,
    };
    assert!(rpc_registry().unwrap().insert(id.clone(), Arc::new(rpc)).is_none());
    NodeRpcGuard(id)
}

#[cfg(test)]
#[test]
fn rpc_frames_escape_every_reserved_user_prefix_once() {
    let request_id = "12345678-1234-4123-8123-123456789abc";
    let control = queue_action(request_id, true);
    assert!(control.get("streamingBehavior").is_none());
    let text = control["message"].as_str().unwrap();
    for (send_now, action) in [(true, "send"), (false, "withdraw")] {
        let command = queue_action(request_id, send_now);
        assert_eq!(command["type"], "prompt");
        let data = command["message"].as_str().unwrap().strip_prefix(PREFIX).unwrap();
        assert_eq!(serde_json::from_str::<Value>(data).unwrap(),
            serde_json::json!({"kind": action, "requestId": request_id}));
    }
    for body in [text, PREFIX, "\0pi-n-v1:invalid JSON", "\0pi-n-v99:any"] {
        let escaped = rpc_prompt(body.into());
        let data = escaped.strip_prefix(PREFIX).unwrap();
        assert_eq!(serde_json::from_str::<Value>(data).unwrap(),
            serde_json::json!({"kind":"text", "text":body, "literal":false}));
    }
    let turn = rpc_prompt(ExecutionInput::NodeTurn { text, literal_slash: true, turn_id: request_id });
    let data = turn.strip_prefix(PREFIX).unwrap();
    assert_eq!(serde_json::from_str::<Value>(data).unwrap(),
        serde_json::json!({"kind":"nodeTurn","text":text,"literal":true,"turnId":request_id}));
    let command = format!("/probe {text}");
    assert_eq!(rpc_prompt(command.as_str().into()), command);
}
