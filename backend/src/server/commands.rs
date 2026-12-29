//! One registration per POST command. The handler and service selection live
//! alongside the exact policy exported to the browser, including sub-operations.
use super::*;
use crate::api_contract::{
    BranchEdit, ControlRequest, RequestIdentity, RequestPolicy, RunTarget, SaveConfig, SaveGraph,
    UpdateTask, WorkspaceTarget,
};
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

mod contract;
mod handlers;
mod inventory;
pub(super) mod input;
mod storage_usage;
use handlers::*;
pub use inventory::command_inventory;
pub(super) use inventory::wire_manifest;
use contract::{Contract, Shape};
use input::Input;

const WRITE: RequestPolicy = RequestPolicy {
    identity: RequestIdentity::ConnectionToken,
    bounded: false,
    mutates_snapshot: false,
};
const BOUNDED: RequestPolicy = RequestPolicy {
    bounded: true,
    ..WRITE
};
const READ: RequestPolicy = RequestPolicy {
    identity: RequestIdentity::Read,
    ..BOUNDED
};
const MUTATE: RequestPolicy = RequestPolicy {
    mutates_snapshot: true,
    ..WRITE
};
const SETTINGS: RequestPolicy = RequestPolicy {
    bounded: true,
    ..MUTATE
};
// Only a final queue receipt is replayable. Never cache a draining poll in
// api_transport; a retry with the same request ID must see newly committed output.
const WITHDRAWAL: RequestPolicy = RequestPolicy {
    identity: RequestIdentity::BusinessRequestId,
    ..MUTATE
};

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
enum Route {
    Primary,
    NewRun,
    DirectOpening,
    Run,
    RunOrNew,
    ExplicitRun,
    Durable,
    SnapshotRead,
    SnapshotPoll,
}
use self::Route::*;

