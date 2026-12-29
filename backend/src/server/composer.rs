use super::*;
use crate::engine::composer as rpc;
use crate::keyed_gates::KeyedGates;
use crate::model::RecalledMessage;

#[cfg(not(feature = "fixture"))]
mod idle_catalog;
#[cfg(not(feature = "fixture"))]
pub(super) use idle_catalog::idle_command;
use serde_json::{json, Value};

#[cfg(test)]
pub(super) fn models(body: &Value, service: &Arc<Service>) -> ApiResult<Value> {
    models_command(body, RunCommand::new(service, None))
}

pub(super) fn models_command(body: &Value, command: RunCommand<'_>) -> ApiResult<Value> {
    let input: crate::api_contract::ModelSelection = commands::decode_request(body)?;
    command.update_metadata(&input.run_id, |runtime| {
        model_event(runtime, input.node, input.role, input.settings)
    })
}

fn model_event(
    runtime: &Runtime, node: Option<String>, role: String, patch: RoleModelConfig,
) -> ApiResult<Option<EventKind>> {
    if !ModelRole::accepts(&role) {
        return Err("Invalid model role".into());
    }
    if runtime.state.is_direct() && role != "nodeAgent" {
        return Err(ApiError::conflict("Direct has no Planner model"));
    }
    let mut config = runtime
        .state
        .effective_models()
        .ok_or("Conversation configuration is not ready")?;
    let mut settings = if let Some(node) = &node {
        if role != "nodeAgent" {
            return Err("Node model must use nodeAgent role".into());
        }
        let state = runtime.state.nodes.get(node).ok_or_else(|| ApiError::missing("Node not found"))?;
        if state.model_override {
            state
                .model_config
                .clone()
                .unwrap_or_else(|| config.node_agent_settings())
        } else {
            config.node_agent_settings()
        }
    } else {
        // Patch stored intent, not the launch selection: resolving here would
        // freeze inherited fields and copy process overrides into Run history.
        config.role_models.get(&role).cloned().unwrap_or_default()
    };
    let shared = node.is_none() && role == "nodeAgent";
    if !patch.model.trim().is_empty() {
        settings.model = patch.model.trim().into();
        if shared {
            config.model.clone_from(&settings.model);
        }
    }
    if let Some(level) = patch.thinking_level {
        if shared {
            config.thinking_level.clone_from(&level);
        }
        settings.thinking_level = Some(level);
    }
    config.role_models.insert(role, settings.clone());
    if let Some(node) = node {
        config.validate()?;
        let current = &runtime.state.nodes[&node];
        return Ok((!current.model_override || current.model_config.as_ref() != Some(&settings))
            .then_some(EventKind::NodeModelOverrideUpdated { node, settings }));
    }
    runtime.model_selection_event(config).map_err(ApiError::invalid)
}

pub(super) fn rename(body: &Value, service: &Arc<Service>) -> ApiResult<Value> {
    rename_command(body, RunCommand::new(service, None))
}

pub(super) fn rename_command(body: &Value, command: RunCommand<'_>) -> ApiResult<Value> {
    let run: String = argument(body, "runId")?;
    if body.get("node").is_some() {
        return Err("Node agent dialogs cannot rename the conversation".into());
    }
    let title: String = argument(body, "title")?;
    let title = title.trim();
    if title.is_empty() {
        return Err("Conversation name cannot be empty".into());
    }
    command.update_metadata(&run, |runtime| {
        Ok((runtime.state.title.as_deref() != Some(title))
            .then(|| EventKind::ConversationRenamed { title: title.into() }))
    })
}

#[derive(Clone, Copy)]
enum CommandOwner<'a> {
    Execution { node: &'a str, id: &'a str },
    Planner(&'a str),
}

struct CommandScope<'a> {
    run: &'a str,
    owner: CommandOwner<'a>,
    instance: Option<&'a str>,
}

struct LiveAddress<'a> {
    owner: DeliveryTarget<&'a str>,
    rpc_id: String,
    instance: String,
}

impl<'a> CommandScope<'a> {
    fn parse(body: &'a Value) -> ApiResult<Self> {
        let field = |name: &str| match body.get(name) {
            None => Ok(None),
            Some(Value::String(s)) if !s.trim().is_empty() => Ok(Some(s.as_str())),
            Some(_) => Err(ApiError::invalid(format!("Invalid {name}"))),
        };
        let run = field("runId")?.ok_or("Missing Run identity")?;
        let instance = field("instance")?;
        let execution = field("executionId")?;
        let planning = field("planningId")?;
        let node = body.get("node")
            .map(|value| commands::input::node_name(value).ok_or("Invalid node"))
            .transpose()?;
        let owner = match (node, execution, planning) {
            (Some(node), Some(id), None) => CommandOwner::Execution { node, id },
            (None, None, Some(id)) => CommandOwner::Planner(id),
            _ => return Err("Missing or inconsistent composer owner".into()),
        };
        Ok(Self { run, owner, instance })
    }

    // Caller holds the Run lock through admission, never through an RPC wait.
    fn live(&self, service: &Service, runtime: &Runtime) -> ApiResult<LiveAddress<'a>> {
        if runtime.state.run_id != self.run {
            return Err(ApiError::conflict("Run changed while sending a Pi command"));
        }
        let (owner, rpc_id, instance) = match self.owner {
            CommandOwner::Execution { node, id } => {
                let rpc = super::controls::live_execution(&runtime.state, node, id)?;
                (DeliveryTarget::Execution(id), rpc.id, rpc.instance)
            }
            CommandOwner::Planner(id) => {
                let rpc = live_planner(service, runtime, id)?.ok_or_else(ApiError::planner_inactive)?;
                (DeliveryTarget::Planner(id), rpc.id, rpc.instance)
            }
        };
        if self.instance.is_some_and(|expected| expected != instance) {
            return Err(ApiError::conflict("Pi session changed; reopen the command menu"));
        }
        Ok(LiveAddress { owner, rpc_id, instance })
    }
}

pub(super) fn command(body: &Value, service: &Arc<Service>) -> ApiResult<Value> {
    let scope = CommandScope::parse(body)?;
    let operation = body["operation"].as_str().ok_or("Missing composer operation")?;
    let command_id = || -> ApiResult<&str> {
        scope.instance.ok_or("Missing Pi session instance")?;
        let id = body["commandId"].as_str().ok_or("Missing composer command identity")?;
        Uuid::parse_str(id).map_err(|_| "Invalid composer command identity")?;
        Ok(id)
    };
    let execute = match operation {
        "withdraw" => return queue_action(body, service, scope, QueueAction::Withdraw),
        "recover_withdrawal" => return queue_action(body, service, scope, QueueAction::RecoverWithdrawal),
        "send_queued" => return queue_action(body, service, scope, QueueAction::Send),
        "recover_stopped" => return queue_action(body, service, scope, QueueAction::RecoverStopped),
        "poll" | "respond" => {
            let id = command_id()?;
            let runtime = service.runtime.lock()?;
            let live = scope.live(service, &runtime)?;
            if operation == "poll" {
                let cursor = argument(body, "cursor")?;
                let events = rpc::poll(&live.rpc_id, &live.instance, id, cursor).map_err(ApiError::conflict)?;
                return Ok(json!(events));
            }
            let response = &body["response"];
            if response["type"] != "extension_ui_response" || !response["id"].is_string() {
                return Err("Invalid extension UI response".into());
            }
            rpc::respond(&live.rpc_id, &live.instance, id, response.clone()).map_err(ApiError::conflict)?;
            return Ok(Value::Null);
        }
        "catalog" => None,
        "execute" => Some((command_id()?, body["text"].as_str().ok_or("Missing slash command")?)),
        _ => return Err("Unknown composer operation".into()),
    };
    let runtime = service.runtime.lock()?;
    let live = scope.live(service, &runtime)?;
    let pending = rpc::start_request(&live.rpc_id, &live.instance, json!({"type":"get_commands"}))
        .map_err(ApiError::conflict)?;
    drop(runtime);
    let catalog = pending.wait().map_err(ApiError::conflict)?;
    let command = match execute {
        Some((id, text)) => Some((id, rpc::command_request(text, &catalog)?)),
        None => None,
    };
    // The attempt can stop or be replaced during get_commands. Recheck the
    // same instance before publishing its catalog or enqueuing the command.
    let runtime = service.runtime.lock()?;
    let pinned = CommandScope { instance: Some(&live.instance), ..scope };
    let live = pinned.live(service, &runtime)?;
    if let Some((id, command)) = command {
        let pending = rpc::start_owned(&live.rpc_id, &live.instance, id, command)
            .map_err(ApiError::conflict)?;
        drop(runtime);
        return pending.wait().map_err(ApiError::invalid);
    }
    drop(runtime);
    // A command's origin on disk and other Pi metadata are not part of the menu.
    let commands: Vec<_> = catalog["commands"].as_array()
        .ok_or_else(|| ApiError::internal("Invalid Pi command catalog"))?
        .iter().filter_map(rpc::catalog_item).collect();
    Ok(json!({"instance":live.instance, "commands":commands}))
}

fn withdrawal_reply(
    body: &Value,
    runtime: &Runtime,
    messages: &[RecalledMessage],
    owner: CommandOwner<'_>,
    action: QueueAction,
) -> ApiResult<Value> {
    let snapshot = if body["detail"] == "metadata" {
        run_queries::versioned_metadata(runtime)?
    } else {
        runtime.browser_wire()?
    };
    let mut reply = json!({"messages":messages});
    reply["snapshot"] = snapshot;
    // Only return the owner validated at dispatch or by the durable receipt.
    // The current snapshot may already describe a later Planner attempt.
    match owner {
        CommandOwner::Execution { id, .. } => reply["executionId"] = id.into(),
        CommandOwner::Planner(id) => reply["planningId"] = id.into(),
    }
    if action == QueueAction::RecoverStopped {
        reply["pending"] = false.into();
    }
    Ok(reply)
}

