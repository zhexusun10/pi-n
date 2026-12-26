//! Browser wire DTOs. Persisted events/checkpoints deliberately do not use these.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use ts_rs::TS;

#[path = "api_contract/error.rs"]
mod error;
pub use error::{ApiError, ApiResult};

/// Read the application version here because the backend crate is unversioned.
/// Older JSON-only servers reject this media type before dispatch.
pub fn browser_api_media_type() -> &'static str {
    static MEDIA_TYPE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    MEDIA_TYPE.get_or_init(|| {
        let package: Value = serde_json::from_str(include_str!("../../package.json")).expect("package.json");
        let version = package["version"].as_str().expect("package.json version");
        pi_n_host::browser_api_media_type(version)
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    RunNotFound,
    RunLookupBusy,
    PlannerInactive,
    NotFound,
    Conflict,
    InvalidRequest,
    ProtocolMismatch,
    InternalError,
    PlanningNotAdmitted,
    UnknownCommand,
    OperationInProgress,
    OperationOutcomeUnknown,
    IdempotencyConflict,
    CapacityExceeded,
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
    // Only clients which understand sparse output updates may receive them.
    #[ts(optional)]
    pub execution_updates: Option<bool>,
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
    pub summary_only: Option<bool>,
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
    pub summary_only: Option<bool>,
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
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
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

/// The server registry also generates the browser's replay, deadline and cache policy.
#[derive(Clone, Copy, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RequestPolicy {
    pub read: bool,
    pub bounded: bool,
    pub mutates_snapshot: bool,
    // A durable business receipt supersedes the ephemeral HTTP receipt.
    #[serde(skip)]
    pub(crate) durable_receipt: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ControlAction {
    Approve, Reject, Pause, Resume, ResumeNode, ResumeAfterIntervention, Resolve,
    RetryPublication, Stop, StopPlanner, StopMerger, Cancel, Steer, SteerPlanner,
    InterruptSteer, InterruptSteerPlanner, MessageNode, Intervene, ContinueMerger,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum StreamingBehavior {
    #[default]
    Steer,
    FollowUp,
}

#[derive(Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ControlRequest {
    pub action: ControlAction,
    // Required for approval and rejection. Use the draft revision or the last observed Run event.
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
    #[ts(optional)]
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

/// The two Planner entry points share this payload. The server converts
/// selectors into one exclusive destination before looking up any Run.
#[derive(Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PlannerRequest {
    pub goal: String,
    #[ts(type = "Config")]
    pub config: crate::model::Config,
    #[ts(optional, type = "\"serial\" | \"graph\"")]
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
    pub extension_draft_id: Option<String>,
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

pub(crate) fn render_typescript(policies: BTreeMap<&str, BTreeMap<&str, RequestPolicy>>) -> String {
    let declarations = [
        crate::snapshot_view::ExecutionMetadata::<'static>::decl(),
        crate::model::RunActivityFacts::decl(),
        crate::capabilities::CapabilityReason::decl(),
        crate::capabilities::RunAction::decl(),
        crate::capabilities::RunCapabilities::<'static>::decl(),
        crate::model::RequirementSource::decl(),
        crate::model::Verdict::decl(),
        crate::model::Requirement::decl(),
        crate::model::AcceptanceStatus::decl(),
        crate::model::ReviewStatus::decl(),
        crate::model::ReviewRetry::decl(),
        crate::model::ReviewState::<'static>::decl(),
        crate::model::TurnStatus::decl(),
        crate::model::TurnOutcome::decl(),
        crate::model::Acceptance::decl(),
        crate::snapshot_view::PlanningSummaryView::<'static>::decl(),
        crate::model::PlannerPrefix::decl(),
        crate::model::PlannerReplacement::decl(),
        crate::model::PlannerHistoryFacts::decl(),
        crate::model::ExecutionWindow::decl(),
        crate::model::ExecutionHistoryFacts::decl(),
        crate::model::DeliveryFacts::decl(),
        crate::store::ConversationSummary::decl(),
        crate::snapshot_view::SnapshotProjection::<'static>::decl(),
        ControlAction::decl(),
        StreamingBehavior::decl(),
        ControlRequest::decl(),
        BranchEdit::decl(),
        PlannerRequest::decl(),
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
        RequestPolicy::decl(),
    ];
    format!("// Generated by `npm run api:generate`; edit backend/src/{{api_contract.rs,server/commands.rs,snapshot_view.rs,model/}}.\n\
        import type {{ GraphEvent, ImageAttachment, ExecutionMetrics, FileChangeSummary, Graph, Config, ConversationModelConfig, Plan, NodeState, PlanRouteType, PlanningRoleMetrics, Publication, RunMetrics }} from '../types';\n\
        import type {{ RunPhase }} from '../lib/runPhases.generated';\n\
        export type {{ RunPhase }};\n\n{}\n\
        export const BROWSER_API_MEDIA_TYPE = {:?};\n\n\
        export const COMMAND_POLICIES = {{\n{}}} as const;\nexport type ApiCommand = keyof typeof COMMAND_POLICIES;\n",
        declarations.into_iter().map(|decl| format!("export {decl}\n")).collect::<String>(),
        browser_api_media_type(),
        policies.iter().map(|(name, policy)| format!("  {name:?}: {},\n", serde_json::to_string(policy).unwrap())).collect::<String>())
}
