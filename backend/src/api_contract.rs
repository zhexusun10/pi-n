//! Browser wire DTOs. Persisted events/checkpoints deliberately do not use these.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use ts_rs::TS;

#[path = "api_contract/error.rs"]
mod error;
pub use error::{ApiError, ApiResult};

// Public error semantics belong to the wire contract, not to prose or the
// individual endpoint that happens to detect a failure.
macro_rules! errors {
    ($($code:ident => ($status:literal, $retryable:literal)),+ $(,)?) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
        #[serde(rename_all = "SCREAMING_SNAKE_CASE")]
        pub enum ErrorCode { $($code),+ }

        impl ErrorCode {
            pub fn status(self) -> u16 { match self { $(Self::$code => $status),+ } }
            pub fn retryable(self) -> bool { match self { $(Self::$code => $retryable),+ } }
        }

        pub(crate) fn error_contract() -> Value {
            let mut errors = serde_json::Map::new();
            for code in [$(ErrorCode::$code),+] {
                let key = serde_json::to_value(code).unwrap();
                errors.insert(key.as_str().unwrap().to_owned(),
                    serde_json::json!({"status":code.status(), "retryable":code.retryable()}));
            }
            Value::Object(errors)
        }
    };
}

errors! {
    RunNotFound => (404, false),
    RunLookupBusy => (503, true),
    PlannerInactive => (409, false),
    SessionNotFound => (404, false),
    SessionBindingStale => (409, false),
    SessionInUse => (409, false),
    SessionContinuityLost => (409, false),
    SessionInputChanged => (409, false),
    NotFound => (404, false),
    Conflict => (409, false),
    InvalidRequest => (400, false),
    ProtocolMismatch => (415, false),
    InternalError => (500, false),
    DirectNotAdmitted => (500, false),
    PlanningNotAdmitted => (500, false),
    UnknownCommand => (400, false),
    OperationInProgress => (409, true),
    OperationOutcomeUnknown => (409, false),
    IdempotencyConflict => (409, false),
    CapacityExceeded => (429, true),
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ApiErrorInfo {
    pub code: ErrorCode,
    // A terminal SSE error cannot change the HTTP status after the stream starts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub status: Option<u16>,
    pub message: String,
    pub retryable: bool,
    pub request_id: String,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct StorageUsage {
    #[ts(type = "number")]
    pub data_bytes: u64,
    #[ts(type = "number")]
    pub workspace_bytes: u64,
    #[ts(type = "number")]
    pub engine_bytes: u64,
    pub partial: bool,
}

#[derive(Clone, Debug, Default, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotPollRequest {
    pub version: Option<String>,
    #[ts(optional)]
    pub run_id: Option<String>,
    #[serde(default)]
    pub delta: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionUpdate {
    pub merger: bool,
    #[ts(type = "number")]
    pub index: usize,
    pub id: String,
    #[ts(type = "number")]
    pub output_bytes: usize,
    #[ts(type = "number | null")]
    pub pid: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(type = "ExecutionMetrics | null", optional)]
    pub metrics: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotDelta {
    pub base_version: String,
    pub version: String,
    pub set: BTreeMap<String, Value>,
    pub removed: Vec<String>,
    #[ts(type = "number")]
    pub after_sequence: i64,
    #[ts(type = "GraphEvent[]")]
    pub events: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub execution_updates: Option<Vec<ExecutionUpdate>>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeActivity {
    pub kind: String,
    pub nodes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub phase: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotPollResponse {
    pub version: String,
    #[ts(type = "Snapshot | null")]
    pub snapshot: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub delta: Option<SnapshotDelta>,
    pub activity: Vec<RuntimeActivity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub busy: Option<bool>,
}

/// Per-request bounds shared by the execution and Planner log readers.
pub const MAX_HYDRATE_RANGES: usize = 64;
pub const MAX_HYDRATE_RAW_BYTES: usize = 8 * 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionOutputPage {
    pub run_id: String,
    pub execution_id: String,
    pub content: String,
    #[ts(type = "number")]
    pub start_offset: usize,
    #[ts(type = "number")]
    pub next_offset: usize,
    #[ts(type = "number")]
    pub total_bytes: usize,
    pub complete: bool,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "Record<string, number>")]
    pub steer_offsets: Option<BTreeMap<String, usize>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub steer_offsets_authoritative: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub projection: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PlanningOutputPage {
    pub planning_id: String,
    pub role: String,
    pub content: String,
    #[ts(type = "number")]
    pub start_offset: u64,
    #[ts(type = "number")]
    pub next_offset: u64,
    #[ts(type = "number")]
    pub total_bytes: u64,
    pub complete: bool,
    pub running: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub projection: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSearchMatch {
    pub run_id: String,
    pub conversation_title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub plan_type: Option<String>,
    pub role: String,
    pub source_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub node: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub execution_id: Option<String>,
    pub snippet_before: String,
    pub snippet_match: String,
    pub snippet_after: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub timestamp: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSearchResponse {
    pub query: String,
    pub matches: Vec<ConversationSearchMatch>,
    #[ts(type = "number")]
    pub total_matches: usize,
    #[ts(type = "number")]
    pub matched_conversations: usize,
    pub truncated: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OperationResponse {
    pub status: u16,
    pub body: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum OperationState {
    NotDispatched,
    Pending,
    Interrupted,
    Completed,
    Unknown,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OperationStatus {
    pub operation_id: String,
    pub state: OperationState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pending_run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pending_planning_id: Option<String>,
    pub response: Option<OperationResponse>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub outcome: Option<OperationOutcome>,
}

/// Only these response shapes can be reconstructed from authoritative reads.
/// A successful write with other return data must never be fabricated.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum OperationProjection {
    Snapshot,
    Planner,
    Bootstrap,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OperationOutcome {
    pub status: u16,
    pub run_id: Option<String>,
    pub planning_id: Option<String>,
    pub projection: Option<OperationProjection>,
    pub error_info: Option<ApiErrorInfo>,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PlannerOutputFrame {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub raw: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub event: Option<Value>,
}
impl PlannerOutputFrame {
    pub fn from_line(line: &str) -> Self {
        match serde_json::from_str(line) {
            Ok(event) => Self {
                raw: None,
                event: Some(event),
            },
            Err(_) => Self {
                raw: Some(line.into()),
                event: None,
            },
        }
    }
}

/// Dispatch identity, independent of HTTP receipt lifetime and cache policy.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum RequestIdentity {
    Read,
    ConnectionToken,
    BusinessRequestId,
}

/// The server registry also generates the browser's replay, deadline and cache policy.
#[derive(Clone, Copy, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RequestPolicy {
    pub identity: RequestIdentity,
    pub bounded: bool,
    pub mutates_snapshot: bool,
}

// Control is a tagged union on the wire. The in-process command builder
// may construct an incomplete request while selecting a live owner.
#[derive(Serialize)]
pub(crate) struct ControlForm {
    required: &'static [&'static str],
    optional: &'static [&'static str],
}

macro_rules! controls {
    ($($action:ident => $(($($required:ident),* ; $($optional:ident),*))|+),+ $(,)?) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
        #[serde(rename_all = "snake_case")]
        pub enum ControlAction { $($action),+ }

        impl ControlAction {
            fn forms(self) -> &'static [ControlForm] {
                match self {
                    $(Self::$action => &[$(ControlForm {
                        required: &[$(stringify!($required)),*],
                        optional: &[$(stringify!($optional)),*],
                    }),+]),+
                }
            }
        }

        pub(crate) fn control_forms() -> Value {
            let mut table = serde_json::Map::new();
            for action in [$(ControlAction::$action),+] {
                let key = serde_json::to_value(action).unwrap();
                table.insert(key.as_str().unwrap().to_owned(), serde_json::json!(action.forms()));
            }
            Value::Object(table)
        }
    };
}

controls! {
    Approve => (draftSequence;),
    Reject => (draftSequence;),
    Pause => (;),
    Resume => (recoverySequence;),
    ResumeNode => (node, recoverySequence;),
    ResumeAfterIntervention => (recoverySequence;),
    Resolve => (node, recoverySequence;),
    RetryPublication => (recoverySequence;),
    Stop => (;) | (executionId; node) | (directStartIndex, directStartSequence;),
    StopPlanner => (planningId;),
    StopMerger => (node, executionId;),
    Cancel => (;),
    Steer => (node, executionId, requestId, instruction; images, literalSlash, streamingBehavior),
    SteerPlanner => (planningId, requestId, instruction; images, literalSlash, streamingBehavior),
    InterruptSteer => (node, executionId, requestId, instruction; images, literalSlash, streamingBehavior),
    InterruptSteerPlanner => (planningId, requestId, instruction; images, literalSlash, streamingBehavior),
    Intervene => (node, requestId, instruction; branchSequence, images, literalSlash, streamingBehavior, commandInstance)
        | (node, requestId, instruction, executionId; images, literalSlash, streamingBehavior, commandInstance),
    ContinueMerger => (node, executionId, requestId, instruction; images, literalSlash, streamingBehavior),
}

pub(crate) fn validate_control_fields(body: &Value) -> Result<(), String> {
    let action = ControlAction::deserialize(&body["action"]).map_err(|e| e.to_string())?;
    let fields = body.as_object().ok_or("Expected a control request")?;
    let valid = action.forms().iter().any(|form| {
        form.required.iter().all(|key| fields.contains_key(*key))
            && fields.keys().all(|key| {
                matches!(key.as_str(), "action" | "runId" | "compact" | "detail")
                    || form.required.contains(&key.as_str()) || form.optional.contains(&key.as_str())
            })
    });
    valid.then_some(()).ok_or_else(|| format!("Invalid fields for {action:?}"))
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum StreamingBehavior {
    #[default]
    Steer,
    FollowUp,
}

#[derive(Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ControlRequest {
    pub action: ControlAction,
    #[ts(optional)]
    pub command_instance: Option<String>,
    // Observation before attachments or an unlocked saved-session handshake.
    #[ts(type = "number", optional)]
    pub branch_sequence: Option<i64>,
    // Approval and rejection target the reviewed proposal (approvalSequence).
    #[ts(type = "number", optional)]
    pub draft_sequence: Option<i64>,
    // View that authorized a retry or release of a pause, before any
    // repository checks or message delivery. Required for all recovery actions.
    #[ts(type = "number", optional)]
    pub recovery_sequence: Option<i64>,
    // The slot locates the writer; the event cursor fences a replacement
    // scheduling intent (e.g. Continue) before that slot has been consumed.
    #[ts(optional)]
    pub direct_start_index: Option<usize>,
    #[ts(type = "number", optional)]
    pub direct_start_sequence: Option<i64>,
    #[ts(optional)]
    pub streaming_behavior: Option<StreamingBehavior>,
    #[ts(optional)]
    pub literal_slash: Option<bool>,
    // Internal commands can be constructed before binding. No unbound
    // control is valid on the wire, even with only one active Planner.
    #[ts(type = "string")]
    pub run_id: Option<String>,
    #[ts(optional)]
    pub node: Option<String>,
    #[ts(optional)]
    pub execution_id: Option<String>,
    #[ts(optional)]
    pub planning_id: Option<String>,
    #[ts(optional)]
    pub instruction: Option<String>,
    #[ts(optional)]
    pub request_id: Option<String>,
    #[ts(type = "ImageAttachment[]", optional)]
    pub images: Option<Vec<crate::model::ImageAttachment>>,
}

/// A logical Home and the current selection, never the Pi transcript ID.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkbenchSessionRef {
    pub workbench_session_id: String,
    pub session_binding: String,
}

/// A validated new-Run target. There is no ticket for a typed message.
#[derive(Debug)]
pub(crate) struct WorkbenchTurn {
    pub session: WorkbenchSessionRef,
    pub opening_ticket: Option<String>,
}

// The workbench can hold global defaults. Project the request before any
// validation, Home reservation or creation step can consult Compile settings.
fn direct_input_config<'de, D: serde::Deserializer<'de>>(d: D) -> Result<crate::model::DirectConfig, D::Error> {
    use crate::model::{DirectConfig, DirectRoles, ModelRole, RoleModelConfig};
    // Strip only the known, well-typed global preferences. The remaining
    // fields go through the same strict DirectConfig decoder as the journal.
    let mut fields = serde_json::Map::<String, Value>::deserialize(d)?;
    if fields.remove("environment").is_some_and(|value| !value.is_null()) {
        return Err(serde::de::Error::custom("Managed environments require Compile mode"));
    }
    for key in ["maxParallel", "maxFeedback"] {
        if let Some(value) = fields.remove(key) {
            usize::deserialize(value).map_err(serde::de::Error::custom)?;
        }
    }
    for key in ["feedbackEnabled", "autoApprove", "postTaskReview", "isolatedWorkspacesEnabled"] {
        if let Some(value) = fields.remove(key) {
            bool::deserialize(value).map_err(serde::de::Error::custom)?;
        }
    }
    let roles = fields.remove("roleModels")
        .map(BTreeMap::<String, RoleModelConfig>::deserialize)
        .transpose().map_err(serde::de::Error::custom)?;
    let mut config = DirectConfig::deserialize(Value::Object(fields)).map_err(serde::de::Error::custom)?;
    if let Some(mut roles) = roles {
        if roles.keys().any(|role| !ModelRole::accepts(role)) {
            return Err(serde::de::Error::custom("Unknown model role"));
        }
        config.role_models = roles.remove("nodeAgent").map(|node| DirectRoles { node_agent: Some(node) });
    }
    Ok(config)
}

/// A Direct opening never carries a Planner selector. A Home ticket belongs
/// to the selected Home and cannot be submitted without its binding.
#[derive(Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DirectRequest {
    pub goal: String,
    #[serde(deserialize_with = "direct_input_config")]
    #[ts(type = "DirectConfig")]
    pub config: crate::model::DirectConfig,
    #[ts(optional, type = "ImageAttachment[]")]
    pub images: Option<Vec<crate::model::ImageAttachment>>,
    #[ts(optional)]
    pub literal_slash: Option<bool>,
    #[ts(optional)]
    pub workbench_session_id: Option<String>,
    #[ts(optional)]
    pub session_binding: Option<String>,
    #[ts(optional)]
    pub opening_ticket: Option<String>,
}

/// The two Planner entry points share this payload. The server converts
/// selectors into one exclusive destination before looking up any Run.
#[derive(Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PlannerRequest {
    pub goal: String,
    #[ts(type = "Config")]
    pub config: crate::model::Config,
    #[ts(optional, type = "\"graph\"")]
    pub mode: Option<String>,
    #[ts(optional, type = "ImageAttachment[]")]
    pub images: Option<Vec<crate::model::ImageAttachment>>,
    #[ts(optional)]
    pub literal_slash: Option<bool>,
    #[ts(optional)]
    pub revision_run_id: Option<String>,
    #[ts(optional)]
    pub continue_planning_id: Option<String>,
    #[ts(optional, type = "number")]
    pub edit_sequence: Option<i64>,
    #[ts(optional)]
    pub workbench_session_id: Option<String>,
    #[ts(optional)]
    pub session_binding: Option<String>,
    #[ts(optional)]
    pub opening_ticket: Option<String>,
    #[ts(optional)]
    pub command_instance: Option<String>,
    #[ts(optional)]
    pub request_id: Option<String>,
}