#[derive(PartialEq, Eq)]
enum QueueAction {
    Withdraw,
    RecoverWithdrawal,
    Send,
    RecoverStopped,
}

pub(super) const QUEUE_SCOPE_FIELDS: &[&str] =
    &["runId", "node", "executionId", "planningId", "queuedMessageId"];

fn queue_action(
    body: &Value,
    service: &Arc<Service>,
    request: CommandScope<'_>,
    action: QueueAction,
) -> ApiResult<Value> {
    let run = request.run;
    let (node, requested_owner) = match request.owner {
        CommandOwner::Execution { node, id } => (Some(node), id),
        CommandOwner::Planner(id) => (None, id),
    };
    // An omitted selection explicitly means the whole queue. Reject malformed
    // selectors before looking up a receipt, fencing a retry or touching Pi.
    for (name, _) in commands::request_fields(body)? {
        if !matches!(name, "operation" | "instance" | "requestId") && !QUEUE_SCOPE_FIELDS.contains(&name) {
            return Err(ApiError::invalid(format!("Unknown queue field: {name}")));
        }
    }
    let selected: Option<String> = argument(body, "queuedMessageId")?;
    let send_now = action == QueueAction::Send;
    let stopped = if action == QueueAction::RecoverStopped {
        if selected.is_some() || node.is_none() {
            return Err("Recovery requires a node and the whole stopped execution".into());
        }
        Some(requested_owner)
    } else {
        None
    };
    if send_now && selected.is_none() {
        return Err("Missing queued message ID".into());
    }
    if selected.as_deref().is_some_and(|id| !commands::input::canonical_uuid(id)) {
        return Err("Invalid queued message ID".into());
    }
    let request_id: String = argument(body, "requestId")?;
    if !commands::input::canonical_uuid(&request_id) {
        return Err("Invalid queue action request ID".into());
    }
    // Serialize queue actions, but never hold the Run mutex while awaiting Pi.
    // A lost recall response must not make a retry clear newly queued messages.
    // Weak entries keep completed/deleted conversations out of the registry.
    static LOCKS: KeyedGates<String> = KeyedGates::new();
    let lock = LOCKS.get(run.to_owned()).map_err(ApiError::internal)?;
    let _guard = lock.lock()?;
    let same_withdrawal = |id: &str, selection: Option<&str>| {
        matches!(action, QueueAction::Withdraw | QueueAction::RecoverWithdrawal)
            && requested_owner == id
            && selected.as_deref() == selection
    };
    let (intent, pending) = {
        let mut runtime = service.runtime.lock()?;
        if runtime.state.run_id != run {
            return Err(ApiError::conflict("Run changed while withdrawing messages"));
        }
        let wrong_action = || ApiError::conflict(
            "Withdrawal request ID belongs to another conversation or action",
        );
        let mut recorded = runtime.state.events.iter().filter_map(|event| match &event.kind {
            EventKind::QueueWithdrawalRecorded { request_id: id, node, scope, messages }
                if id == &request_id => Some((node, scope, messages)),
            _ => None,
        });
        if let Some((owner, scope, messages)) = recorded.next() {
            if recorded.next().is_some() {
                return Err(unconfirmed_withdrawal("Conflicting withdrawal receipts"));
            }
            let same_action = match scope {
                WithdrawalScope::RecoverStopped { execution_id } => {
                    stopped == Some(execution_id.as_str())
                }
                WithdrawalScope::Withdraw { owner_id, queued_message_id } => {
                    same_withdrawal(owner_id, queued_message_id.as_deref())
                }
            };
            if owner.as_deref() != node || !same_action {
                return Err(wrong_action());
            }
            // Do not replay a stopped draft into an edited or newer attempt.
            // The original receipt is sufficient for the payload, not ownership.
            if let (Some(id), Some(name)) = (stopped, node) {
                runtime.state.stop_boundary(name, id).map_err(ApiError::conflict)?
                    .ok_or_else(|| ApiError::conflict("Stopped execution has not settled"))?;
            }
            return withdrawal_reply(body, &runtime, messages, request.owner, action);
        }
        // A failed event transaction may have left a confirmed removal.
        // Recover only that response, even if this Pi process has exited.
        if let Some(saved) = runtime.store.pending_withdrawal(run, &request_id).map_err(unconfirmed_withdrawal)? {
            if saved.node.as_deref() != node || !same_withdrawal(&saved.owner_id, saved.selected.as_deref()) {
                return Err(wrong_action());
            }
            let through = saved.through_sequence;
            let removed = saved.verified(&runtime.state).map_err(unconfirmed_withdrawal)?;
            return finish_withdrawal(
                body, &mut runtime, request.owner, request_id, selected, through, removed,
            );
        }
        if stopped.is_some() {
            drop(runtime);
            return recover_stopped(body, service, request, request_id);
        }
        // Only live actions reach Pi. A receipt can outlive the attempt and
        // a sealed stop belongs to a process that has already exited.
        let LiveAddress { owner, rpc_id, instance } = request.live(service, &runtime)?;
        if let Some(id) = selected.as_deref() {
            // Whole-queue recovery may reconcile missing replies. An individual
            // send/withdraw needs the same confirmed grant as the workbench.
            if !owner.request(id).queued_for(&runtime.state, node) {
                return Err(ApiError::conflict("This message is no longer queued"));
            }
        }
        // Do not admit another input between the original queue boundary
        // and the write to Pi. Never hold the Run mutex while awaiting Pi.
        let intent = if send_now {
            None
        } else {
            let intent = runtime.store.reserve_withdrawal(
                run, &request_id, node, owner.id(), selected.as_deref(), runtime.state.event_cursor(),
            ).map_err(ApiError::internal)?;
            if action == QueueAction::RecoverWithdrawal {
                // A lookup can overtake a delayed write. Fence only a valid
                // live owner and selection. Recovery never touches the pipe.
                return Err(unconfirmed_withdrawal("No saved withdrawal result for this request"));
            }
            Some(intent)
        };
        let pending = match rpc::start_queue_action(run, &rpc_id, &instance, selected.as_deref(), send_now) {
            Ok(pending) => pending,
            Err(error) => {
                if !send_now {
                    runtime.store.cancel_unsent_withdrawal(run, &request_id).map_err(ApiError::internal)?;
                }
                return Err(ApiError::conflict(error));
            }
        };
        (intent, pending)
    };
    let Some(intent) = intent else {
        let result = pending.wait()?;
        let runtime = service.runtime.lock()?;
        if runtime.state.run_id != run {
            return Err(ApiError::conflict("Run changed while handling a queued message"));
        }
        if result["disposition"] != "started" {
            return Err("Pi did not start the queued message".into());
        }
        return withdrawal_reply(body, &runtime, &[], request.owner, action);
    };
    let result = pending.wait().map_err(unconfirmed_withdrawal)?;
    let cleared = if let Some(id) = &selected {
        if result["disposition"] != "handled" {
            return Err(unconfirmed_withdrawal("Pi did not confirm the withdrawal"));
        }
        vec![RemovedInput::Request(id.clone())]
    } else {
        cleared_messages(result).map_err(unconfirmed_withdrawal)?
    };
    let mut runtime = service.runtime.lock()?;
    // Save Pi's exact evidence before trying to update the projection. If
    // another Run was selected in the meantime, the original owner can retry.
    if runtime.state.run_id != run {
        let original = runtime.store.load(run).map_err(unconfirmed_withdrawal)?;
        runtime.store.confirm_withdrawal(intent, &original, cleared).map_err(unconfirmed_withdrawal)?;
        return Err(ApiError::conflict("Run changed while handling a queued message"));
    }
    let through = intent.through_sequence;
    let removed = runtime.store.confirm_withdrawal(intent, &runtime.state, cleared)
        .map_err(unconfirmed_withdrawal)?;
    finish_withdrawal(body, &mut runtime, request.owner, request_id, selected, through, removed)
}

fn unconfirmed_withdrawal(message: impl Into<String>) -> ApiError {
    ApiError::new(ErrorCode::OperationOutcomeUnknown, message)
}

fn finish_withdrawal(
    body: &Value,
    runtime: &mut Runtime,
    owner: CommandOwner<'_>,
    request_id: String,
    selected: Option<String>,
    through_sequence: i64,
    (cleared, seal): (Vec<RemovedInput>, crate::store::WithdrawalSeal),
) -> ApiResult<Value> {
    let (node, target) = match owner {
        CommandOwner::Execution { node, id } => (Some(node.to_owned()), DeliveryTarget::Execution(id)),
        CommandOwner::Planner(id) => (None, DeliveryTarget::Planner(id)),
    };
    let scope = WithdrawalScope::Withdraw {
        owner_id: target.id().to_owned(),
        queued_message_id: selected,
    };
    let messages = record_withdrawal(
        runtime, target, through_sequence, cleared,
        Some(WithdrawalReceipt { request_id, node, scope, seal: Some(&seal) }),
    ).map_err(|error| {
        if seal.proof_lost() { unconfirmed_withdrawal(error) } else { ApiError::internal(error) }
    })?;
    withdrawal_reply(body, runtime, &messages, owner, QueueAction::Withdraw)
}