type JsonHandler = fn(Request<'_>) -> ApiResult<Value>;
type ImageHandler = fn(&Arc<Service>, &Value) -> ApiResult<(Vec<u8>, &'static str)>;

pub(super) enum Handler {
    Json(JsonHandler, Shape),
    Image(ImageHandler),
    PlanStream,
    TerminalStream,
    TuiStream,
}

/// Server-only retention for writes that need a transport receipt. The wire
/// policy separately determines whether admission is needed for this operation.
#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
pub(super) enum ReceiptPolicy {
    Journal,
    // Keystrokes and terminal dimensions have no surviving consumer.
    MemoryOnly,
    // The deletion's own acknowledgement must survive its purge.
    Cleanup,
}

// Only registered variants are dispatchable. Inheritance selects their policy;
// it must never turn an unknown operation into a default command.
struct Operation {
    name: &'static str,
    input: Input,
    policy: Option<RequestPolicy>,
    result: Shape,
}

const fn operation(name: &'static str, policy: RequestPolicy, input: Input, result: Shape) -> Operation {
    Operation { name, input, policy: Some(policy), result }
}

const fn inherit(name: &'static str, input: Input, result: Shape) -> Operation {
    Operation { name, input, policy: None, result }
}

pub(crate) struct Command {
    pub(super) name: &'static str,
    pub(super) receipt: ReceiptPolicy,
    route: Route,
    default: RequestPolicy,
    input: Input,
    operations: &'static [Operation],
    pub(super) handler: Handler,
}

const fn command(
    name: &'static str,
    route: Route,
    default: RequestPolicy,
    input: Input,
    handler: Handler,
) -> Command {
    Command {
        name,
        route,
        default,
        input,
        operations: &[],
        receipt: ReceiptPolicy::Journal,
        handler,
    }
}
const fn json(
    name: &'static str,
    route: Route,
    default: RequestPolicy,
    input: Input,
    result: Shape,
    handler: JsonHandler,
) -> Command {
    command(name, route, default, input, Handler::Json(handler, result))
}

impl Command {
    const fn with_receipt(mut self, policy: ReceiptPolicy) -> Self {
        self.receipt = policy;
        self
    }

    const fn operations(mut self, operations: &'static [Operation]) -> Self {
        self.operations = operations;
        self
    }

    fn registration(&self, operation: Option<&Operation>) -> Registration<'_> {
        if let Some(op) = operation {
            return Registration {
                command: self, callable: true, input: op.input, policy: op.policy, result: op.result,
            };
        }
        Registration {
            command: self,
            callable: self.operations.is_empty(),
            input: self.input,
            policy: Some(self.default),
            result: match self.handler {
                Handler::Json(_, result) => result,
                Handler::Image(_) => Shape::ImageBytes,
                Handler::PlanStream => Shape::PlannerStream,
                Handler::TerminalStream => Shape::TerminalStream,
                Handler::TuiStream => Shape::TuiStream,
            },
        }
    }

    pub(super) fn contract(&self, body: &Value) -> Result<Contract, &'static str> {
        let fields = body.as_object().ok_or("Expected an object request")?;
        let operation = match fields.get("operation") {
            None => None,
            Some(Value::String(name)) => Some(self.operations.iter()
                .find(|entry| entry.name == name).ok_or("Unknown operation")?),
            _ => return Err("Invalid operation"),
        };
        let registration = self.registration(operation);
        if !registration.callable {
            return Err("Missing operation");
        }
        Ok(registration.contract())
    }

    fn admission(&self, body: &Value) -> Result<Contract, &'static str> {
        let contract = self.contract(body)?;
        let identity = contract.policy.identity;
        if identity == RequestIdentity::BusinessRequestId
            && !body["requestId"].as_str().is_some_and(input::canonical_uuid)
        {
            return Err("Missing or invalid business requestId");
        }
        Ok(contract)
    }

    pub(crate) fn identity(&self, body: &Value) -> Result<RequestIdentity, &'static str> {
        Ok(self.admission(body)?.policy.identity)
    }

    // Both HTTP and direct dispatch pass this gate. Header checks do not
    // substitute for validating the payload or grant access to a Run.
    pub(super) fn validate_request(
        &self,
        body: &Value,
        check_identity: impl FnOnce(RequestIdentity) -> Result<(), String>,
    ) -> Result<(), String> {
        let contract = self.admission(body)?;
        check_identity(contract.policy.identity)?;
        contract.input.validate(body)
    }

    #[cfg(test)]
    pub(super) fn needs_receipt(&self, body: &Value) -> bool {
        self.identity(body) == Ok(RequestIdentity::ConnectionToken)
    }

    /// Opening a cold Runtime can settle interrupted work. Reject a selector
    /// for the wrong mode before that side effect. Only the locked command
    /// can authorize a write, including checks against the current writer.
    fn check_cold_entry(&self, reader: &crate::store::Store, run: &str, body: &Value) -> ApiResult<()> {
        use crate::api_contract::ControlAction::*;
        let direct = match self.input {
            Input::SaveGraph | Input::AddNode | Input::PlannerEdit | Input::UpdateTask => false,
            Input::ModelSelection if body["role"] == "planner" => false,
            Input::ControlRequest => {
                let action = crate::api_contract::ControlAction::deserialize(&body["action"])
                    .map_err(|error| ApiError::invalid(error.to_string()))?;
                match action {
                    Stop | StopMerger | StopPlanner | Cancel =>
                        decode_request::<ControlRequest>(body)?.stop_requires_direct()?,
                    Approve | Reject | SteerPlanner | InterruptSteerPlanner | ContinueMerger
                    | Resolve | RetryPublication => false,
                    _ => return Ok(()),
                }
            }
            _ => return Ok(()),
        };
        if reader.direct_entry(run).map_err(ApiError::internal)? != direct {
            return Err(ApiError::conflict("Command target does not match the Run mode"));
        }
        Ok(())
    }

    pub(super) fn service(&self, primary: &Arc<Service>, body: &Value) -> ApiResult<Arc<Service>> {
        let existing = |run: &str| checked_run_service(primary, run, |reader| {
            self.check_cold_entry(reader, run, body)
        });
        let new_run = || service_for_run(primary, &Uuid::new_v4().to_string(), true);
        match self.route {
            // Direct must acquire Home before it can select a unique child.
            Primary | DirectOpening => return Ok(primary.clone()),
            NewRun => return new_run(),
            ExplicitRun => return existing(explicit_run(body)?),
            _ => {}
        }
        if let Some(id) = body["runId"].as_str() {
            // These handlers fence identity themselves and can use a durable
            // reader instead of opening a scheduler for a historical Run.
            if !id.is_empty()
                && (self.route == Durable
                    || (self.route == SnapshotRead && body["detail"] == "metadata"))
            {
                return Ok(hot_child_service(primary, id)?.unwrap_or_else(|| primary.clone()));
            }
            return existing(id);
        }
        match self.route {
            RunOrNew if body.get("runId").is_none() && body.get("draftSequence").is_none() => new_run(),
            RunOrNew => Err(ApiError::invalid("Invalid graph draft owner")),
            SnapshotRead | SnapshotPoll => latest_service(primary),
            _ => Ok(primary.clone()),
        }
    }

    pub(super) fn cold_read(
        &self,
        primary: &Arc<Service>,
        body: &Value,
    ) -> ApiResult<Option<Value>> {
        match self.route {
            SnapshotRead | SnapshotPoll => {
                run_queries::cold_snapshot(primary, self.route == SnapshotPoll, body)
            }
            _ => Ok(None),
        }
    }

    pub(super) fn is_poll(&self) -> bool {
        self.route == SnapshotPoll
    }

    pub(super) fn dispatch(&self, service: &Arc<Service>, body: Value) -> ApiResult<Value> {
        self.validate_request(&body, |_| Ok(()))?;
        self.dispatch_admitted(service, body, None)
    }

    pub(super) fn dispatch_admitted(
        &self, service: &Arc<Service>, body: Value, receipt: Option<&mut api_transport::ReceiptGuard>,
    ) -> ApiResult<Value> {
        let Handler::Json(handler, _) = self.handler else {
            return Err(ApiError::unknown_command());
        };
        if let Some(guard) = &receipt {
            guard.authorize(&receipt_owner(service)?, self.name)?;
        }
        // Direct dispatch (including fixtures) must not bypass HTTP routing.
        if self.route == ExplicitRun {
            explicit_run(&body)?;
        }
        handler(Request { service, body, receipt })
    }
}