/// Keyed displays and outstanding Pi UI requests live only in the host.
#[derive(Clone, PartialEq, Serialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum SessionComponent {
    Tui {
        key: String,
        #[ts(type = "'above' | 'below'")]
        area: String,
        focus: Option<String>,
        multiline: bool,
    },
    Editor {
        key: String,
        shortcuts: Vec<String>,
        terminal: bool,
        providers: bool,
        triggers: Vec<String>,
        arguments: Vec<String>,
    },
    Widget { key: String, lines: Vec<String>, below: bool },
    Status { key: String, text: String },
    Interaction { key: String, #[ts(type = "JsonValue")] request: Value },
}

#[derive(Default, Serialize, TS)]
pub(crate) struct HomeDisplay {
    pub serial: Vec<SessionComponent>,
    pub graph: Vec<SessionComponent>,
}

#[derive(Serialize, TS)]
pub(crate) struct DisplayRead<T> {
    pub version: String,
    pub scopes: Vec<String>,
    pub display: Option<T>,
}

/// The native input stays inside the exact Pi process that suspended it.
#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CommandOpening {
    pub instance: String,
    pub ticket: String,
    pub goal: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "ImageAttachment[]")]
    pub images: Option<Vec<crate::model::ImageAttachment>>,
}

// The write handlers deserialize these exact types; the client cannot choose
// a different set of fields for the same command.
#[derive(Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SaveGraph {
    #[ts(optional)]
    pub run_id: Option<String>,
    #[ts(optional, type = "number")]
    pub draft_sequence: Option<i64>,
    #[ts(optional)]
    pub original_goal: Option<String>,
    #[ts(type = "Graph")]
    pub graph: crate::model::Graph,
    #[ts(type = "Config")]
    pub config: crate::model::Config,
}