// The Run's queue-action guard serializes this claim with live recalls, but
// Stop and the output writer never take it. No RPC, sleep or worker join.
fn recover_stopped(
    body: &Value,
    service: &Arc<Service>,
    request: CommandScope<'_>,
    request_id: String,
) -> ApiResult<Value> {
    let run = request.run;
    let CommandOwner::Execution { node, id } = request.owner else {
        return Err("Missing stopped execution".into());
    };
    let mut runtime = service.runtime.lock()?;
    if runtime.state.run_id != run {
        return Err(ApiError::conflict("Run changed during stop recovery"));
    }
    let Some(boundary) = runtime.state.stop_boundary(node, id).map_err(ApiError::conflict)? else {
        return Ok(json!({"pending":true}));
    };
    let mut queued = runtime.state.queued_at_stop(boundary);
    if !queued.is_empty() {
        // Live previews and paginated transcripts can both omit a tagged
        // user turn. Read only this owner's complete, sealed byte range.
        let app = runtime.app.clone();
        drop(runtime);
        let consumed = app
            .readers
            .checkout()
            .and_then(|reader| reader.sealed_execution_steer_offsets(run, id, boundary.bytes))
            .map_err(ApiError::internal)?
            .ok_or_else(|| ApiError::conflict("Stopped execution output is incomplete"))?;
        queued.retain(|request| !consumed.contains_key(request));
        runtime = service.runtime.lock()?;
        if runtime.state.run_id != run || runtime.state.stop_boundary(node, id) != Ok(Some(boundary)) {
            return Err(ApiError::conflict("Execution changed during stop recovery"));
        }
    }
    // Unlike a live clear, this sealed queue cannot grow. A competing
    // request or a fully consumed queue has no new draft to acknowledge.
    if queued.is_empty() {
        return withdrawal_reply(body, &runtime, &[], request.owner, QueueAction::RecoverStopped);
    }
    let scope = WithdrawalScope::RecoverStopped { execution_id: id.to_owned() };
    let messages = record_withdrawal(
        &mut runtime,
        DeliveryTarget::Execution(id),
        boundary.stopped,
        queued.into_iter().map(RemovedInput::Request).collect(),
        Some(WithdrawalReceipt { request_id, node: Some(node.to_owned()), scope, seal: None }),
    )?;
    withdrawal_reply(body, &runtime, &messages, request.owner, QueueAction::RecoverStopped)
}

fn cleared_messages(mut result: Value) -> Result<Vec<RemovedInput>, String> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Entry {
        request_id: Option<String>,
        #[serde(flatten)]
        message: RecalledMessage,
    }
    let messages = result
        .get_mut("messages")
        .ok_or("Missing queue withdrawal messages")?;
    let entries: Vec<Entry> = serde_json::from_value(messages.take())
        .map_err(|e| format!("Invalid queue withdrawal receipt: {e}"))?;
    Ok(entries
        .into_iter()
        // Tagged messages already have durable text and images. Pi may
        // have rewritten their contents, so retain only the admission ID.
        .map(|entry| match entry.request_id {
            Some(id) => RemovedInput::Request(id),
            None => RemovedInput::Anonymous(entry.message),
        })
        .collect())
}

struct WithdrawalReceipt<'a> {
    request_id: String,
    node: Option<String>,
    scope: WithdrawalScope,
    // Only a live Pi withdrawal consumes a pending proof. Stop recovery
    // is already bound to the original execution's durable boundary.
    seal: Option<&'a crate::store::WithdrawalSeal>,
}