pub(crate) fn lookup(name: &str) -> ApiResult<&'static Command> {
    COMMANDS
        .iter()
        .find(|command| command.name == name)
        .ok_or_else(ApiError::unknown_command)
}

struct Registration<'a> {
    command: &'a Command,
    callable: bool,
    input: Input,
    // None means the operation inherits the default, not that it is a read.
    policy: Option<RequestPolicy>,
    result: Shape,
}

// Keep the empty default key, ordering and duplicate checks common to both exports.
fn registrations(commands: &[Command]) -> BTreeMap<(&'static str, &'static str), Registration<'_>> {
    let mut entries = BTreeMap::new();
    for command in commands {
        let default = command.registration(None);
        assert!(
            entries.insert((command.name, ""), default).is_none(),
            "duplicate command: {}", command.name
        );
        for op in command.operations {
            let entry = command.registration(Some(op));
            assert!(
                entries.insert((command.name, op.name), entry).is_none(),
                "duplicate operation: {}.{}", command.name, op.name
            );
        }
    }
    entries
}

pub(super) fn contracts() -> BTreeMap<&'static str, BTreeMap<&'static str, Contract>> {
    let mut contracts = BTreeMap::new();
    for ((name, operation), entry) in registrations(COMMANDS) {
        if entry.callable {
            contracts.entry(name).or_insert_with(BTreeMap::new).insert(operation, entry.contract());
        }
    }
    contracts
}

pub(super) struct Request<'a> {
    service: &'a Arc<Service>,
    body: Value,
    receipt: Option<&'a mut api_transport::ReceiptGuard>,
}

impl Request<'_> {
    fn arg<T: serde::de::DeserializeOwned>(&self, key: &str) -> ApiResult<T> {
        Ok(argument(&self.body, key)?)
    }
    fn mutate(self, apply: impl FnOnce(RunCommand<'_>, Value) -> ApiResult<CapturedSnapshot>) -> ApiResult<Value> {
        let metadata = self.metadata();
        let compact = self.compact();
        let state = apply(RunCommand::new(self.service, self.receipt), self.body)?;
        // A projection failure cannot retroactively reject the command.
        project_capture(state, metadata, compact).map_err(projection_error)
    }

    fn branch_edit(&self) -> ApiResult<BranchEdit> {
        BranchEdit::deserialize(&self.body).map_err(|error| ApiError::invalid(error.to_string()))
    }

    fn metadata(&self) -> bool {
        self.body["detail"] == "metadata"
    }
    fn compact(&self) -> bool {
        self.body["compact"] == true
    }

    // Project once, after the mutation, rather than dispatching separately for
    // metadata and full snapshots. Never strip output from durable state.
    fn snapshot(&self, state: Snapshot) -> ApiResult<Value> {
        project_snapshot(state, self.metadata(), self.compact())
    }
}

// Composer replies (including business receipts) are workbench
// projections, not data exports. Keep the original receipt fingerprint.
fn composer_body(body: &mut Value) -> &Value {
    if let Some(fields) = body.as_object_mut() {
        fields.insert("detail".into(), "metadata".into());
    }
    body
}

// Only omission can select a broader target (e.g. a new Run or a whole
// queue). Serde's Option would otherwise treat an explicit null as absent.
// Projection options belong to the envelope, not the business request.
pub(super) fn request_fields(body: &Value) -> Result<impl Iterator<Item = (&str, &Value)>, String> {
    let fields = body.as_object().ok_or("Expected an object request")?;
    let fields = fields.iter().filter(|(key, _)| !matches!(key.as_str(), "compact" | "detail"));
    if let Some((name, _)) = fields.clone().find(|(_, value)| value.is_null()) {
        return Err(format!("Invalid {name}: null is not a request field"));
    }
    Ok(fields.map(|(key, value)| (key.as_str(), value)))
}

pub(super) fn decode_request<T: serde::de::DeserializeOwned>(body: &Value) -> Result<T, String> {
    T::deserialize(serde::de::value::MapDeserializer::new(request_fields(body)?))
        .map_err(|error: serde_json::Error| error.to_string())
}