#[derive(Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SaveConfig {
    #[ts(optional)]
    pub run_id: Option<String>,
    #[ts(type = "Config")]
    pub config: crate::model::Config,
    #[ts(optional)]
    pub hide_compile_mode: Option<bool>,
}

#[derive(Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelSelection {
    pub run_id: String,
    #[ts(optional)]
    pub node: Option<String>,
    #[ts(type = "ModelRole")]
    pub role: String,
    #[ts(type = "RoleModelConfig")]
    pub settings: crate::model::RoleModelConfig,
}

#[derive(Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct UpdateTask {
    pub run_id: String,
    pub node: String,
    pub old_task: String,
    pub task: String,
    #[ts(type = "number")]
    pub branch_sequence: i64,
}

#[derive(Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RunTarget {
    pub run_id: String,
}

#[derive(Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub(crate) struct WorkspaceTarget {
    pub repository: String,
}

/// Both edit endpoints interpret selectors against this observed branch.
#[derive(Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BranchEdit {
    pub run_id: String,
    #[ts(type = "number")]
    pub branch_sequence: i64,
    pub old_text: String,
    pub instruction: String,
    #[ts(optional)]
    pub version_index: Option<usize>,
}

/// Dependency-free runtime literals for browser and private protocol decoders.
/// Use the empty Run's serialized actions, not a second list of Rust field names.
pub fn run_vocabulary() -> String {
    use crate::capabilities::CapabilityReason;
    use crate::model::{FailureKind, Snapshot, TurnStatus};

    let home = Snapshot::default();
    let capabilities = serde_json::to_value(home.run_projection().capabilities).unwrap();
    let mut actions: Vec<_> = capabilities.as_object().unwrap().iter()
        .filter(|(_, field)| field["allowed"].is_boolean())
        .map(|(key, _)| key.as_str())
        .collect();
    actions.sort_unstable();
    format!("// Generated by `npm run api:generate` from Rust Run DTOs and serde enums.\n\
        // Wire spellings only; membership never authorizes a command or a retry.\n\
        // RunCapabilities fields of type RunAction, and RunAction.reason.\n\
        export const RUN_ACTION_KEYS = {} as const;\n\
        export const CAPABILITY_REASONS = {} as const;\n\
        // Execution.failureKind and TurnOutcome.status.\n\
        export const FAILURE_KINDS = {} as const;\n\
        export const TURN_STATUSES = {} as const;\n\
        export const MODEL_ROLES = {} as const;\n\
        export const THINKING_LEVELS = {} as const;\n",
        serde_json::to_string(&actions).unwrap(),
        serde_json::to_string(CapabilityReason::ALL).unwrap(),
        serde_json::to_string(FailureKind::ALL).unwrap(),
        serde_json::to_string(TurnStatus::ALL).unwrap(),
        serde_json::to_string(crate::model::ModelRole::ALL).unwrap(),
        serde_json::to_string(crate::model::Config::THINKING_LEVELS).unwrap(),
    )
}

