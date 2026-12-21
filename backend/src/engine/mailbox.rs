//! A reservation pins a specific RPC instance while the Run commits a receipt.
//! Dropping an unsent reservation never writes to Pi or leaves a handoff lease.
use super::*;
use crate::api_contract::StreamingBehavior;
use crate::model::{DeliveryEvidence, DeliveryKey, DeliveryTarget, EventKind, Snapshot};

pub(crate) const ACK_WINDOW: Duration = Duration::from_secs(10);

// Pi owns prompt admission and the steer/followUp lanes. Its prompt RPC
// carries an opaque string. Escape the reserved prefix at this boundary so
// even an exact copy of a control frame is delivered as ordinary user text.
const PREFIX: &str = "\0pi-n-v1:";

#[derive(serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub(super) enum RpcFrame<'a> {
    Text { text: &'a str, literal: bool },
    Queue { text: &'a str, literal: bool, request_id: &'a str, planner: bool },
    Withdraw { request_id: &'a str },
    Send { request_id: &'a str },
    #[cfg(not(feature = "fixture"))]
    Refresh,
    #[cfg(not(feature = "fixture"))]
    Promote { binding: &'a Value },
}

impl RpcFrame<'_> {
    fn encode(&self) -> String {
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
    match frame["type"].as_str()? {
        "response" if frame["command"] == "prompt" => {
            let key = target.request(frame["id"].as_str()?);
            let evidence = match frame["success"].as_bool()? {
                false => Failed(frame["error"].as_str()),
                true => match frame["data"]["disposition"].as_str() {
                    Some("queued") => Queued,
                    Some("handled") => Handled,
                    Some("started") | None => Accepted,
                    _ => return None,
                },
            };
            Some((key, evidence))
        }
        "message_start" if frame["message"]["role"] == "user" => {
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
    text.lines()
        .take_while(|line| *line != "── Final response ──")
        .filter(|line| {
            line.trim_start().starts_with('{')
                && ((line.contains("\"piNRequestId\"") && line.contains("\"message_start\""))
                    || (line.contains("\"command\"")
                        && line.contains("\"response\"")
                        && line.contains("\"prompt\"")))
        })
        .filter_map(|line| serde_json::from_str(line).ok())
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

pub(super) fn rpc_prompt(input: PiPrompt<'_>) -> std::borrow::Cow<'_, str> {
    let PiPrompt { text, literal_slash: literal } = input;
    if literal || text.starts_with(PREFIX) {
        RpcFrame::Text { text, literal }.encode().into()
    } else {
        text.into()
    }
}

pub(super) enum Delivery {
    Plain,
    Node(StreamingBehavior),
    Planner(StreamingBehavior),
}

pub(crate) struct Reservation {
    rpc: NodeRpc,
    id: String,
    command: String,
    sent: bool,
}

impl Reservation {
    pub(crate) fn node(
        execution: &str,
        instruction: &str,
        literal: bool,
        images: Option<&[crate::model::ImageAttachment]>,
        id: &str,
        behavior: StreamingBehavior,
    ) -> Result<Self, String> {
        Self::reserve(execution, instruction, literal, images, id, Delivery::Node(behavior), None)
    }

    pub(crate) fn planner(
        run: &str,
        instruction: &str,
        literal: bool,
        images: Option<&[crate::model::ImageAttachment]>,
        id: &str,
        behavior: StreamingBehavior,
    ) -> Result<Option<Self>, String> {
        planner_registration(run)?
            .map(|planner| {
                Self::reserve(
                    &planner.id, instruction, literal, images, id, Delivery::Planner(behavior), None,
                )
            })
            .transpose()
    }

    pub(super) fn reserve(
        execution: &str,
        instruction: &str,
        literal: bool,
        images: Option<&[crate::model::ImageAttachment]>,
        id: &str,
        delivery: Delivery,
        reply: Option<mpsc::Sender<Result<Value, String>>>,
    ) -> Result<Self, String> {
        let (lane, message) = match delivery {
            Delivery::Plain => (StreamingBehavior::Steer, rpc_prompt(PiPrompt { text: instruction, literal_slash: literal })),
            Delivery::Node(lane) | Delivery::Planner(lane) => {
                let frame = RpcFrame::Queue {
                    text: instruction,
                    literal,
                    request_id: id,
                    planner: matches!(delivery, Delivery::Planner(_)),
                };
                (lane, frame.encode().into())
            }
        };
        let mut command = serde_json::json!({
            "id": id, "type": "prompt", "message": message, "streamingBehavior": lane,
        });
        if let Some(images) = images.filter(|items| !items.is_empty()) {
            command["images"] = crate::model::ImageAttachment::rpc_payload(images);
        }
        let command = command.to_string();
        let registry = NODE_RPC
            .get_or_init(Default::default)
            .lock()
            .map_err(|e| e.to_string())?;
        let rpc = registry
            .get(execution)
            .cloned()
            .ok_or("Node execution is no longer accepting messages")?;
        let mut pending = rpc.pending.lock().map_err(|e| e.to_string())?;
        if pending.contains_key(id) {
            return Err("Duplicate pending Pi command".into());
        }
        pending.insert(
            id.into(),
            PendingRpcReply {
                tx: reply,
                expires_at: None,
            },
        );
        drop(pending);
        Ok(Self {
            rpc,
            id: id.into(),
            command,
            sent: false,
        })
    }

    pub(crate) fn send(mut self) -> Result<(), String> {
        self.enqueue()
    }

    pub(super) fn wait(mut self, rx: mpsc::Receiver<Result<Value, String>>) -> Result<(), String> {
        self.enqueue()?;
        rx.recv_timeout(ACK_WINDOW)
            .map_err(|_| "Node did not acknowledge the steer request")??;
        Ok(())
    }

    fn enqueue(&mut self) -> Result<(), String> {
        let mut pending = self.rpc.pending.lock().map_err(|e| e.to_string())?;
        let reply = pending
            .get_mut(&self.id)
            .ok_or("Pi process ended before delivery")?;
        self.rpc
            .sender
            .send(std::mem::take(&mut self.command))
            .map_err(|_| "Node RPC input closed")?;
        if reply.tx.is_none() {
            // Start the timeout only after the durable commit and actual enqueue.
            reply.expires_at = Some(Instant::now() + ACK_WINDOW);
            self.sent = true;
        }
        Ok(())
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        if !self.sent {
            if let Ok(mut pending) = self.rpc.pending.lock() {
                pending.remove(&self.id);
            }
        }
    }
}

/// Exercise a process closing its pipe after reservation, without racing a child.
#[cfg(all(test, feature = "fixture"))]
pub(crate) fn closed_input(id: String, run_id: Option<String>) -> impl Drop {
    let rpc = NodeRpc {
        sender: mpsc::channel().0,
        pending: Default::default(),
        instance: uuid::Uuid::new_v4().to_string(),
        ui: Default::default(),
        revision_run_id: None,
        run_id,
    };
    let mut registry = NODE_RPC.get_or_init(Default::default).lock().unwrap();
    assert!(registry.insert(id.clone(), rpc).is_none());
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
    for body in [text, PREFIX, "\0pi-n-v1:invalid JSON"] {
        let escaped = rpc_prompt(body.into());
        let data = escaped.strip_prefix(PREFIX).unwrap();
        assert_eq!(serde_json::from_str::<Value>(data).unwrap(),
            serde_json::json!({"kind":"text", "text":body, "literal":false}));
    }
    let command = format!("/probe {text}");
    assert_eq!(rpc_prompt(command.as_str().into()), command);
}