// Destructive commands must never silently discard a narrower target.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NoTarget {}

fn explicit_run(body: &Value) -> ApiResult<&str> {
    body["runId"].as_str().filter(|id| !id.trim().is_empty())
        .ok_or_else(|| ApiError::invalid("Missing Run identity"))
}

fn projection_error(error: ApiError) -> ApiError {
    ApiError::new(ErrorCode::OperationOutcomeUnknown, error.message)
}

fn project_capture(state: CapturedSnapshot, metadata: bool, compact: bool) -> ApiResult<Value> {
    if metadata { return run_queries::captured_metadata(&state).map_err(ApiError::internal); }
    let mut result = state.browser_wire().map_err(ApiError::internal)?;
    if compact {
        self::compact(&mut result);
    }
    Ok(result)
}

fn project_snapshot(state: Snapshot, metadata: bool, strip_output: bool) -> ApiResult<Value> {
    let mut result = snapshot_wire(&state, metadata).map_err(ApiError::internal)?;
    if strip_output {
        compact(&mut result);
    }
    Ok(result)
}

fn value(result: impl Serialize) -> ApiResult<Value> {
    serde_json::to_value(result).map_err(ApiError::internal)
}

fn compact(snapshot: &mut Value) {
    if let Some(events) = snapshot.get_mut("events").and_then(Value::as_array_mut) {
        events.retain(|event| event["type"] != "output");
    }
}