// Type-only in the browser direction. The shared literals never import the UI.
const VOCABULARY_CHECKS: &str = r#"type Vocabulary = typeof import('../../engine/contracts/run-vocabulary.generated');
type ActionKeys = { [K in keyof RunCapabilities]-?: RunCapabilities[K] extends RunAction ? K : never }[keyof RunCapabilities];
type EqualSet<A, B> = [A, B] extends [B, A] ? true : false;
type Assert<T extends true> = T;
type CheckRunVocabulary = [
  Assert<EqualSet<ActionKeys, Vocabulary['RUN_ACTION_KEYS'][number]>>,
  Assert<EqualSet<CapabilityReason, Vocabulary['CAPABILITY_REASONS'][number]>>,
  Assert<EqualSet<NonNullable<Execution['failureKind']>, Vocabulary['FAILURE_KINDS'][number]>>,
  Assert<EqualSet<TurnStatus, Vocabulary['TURN_STATUSES'][number]>>,
  Assert<EqualSet<ModelRole, Vocabulary['MODEL_ROLES'][number]>>,
];
"#;

pub(crate) fn declarations() -> impl IntoIterator<Item = String> {
    [
        crate::model::Node::decl(),
        crate::model::Edge::decl(),
        crate::model::Graph::decl(),
        crate::model::Plan::decl(),
        crate::model::ModelRole::decl(),
        crate::model::RoleModelConfig::decl(),
        crate::model::RunModelConfig::decl(),
        crate::model::Config::decl(),
        crate::model::DirectConfig::decl(),
        crate::model::MergerTarget::decl(),
        crate::model::Actor::decl(),
        crate::snapshot_view::graph::GraphView::decl(),
        crate::snapshot_view::workbench::WorkbenchView::decl(),
        crate::snapshot_view::workbench::ComposerMode::decl(),
        crate::snapshot_view::workbench::Intervention::decl(),
        crate::snapshot_view::workbench::PendingWork::decl(),
        crate::snapshot_view::ExecutionMetadata::<'static>::decl(),
        crate::model::RunActivityFacts::decl(),
        crate::capabilities::CapabilityReason::decl(),
        crate::capabilities::RunAction::decl(),
        crate::capabilities::RunCapabilities::<'static>::decl(),
        crate::model::TurnStatus::decl(),
        crate::model::TurnOutcome::decl(),
        crate::snapshot_view::PlanningSummaryView::<'static>::decl(),
        crate::model::PlannerPrefix::decl(),
        crate::model::PlannerReplacement::decl(),
        crate::model::PlannerHistoryFacts::decl(),
        crate::model::ExecutionWindow::decl(),
        crate::model::ExecutionHistoryFacts::decl(),
        crate::model::DeliveryDisplay::decl(),
        crate::model::DeliveryRow::decl(),
        crate::model::StoppedQueueOwner::decl(),
        crate::model::DeliveryFacts::decl(),
        crate::store::ConversationSummary::decl(),
        crate::snapshot_view::SnapshotProjection::<'static>::decl(),
        ControlAction::decl(),
        StreamingBehavior::decl(),
        ControlRequest::decl(),
        SaveGraph::decl(),
        SaveConfig::decl(),
        ModelSelection::decl(),
        UpdateTask::decl(),
        RunTarget::decl(),
        WorkspaceTarget::decl(),
        BranchEdit::decl(),
        WorkbenchSessionRef::decl(),
        DirectRequest::decl(),
        PlannerRequest::decl(),
        SessionComponent::decl(),
        HomeDisplay::decl(),
        DisplayRead::<HomeDisplay>::decl(),
        CommandOpening::decl(),
        Value::decl(),
        ErrorCode::decl(),
        ApiErrorInfo::decl(),
        StorageUsage::decl(),
        SnapshotPollRequest::decl(),
        ExecutionUpdate::decl(),
        SnapshotDelta::decl(),
        RuntimeActivity::decl(),
        SnapshotPollResponse::decl(),
        ExecutionOutputPage::decl(),
        PlanningOutputPage::decl(),
        ConversationSearchMatch::decl(),
        ConversationSearchResponse::decl(),
        OperationResponse::decl(),
        OperationState::decl(),
        OperationProjection::decl(),
        OperationOutcome::decl(),
        OperationStatus::decl(),
        PlannerOutputFrame::decl(),
        RequestIdentity::decl(),
        RequestPolicy::decl(),
    ]
}