// One commit for validated withdrawals, execution replay references and
// the retry receipt. Never hold an RPC lease or await Pi in this path.
fn record_withdrawal(
    runtime: &mut Runtime,
    target: DeliveryTarget<&str>,
    through_sequence: i64,
    cleared: Vec<RemovedInput>,
    receipt: Option<WithdrawalReceipt<'_>>,
) -> Result<Vec<RecalledMessage>, String> {
    let (mut kinds, messages) =
        runtime
            .state
            .deliveries()
            .withdraw(target, through_sequence, cleared);
    let proof = receipt.as_ref().and_then(|r| r.seal);
    if let Some(WithdrawalReceipt { request_id, node, scope, .. }) = receipt {
        kinds.push(EventKind::QueueWithdrawalRecorded {
            request_id,
            node,
            scope,
            messages: messages.clone(),
        });
    }
    // Same Runtime batch boundary as RunCommand::commit, without an HTTP
    // snapshot receipt. The typed event is the only replayable draft.
    match proof {
        Some(seal) => runtime.emit_withdrawal(kinds, seal)?,
        None => runtime.emit_command(kinds, None)?,
    }
    Ok(messages)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    #[cfg(feature = "fixture")]
    mod live;

    #[cfg(feature = "fixture")]
    #[test]
    fn live_withdrawal_retry_after_receipt_failure_must_not_clear_later_input() {
        use live::Fault::*;
        for selected in [false, true] {
            for fault in [Commit, Restart, Save, LostRpc, LostHttp, ExpiredAtCommit] {
                live::exercise_withdrawal_fault(selected, fault);
            }
        }
    }

    #[cfg(feature = "fixture")]
    #[test]
    fn live_withdrawal_commit_consumes_only_the_verified_proof_not_a_diagnostic() {
        for selected in [false, true] {
            for fault in [live::Fault::ReplacedAtCommit, live::Fault::MisleadingDiagnostic] {
                live::exercise_withdrawal_fault(selected, fault);
            }
        }
    }

    #[cfg(feature = "fixture")]
    #[test]
    fn live_withdrawal_rejects_mismatched_rpc_evidence() {
        for selected in [false, true] {
            live::exercise_withdrawal_fault(selected, live::Fault::WrongCommand);
        }
        live::exercise_withdrawal_fault(false, live::Fault::Duplicate);
        live::exercise_withdrawal_fault(false, live::Fault::NoInventory);
    }

    #[cfg(feature = "fixture")]
    #[test]
    fn live_withdrawal_rejects_conflicting_proof_after_restart() {
        use live::Fault::*;
        for selected in [false, true] {
            for fault in [ChangedBody, Consumed, Expired, ChangedBoundary, Copied, Malformed, Unbound] {
                live::exercise_withdrawal_fault(selected, fault);
            }
        }
    }

    #[cfg(feature = "fixture")]
    #[test]
    fn live_withdrawal_cannot_address_another_runs_rpc() {
        for selected in [false, true] {
            live::exercise_withdrawal_fault(selected, live::Fault::OtherRun);
        }
    }

    #[test]
    fn withdrawal_records_only_cleared_occurrences_and_survives_replay() {
        let temp = tempfile::tempdir().unwrap();
        let mut runtime = Runtime::open(temp.path()).unwrap();
        runtime.state.run_id = Uuid::new_v4().to_string();
        let ids: Vec<String> = (0..4).map(|_| Uuid::new_v4().to_string()).collect();
        for (index, execution) in ["worker", "worker", "other"].iter().enumerate() {
            runtime
                .emit(EventKind::Steered {
                    identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
                    execution_id: (*execution).into(),
                    node: (*execution).into(),
                    instruction: if index == 1 { "original draft" } else { "same" }.into(),
                    request_id: ids[index].clone(),
                    images: None,
                })
                .unwrap();
        }
        let events = runtime.state.events.clone();
        let latest = events[1].sequence;
        // A later identical send is outside the clear_queue pipe boundary.
        runtime
            .emit(EventKind::Steered {
                identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
                execution_id: "worker".into(),
                node: "worker".into(),
                instruction: "same".into(),
                request_id: ids[3].clone(),
                images: None,
            })
            .unwrap();
        // An extension rewrote the queued draft to the already-read text.
        let removed = record_withdrawal(
            &mut runtime,
            DeliveryTarget::Execution("worker"),
            events.last().unwrap().sequence,
            cleared_messages(json!({"messages":[
                {"requestId":ids[1], "text":"same"},
                {"requestId":ids[1], "text":"duplicate"},
                {"requestId":ids[3], "text":"after dispatch"}
            ]}))
            .unwrap(),
            None,
        )
        .unwrap();
        assert_eq!(removed.len(), 1);
        assert_eq!(removed[0].text, "original draft");
        assert!(matches!(&runtime.state.events.last().unwrap().kind,
            EventKind::SteersWithdrawn { execution_id, message_sequences } if execution_id == "worker" && message_sequences == &vec![latest]));
        let count = runtime.state.events.len();
        let events = runtime.state.events.clone();
        assert!(record_withdrawal(
            &mut runtime,
            DeliveryTarget::Execution("worker"),
            events.last().unwrap().sequence,
            cleared_messages(json!({"messages":[]})).unwrap(),
            None
        )
        .unwrap()
        .is_empty());
        assert_eq!(
            runtime.state.events.len(),
            count,
            "an empty queue never recalls a consumed turn"
        );
        let replay = runtime.store.load(&runtime.state.run_id).unwrap();
        let mut receipts = replay.deliveries();
        let target = DeliveryTarget::Execution("worker");
        assert_eq!(
            receipts.status(target.request(&ids[1])),
            Some(DeliveryStatus::Withdrawn)
        );
        assert_eq!(
            receipts.status(target.request(&ids[3])),
            Some(DeliveryStatus::Submitted)
        );
        assert!(matches!(&replay.events.last().unwrap().kind,
            EventKind::SteersWithdrawn { message_sequences, .. } if message_sequences == &vec![latest]));
    }

    #[test]
    fn withdrawal_cannot_revive_a_consumed_or_terminal_request_while_waiting_for_pi() {
        let temp = tempfile::tempdir().unwrap();
        let mut runtime = Runtime::open(temp.path()).unwrap();
        runtime.state.run_id = Uuid::new_v4().to_string();
        for id in ["read", "failed", "handled", "pending"] {
            runtime
                .emit(EventKind::Steered {
                    identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
                    execution_id: "worker".into(),
                    node: "worker".into(),
                    instruction: id.into(),
                    request_id: id.into(),
                    images: None,
                })
                .unwrap();
        }
        let events = runtime.state.events.clone();
        let mut staged = runtime.state.deliveries();
        let changes = [
            (
                "read",
                DeliveryEvidence::Consumed {
                    user_turn_offset: None,
                },
            ),
            ("failed", DeliveryEvidence::Failed(None)),
            ("handled", DeliveryEvidence::Handled),
            ("pending", DeliveryEvidence::MissingReply),
        ]
        .into_iter()
        .map(|(id, evidence)| {
            staged
                .transition(DeliveryTarget::Execution("worker").request(id), evidence)
                .unwrap()
        })
        .collect();
        runtime.emit_outputs(changes).unwrap();
        let removed = record_withdrawal(
            &mut runtime,
            DeliveryTarget::Execution("worker"),
            events.last().unwrap().sequence,
            cleared_messages(json!({"messages":[
                {"requestId":"read","text":"same"}, {"requestId":"failed","text":"same"},
                {"requestId":"handled","text":"same"}, {"requestId":"pending","text":"same"}
            ]}))
            .unwrap(),
            None,
        )
        .unwrap();
        assert_eq!(
            removed
                .iter()
                .map(|item| item.text.as_str())
                .collect::<Vec<_>>(),
            ["pending"]
        );
        assert_eq!(
            runtime.state.withdrawn_steer_sequences(),
            BTreeSet::from([events[3].sequence])
        );
    }

    #[test]
    fn node_and_merger_batch_withdrawal_preserves_read_turns_and_never_guesses_unidentified_text() {
        for target in ["worker", "merge:join", "merger"] {
            let temp = tempfile::tempdir().unwrap();
            let mut runtime = Runtime::open(temp.path()).unwrap();
            runtime.state.run_id = Uuid::new_v4().to_string();
            let ids: Vec<String> = (0..4).map(|_| Uuid::new_v4().to_string()).collect();
            for (index, instruction) in ["same", "first original", "second original", "same"]
                .iter()
                .enumerate()
            {
                runtime
                    .emit(EventKind::Steered {
                        identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
                        execution_id: if index == 3 { "unrelated" } else { target }.into(),
                        node: target.into(),
                        instruction: (*instruction).into(),
                        request_id: ids[index].clone(),
                        images: Some(vec![crate::model::ImageAttachment {
                            r#type: "image".into(),
                            mime_type: "image/png".into(),
                            data: index.to_string(),
                            name: None,
                            original_path: None,
                        }]),
                    })
                    .unwrap();
            }
            let events = runtime.state.events.clone();
            let removed = record_withdrawal(
                &mut runtime,
                DeliveryTarget::Execution(target),
                events.last().unwrap().sequence,
                cleared_messages(json!({"messages":[
                    {"requestId":ids[1],"text":"same"}, {"requestId":ids[2],"text":"same"},
                    {"text":"same"}, {"requestId":ids[3],"text":"foreign"},
                    {"requestId":"missing","text":"unproven"}
                ]}))
                .unwrap(),
                None,
            )
            .unwrap();
            assert_eq!(
                removed
                    .iter()
                    .map(|item| item.text.as_str())
                    .collect::<Vec<_>>(),
                ["first original", "second original", "same"]
            );
            assert_eq!(removed[0].images.as_ref().unwrap()[0].data, "1");
            assert_eq!(removed[1].images.as_ref().unwrap()[0].data, "2");
            assert_eq!(
                runtime.state.withdrawn_steer_sequences(),
                BTreeSet::from([events[1].sequence, events[2].sequence])
            );
            assert!(
                !runtime
                    .state
                    .withdrawn_steer_sequences()
                    .contains(&events[0].sequence),
                "already-read turn survives"
            );
            assert_eq!(
                runtime
                    .store
                    .load(&runtime.state.run_id)
                    .unwrap()
                    .withdrawn_steer_sequences(),
                runtime.state.withdrawn_steer_sequences()
            );
        }
    }

    fn record_live_removal(
        runtime: &mut Runtime,
        target: DeliveryTarget<&str>,
        through: i64,
        cleared: Vec<RemovedInput>,
        receipt: (String, Option<String>, WithdrawalScope),
    ) -> Result<Vec<RecalledMessage>, String> {
        let (id, node, WithdrawalScope::Withdraw { owner_id, queued_message_id }) = &receipt else {
            panic!("expected live withdrawal");
        };
        let intent = runtime.store.reserve_withdrawal(
            &runtime.state.run_id, id, node.as_deref(), owner_id, queued_message_id.as_deref(), through,
        )?;
        let (cleared, seal) = runtime.store.confirm_withdrawal(intent, &runtime.state, cleared)?;
        let (request_id, node, scope) = receipt;
        record_withdrawal(runtime, target, through, cleared,
            Some(WithdrawalReceipt { request_id, node, scope, seal: Some(&seal) }))
    }

    #[test]
    fn planner_withdrawal_uses_identity_and_restores_original_text_and_images() {
        let temp = tempfile::tempdir().unwrap();
        let mut runtime = Runtime::open(temp.path()).unwrap();
        runtime.state.run_id = Uuid::new_v4().to_string();
        let ids = [Uuid::new_v4().to_string(), Uuid::new_v4().to_string()];
        for id in &ids {
            runtime
                .emit(EventKind::PlannerSteerSubmitted {
                    identity: crate::model::InputIdentity::fixture(crate::model::InputAction::SteerPlanner),
                    receipt_in_metadata: true,
                    planning_id: "plan".into(),
                    request_id: id.clone(),
                    instruction: "same".into(),
                    images: Some(vec![crate::model::ImageAttachment {
                        r#type: "image".into(),
                        mime_type: "image/png".into(),
                        data: "image-data".into(),
                        name: None,
                        original_path: None,
                    }]),
                })
                .unwrap();
        }
        let through = runtime.state.events.last().unwrap().sequence;
        let request = Uuid::new_v4().to_string();
        let scope = WithdrawalScope::Withdraw { owner_id: "plan".into(), queued_message_id: None };
        let removed = record_live_removal(
            &mut runtime, DeliveryTarget::Planner("plan"), through,
            cleared_messages(json!({"messages":[{"requestId":ids[1], "text":"extension replaced the entire input"}]})).unwrap(),
            (request.clone(), None, scope),
        ).unwrap();
        assert_eq!(removed[0].text, "same");
        assert_eq!(removed[0].images.as_ref().unwrap()[0].data, "image-data");
        assert_eq!(
            DeliveryTarget::Planner("plan")
                .request(&ids[0])
                .status(&runtime.state),
            Some(DeliveryStatus::Submitted)
        );
        assert_eq!(
            DeliveryTarget::Planner("plan")
                .request(&ids[1])
                .status(&runtime.state),
            Some(DeliveryStatus::Withdrawn)
        );
        let replay = runtime.store.load(&runtime.state.run_id).unwrap();
        assert_eq!(
            DeliveryTarget::Planner("plan")
                .request(&ids[1])
                .status(&replay),
            Some(DeliveryStatus::Withdrawn)
        );
        let body = json!({"operation":"withdraw", "detail":"metadata", "runId": replay.run_id,
            "planningId":"plan", "requestId":request});
        runtime.state = replay;
        let service = Arc::new(Service {
            runtime: Mutex::new(runtime),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), Condvar::new()),
            planning: AtomicBool::new(false),
            extension: temp.path().join("unused"),
        });
        let result = command(&body, &service).unwrap();
        assert_eq!(result["planningId"], "plan");
        assert!(result.get("executionId").is_none());
        assert_eq!(result["messages"][0]["images"][0]["mimeType"], "image/png");
        assert_eq!(result["snapshot"]["events"][2]["type"], "planner_steer_status");
        assert_eq!(result["snapshot"]["events"][2]["request_id"], ids[1]);
        for (field, value) in [
            ("planningId", json!("next")), ("planningId", Value::Null),
            ("executionId", json!("plan")), ("node", json!("planner")),
            ("queuedMessageId", json!(ids[0])),
            ("queuedMessageId", Value::Null),
            ("queued_message_id", json!(ids[0])),
        ] {
            let mut other = body.clone();
            other[field] = value;
            assert!(command(&other, &service).is_err());
        }
    }

    #[test]
    fn lost_withdrawal_response_replays_without_clearing_a_new_queue_or_needing_a_live_process() {
        let temp = tempfile::tempdir().unwrap();
        let mut runtime = Runtime::open(temp.path()).unwrap();
        runtime.state.run_id = Uuid::new_v4().to_string();
        let run = runtime.state.run_id.clone();
        let id = Uuid::new_v4().to_string();
        let message_id = Uuid::new_v4().to_string();
        runtime
            .emit(EventKind::Steered {
                identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
                execution_id: "old-attempt".into(),
                node: "worker".into(),
                instruction: "recall this".into(),
                request_id: message_id.clone(),
                images: None,
            })
            .unwrap();
        let events = runtime.state.events.clone();
        record_live_removal(
            &mut runtime,
            DeliveryTarget::Execution("old-attempt"),
            events.last().unwrap().sequence,
            cleared_messages(json!({"messages":[{"requestId":message_id,"text":"rewritten"}]}))
                .unwrap(),
            (id.clone(), Some("worker".into()), WithdrawalScope::Withdraw {
                owner_id: "old-attempt".into(),
                queued_message_id: None,
            }),
        )
        .unwrap();
        runtime
            .emit(EventKind::Steered {
                identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
                execution_id: "new-attempt".into(),
                node: "worker".into(),
                instruction: "keep this queued".into(),
                request_id: Uuid::new_v4().to_string(),
                images: None,
            })
            .unwrap();
        // Restart from durable evidence; no Pi process exists in this test.
        runtime.state = runtime.store.load(&run).unwrap();
        let count = runtime.state.events.len();
        let service = Arc::new(Service {
            runtime: Mutex::new(runtime),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), Condvar::new()),
            planning: AtomicBool::new(false),
            extension: temp.path().join("unused"),
        });
        let body = json!({"runId":run,"node":"worker","executionId":"old-attempt",
            "requestId":id,"operation":"withdraw","detail":"metadata"});
        for _ in 0..2 {
            let reply = command(&body, &service).unwrap();
            assert_eq!(reply["messages"][0]["text"], "recall this");
            assert_eq!(reply["executionId"], "old-attempt");
            assert_eq!(service.runtime.lock().unwrap().state.events.len(), count);
        }
        for (field, value) in [
            ("executionId", Value::Null),
            ("planningId", json!("old-attempt")),
            ("executionId", json!("new-attempt")),
            ("queuedMessageId", json!(message_id)),
            ("operation", json!("recover_stopped")),
        ] {
            let mut different = body.clone();
            different[field] = value;
            assert!(command(&different, &service).is_err());
        }
        let mut wrong_node = body.clone();
        wrong_node["node"] = json!("other");
        assert!(command(&wrong_node, &service)
            .unwrap_err()
            .message
            .contains("another conversation"));
        let mut wrong_run = body.clone();
        wrong_run["runId"] = json!("other-run");
        assert!(command(&wrong_run, &service)
            .unwrap_err()
            .message
            .contains("Run changed"));
        assert_eq!(
            service
                .runtime
                .lock()
                .unwrap()
                .state
                .withdrawn_steer_sequences()
                .len(),
            1
        );
    }

    fn recovery_fixture(node: &str, direct: bool) -> (tempfile::TempDir, Arc<Service>, Execution, Value) {
        let temp = tempfile::tempdir().unwrap();
        let mut runtime = Runtime::open(temp.path()).unwrap();
        runtime.state.run_id = Uuid::new_v4().to_string();
        let execution: Execution = serde_json::from_value(json!({
            "id":Uuid::new_v4(), "node":node, "sessionId":"session", "revision":1, "attempt":1,
            "worktree":temp.path(), "before":"", "status":"running", "startedAt":1,
        }))
        .unwrap();
        let config = serde_json::from_value(json!({"repository":temp.path(), "model":"test"})).unwrap();
        if direct {
            runtime.open_direct_fixture("test".into(), config, None).unwrap();
        } else {
            let graph = Graph {
                nodes: vec![Node { id: node.into(), task: "test".into(), isolated_workspace: None }],
                edges: vec![],
            };
            runtime.emit_outputs(vec![
                EventKind::Created { goal: "test".into(), graph, config, planning_id: None, planning: None },
                EventKind::Routed { plan_type: "graph".into(), images: None },
                EventKind::Approved { base: String::new() },
            ]).unwrap();
        }
        runtime.emit(EventKind::Started {
            execution: execution.clone(), message_sequences: None, fresh_restart: false,
        }).unwrap();
        let body = json!({
            "runId":runtime.state.run_id, "node":node, "executionId":execution.id,
            "requestId":Uuid::new_v4(), "operation":"recover_stopped", "detail":"metadata",
        });
        let service = Arc::new(Service {
            runtime: Mutex::new(runtime),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), Condvar::new()),
            planning: AtomicBool::new(false),
            extension: temp.path().join("unused"),
        });
        (temp, service, execution, body)
    }

    fn ack(id: &str, disposition: &str) -> String {
        let frame = json!({"type":"response", "command":"prompt", "id":id, "success":true,
            "data":{"disposition":disposition}});
        format!("{frame}\n")
    }

    pub(in crate::server) fn admit(
        runtime: &mut Runtime, e: &Execution, image: &str, disposition: &str,
    ) -> (String, i64) {
        let id = Uuid::new_v4().to_string();
        runtime
            .emit(EventKind::Steered {
                identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
                execution_id: e.id.clone(),
                node: e.node.clone(),
                instruction: "same".into(),
                request_id: id.clone(),
                images: Some(vec![ImageAttachment {
                    r#type: "image".into(),
                    mime_type: "image/png".into(),
                    data: image.into(),
                    name: None,
                    original_path: None,
                }]),
            })
            .unwrap();
        let sequence = runtime.state.events.last().unwrap().sequence;
        if !disposition.is_empty() {
            runtime
                .emit(EventKind::Output { execution_id: e.id.clone(), text: ack(&id, disposition) })
                .unwrap();
        }
        (id, sequence)
    }

    // A transport ID is only correlation. Only the body ID can replay a
    // committed draft; a successful draining poll is not that draft.
    fn queue_http(service: &Arc<Service>, body: &Value, lose_reply: bool) -> Option<Value> {
        use std::{net::TcpStream, time::Duration};
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let addr = server.server_addr().to_ip().unwrap();
        let mut socket = TcpStream::connect(addr).unwrap();
        socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let media = crate::api_contract::browser_api_media_type();
        let body = body.to_string();
        write!(socket, "POST /api/composer_command HTTP/1.1\r\nHost: {addr}\r\nContent-Type: {media}\r\nX-Pi-N-Request-Id: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", Uuid::new_v4(), body.len()).unwrap();
        let root = service.runtime.lock().unwrap().root.clone();
        let request = server.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
        handle_http_request(request, service, &root, addr.port());
        if lose_reply {
            drop(socket);
            return None;
        }
        let mut response = String::new();
        socket.read_to_string(&mut response).unwrap();
        let (headers, body) = response.split_once("\r\n\r\n").unwrap();
        assert!(headers.starts_with("HTTP/1.1 200"), "{response}");
        assert!(headers.lines().any(|header| header == "X-Pi-N-Replayed: 0"));
        Some(serde_json::from_str::<Value>(body).unwrap()["result"].take())
    }

    #[test]
    fn direct_withdrawal_without_metadata_returns_the_full_public_snapshot() {
        let (_temp, service, execution, _) = recovery_fixture("task", true);
        let mut rt = service.runtime.lock().unwrap();
        let (message, _) = admit(&mut rt, &execution, "withdrawn", "queued");
        let request = Uuid::new_v4().to_string();
        let body = json!({
            "runId":rt.state.run_id, "operation":"withdraw", "requestId":request,
            "node":execution.node, "executionId":execution.id, "queuedMessageId":message,
        });
        let through = rt.state.event_cursor();
        let scope = WithdrawalScope::Withdraw {
            owner_id: execution.id.clone(), queued_message_id: Some(message.clone()),
        };
        record_live_removal(
            &mut rt,
            DeliveryTarget::Execution(&execution.id),
            through,
            vec![RemovedInput::Request(message)],
            (request, Some(execution.node.clone()), scope),
        ).unwrap();
        let config = json!(rt.state.direct_config().unwrap());
        let cursor = rt.state.event_cursor();
        let expected = rt.browser_wire().unwrap();
        let metadata = run_queries::versioned_metadata(&rt).unwrap();
        drop(rt);

        let reply = command(&body, &service).unwrap();
        assert_eq!(reply["executionId"], execution.id);
        assert_eq!(reply["messages"][0]["images"][0]["data"], "withdrawn");
        let wire = &reply["snapshot"];
        assert_eq!(wire, &expected);
        assert_eq!(wire["eventCursor"], cursor);
        assert_eq!(wire["planType"], "serial");
        assert_eq!(wire["config"], config);
        assert_eq!(wire["config"]["model"], "test");
        assert_eq!(wire["graph"], json!({"nodes":[{"id":"task","task":"test"}],"edges":[]}));
        assert_eq!(wire["plan"]["executionBatches"], json!([["task"]]));
        assert_eq!(wire["plan"]["rootNodes"], json!(["task"]));
        assert_eq!(wire["plan"]["terminals"], json!(["task"]));
        assert_eq!(wire["workbench"]["directRecovery"]["recoverySequence"], cursor);
        assert!(wire["executions"][0]["output"].as_str().unwrap().contains("queued"));
        for key in ["entry", "direct", "approved", "approvalSequence", "isolatedWorkspaces",
            "planningId", "planning", "plannerHistory"] {
            assert!(wire.get(key).is_none(), "unexpected {key}");
        }
        let events = wire["events"].as_array().unwrap();
        assert_eq!(events[0]["type"], "direct_opened");
        assert!(events.iter().any(|event| event["type"] == "steered"));
        assert!(events.iter().all(|event| event.get("identity").is_none()));

        // The browser registry always requests metadata, even without a
        // detail field. Both paths replay the same business receipt.
        let browser = queue_http(&service, &body, false).unwrap();
        assert_eq!(browser["messages"], reply["messages"]);
        assert_eq!(browser["snapshot"], metadata);
        assert_eq!(service.runtime.lock().unwrap().state.event_cursor(), cursor);
    }

    #[test]
    fn recover_stopped_waits_for_the_final_drain_and_replays_only_proven_direct_drafts() {
        let (_temp, service, e, body) = recovery_fixture("task", true);
        let mut rt = service.runtime.lock().unwrap();
        let (first, first_seq) = admit(&mut rt, &e, "first", "");
        let (late, _) = admit(&mut rt, &e, "consumed", "queued");
        let (accepted, _) = admit(&mut rt, &e, "started", "started");
        let (unknown, _) = admit(&mut rt, &e, "uncertain", "");
        let (tagged, _) = admit(&mut rt, &e, "outside live preview", "queued");
        let (last, last_seq) = admit(&mut rt, &e, "last", "queued");
        let run = rt.state.run_id.clone();
        drop(rt);
        assert!(control(
            "stop".into(),
            Some(e.node.clone()),
            None,
            Some(run.clone()),
            Some("another".into()),
            None,
            &service
        )
        .is_err());
        assert!(command(&body, &service).is_err(), "a running queue does not prove a stop");
        let stopped = control("stop".into(), None, None, Some(run.clone()), None, None, &service).unwrap();
        let count = stopped.events.len();
        let queues = |state: &Snapshot| crate::snapshot_view::snapshot_metadata(state).unwrap()
            ["deliveryFacts"]["stoppedQueues"].take();
        assert_eq!(queues(&stopped), json!([{
            "executionId": e.id, "node": e.node, "merger": false,
        }]));
        for _ in 0..2 {
            assert_eq!(command(&body, &service).unwrap(), json!({"pending":true}));
            assert_eq!(queue_http(&service, &body, false).unwrap(), json!({"pending":true}));
        }
        crate::process_control::clear_owner_stop(&crate::process_control::execution_owner(
            &run, &e.node, &e.id,
        ));
        let mut rt = service.runtime.lock().unwrap();
        assert_eq!(rt.state.events.len(), count, "pending polls never commit receipts");
        let (after, _) = admit(&mut rt, &e, "after stop", "queued");
        // A split JSONL record has no mailbox status. The durable turn still
        // vetoes recovery after it has fallen out of the live preview.
        let turn = |id: &str| {
            json!({"type":"message_start","piNRequestId":id,
            "message":{"role":"user","content":"rewritten"}})
        };
        let split = format!("{}\n", turn(&tagged));
        for part in [&split[..15], &split[15..]] {
            rt.emit(EventKind::Output { execution_id: e.id.clone(), text: part.into() }).unwrap();
        }
        let tail = format!("{}\n{}{}\n", "x".repeat(300_000), ack(&first, "queued"), turn(&late));
        let bytes = rt.state.executions[0].output_bytes + tail.len();
        rt.emit_outputs(vec![
            EventKind::Output { execution_id: e.id.clone(), text: tail },
            EventKind::Failed {
                execution_id: Some(e.id.clone()),
                node: e.node.clone(),
                error: ExecutionFailure::new(FailureKind::UserPaused, "localized"),
                output_bytes: bytes,
                metrics: None,
            },
        ])
        .unwrap();
        assert!(!rt.state.executions[0].output.contains(&tagged));
        drop(rt);

        let result = command(&body, &service).unwrap();
        assert_eq!(result["pending"], false);
        assert_eq!(queue_http(&service, &body, false).unwrap(), result);
        assert_eq!(result["executionId"], e.id);
        let messages = result["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 2);
        for (item, image) in messages.iter().zip(["first", "last"]) {
            assert_eq!(item["text"], "same");
            assert_eq!(item["images"][0]["data"], image);
        }
        let mut rt = service.runtime.lock().unwrap();
        assert_eq!(result["snapshot"], run_queries::versioned_metadata(&rt).unwrap());
        let replay = rt.store.load(&run).unwrap();
        let claim = json!([{
            "executionId": e.id, "node": e.node, "merger": false, "recoveredBy": body["requestId"],
        }]);
        assert_eq!(result["snapshot"]["deliveryFacts"]["stoppedQueues"], claim);
        let withdrawal = result["snapshot"]["events"].as_array().unwrap().last().unwrap();
        assert_eq!(withdrawal["type"], "queue_withdrawal_recorded");
        assert_eq!(withdrawal["execution_id"], e.id);
        assert_eq!(withdrawal["request_id"], body["requestId"]);
        assert!(withdrawal.get("messages").is_none());
        assert_eq!(queues(&replay), claim);
        // A replacement has not started yet: same execution ID, new revision.
        let mut revised = replay.clone();
        revised.nodes.get_mut(&e.node).unwrap().revision += 1;
        assert!(revised.stop_boundary(&e.node, &e.id).is_err());
        assert_eq!(queues(&revised), json!([]));
        rt.replace_state(replay).unwrap();
        assert_eq!(rt.state.withdrawn_steer_sequences(), BTreeSet::from([first_seq, last_seq]));
        let mut deliveries = rt.state.deliveries();
        use DeliveryStatus::*;
        for (id, status) in [
            (&first, Withdrawn),
            (&last, Withdrawn),
            (&accepted, Accepted),
            (&unknown, Unknown),
            (&late, Consumed),
            (&tagged, Queued),
            (&after, Queued),
        ] {
            assert_eq!(deliveries.status(DeliveryTarget::Execution(e.id.as_str()).request(id)), Some(status));
        }
        let count = rt.state.events.len();
        drop(rt);
        assert_eq!(command(&body, &service).unwrap()["messages"], result["messages"]);
        for (key, value) in [
            ("runId", json!("wrong")),
            ("executionId", json!("wrong")),
            ("node", json!("other")),
            ("operation", json!("withdraw")),
            ("requestId", Value::Null),
            ("requestId", json!(Uuid::new_v4().simple().to_string())),
        ] {
            let mut invalid = body.clone();
            invalid[key] = value;
            assert!(command(&invalid, &service).is_err(), "{invalid}");
        }
        assert_eq!(service.runtime.lock().unwrap().state.events.len(), count);
        let mut other = body;
        other["requestId"] = json!(Uuid::new_v4());
        assert_eq!(command(&other, &service).unwrap()["messages"], json!([]));
        assert_eq!(service.runtime.lock().unwrap().state.events.len(), count);
    }

    #[test]
    fn recover_stopped_excludes_live_recalls_and_serializes_competing_claims() {
        let (_temp, service, e, body) = recovery_fixture("worker", false);
        let mut rt = service.runtime.lock().unwrap();
        let (manual, seq) = admit(&mut rt, &e, "live", "queued");
        let (stopped, other_seq) = admit(&mut rt, &e, "stopped", "queued");
        let target = DeliveryTarget::Execution(e.id.as_str());
        let scope =
            WithdrawalScope::Withdraw { owner_id: e.id.clone(), queued_message_id: Some(manual.clone()) };
        let receipt = (Uuid::new_v4().to_string(), Some(e.node.clone()), scope);
        rt.request_execution_stop(Some(&e.node)).unwrap();
        let live =
            record_live_removal(&mut rt, target, other_seq, vec![RemovedInput::Request(manual)], receipt)
                .unwrap();
        assert_eq!(live[0].images.as_ref().unwrap()[0].data, "live");
        rt.finish(&e, Err(ExecutionFailure::new(FailureKind::UserPaused, "process killed"))).unwrap();
        drop(rt);
        thread::scope(|scope| {
            let claims: Vec<_> = (0..2)
                .map(|_| {
                    let mut attempt = body.clone();
                    attempt["requestId"] = json!(Uuid::new_v4());
                    let service = &service;
                    scope.spawn(move || command(&attempt, service).unwrap()["messages"].clone())
                })
                .collect();
            let messages: Vec<_> = claims
                .into_iter()
                .flat_map(|claim| claim.join().unwrap().as_array().unwrap().clone())
                .collect();
            assert_eq!(messages.len(), 1);
            assert_eq!(messages[0]["images"][0]["data"], "stopped");
        });
        let mut rt = service.runtime.lock().unwrap();
        // A live response which lost the race cannot claim the same ID again.
        let removed =
            record_withdrawal(&mut rt, target, other_seq, vec![RemovedInput::Request(stopped)], None)
                .unwrap();
        assert!(removed.is_empty());
        assert_eq!(rt.state.withdrawn_steer_sequences(), BTreeSet::from([seq, other_seq]));
    }

    #[test]
    fn recover_stopped_rejects_non_user_failures_missing_output_and_replaced_attempts() {
        for reason in ["no stop", "host", "provider", "lost output", "gap", "replacement", "edit"] {
            let (_temp, service, e, body) = recovery_fixture("worker", false);
            let mut rt = service.runtime.lock().unwrap();
            admit(&mut rt, &e, "original", "queued");
            if reason != "no stop" {
                rt.request_execution_stop(None).unwrap();
            }
            if reason == "gap" {
                rt.emit(EventKind::Output { execution_id: e.id.clone(), text: "x".repeat(100_000) + "\n" })
                    .unwrap();
            }
            let kind = match reason {
                "host" => FailureKind::HostInterrupted,
                "provider" => FailureKind::Transport,
                _ => FailureKind::UserPaused,
            };
            rt.emit(EventKind::Failed {
                node: e.node.clone(),
                execution_id: Some(e.id.clone()),
                error: ExecutionFailure::new(kind, "Execution paused by user"),
                output_bytes: 0,
                metrics: None,
            })
            .unwrap();
            match reason {
                "lost output" | "gap" => {
                    // Removing the admission block leaves the tail cursor intact for "gap".
                    rt.store.remove_log_block_for_test(&rt.state.run_id, &e.id, 0);
                }
                "replacement" => {
                    let replacement = Execution { id: Uuid::new_v4().to_string(), ..e.clone() };
                    rt.emit(EventKind::Started {
                        execution: replacement.clone(),
                        message_sequences: None,
                        fresh_restart: false,
                    })
                    .unwrap();
                    admit(&mut rt, &replacement, "still live", "queued");
                }
                "edit" => {
                    rt.emit(
                        serde_json::from_value(json!({
                            "type":"conversation_edited", "nodes":["worker"], "target":"worker",
                            "from_execution_id":e.id, "from_event_sequence":1, "first_turn":true,
                            "retained_steer_sequences":[], "instruction":"edited", "old_instruction":"same"
                        }))
                        .unwrap(),
                    )
                    .unwrap();
                }
                _ => {}
            }
            if !matches!(reason, "lost output" | "gap") {
                assert_eq!(crate::snapshot_view::snapshot_metadata(&rt.state).unwrap()
                    ["deliveryFacts"]["stoppedQueues"], json!([]), "{reason}");
            }
            let count = rt.state.events.len();
            drop(rt);
            assert!(command(&body, &service).is_err(), "{reason}");
            assert_eq!(service.runtime.lock().unwrap().state.events.len(), count);
        }
    }

    #[test]
    fn recover_stopped_distinguishes_a_merger_from_the_literal_node() {
        let (_temp, service, node, mut body) = recovery_fixture("merger", false);
        let mut rt = service.runtime.lock().unwrap();
        let (live, _) = admit(&mut rt, &node, "node", "queued");
        let merger = Execution {
            id: Uuid::new_v4().to_string(), merger_target: Some(crate::model::MergerTarget::Publication),
            ..node.clone()
        };
        let (owner, reservation) = reserve_merger_continuation(&rt.state.run_id, &merger.id).unwrap();
        rt.emit(EventKind::MergerStarted { execution: merger.clone() }).unwrap();
        let (_, seq) = admit(&mut rt, &merger, "repair", "queued");
        let (_, repeat) = admit(&mut rt, &merger, "repeat", "queued");
        let run = rt.state.run_id.clone();
        drop(rt);
        let stop = |id| {
            control(
                "stop_merger".into(),
                Some(node.node.clone()),
                None,
                Some(run.clone()),
                Some(id),
                None,
                &service,
            )
        };
        assert!(stop(node.id.clone()).is_err());
        drop(reservation);
        assert!(stop(merger.id.clone()).is_err(), "the reservation has already exited");
        assert!(service.runtime.lock().unwrap().state.execution_stop_requests.is_empty());
        let reservation =
            crate::process_control::OperationControl::reserve_merger(&owner, &merger.id).unwrap();
        let stopped = stop(merger.id.clone()).unwrap();
        assert!(!stopped.stop_requested);
        assert_eq!(stopped.execution_stop_requests, [merger.id.clone()]);
        assert_eq!(crate::snapshot_view::snapshot_metadata(&stopped).unwrap()["deliveryFacts"]["stoppedQueues"],
            json!([{ "node": merger.node, "executionId": merger.id, "merger": true }]));
        assert!(command(&body, &service).is_err());
        body["executionId"] = json!(merger.id);
        assert_eq!(command(&body, &service).unwrap(), json!({"pending":true}));
        assert!(reservation.cancelled());
        let mut rt = service.runtime.lock().unwrap();
        rt.emit(EventKind::MergerFailed {
            execution_id: merger.id.clone(),
            error: ExecutionFailure::new(FailureKind::UserStopped, "已取消"),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
        rt.state = rt.store.load(&run).unwrap();
        let rejected = |state: &Snapshot| state.stop_boundary(&merger.node, &merger.id).is_err();
        let mut missing = rt.state.clone();
        missing.events.retain(|event| !matches!(event.kind, EventKind::ExecutionStopRequested { .. }));
        assert!(rejected(&missing));
        let mut stale = rt.state.clone();
        stale.mode.compile_mut().mergers.push(Execution { id: Uuid::new_v4().to_string(), ..merger.clone() });
        assert!(rejected(&stale));
        let mut spoofed = rt.state.clone();
        let original = serde_json::to_value(&spoofed.events.last().unwrap().kind).unwrap();
        assert_eq!(original["error"], "已取消");
        assert_eq!(original["failure_kind"], "user_stopped");
        for (kind, diagnostic) in [
            (None, "Execution cancelled by user"),
            (None, "Pi exited with signal: 9 (SIGKILL)"),
            (Some("transport"), "Execution cancelled by user"),
            (Some("process_interrupted"), "Pi exited with signal: 9 (SIGKILL)"),
            (Some("host_interrupted"), "Execution stopped by user"),
        ] {
            let terminal = &mut spoofed.events.last_mut().unwrap().kind;
            let mut payload = original.clone();
            payload["error"] = json!(diagnostic);
            if let Some(kind) = kind {
                payload["failure_kind"] = json!(kind);
            } else {
                payload.as_object_mut().unwrap().remove("failure_kind");
                assert!(serde_json::from_value::<EventKind>(payload).is_err());
                continue;
            }
            *terminal = serde_json::from_value(payload.clone()).unwrap();
            assert_eq!(serde_json::to_value(&*terminal).unwrap(), payload);
            assert!(rejected(&spoofed), "{diagnostic}: {kind:?}");
        }
        drop(rt);
        let result = command(&body, &service).unwrap();
        assert_eq!(result["messages"].as_array().unwrap().len(), 2);
        assert_eq!(result["snapshot"]["deliveryFacts"]["stoppedQueues"], json!([{
            "executionId": merger.id, "node": merger.node, "merger": true, "recoveredBy": body["requestId"],
        }]), "the draft remains bound after the last queued input is withdrawn");
        assert_eq!(result["messages"][0]["images"][0]["data"], "repair");
        assert_eq!(result["messages"][1]["images"][0]["data"], "repeat");
        assert_eq!(command(&body, &service).unwrap()["messages"], result["messages"]);
        let rt = service.runtime.lock().unwrap();
        assert_eq!(rt.state.withdrawn_steer_sequences(), BTreeSet::from([seq, repeat]));
        assert_eq!(
            DeliveryTarget::Execution(node.id.as_str()).request(&live).status(&rt.state),
            Some(DeliveryStatus::Queued)
        );
        drop(rt);
        control(
            "stop".into(),
            Some(node.node.clone()),
            None,
            Some(run),
            Some(node.id.clone()),
            None,
            &service,
        )
        .unwrap();
        service.runtime.lock().unwrap().finish(&node, Err(ExecutionFailure::new(FailureKind::UserPaused, "killed"))).unwrap();
        body["executionId"] = json!(node.id);
        assert!(command(&body, &service).is_err(), "a Merger receipt cannot be a node receipt");
        body["requestId"] = json!(Uuid::new_v4());
        let node_result = command(&body, &service).unwrap();
        assert_eq!(node_result["messages"][0]["images"][0]["data"], "node");
    }

    #[test]
    fn composer_model_api_is_run_scoped_and_does_not_save_global_defaults() {
        let temp = tempfile::tempdir().unwrap();
        let mut runtime = Runtime::open(temp.path()).unwrap();
        let config: Config =
            serde_json::from_value(json!({ "repository":temp.path(), "model":"original/model" }))
                .unwrap();
        runtime.save_default_config(&config).unwrap();
        let defaults = runtime.store.settings_payload().unwrap();
        runtime.state.run_id = Uuid::new_v4().to_string();
        let run_id = runtime.state.run_id.clone();
        runtime
            .emit(EventKind::Created {
                goal: "test".into(),
                graph: Graph {
                    nodes: vec![
                        Node {
                            isolated_workspace: None,
                            id: "a".into(),
                            task: "test".into(),
                        },
                        Node {
                            isolated_workspace: None,
                            id: "b".into(),
                            task: "test".into(),
                        },
                    ],
                    edges: vec![],
                },
                config,
                planning_id: None,
                planning: None,
            })
            .unwrap();
        let mut preview = runtime.state.mode.compile_view().graph.clone();
        preview.nodes.push(Node {
            isolated_workspace: None,
            id: "preview".into(),
            task: "Uncommitted task".into(),
        });
        runtime
            .emit(EventKind::PlannerPreviewProgress {
                graph: preview.clone(),
            })
            .unwrap();
        let service = Arc::new(Service {
            runtime: Mutex::new(runtime),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), Condvar::new()),
            planning: AtomicBool::new(false),
            extension: temp.path().join("extension.ts"),
        });
        assert!(models(
            &json!({"runId":"wrong", "role":"planner", "settings":{"model":"new/model"}}),
            &service
        )
        .is_err());
        let read = json!({"runId":run_id, "detail":"metadata"});
        let inherited = models(&json!({
            "runId":run_id, "role":"planner", "settings":{"model":"", "thinkingLevel":"high"}
        }), &service).unwrap();
        assert_eq!(inherited["modelConfig"]["roleModels"]["planner"]["model"], "");
        let before = dispatch(&service, "snapshot", read.clone()).unwrap();
        let changed = dispatch(
            &service,
            "composer_models",
            json!({"runId":run_id, "role":"planner", "settings":{"model":"planner/new", "thinkingLevel":"high"}, "detail":"metadata"}),
        )
        .unwrap();
        assert_eq!(before["graph"], json!(preview));
        assert_eq!(
            changed["graph"], before["graph"],
            "saving a model must keep the visible Planner draft"
        );
        let expected = dispatch(&service, "snapshot", read).unwrap();
        let mut observed = changed.clone();
        let cursor = observed.as_object_mut().unwrap().remove("observation").unwrap();
        assert_eq!(cursor["version"], service.runtime.lock().unwrap().snapshot_version());
        assert_eq!(observed, expected);
        assert_eq!(
            changed["modelConfig"]["roleModels"]["planner"]["model"],
            "planner/new"
        );
        assert!(changed["nodes"]["a"]["modelConfig"].is_null());
        let node = json!({"runId":run_id, "node":"a", "role":"nodeAgent", "settings":{"model":"node/new", "thinkingLevel":"off"}});
        let changed = models(&node, &service).unwrap();
        assert_eq!(changed["nodes"]["a"]["modelConfig"]["model"], "node/new");
        assert!(changed["nodes"]["b"]["modelConfig"].is_null());
        let count = service.runtime.lock().unwrap().state.events.len();
        models(&node, &service).unwrap();
        assert_eq!(count, service.runtime.lock().unwrap().state.events.len());
        assert_eq!(service.runtime.lock().unwrap().store.settings_payload().unwrap(), defaults);
    }

    #[test]
    fn direct_composer_saves_only_the_worker_selection_and_rejects_planner_updates() {
        let (_temp, service, _, body) = recovery_fixture("task", true);
        let run = body["runId"].as_str().unwrap();
        let (cursor, defaults) = {
            let runtime = service.runtime.lock().unwrap();
            assert_eq!(runtime.state.direct_config().unwrap().model, "test");
            assert!(runtime.store.settings_payload().is_none());
            runtime.save_default_config(&Config {
                repository: runtime.state.repository().unwrap().to_owned(),
                model: "global/default".into(),
                auto_approve: true,
                ..Config::default()
            }).unwrap();
            (runtime.state.event_cursor(), runtime.store.settings_payload().unwrap())
        };
        let mut request = json!({
            "runId":run, "role":"planner", "settings":{"model":"new/model","thinkingLevel":"high"}
        });
        assert_eq!(models(&request, &service).unwrap_err().code, ErrorCode::Conflict);
        assert_eq!(service.runtime.lock().unwrap().state.event_cursor(), cursor);
        request["role"] = json!("nodeAgent");
        let saved = models(&request, &service).unwrap();
        assert_eq!(saved["modelConfig"]["roleModels"]["nodeAgent"]["model"], "new/model");
        assert!(saved["modelConfig"]["roleModels"].get("planner").is_none());
        models(&request, &service).unwrap();
        let runtime = service.runtime.lock().unwrap();
        for state in [&runtime.state, &runtime.store.load(run).unwrap()] {
            assert_eq!(state.event_cursor(), cursor + 1);
            assert_eq!(state.direct_config().unwrap().model, "test");
            assert!(state.mode.compile_view().config.is_none() && state.mode.compile_view().plan.is_none() && state.mode.compile_view().graph.nodes.is_empty());
            let selection = state.effective_execution_config().unwrap();
            assert_eq!(selection.model, "new/model");
            assert_eq!(selection.node_agent_settings().thinking_level.as_deref(), Some("high"));
            assert_eq!(selection.role_models.len(), 1);
            assert!(selection.role_models.contains_key("nodeAgent"));
            assert!(!state.events.iter().any(|e| e.kind.compile_only()));
        }
        assert_eq!(runtime.store.settings_payload().unwrap(), defaults);
    }

    #[test]
    fn conversation_node_model_updates_inherited_defaults_without_touching_explicit_roles() {
        let temp = tempfile::tempdir().unwrap();
        let mut runtime = Runtime::open(temp.path()).unwrap();
        let config: Config = serde_json::from_value(json!({
            "repository":temp.path(), "model":"old/model", "thinkingLevel":"low",
            "roleModels":{"planner":{"model":"explicit/planner","thinkingLevel":"minimal"},
                "nodeAgent":{"model":"separate/node","thinkingLevel":"high"}}
        }))
        .unwrap();
        runtime.save_default_config(&config).unwrap();
        let defaults = runtime.store.settings_payload().unwrap();
        runtime.state.run_id = Uuid::new_v4().to_string();
        let run = runtime.state.run_id.clone();
        runtime
            .emit(EventKind::Created {
                goal: "test".into(),
                graph: Graph {
                    nodes: vec![Node {
                        isolated_workspace: None,
                        id: "a".into(),
                        task: "test".into(),
                    }],
                    edges: vec![],
                },
                config,
                planning_id: None,
                planning: None,
            })
            .unwrap();
        let service = Arc::new(Service {
            runtime: Mutex::new(runtime),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), Condvar::new()),
            planning: AtomicBool::new(false),
            extension: temp.path().join("extension.ts"),
        });
        let level = models(&json!({"runId":run,"role":"nodeAgent","settings":{"model":"","thinkingLevel":"medium"}}), &service).unwrap();
        assert_eq!(level["modelConfig"]["model"], "old/model");
        assert_eq!(level["modelConfig"]["roleModels"]["nodeAgent"]["model"], "separate/node");
        let model = models(&json!({"runId":run,"role":"nodeAgent","settings":{"model":"new/model"}}), &service).unwrap();
        assert_eq!(model["modelConfig"]["roleModels"]["nodeAgent"]["thinkingLevel"], "medium");
        models(&json!({"runId":run,"role":"nodeAgent","settings":{"model":"new/model","thinkingLevel":"high"}}), &service).unwrap();
        {
            let runtime = service.runtime.lock().unwrap();
            for state in [&runtime.state, &runtime.store.load(&run).unwrap()] {
                let effective = state.effective_config().unwrap();
                assert_eq!(
                    effective.model, "new/model",
                    "unspecified roles inherit the new Node Agent model"
                );
                assert_eq!(effective.thinking_level, "high");
                assert_eq!(effective.node_agent_settings().model, effective.model);
                assert_eq!(effective.role_models["planner"].model, "explicit/planner");
                assert_eq!(
                    effective.role_models["planner"].thinking_level.as_deref(),
                    Some("minimal")
                );
                assert_eq!(
                    state.mode.compile_view().config.as_ref().unwrap().model,
                    "old/model",
                    "creation config stays immutable"
                );
            }
        }
        models(&json!({"runId":run,"node":"a","role":"nodeAgent","settings":{"model":"node/only","thinkingLevel":"off"}}), &service).unwrap();
        models(&json!({"runId":run,"role":"planner","settings":{"model":"explicit/planner","thinkingLevel":"off"}}), &service).unwrap();
        let runtime = service.runtime.lock().unwrap();
        let effective = runtime.state.effective_config().unwrap();
        assert_eq!(effective.model, "new/model");
        assert_eq!(effective.thinking_level, "high");
        assert_eq!(
            runtime.state.nodes["a"]
                .model_config
                .as_ref()
                .unwrap()
                .model,
            "node/only"
        );
        assert_eq!(runtime.store.settings_payload().unwrap(), defaults);
    }

    #[test]
    fn graph_literal_node_command_scope_preserves_spaces() {
        let mut body = json!({"runId": "run", "node": " ", "executionId": "worker"});
        assert!(matches!(CommandScope::parse(&body).unwrap().owner,
            CommandOwner::Execution { node: " ", id: "worker" }));
        body["node"] = json!("");
        assert!(CommandScope::parse(&body).is_err());
        body["node"] = json!("task");
        body["executionId"] = json!(" ");
        assert!(CommandScope::parse(&body).is_err());
    }

    #[test]
    fn composer_rename_updates_title_and_summary_without_mutating_goal() {
        let temp = tempfile::tempdir().unwrap();
        let mut runtime = Runtime::open(temp.path()).unwrap();
        let config: Config =
            serde_json::from_value(json!({ "repository":temp.path(), "model":"original/model" }))
                .unwrap();
        runtime.state.run_id = Uuid::new_v4().to_string();
        let run_id = runtime.state.run_id.clone();
        runtime
            .emit(EventKind::Created {
                goal: "Original user prompt".into(),
                graph: Graph {
                    nodes: vec![Node {
                        isolated_workspace: None,
                        id: "a".into(),
                        task: "test".into(),
                    }],
                    edges: vec![],
                },
                config,
                planning_id: None,
                planning: None,
            })
            .unwrap();
        let service = Arc::new(Service {
            runtime: Mutex::new(runtime),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), Condvar::new()),
            planning: AtomicBool::new(false),
            extension: temp.path().join("extension.ts"),
        });
        assert!(rename(&json!({"runId":"wrong", "title":"Renamed"}), &service).is_err());
        assert!(rename(&json!({"runId":run_id, "title":"   "}), &service).is_err());
        assert!(rename(
            &json!({"runId":run_id, "node":"a", "title":"Renamed"}),
            &service
        )
        .is_err());
        let renamed = rename(
            &json!({"runId":run_id, "title":"  Renamed card  ", "detail":"metadata"}),
            &service,
        )
        .unwrap();
        assert_eq!(renamed["title"], "Renamed card");
        assert_eq!(renamed["originalGoal"], "Original user prompt");
        let events_before = service.runtime.lock().unwrap().state.events.len();
        rename(&json!({"runId":run_id, "title":"Renamed card"}), &service).unwrap();
        assert_eq!(
            events_before,
            service.runtime.lock().unwrap().state.events.len()
        );
        let summaries = crate::store::conversation_summaries(&temp.path().join("events.sqlite"))
            .unwrap()
            .conversations;
        assert_eq!(summaries[0].title, "Renamed card");
        let loaded = service.runtime.lock().unwrap().store.load(&run_id).unwrap();
        assert_eq!(loaded.title.as_deref(), Some("Renamed card"));
        assert_eq!(loaded.original_goal, "Original user prompt");
        crate::store::forget_catalog(&temp.path().join("events.sqlite"));
    }
}