static COMMANDS: &[Command] = &[
    // The response header carries the registry epoch. No Run lookup or
    // workspace hydration is needed to recover a transport identity.
    json("operation_epoch", Primary, READ, Input::Empty, Shape::EpochHeaderNull, |_| Ok(Value::Null)),
    json("operation_status", Primary, READ, Input::Receipt, Shape::OperationStatus, |r| {
        Ok(receipt_owner(r.service)?.status(&r.arg::<String>("operationId")?))
    }),
    json("bootstrap", Primary, READ, Input::Empty, Shape::Bootstrap, |r| {
        let mut result = value(bootstrap(r.service, r.metadata()).map_err(ApiError::internal)?)?;
        if r.compact() {
            compact(&mut result["snapshot"]);
        }
        Ok(result)
    }),
    json(
        "conversation_revisions",
        Primary,
        READ,
        Input::RunIds,
        Shape::ConversationRevisions,
        conversation_revisions,
    ),
    json("snapshot", SnapshotRead, READ, Input::SnapshotQuery, Shape::SnapshotOrVersioned, read_snapshot),
    json("snapshot_if_changed", SnapshotPoll, READ, Input::SnapshotPollRequest, Shape::SnapshotPoll, poll_snapshot),
    json("history", Primary, READ, Input::History, Shape::HistorySnapshotOrPreviewOrSession, read_history),
    json("load_run", ExplicitRun, MUTATE, Input::RunTarget, Shape::Snapshot, |r| {
        project_capture(load_run(r.arg("runId")?, r.service)?, r.metadata(), r.compact())
    }),
    json("compile_graph", Primary, READ, Input::CompileGraph, Shape::CompiledPlan, |r| {
        value(
            compile_graph(r.arg("graph")?)
                .map_err(|errors| ApiError::invalid(serde_json::json!(errors).to_string()))?,
        )
    }),
    json("save_graph", RunOrNew, MUTATE, Input::SaveGraph, Shape::Snapshot, |r| {
        let input: SaveGraph = decode_request(&r.body)?;
        let draft = match (input.run_id, input.draft_sequence) {
            (Some(id), Some(sequence)) => Some((id, sequence)),
            (None, None) => None,
            _ => return Err(ApiError::conflict("Reload the graph before saving this draft")),
        };
        r.mutate(|command, _| command.save_graph(input.original_goal, input.graph, input.config, draft))
    }),
    json("update_unstarted_node_task", ExplicitRun, MUTATE, Input::UpdateTask, Shape::Snapshot, |r| {
        let input: UpdateTask = decode_request(&r.body)?;
        let edit = BranchEdit {
            run_id: input.run_id,
            branch_sequence: input.branch_sequence,
            old_text: input.old_task,
            instruction: input.task,
            version_index: None,
        };
        let target = EditTarget::Unstarted { node: input.node };
        r.mutate(|command, _| command.edit(edit, target))
    }),
    json("add_manual_node", ExplicitRun, MUTATE, Input::AddNode, Shape::Snapshot, |r| {
        let run = r.arg("runId")?;
        let request = r.arg("request")?;
        r.mutate(|command, _| command.add_manual_node(run, request))
    }),
    json("get_settings", Primary, READ, Input::Empty, Shape::SettingsResult, |r| {
        value(settings_result(r.service, None, true).map_err(ApiError::internal)?)
    }),
    json("save_config", Run, SETTINGS, Input::SaveConfig, Shape::SettingsResult, |r| {
        let input: SaveConfig = decode_request(&r.body)?;
        let metadata = r.metadata();
        let saved = save_settings_projection(
            input.config,
            input.hide_compile_mode,
            input.run_id,
            r.service,
            metadata,
            r.receipt,
        )?;
        value(saved)
    }),
    json("control", ExplicitRun, MUTATE, Input::ControlRequest, Shape::Snapshot, |r| {
        r.mutate(|command, body| command.control(decode_request::<ControlRequest>(&body)?))
    }),
    json("edit_planner", ExplicitRun, MUTATE, Input::PlannerEdit, Shape::Snapshot, |r| {
        let images: Option<Vec<ImageAttachment>> = r.arg("images")?;
        if r.arg::<Option<bool>>("hasImages")? == Some(true) && images.as_ref().is_none_or(Vec::is_empty) {
            return Err(ApiError::invalid("Planner replacement requires the original images"));
        }
        let target = EditTarget::Planner {
            request_id: r.arg::<Option<String>>("requestId")?.unwrap_or_else(|| Uuid::new_v4().to_string()),
            images,
            selector: crate::session_branch::OutputUserTurn::planner_at(
                r.arg("messageTimestamp")?,
                r.arg("plannerSteerId")?,
                r.arg("planningId")?,
                r.arg("userTurnOffset")?,
            ).map_err(ApiError::invalid)?,
        };
        let edit = r.branch_edit()?;
        r.mutate(|command, _| command.edit(edit, target))
    }),
    json("edit_node", ExplicitRun, MUTATE, Input::NodeEdit, Shape::Snapshot, |r| {
        let edit = r.branch_edit()?;
        let node = r.arg("node")?;
        let images = r.arg("images")?;
        let target = match (r.arg("executionId")?, r.arg("pendingSequence")?, r.arg("userTurnOffset")?) {
            (Some(execution_id), None, user_turn_offset) =>
                EditTarget::Node { node, execution_id, images, user_turn_offset },
            (None, Some(sequence), None) if edit.version_index.is_none() && sequence <= edit.branch_sequence =>
                EditTarget::Pending { node, sequence, images },
            _ => return Err(ApiError::invalid("Invalid node edit selector")),
        };
        r.mutate(|command, _| command.edit(edit, target))
    }),
    json("reset_workspace", Primary, MUTATE, Input::Empty, Shape::EmptySnapshot, |r| {
        decode_request::<NoTarget>(&r.body)?;
        r.snapshot(reset_workspace(r.service)?)
    }),
    json("clear_history", Primary, MUTATE, Input::Empty, Shape::Null, |r| {
        decode_request::<NoTarget>(&r.body)?;
        value(clear_history(r.service)?)
    }).with_receipt(ReceiptPolicy::Cleanup),
    json("branch_conversation", ExplicitRun, MUTATE, Input::Fork, Shape::ForkSnapshot, |r| {
        let run = r.arg("runId")?;
        let checkpoint = r.arg("checkpoint")?;
        let mode = r.arg("mode")?;
        // The fork is a new cold Run, never a projection of its parent's cache.
        let (metadata, compact) = (r.metadata(), r.compact());
        let child = RunCommand::new(r.service, r.receipt).fork(run, checkpoint, mode)?;
        project_snapshot(child, metadata, compact).map_err(projection_error)
    }),
    json("delete_run", ExplicitRun, MUTATE, Input::RunTarget, Shape::Null, |r| {
        let target: RunTarget = decode_request(&r.body)?;
        value(delete_run(target.run_id, r.service)?)
    }).with_receipt(ReceiptPolicy::Cleanup),
    json("delete_workspace", Primary, MUTATE, Input::WorkspaceTarget, Shape::DeletedRunIds, |r| {
        let target: WorkspaceTarget = decode_request(&r.body)?;
        value(delete_workspace(target.repository, r.service)?)
    }).with_receipt(ReceiptPolicy::Cleanup),
    json("start_direct", DirectOpening, MUTATE, Input::DirectRequest, Shape::Snapshot, |r| {
        let input = decode_request::<crate::api_contract::DirectRequest>(&r.body)?;
        let (metadata, compact) = (r.metadata(), r.compact());
        let snapshot = direct::start(r.service, input, r.receipt)?;
        project_capture(snapshot, metadata, compact).map_err(projection_error)
    }),
    json("plan_goal", NewRun, MUTATE, Input::PlanOpening, Shape::Snapshot, |r| {
        project_capture(api_transport::plan_opening(&r.body, r.service)?, r.metadata(), r.compact())
    }),
    command("plan_goal_stream", NewRun, MUTATE, Input::PlannerRequest, Handler::PlanStream),
    json("get_planning_snapshot", Primary, READ, Input::PlanningSnapshot, Shape::Snapshot, planning_snapshot),
    json("get_planning_output", Primary, READ, Input::PlanningLog, Shape::PlanningOutputPage, planning_output),
    json("get_planning", Primary, READ, Input::PlanningId, Shape::PlanningSummary, |r| {
        let summary = get_planning(r.arg("planningId")?, r.service)?;
        value(crate::snapshot_view::planner_summary(&summary))
    }),
    json("list_plannings", Primary, READ, Input::Plannings, Shape::PlanningSummaries, |r| {
        let repository = r.arg("repository")?;
        let summaries = if r.arg::<Option<bool>>("activeOnly")? == Some(true) {
            active_plannings(r.service, repository)?
        } else {
            list_plannings(r.service, repository)?
        };
        value(summaries.iter().map(crate::snapshot_view::planner_summary).collect::<Vec<_>>())
    }),
    json("search_conversations", Primary, READ, Input::Search, Shape::ConversationSearch, |r| {
        value(search::search_conversations(&r.body, r.service)?)
    }),
    json("get_execution_output", Durable, READ, Input::ExecutionLog, Shape::ExecutionOutputPage, |r| {
        get_execution_output(&r.body, r.service)
    }),
    json("get_merger_prompt", Run, READ, Input::ExecutionId, Shape::MergerPrompt, |r| {
        get_merger_prompt(&r.body, r.service)
    }),
    json("composer_models", ExplicitRun, SETTINGS, Input::ModelSelection, Shape::Snapshot, |r| {
        composer::models_command(&r.body, RunCommand::new(r.service, r.receipt))
    }),
    json("composer_rename", ExplicitRun, SETTINGS, Input::Rename, Shape::Snapshot, |r| {
        composer::rename_command(&r.body, RunCommand::new(r.service, r.receipt))
    }),
    json("composer_command", ExplicitRun, WRITE, Input::RequiresOperation, Shape::RequiresOperation, |mut r| {
        composer::command(composer_body(&mut r.body), r.service)
    })
    .operations(&[
        operation("catalog", READ, Input::QueueOwner, Shape::CommandCatalog),
        inherit("execute", Input::ComposerExecute, Shape::ComposerCommandResult),
        operation("poll", READ, Input::ComposerInvocation, Shape::CommandEvents),
        inherit("respond", Input::ComposerAnswer, Shape::Null),
        operation("withdraw", WITHDRAWAL, Input::QueueAction, Shape::Withdrawal),
        operation("recover_withdrawal", WITHDRAWAL, Input::QueueAction, Shape::WithdrawalRecovery),
        operation("recover_stopped", WITHDRAWAL, Input::StoppedQueue, Shape::PendingOrStoppedQueue),
        operation("send_queued", MUTATE, Input::SendQueued, Shape::SentQueue),
    ]),
    json("provider_auth", Primary, BOUNDED, Input::RequiresOperation, Shape::RequiresOperation, provider_auth).operations(&[
        operation("a2a_settings", READ, Input::Provider, Shape::A2aSettings),
        inherit("configure_a2a", Input::A2aConfig, Shape::A2aSettings),
        operation("acp_settings", READ, Input::Provider, Shape::AcpSettings),
        inherit("configure_acp", Input::AcpConfig, Shape::AcpSettings),
        inherit("add_to_t3", Input::Provider, Shape::T3SetupResult),
        operation("catalog", READ, Input::ProviderCatalog, Shape::ProviderCatalog),
        operation("codex_usage", READ, Input::Usage, Shape::ProviderUsage),
        operation("claude_usage", READ, Input::Usage, Shape::ProviderUsage),
        operation("model_visibility", READ, Input::Provider, Shape::ModelVisibility),
        inherit("set_model_visibility", Input::Visibility, Shape::ModelVisibility),
        inherit("login", Input::Login, Shape::LoginState),
        operation("poll", READ, Input::LoginId, Shape::LoginState),
        inherit("respond", Input::LoginAnswer, Shape::LoginState),
        inherit("cancel", Input::LoginId, Shape::LoginState),
        inherit("logout", Input::Logout, Shape::LogoutResult),
    ]),
    json("pi_extensions", Primary, BOUNDED, Input::RequiresOperation, Shape::RequiresOperation, extensions).operations(&[
        operation("catalog", READ, Input::Provider, Shape::ExtensionCatalog),
        inherit("set_enabled", Input::ExtensionSelection, Shape::ExtensionCatalog),
        operation("mcp_catalog", READ, Input::McpCatalog, Shape::McpCatalog),
        operation("fast_status", READ, Input::FastStatus, Shape::FastMode),
        operation("web_search_settings", READ, Input::Provider, Shape::WebSearchSettings),
        inherit("configure_web_search", Input::SearchSettings, Shape::WebSearchSettings),
    ]),
    json("session_ui", Primary, READ, Input::RequiresOperation, Shape::RequiresOperation, session_ui).operations(&[
        inherit("home", Input::HomeDisplay, Shape::HomeDisplay),
        inherit("run", Input::RunSession, Shape::SessionDisplay),
        operation("respond", WRITE, Input::SessionResponse, Shape::Null),
        operation("editor", WRITE, Input::EditorInput, Shape::EditorResult),
        operation("tui", WRITE, Input::TuiInput, Shape::Null),
    ]).with_receipt(ReceiptPolicy::MemoryOnly),
    command("session_tui_stream", Primary, RequestPolicy { bounded: false, ..READ },
        Input::TuiStream, Handler::TuiStream),
    json("workbench_session", Primary, WRITE, Input::RequiresOperation, Shape::RequiresOperation, workbench_session).operations(&[
        inherit("open", Input::WorkbenchOpen, Shape::WorkbenchSessionRef),
        inherit("prepare", Input::WorkbenchPreparation, Shape::Null),
        inherit("select", Input::WorkbenchSelection, Shape::WorkbenchSessionRef),
        inherit("release", Input::WorkbenchSession, Shape::Null),
        inherit("abandon", Input::WorkbenchAbandon, Shape::Null),
    ]).with_receipt(ReceiptPolicy::MemoryOnly),
    json("extension_command", Primary, WRITE, Input::RequiresOperation, Shape::RequiresOperation, extension_command).operations(&[
        operation("catalog", READ, Input::ExtensionCatalog, Shape::CommandCatalog),
        operation("pending_opening", READ, Input::OpeningListener, Shape::PendingCommandOpening),
        inherit("execute", Input::ExtensionExecute, Shape::ExtensionJobStatus),
        inherit("poll", Input::ExtensionInvocation, Shape::ExtensionJobEvents),
        inherit("respond", Input::ExtensionAnswer, Shape::ExtensionResponseAccepted),
        inherit("cancel", Input::ExtensionInvocation, Shape::ExtensionJobStatus),
    ]),
    json("ambient_hook_draft", Primary, BOUNDED, Input::HookDraft, Shape::HookDraft, |r| {
        Ok(ambient_hooks::draft(&r.body, r.service)?)
    }),
    json("ambient_hook_delete", Primary, BOUNDED, Input::Hook, Shape::HookDeletion, |r| {
        Ok(ambient_hooks::artifacts::delete(&r.body, r.service)?)
    }),
    json("ambient_hook_pause", Primary, BOUNDED, Input::HookPause, Shape::HookPause, |r| {
        Ok(ambient_hooks::artifacts::set_paused(&r.body, r.service)?)
    }),
    json("ambient_hook_runs", Primary, READ, Input::WorkspaceTarget, Shape::HookRuns, |r| {
        Ok(ambient_hooks::runs(&r.body, r.service)?)
    }),
    json("ambient_hook_list", Primary, READ, Input::WorkspaceTarget, Shape::HookList, |r| {
        Ok(ambient_hooks::artifacts::project_list(&r.body, r.service)?)
    }),
    json("ambient_hook_artifacts", Primary, READ, Input::HookArtifacts, Shape::HookArtifacts, |r| {
        Ok(ambient_hooks::artifacts::list(&r.body, r.service)?)
    }),
    json("detect_repository", Primary, READ, Input::DetectRepository, Shape::OptionalWorkspaceDirectory, |r| {
        value(detect_repository(r.arg("path")?)?)
    }),
    json("pick_repository", Primary, WRITE, Input::Empty, Shape::PickResult, |_| {
        value(crate::workspace::pick_repository()?)
    }),
    json("repository_status", Primary, READ, Input::RepositoryStatus, Shape::RepositoryStatus, read_repository_status),
    json("sync_workspace_branch", Primary, WRITE, Input::RequiresOperation, Shape::RequiresOperation, |r| {
        value(branch_status::sync(
            r.arg("repository")?,
            r.arg("branch")?,
            r.arg("upstream")?,
            r.arg("operation")?,
        )?)
    }).operations(&[
        inherit("fetch", Input::BranchSync, Shape::OptionalBranchStatus),
        inherit("pull", Input::BranchSync, Shape::OptionalBranchStatus),
    ]),
    json("list_files", Primary, READ, Input::OptionalRepository, Shape::FileList, |r| {
        value(list_files(r.service, r.arg("repository")?)?)
    }),
    json("list_skills", Primary, READ, Input::OptionalRepository, Shape::SkillList, |r| {
        value(list_skills(r.service, r.arg("repository")?)?)
    }),
    json("get_local_file_changes", Primary, READ, Input::LocalChanges, Shape::LocalChanges, |r| {
        value(crate::file_changes::local::changes(r.arg("repository")?, r.arg("limit")?)?)
    }),
    json("get_local_file_diff", Primary, READ, Input::LocalFile, Shape::FileDiff, |r| {
        value(local_change(&r.body)?.diff()?)
    }),
    command(
        "get_local_file_image",
        Primary,
        READ,
        Input::LocalFile,
        Handler::Image(workspace_images::get_local_file_image),
    ),
    json("open_local_file", Primary, BOUNDED, Input::LocalFile, Shape::OpenedPath, |r| {
        launch_file(&local_change(&r.body)?.open_target()?)
    }),
    json("get_file_changes", Durable, READ, Input::FileChanges, Shape::FileChanges, |r| {
        get_file_changes(&r.body, r.service)
    }),
    json("get_file_diff", Durable, READ, Input::FileDiff, Shape::FileDiff, |r| {
        get_file_diff(&r.body, r.service)
    }),
    json("get_workspace_file_preview", Run, READ, Input::WorkspaceFile, Shape::FilePreview, |r| {
        get_workspace_file_preview(&r.body, r.service)
    }),
    json("open_workspace_file", ExplicitRun, BOUNDED, Input::OpenFile, Shape::OpenedPath, |r| {
        open_workspace_file(&r.body, r.service)
    }),
    command(
        "get_workspace_image",
        Run,
        READ,
        Input::WorkspaceFile,
        Handler::Image(workspace_images::get_workspace_image),
    ),
    command(
        "get_attachment_image",
        Run,
        READ,
        Input::AttachmentImage,
        Handler::Image(workspace_images::get_attachment_image),
    ),
    json("write_workspace_attachment", Run, WRITE, Input::WriteAttachment, Shape::Attachment, |r| {
        write_workspace_attachment(r.service, r.body)
    }),
    json("delete_workspace_attachment", Run, WRITE, Input::DeleteAttachment, Shape::AttachmentDeletion, |r| {
        delete_workspace_attachment(r.service, r.body)
    }),
    json("environment_capabilities", Primary, READ, Input::Empty, Shape::EnvironmentCapabilities, |_| {
        value(crate::environment::capabilities())
    }),
    json("storage_usage", Primary, READ, Input::Empty, Shape::StorageUsage, |r| {
        let root = service_data_root(r.service).map_err(ApiError::internal)?;
        value(storage_usage::measure(&root))
    }),
    json("host_preflight", Primary, READ, Input::Empty, Shape::HostPreflight, |_| {
        value(crate::native::host_preflight())
    }),
    json("result_descriptor", Run, READ, Input::RunTarget, Shape::ResultDescriptor, |r| {
        // Descriptor availability is determined solely by the Run's publication state.
        value(
            r.service
                .runtime
                .lock()?
                .result_descriptor()
                .map_err(ApiError::conflict)?,
        )
    }),
    json("launch_result", ExplicitRun, WRITE, Input::LaunchResult, Shape::LaunchOutput, launch_result),
    json("cancel_result", Primary, WRITE, Input::RunTarget, Shape::CancellationRequested, cancel_result),
    json("get_cleanup_status", Primary, READ, Input::Empty, Shape::PendingCleanups, |r| {
        value(
            r.service
                .runtime
                .lock()?
                .store
                .pending_cleanups()
                .map_err(ApiError::internal)?,
        )
    }),
    json("get_resident_processes", Primary, READ, Input::Empty, Shape::ResidentProcessStatus, |_| {
        value(resident::get_resident_processes())
    }),
    json("release_resident_processes", Primary, BOUNDED, Input::ReleaseResidents, Shape::ResidentReleaseResult, |r| {
        value(resident::release_resident_processes(&r.body)?)
    }),
    json("terminal_create", Primary, WRITE, Input::CreateTerminal, Shape::TerminalSession, |r| {
        terminal::create(&r.body)
    }),
    json("terminal_read", Primary, READ, Input::ReadTerminal, Shape::TerminalPage, |r| terminal::read(&r.body)),
    command(
        "terminal_stream",
        Primary,
        RequestPolicy { bounded: false, ..READ },
        Input::TerminalStream,
        Handler::TerminalStream,
    ),
    json("terminal_write", Primary, WRITE, Input::TerminalInput, Shape::Null, |r| {
        terminal::write(&r.body)
    }).with_receipt(ReceiptPolicy::MemoryOnly),
    json("terminal_resize", Primary, WRITE, Input::TerminalSize, Shape::Null, |r| {
        terminal::resize(&r.body)
    }).with_receipt(ReceiptPolicy::MemoryOnly),
    json("terminal_kill", Primary, WRITE, Input::TerminalId, Shape::Null, |r| terminal::kill(&r.body)),
];