pub(crate) fn render_typescript(
    contracts: BTreeMap<&str, BTreeMap<&str, impl Serialize>>,
    declarations: impl IntoIterator<Item = String>,
    major: u16,
    id: &str,
    media_type: &str,
) -> String {
    format!("// Generated by `npm run api:generate` from the Rust command registry and wire DTOs.\n\
        import type {{ GraphEvent, ImageAttachment, ExecutionMetrics, ThinkingLevel, NodeState, PlanRouteType, PlanningRoleMetrics, Publication, RunMetrics }} from '../types';\n\
        import type {{ RunPhase }} from '../lib/runPhases.generated';\n\
        export type {{ RunPhase }};\n\n{}\n{VOCABULARY_CHECKS}\n\
        export const API_MAJOR = {major};\n\
        export const API_CONTRACT_ID = {id:?};\n\
        export const BROWSER_API_MEDIA_TYPE = {media_type:?};\n\n\
        export const CONTROL_FORMS = {} as const;\n\
        export const COMMAND_CONTRACTS = {{\n{}}} as const;\nexport type ApiCommand = keyof typeof COMMAND_CONTRACTS;\n",
        declarations.into_iter()
            .map(|decl| format!("export {}\n", decl.lines().map(str::trim_end).collect::<Vec<_>>().join("\n")))
            .collect::<String>(),
        control_forms(),
        contracts.iter().map(|(name, entries)| format!("  {name:?}: {},\n", serde_json::to_string(entries).unwrap())).collect::<String>())
}
