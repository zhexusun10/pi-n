use crate::environment_contract::{CompositeResult, EnvironmentConfig, ResultDescriptor};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

// Keep exhaustive wire vocabularies next to their serde declarations.
// Only unit variants: no diagnostics, payloads or transport-specific names.
macro_rules! wire_enum {
    ($(#[$attr:meta])* $vis:vis enum $name:ident {
        $($(#[$doc:meta])* $variant:ident),+ $(,)?
    }) => {
        $(#[$attr])*
        $vis enum $name { $($(#[$doc])* $variant,)+ }

        impl $name {
            pub(crate) const ALL: &'static [Self] = &[$(Self::$variant,)+];
        }
    };
}
pub(crate) use wire_enum;

mod review;
#[doc(hidden)]
pub use review::ReviewHistory;
pub(crate) use review::{ContinuationError, PlannerContinuation, PlannerProjection, ReviewTarget};
pub use review::ReviewDelivery;
mod decisions;
mod lifecycle;
pub use lifecycle::{RunPhase, RunState, RunView};
use lifecycle::Transition;
mod outcome;
pub(crate) use outcome::{TurnOutcome, TurnStatus};
mod delivery;
mod failure;
mod feedback;
pub(crate) use feedback::FeedbackPreview;
mod metrics;
mod planner_history;
pub use delivery::{DeliveryStatus, WithdrawalScope};
pub(crate) use delivery::{
    DeliveryDisplay, DeliveryEvidence, DeliveryFacts, DeliveryIndex, DeliveryKey, DeliveryProjection,
    DeliveryRow, DeliveryTarget, History as DeliveryHistory, RemovedInput, StoppedQueueOwner,
};
pub use failure::{ExecutionFailure, FailureKind};
pub(crate) use planner_history::{
    ConversationBranch, ExecutionHistoryFacts, ExecutionWindow, LogExtent, PlannerBranch, PlannerEditTarget,
    PlannerHistoryFacts, PlannerReplacement,
};
pub use planner_history::{PlannerCut, PlannerPrefix, ReservedPlannerCut};
mod recovery_hints;
pub(crate) use decisions::{RunDecision, RecoveryAction};
mod reducer;
mod turn;
mod node_turns;
pub use node_turns::{NodeChannel, NodeTurns};
pub(crate) use node_turns::{DispatchInput, InputDelivery, OpeningClaim};
mod workspace;
pub(crate) use workspace::WorkspaceCheck;
pub(crate) use turn::TurnIntent;

use metrics::merge_recorded_model;
pub(crate) use metrics::{
    accumulate_live_metrics, append_preview, MetricStream, record_assistant_context, record_context_model, record_context_usage,
};
#[doc(hidden)]
pub use metrics::MetricContextIndex;
pub use metrics::{
    append_live_output, parse_execution_metrics, ExecutionMetrics,
    CacheWarming, PlanningRoleMetrics, RunMetrics, SessionContext, TokenUsage,
};
pub(crate) use reducer::project_event;
pub use reducer::{apply, apply_without_metrics};

#[cfg(feature = "acceptance")]
pub static LOG_TEXT_DESERIALIZED_BYTES: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

#[cfg(feature = "acceptance")]
fn count_log_deserialization<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<String, D::Error> {
    let text = String::deserialize(deserializer)?;
    LOG_TEXT_DESERIALIZED_BYTES.fetch_add(text.len(), std::sync::atomic::Ordering::Relaxed);
    Ok(text)
}

pub use crate::compiler::{Edge, Graph, Node, Plan};

/// Preserve ordinary public keys. Encode ambiguous pairs as JSON without a
/// literal arrow, so their namespace cannot overlap an ordinary `from->to`.
pub(crate) fn feedback_key(from: &str, to: &str) -> String {
    if from.contains("->") || to.contains("->") {
        serde_json::to_string(&(from, to)).expect("string pair").replace('>', "\\u003e")
    } else {
        format!("{from}->{to}")
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Route {
    pub plan_type: String,
}

/// The initial input needs its original Pi host until delivery is proven.
/// Only the kind survives restart, never a workbench handle or native call.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum WorkbenchInput {
    Prompt,
    Prepared,
}

/// Only the first committed event can establish the origin of a Direct Run.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DirectOrigin {
    Standalone,
    HomePrompt,
    HomePrepared,
    Imported,
}

impl DirectOrigin {
    pub(crate) fn workbench_input(self) -> Option<WorkbenchInput> {
        match self {
            Self::HomePrompt => Some(WorkbenchInput::Prompt),
            Self::HomePrepared => Some(WorkbenchInput::Prepared),
            Self::Standalone | Self::Imported => None,
        }
    }
}

/// One durable authority for mode and execution. A single-node graph is
/// still a Compile Run and cannot acquire authority through its shape.
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum RunEntry {
    #[default]
    Empty,
    Direct { origin: DirectOrigin },
    Compile { approved: bool },
}

impl RunView {
    pub fn execution_admitted(&self) -> bool {
        match self.entry {
            RunEntry::Empty => false,
            RunEntry::Direct { .. } => true,
            RunEntry::Compile { approved } => approved,
        }
    }

    pub fn approved(&self) -> bool {
        matches!(self.entry, RunEntry::Compile { approved: true })
    }

    pub fn direct_origin(&self) -> Option<DirectOrigin> {
        match self.entry {
            RunEntry::Direct { origin } => Some(origin),
            _ => None,
        }
    }

    pub fn is_direct(&self) -> bool {
        self.direct_origin().is_some()
    }

    pub fn plan_type(&self) -> Option<&'static str> {
        match self.entry {
            RunEntry::Empty => None,
            RunEntry::Direct { .. } => Some("serial"),
            RunEntry::Compile { .. } => Some("graph"),
        }
    }
}

pub(crate) fn direct_graph(goal: &str) -> Graph {
    Graph {
        nodes: vec![Node { id: "task".into(), task: goal.into(), isolated_workspace: None }],
        edges: Vec::new(),
    }
}

/// The original selector and effective delivery intent are compared before
/// looking up a live writer. The ticket is the event's business request ID.
/// An instance alone is a label, never a transferable launch capability.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InputIdentity {
    pub action: InputAction,
    pub execution_id: Option<String>,
    pub branch_sequence: Option<i64>,
    pub command_instance: Option<String>,
    pub literal_slash: bool,
    pub follow_up: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InputAction {
    Intervene,
    Steer,
    InterruptSteer,
    ContinueMerger,
    SteerPlanner,
    InterruptSteerPlanner,
}

#[cfg(test)]
impl InputIdentity {
    pub(crate) fn fixture(action: InputAction) -> Self {
        Self {
            action,
            execution_id: None,
            branch_sequence: None,
            command_instance: None,
            literal_slash: false,
            follow_up: false,
        }
    }
}

/// A point-in-time workbench action. This is never part of the journal
/// or a checkpoint and cannot authorize the subsequent command.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct DirectRecovery {
    #[ts(inline)]
    pub action: DirectRecoveryAction,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub execution_id: Option<String>,
    #[ts(type = "number")]
    pub recovery_sequence: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum DirectRecoveryAction { Resume, Wait, New, Reinvoke, None }

/// A Planner continuation owns the original dispatch, not a new prompt.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlannerDispatch {
    pub turn_id: uuid::Uuid,
    pub channel: PlannerChannel,
    pub session_bytes: u64,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PlannerChannel { User, Prepared, Rework, Review }

#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanningSummary {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dispatch: Option<PlannerDispatch>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workbench_input: Option<WorkbenchInput>,
    pub planning_id: String,
    pub roles: BTreeMap<String, PlanningRoleMetrics>,
    pub total_planning_duration: f64,
    pub model_duration: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    /// Planner turns run in the bound source project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub literal_slash: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    /// Failed Planner attempt this turn continues after an interruption.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continued_from: Option<String>,
    /// Pin a background turn to its delivery in the event store, not to the
    /// contents of the user's messages or the Planner's reply.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review: Option<ReviewDelivery>,
    /// A failed review that never reached Pi can start without a draft.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub review_unstarted: bool,
    /// Stopping just the Planner deliberately leaves the Run's scheduling
    /// flags alone. Preserve the explicit cancellation with its failed turn.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stopped_by_user: bool,
}

wire_enum! {
    #[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, ts_rs::TS)]
    #[serde(rename_all = "camelCase")]
    pub(crate) enum ModelRole { Planner, NodeAgent }
}

impl ModelRole {
    pub(crate) fn accepts(role: &str) -> bool {
        Self::deserialize(serde::de::value::StrDeserializer::<serde::de::value::Error>::new(role)).is_ok()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct RoleModelConfig {
    #[serde(default)]
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "ThinkingLevel")]
    pub thinking_level: Option<String>,
}

/// Conversation-scoped model selection. New Runs inherit the saved settings;
/// a settings save inside an existing Run records an override here instead.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "ConversationModelConfig")]
pub struct RunModelConfig {
    #[serde(default)]
    pub model: String,
    #[serde(default = "default_thinking_level")]
    #[ts(type = "ThinkingLevel")]
    pub thinking_level: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    #[ts(optional, as = "Option<BTreeMap<ModelRole, RoleModelConfig>>")]
    pub role_models: BTreeMap<String, RoleModelConfig>,
}

impl Default for RunModelConfig {
    fn default() -> Self {
        Self {
            model: String::new(),
            thinking_level: default_thinking_level(),
            role_models: default_role_models(),
        }
    }
}

impl RunModelConfig {
    pub fn from_config(config: &Config) -> Self {
        Self {
            model: config.model.clone(),
            thinking_level: config.thinking_level.clone(),
            role_models: config.role_models.clone(),
        }
    }

    pub fn node_agent_settings(&self) -> RoleModelConfig {
        node_agent_settings(&self.model, &self.thinking_level, &self.role_models)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    pub repository: String,
    // Test-only actuator injection; production rejects these fields.
    #[cfg(feature = "fixture")]
    #[ts(skip)]
    #[serde(default = "test_engine")]
    pub engine: String,
    #[cfg(feature = "fixture")]
    #[ts(skip)]
    #[serde(default = "test_command")]
    pub pi_command: String,
    #[cfg(feature = "fixture")]
    #[ts(skip)]
    #[serde(default = "test_args")]
    pub pi_args: Vec<String>,
    pub model: String,
    #[serde(default = "default_thinking_level")]
    #[ts(type = "ThinkingLevel")]
    pub thinking_level: String,
    // Optional role fields inherit the shared model/thinking defaults.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    #[ts(optional, as = "Option<BTreeMap<ModelRole, RoleModelConfig>>")]
    pub role_models: BTreeMap<String, RoleModelConfig>,
    #[serde(default = "default_max_parallel")]
    pub max_parallel: usize,
    #[serde(default = "default_max_feedback")]
    pub max_feedback: usize,
    #[serde(default)]
    #[ts(optional, as = "Option<_>")]
    pub feedback_enabled: bool,
    #[serde(default = "default_auto_approve")]
    pub auto_approve: bool,
    #[serde(default = "default_post_task_review")]
    #[ts(optional, as = "Option<_>")]
    pub post_task_review: bool,
    /// Allow the Planner to choose private workspaces on a per-node basis.
    #[serde(default)]
    #[ts(optional, as = "Option<_>")]
    pub isolated_workspaces_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "Record<string, unknown>")]
    pub environment: Option<EnvironmentConfig>,
}

#[derive(Clone, Debug, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DirectRoles {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub node_agent: Option<RoleModelConfig>,
}

/// A Direct conversation owns a project and a Node Agent selection. Compile
/// preferences never enter its opening event, checkpoint or client snapshot.
#[derive(Clone, Debug, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DirectConfig {
    pub repository: String,
    pub model: String,
    #[serde(default = "default_thinking_level")]
    #[ts(type = "ThinkingLevel")]
    pub thinking_level: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, inline)]
    pub role_models: Option<DirectRoles>,
    #[cfg(feature = "fixture")]
    #[ts(skip)]
    #[serde(default = "test_engine")]
    pub engine: String,
    #[cfg(feature = "fixture")]
    #[ts(skip)]
    #[serde(default = "test_command")]
    pub pi_command: String,
    #[cfg(feature = "fixture")]
    #[ts(skip)]
    #[serde(default = "test_args")]
    pub pi_args: Vec<String>,
}

impl From<Config> for DirectConfig {
    fn from(mut config: Config) -> Self {
        let node_agent = config.role_models.remove("nodeAgent");
        Self {
            repository: config.repository,
            model: config.model,
            thinking_level: config.thinking_level,
            role_models: node_agent.map(|node| DirectRoles { node_agent: Some(node) }),
            #[cfg(feature = "fixture")]
            engine: config.engine,
            #[cfg(feature = "fixture")]
            pi_command: config.pi_command,
            #[cfg(feature = "fixture")]
            pi_args: config.pi_args,
        }
    }
}

impl From<&Config> for DirectConfig {
    fn from(config: &Config) -> Self {
        config.clone().into()
    }
}

impl Default for DirectConfig {
    fn default() -> Self {
        Config::default().into()
    }
}

/// Adapt the source-only, single-worker conversation to shared execution
/// code. No saved preferences or Planner role participate in this conversion.
impl From<&DirectConfig> for Config {
    fn from(config: &DirectConfig) -> Self {
        Self {
            repository: config.repository.clone(),
            model: config.model.clone(),
            thinking_level: config.thinking_level.clone(),
            role_models: config.role_models.as_ref().and_then(|roles| roles.node_agent.clone())
                .map(|node| ("nodeAgent".to_owned(), node)).into_iter().collect(),
            max_parallel: 1,
            max_feedback: 0,
            feedback_enabled: false,
            auto_approve: false,
            post_task_review: false,
            isolated_workspaces_enabled: false,
            environment: None,
            #[cfg(feature = "fixture")]
            engine: config.engine.clone(),
            #[cfg(feature = "fixture")]
            pi_command: config.pi_command.clone(),
            #[cfg(feature = "fixture")]
            pi_args: config.pi_args.clone(),
        }
    }
}

impl Default for Config {
    fn default() -> Self {
        Self {
            repository: String::new(),
            model: String::new(),
            role_models: default_role_models(),
            thinking_level: default_thinking_level(),
            max_parallel: default_max_parallel(),
            max_feedback: default_max_feedback(),
            auto_approve: default_auto_approve(),
            post_task_review: default_post_task_review(),
            isolated_workspaces_enabled: false,
            feedback_enabled: false,
            environment: None,
            #[cfg(feature = "fixture")]
            engine: test_engine(),
            #[cfg(feature = "fixture")]
            pi_command: test_command(),
            #[cfg(feature = "fixture")]
            pi_args: test_args(),
        }
    }
}

/// Saved Node Agent settings, before process-level environment overrides.
pub(crate) fn node_agent_settings(
    model: &str,
    thinking_level: &str,
    role_models: &BTreeMap<String, RoleModelConfig>,
) -> RoleModelConfig {
    let settings = role_models.get("nodeAgent");
    RoleModelConfig {
        model: settings
            .map(|settings| settings.model.trim())
            .filter(|model| !model.is_empty())
            .unwrap_or_else(|| model.trim())
            .into(),
        thinking_level: Some(
            settings
                .and_then(|settings| settings.thinking_level.clone())
                .unwrap_or_else(|| thinking_level.to_string()),
        ),
    }
}

impl Config {
    /// Keep the destination's own graph and Planner defaults when copying
    /// a Direct conversation's user-selected project and execution model.
    pub(crate) fn with_direct_selection(mut self, source: &Config) -> Self {
        self.repository.clone_from(&source.repository);
        self.model.clone_from(&source.model);
        self.thinking_level.clone_from(&source.thinking_level);
        self.role_models.remove("nodeAgent");
        if let Some(node) = source.role_models.get("nodeAgent") {
            self.role_models.insert("nodeAgent".into(), node.clone());
        }
        self
    }

    pub(crate) fn apply_workspace_preferences(&mut self, saved: &Config) {
        self.feedback_enabled = saved.feedback_enabled;
        self.isolated_workspaces_enabled = saved.isolated_workspaces_enabled;
    }

    /// Saved Node Agent settings, before process-level environment overrides.
    pub fn node_agent_settings(&self) -> RoleModelConfig {
        node_agent_settings(&self.model, &self.thinking_level, &self.role_models)
    }

    pub(crate) const THINKING_LEVELS: &[&str] = &["off", "minimal", "low", "medium", "high", "xhigh", "max"];

    fn qualified(model: &str) -> bool {
        model.is_empty() || model.split_once('/').is_some_and(|(provider, id)| {
            !provider.trim().is_empty() && !id.trim().is_empty()
        })
    }

    /// Only stored preferences may fall back. New requests must pass validation.
    pub(crate) fn reset_invalid_model_settings(&mut self) {
        if !Self::qualified(&self.model) {
            self.model.clear();
        }
        if !Self::THINKING_LEVELS.contains(&self.thinking_level.as_str()) {
            self.thinking_level = default_thinking_level();
        }
        self.role_models.retain(|role, settings| {
            if !Self::qualified(&settings.model) {
                settings.model.clear();
            }
            if settings.thinking_level.as_deref().is_some_and(|level| !Self::THINKING_LEVELS.contains(&level)) {
                settings.thinking_level = None;
            }
            ModelRole::accepts(role) && *settings != RoleModelConfig::default()
        });
    }

    pub(crate) fn validate_model_selection(&self) -> Result<(), String> {
        if !Self::qualified(&self.model)
            || self
                .role_models
                .values()
                .any(|settings| !Self::qualified(&settings.model))
        {
            return Err("Model selection must include provider/model".into());
        }
        if !Self::THINKING_LEVELS.contains(&self.thinking_level.as_str()) {
            return Err(format!(
                "Invalid default thinking level: {}",
                self.thinking_level
            ));
        }
        for (role, settings) in &self.role_models {
            if !ModelRole::accepts(role) {
                return Err(format!("Unknown model role: {role}"));
            }
            if let Some(level) = &settings.thinking_level {
                if !Self::THINKING_LEVELS.contains(&level.as_str()) {
                    return Err(format!("Invalid {role} thinking level: {level}"));
                }
            }
        }
        Ok(())
    }
}

fn required_feedback_execution<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    let id = String::deserialize(deserializer)?;
    if id.is_empty() {
        return Err(serde::de::Error::custom(
            "Missing reviewed execution identity",
        ));
    }
    Ok(Some(id))
}

pub const MIN_MAX_PARALLEL: usize = 2;
pub const DEFAULT_MAX_PARALLEL: usize = 20;
pub const MAX_GRAPH_NODE_WORKERS: usize = 40;
pub const MIN_MAX_FEEDBACK: usize = 2;
pub const DEFAULT_MAX_FEEDBACK: usize = 4;
pub const MAX_FEEDBACK: usize = 40;

pub fn normalize_max_parallel(value: usize) -> usize {
    if value == 0 {
        DEFAULT_MAX_PARALLEL
    } else {
        value.clamp(MIN_MAX_PARALLEL, MAX_GRAPH_NODE_WORKERS)
    }
}

pub fn normalize_max_feedback(value: usize) -> usize {
    if value == 0 {
        DEFAULT_MAX_FEEDBACK
    } else {
        value.clamp(MIN_MAX_FEEDBACK, MAX_FEEDBACK)
    }
}

fn default_max_parallel() -> usize {
    DEFAULT_MAX_PARALLEL
}

fn default_max_feedback() -> usize {
    DEFAULT_MAX_FEEDBACK
}

pub(crate) fn default_thinking_level() -> String {
    "max".into()
}

// Keep the Planner's budget independent when Node changes the shared settings.
fn default_role_models() -> BTreeMap<String, RoleModelConfig> {
    [("planner", default_thinking_level()), ("nodeAgent", "high".into())]
        .into_iter()
        .map(|(role, level)| (role.into(), RoleModelConfig {
            model: String::new(),
            thinking_level: Some(level),
        }))
        .collect()
}

fn default_auto_approve() -> bool {
    true
}

fn default_post_task_review() -> bool {
    true
}

#[cfg(feature = "fixture")]
fn test_engine() -> String {
    "pi".into()
}
#[cfg(feature = "fixture")]
fn test_command() -> String {
    "node".into()
}
#[cfg(feature = "fixture")]
fn test_args() -> Vec<String> {
    vec![std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../engine/entrypoint.mjs")
        .to_string_lossy()
        .into()]
}

fn draft_invalidations<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Vec<String>>, D::Error> {
    Vec::<String>::deserialize(d).map(Some)
}

fn require_revision(revision: usize) -> Result<usize, &'static str> {
    if revision == 0 { Err("Unsupported node revision 0") } else { Ok(revision) }
}

fn node_revision<'de, D: serde::Deserializer<'de>>(d: D) -> Result<usize, D::Error> {
    require_revision(usize::deserialize(d)?).map_err(serde::de::Error::custom)
}

/// A dispatched node or Merger is bound to a one-based revision.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Execution {
    pub id: String,
    pub node: String,
    #[serde(deserialize_with = "node_revision")]
    pub revision: usize,
    /// Logical attempt number; explicit pause/continue keeps this number while
    /// each dispatched execution retains its own ID and terminal evidence.
    pub attempt: usize,
    pub session_id: String,
    pub worktree: String,
    pub before: String,
    /// Nodes whose results are represented by this live, inherited workspace.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workspace_lineage: Vec<String>,
    pub after: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<CompositeResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<CompositeResult>,
    pub status: String,
    #[serde(default)]
    #[cfg_attr(
        feature = "acceptance",
        serde(deserialize_with = "count_log_deserialization")
    )]
    pub output: String,
    #[serde(default)]
    pub output_bytes: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u64>,
    pub started_at: u64,
    pub completed_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metrics: Option<ExecutionMetrics>,
}

impl Execution {
    pub(crate) fn clone_without_output(&self) -> Self {
        Self {
            id: self.id.clone(),
            node: self.node.clone(),
            revision: self.revision,
            attempt: self.attempt,
            session_id: self.session_id.clone(),
            worktree: self.worktree.clone(),
            before: self.before.clone(),
            workspace_lineage: self.workspace_lineage.clone(),
            after: self.after.clone(),
            input: self.input.clone(),
            result: self.result.clone(),
            status: self.status.clone(),
            output: String::new(),
            output_bytes: self.output_bytes.max(self.output.len()),
            pid: self.pid,
            started_at: self.started_at,
            completed_at: self.completed_at,
            metrics: self.metrics.clone(),
        }
    }

    fn settle_terminal(
        &mut self,
        status: &str,
        head: Option<String>,
        completed_at: u64,
        fallback_output: Option<&str>,
        output_bytes: usize,
        metrics: Option<ExecutionMetrics>,
    ) {
        self.status = status.into();
        if let Some(head) = head {
            self.after = Some(head);
        }
        self.completed_at = Some(completed_at);
        self.output_bytes = match fallback_output {
            Some(output) => output_bytes.max(output.len()),
            None => output_bytes.max(self.output_bytes).max(self.output.len()),
        };
        let recorded = self.metrics.take();
        let fallback = fallback_output.unwrap_or(&self.output);
        self.metrics = metrics
            .or_else(|| {
                (!fallback.is_empty())
                    .then(|| parse_execution_metrics(fallback, self.started_at, completed_at))
            })
            .or_else(|| recorded.clone());
        if let Some(current) = self.metrics.as_mut() {
            merge_recorded_model(current, recorded.as_ref());
        }
        self.output = String::new();
    }
}

/// A feedback input is pinned to an execution, never to a movable node ref.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackWorkspace {
    pub source_execution_id: String,
    pub target_execution_id: String,
    pub worktree: String,
    pub head: String,
    /// Only additional senders of applicable <FEEDBACK>, never <ACCEPT>.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub additional_sources: Vec<FeedbackSource>,
    /// Byte lengths in source order. A reviewer may itself quote "Feedback:".
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub instruction_lengths: Vec<usize>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackSource {
    pub source_execution_id: String,
    pub worktree: String,
    pub head: String,
}

impl FeedbackWorkspace {
    pub fn sources(&self) -> impl Iterator<Item = FeedbackSource> + '_ {
        std::iter::once(FeedbackSource {
            source_execution_id: self.source_execution_id.clone(),
            worktree: self.worktree.clone(),
            head: self.head.clone(),
        })
        .chain(self.additional_sources.iter().cloned())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingFeedback {
    pub execution_id: String,
    pub from: String,
    pub to: String,
    pub source_head: String,
    pub target_head: Option<String>,
    #[serde(deserialize_with = "node_revision")]
    pub target_revision: usize,
    /// Stable reviewed execution; node heads may advance during directory handoff.
    #[serde(
        deserialize_with = "required_feedback_execution",
        skip_serializing_if = "Option::is_none"
    )]
    pub target_execution_id: Option<String>,
    pub accepted: bool,
    pub output_offset: usize,
    pub output_bytes: usize,
}

/// A durable user turn waiting for a node execution. Its event sequence is
/// the stable identity; equal text or attachments never deduplicate turns.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PendingNodeMessage {
    pub sequence: i64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub literal_slash: bool,
    pub instruction: String,
    pub images: Option<Vec<ImageAttachment>>,
    /// Historical wire name for a standalone message. Its checkout is selected at dispatch.
    #[serde(default)]
    pub source_direct: bool,
}

/// A feedback-invalidated result keeps its own conversation, not its old files.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackContinuation {
    pub anchor_execution_id: String,
    pub target: String,
    pub sender: bool,
    /// Bound once, before dispatch; retries/replay never re-render accepted text.
    pub instruction: Option<String>,
    /// A directive is consumed by its first dispatch. The turn journal
    /// owns every subsequent delivery decision, payload and attachment.
    #[serde(default)]
    pub dispatched: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NodeState {
    #[serde(deserialize_with = "deserialize_node_status")]
    pub status: String,
    #[serde(deserialize_with = "node_revision")]
    pub revision: usize,
    pub head: Option<String>,
    pub instruction: String,
    #[serde(default)]
    pub pending_messages: Vec<PendingNodeMessage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instruction_images: Option<Vec<ImageAttachment>>,
    /// Execution whose Pi session owns a pending edit until Started or
    /// invalidation. The transcript cut lives only on ConversationEdited.
    /// A rejected binding stays pending with an empty, unresolvable ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edit_execution_id: Option<String>,
    #[serde(default)]
    pub human_instruction: bool,
    /// Model settings synchronized before dispatch/retry, or explicitly chosen
    /// for this node when model_override is true. Live jobs remain immutable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_config: Option<RoleModelConfig>,
    /// Explicit composer selection; takes precedence over the Run profile.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub model_override: bool,
    /// Continue this node's Pi session without adding a new task instruction.
    #[serde(default)]
    pub continuation: bool,
    /// Standalone follow-up intent survives retries, including in a private DAG slot.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub source_direct_recovery: bool,
    /// Result the node held when an in-graph follow-up/edit started. A finished
    /// run that produces a different head invalidates dependency descendants.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_head: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feedback_workspace: Option<FeedbackWorkspace>,
    /// DAG repair inputs, pinned by sender execution ID until the target succeeds.
    /// An empty head denotes a shared sender. No sender directory is transferred.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub feedback_inputs: BTreeMap<String, String>,
    /// Ordered (execution ID, byte length) boundaries for a multi-reviewer repair.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub feedback_parts: Vec<(String, usize)>,
    /// Claimed DAG messages stay out of the queue during ordinary retry.
    /// Invalidation can return them if the worker never reached the model.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub feedback_claims: Vec<PendingNodeMessage>,
    /// Only a completed descendant invalidated solely for a pending review
    /// can reuse its conversation anchor's result if the review is withdrawn.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub feedback_was_completed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feedback_continuation: Option<FeedbackContinuation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<CompositeResult>,
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_kind: Option<FailureKind>,
}

// Checkpoints use the current node-state vocabulary.
fn deserialize_node_status<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<String, D::Error> {
    let status = String::deserialize(deserializer)?;
    if !matches!(
        status.as_str(),
        "waiting" | "running" | "completed" | "failed" | "blocked" | "dirty" | "paused"
    ) {
        return Err(serde::de::Error::custom("Unsupported node status"));
    }
    Ok(status)
}

impl Default for NodeState {
    fn default() -> Self {
        Self {
            status: "waiting".into(),
            revision: 1,
            head: None,
            instruction: String::new(),
            pending_messages: Vec::new(),
            instruction_images: None,
            edit_execution_id: None,
            human_instruction: false,
            model_config: None,
            model_override: false,
            continuation: false,
            source_direct_recovery: false,
            baseline_head: None,
            feedback_workspace: None,
            feedback_inputs: BTreeMap::new(),
            feedback_parts: Vec::new(),
            feedback_claims: Vec::new(),
            feedback_was_completed: false,
            feedback_continuation: None,
            result: None,
            error: None,
            failure_kind: None,
        }
    }
}

impl NodeState {
    /// Batch only undispatched turns, preserving message boundaries and the
    /// correspondence between each turn and its ordered image attachments.
    pub fn pending_prompt(&self) -> Option<(String, Option<Vec<ImageAttachment>>)> {
        self.pending_prompt_after_images(0)
    }

    pub fn pending_prompt_after_images(
        &self,
        image_offset: usize,
    ) -> Option<(String, Option<Vec<ImageAttachment>>)> {
        if self.pending_messages.is_empty() {
            return None;
        }
        let mut images = Vec::new();
        let mut parts = Vec::new();
        for (index, message) in self.pending_messages.iter().enumerate() {
            let first_image = image_offset + images.len() + 1;
            images.extend(message.images.clone().unwrap_or_default());
            let label = if image_offset + images.len() >= first_image {
                format!(
                    "[User message {}; attached images {}-{}]",
                    index + 1,
                    first_image,
                    image_offset + images.len()
                )
            } else {
                format!("[User message {}]", index + 1)
            };
            parts.push(format!("{label}\n{}", message.instruction));
        }
        let prompt = if self.pending_messages.len() == 1 && image_offset == 0 {
            self.pending_messages[0].instruction.clone()
        } else {
            format!("Process these user messages in order. Image numbers refer to the attached images in order.\n\n{}", parts.join("\n\n"))
        };
        Some((prompt, (!images.is_empty()).then_some(images)))
    }

    pub fn is_user_paused(&self) -> bool {
        self.status == "failed" && self.failure().is_some_and(FailureKind::interrupted)
    }

    pub(crate) fn visible_status(&self, composing_inputs: bool) -> &str {
        if self.is_user_paused() {
            "paused"
        } else if self.status == "running" && composing_inputs {
            // A node waiting for its workspace merger has not started executing.
            "waiting"
        } else {
            &self.status
        }
    }

    pub(crate) fn invalidated_status(&self) -> &'static str {
        match self.status.as_str() {
            "waiting" | "failed" | "blocked" => "waiting",
            _ => "dirty",
        }
    }

    pub fn is_real_failure(&self) -> bool {
        self.status == "failed" && !self.is_user_paused()
    }

    /// Replacing the task or any of its inputs withdraws the whole repair.
    /// Revising a reviewer can instead withdraw a subset of the verdicts.
    fn invalidate_turn(
        &mut self,
        name: &str,
        executions: &[Execution],
        counts: &mut BTreeMap<String, usize>,
    ) {
        self.refund_unstarted_feedback(name, executions, counts, |_| true);
        self.clear_turn_directive();
    }

    fn clear_turn_directive(&mut self) {
        // A queued retry owns the old inputs. A feedback recheck may still
        // restore a conversation anchor, but never that retry's partial tree.
        self.continuation = false;
        self.source_direct_recovery = false;
        // Keep undelivered user text, but bind it to the revised graph task.
        self.restore_feedback_claims();
        for message in &mut self.pending_messages {
            message.source_direct = false;
        }
        self.feedback_workspace = None;
        self.clear_feedback_inputs();
        self.feedback_was_completed = false;
        self.feedback_continuation = None;
        self.instruction.clear();
        self.instruction_images = None;
        self.edit_execution_id = None;
        self.human_instruction = false;
    }
}

/// An inherited reply and the sibling number allocated at its fork.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BranchPoint {
    pub parent: String,
    pub ordinal: usize,
    pub entry_id: String,
}

/// The delivery's exclusive Pi entry boundary accompanies its log cursor.
/// Only the writer includes the marker, so its file has a separate seal.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeSessionCut {
    pub entry_index: usize,
    pub writer_bytes: u64,
    pub writer_seal: [u8; 20],
    /// Exact JSONL suffix reserved in the same event as this cut.
    pub(crate) marker: String,
}

fn current_review<'de, D: serde::Deserializer<'de>>(d: D) -> Result<PlanningSummary, D::Error> {
    let planning = PlanningSummary::deserialize(d)?;
    if planning.review.is_none() {
        return Err(serde::de::Error::custom("Unsupported Planner review: missing delivery identity"));
    }
    Ok(planning)
}

fn delivery_identity<'de, D: serde::Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let id = String::deserialize(d)?;
    if id.is_empty() {
        return Err(serde::de::Error::custom("Missing delivery identity"));
    }
    Ok(id)
}

// A queue claim must be explicit. Dropping this field during decoding
// could turn a history-only record into runnable input on replay.
fn require_queued_input<'de, D: serde::Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    if !bool::deserialize(d)? {
        return Err(serde::de::Error::custom("Unsupported non-queued node message"));
    }
    Ok(true)
}

fn require_planner_metadata<'de, D: serde::Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    if !bool::deserialize(d)? {
        return Err(serde::de::Error::custom("Unsupported Planner steer receipt format"));
    }
    Ok(true)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum EventKind {
    /// Complete opening input. The host requirement is durable, its live
    /// reservation and the private payload of a prepared call never are.
    DirectOpened {
        goal: String,
        config: DirectConfig,
        #[serde(skip_serializing_if = "Option::is_none")]
        images: Option<Vec<ImageAttachment>>,
        literal_slash: bool,
        origin: DirectOrigin,
    },
    /// A conversation exists before its graph has been compiled.
    PlanningStarted {
        goal: String,
        config: Config,
        planning: PlanningSummary,
        plan_type: Option<String>,
    },
    PlanningFailed {
        planning: PlanningSummary,
    },
    /// A Planner steer has been accepted by Pi^n, but not necessarily by Pi.
    PlannerSteerSubmitted {
        identity: InputIdentity,
        #[serde(deserialize_with = "require_planner_metadata")]
        receipt_in_metadata: bool,
        #[serde(deserialize_with = "delivery_identity")]
        planning_id: String,
        #[serde(deserialize_with = "delivery_identity")]
        request_id: String,
        instruction: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        images: Option<Vec<ImageAttachment>>,
    },
    /// RPC acknowledgement and consumption are separate, append-only evidence.
    PlannerSteerStatus {
        #[serde(deserialize_with = "delivery_identity")]
        planning_id: String,
        #[serde(deserialize_with = "delivery_identity")]
        request_id: String,
        status: DeliveryStatus,
        /// Original byte position of the confirmed message_start in planner.jsonl.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        user_turn_offset: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// Per-turn cwd evidence; does not replace the committed graph/planning ID.
    PlannerWorkspaceSelected {
        planning: PlanningSummary,
    },
    /// A source-published phase may append one background Planner turn.
    PlannerReviewStarted {
        #[serde(deserialize_with = "current_review")]
        planning: PlanningSummary,
    },
    /// Display-only candidate; execution keeps using the committed graph.
    PlannerReviewProgress {
        graph: Graph,
    },
    /// An accepted foreground Planner graph edit before the turn commits.
    /// Display-only like a review candidate, but owned by the foreground turn:
    /// a reload replays it so the draft topology keeps growing card by card.
    PlannerPreviewProgress {
        graph: Graph,
    },
    /// Live counter update for an in-flight Planner turn. History/display only:
    /// the committed summary replaces it when the turn settles, so a resumed
    /// turn's totals stay authoritative.
    PlannerTurnProgress {
        planning: PlanningSummary,
    },
    PlannerReviewFinished {
        #[serde(deserialize_with = "current_review")]
        planning: PlanningSummary,
        approval_required: bool,
    },
    /// One-shot marker for the rework explanation. The first Planner follow-up
    /// consumes it; the explanation itself is included only when that follow-up
    /// also carries transport context. Workspace and node-status context remains
    /// dynamic.
    PlannerReworkNoteInjected,
    /// A revision Planner turn (follow-up or stopped/interrupted attempt) ended
    /// without committing a graph. History only: the durable planner.jsonl stays
    /// part of the Run conversation, but the compiled graph and phase are kept.
    PlannerTurnAborted {
        planning: PlanningSummary,
    },
    Created {
        goal: String,
        graph: Graph,
        config: Config,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        planning_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        planning: Option<PlanningSummary>,
    },
    /// Persist routing independently of graph shape.
    Routed {
        plan_type: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        images: Option<Vec<ImageAttachment>>,
    },
    Approved {
        base: String,
    },
    /// Every graph Run records its initial workspace policy.
    WorkspaceIsolationSelected {
        isolated: bool,
    },
    /// Records a slot-capped ready group, including shared-source replenishment.
    /// This is a dispatch receipt only. Each Started event
    /// binds the actual workspace; there is no batch delivery barrier.
    ExecutionBatchStarted {
        nodes: Vec<String>,
        isolated: bool,
        /// Reuse an already sealed source baseline.
        resumed: bool,
    },
    /// Pin the readers with the publication inputs. An empty list means settlement.
    BatchHandoffRequested {
        #[serde(deserialize_with = "current_handoff_recoveries")]
        recovery_execution_ids: Vec<String>,
        consumers: Vec<String>,
    },
    SharedWorkspaceReviewRequested {
        execution_id: String,
    },
    /// The first private Git input fixes the checkout for all of this Run's
    /// publications, including retries. A detached checkout uses its commit.
    SourceBranchBound {
        branch: String,
    },
    /// Native Planner writes survive a failed/cancelled revision too.
    SourceSnapshotted {
        head: String,
    },
    /// New Runs request admission before initializing native environments.
    EnvironmentPolicyRequested,
    EnvironmentPolicyResolved {
        environment: Option<EnvironmentConfig>,
        reason: String,
    },
    EnvironmentInitialized {
        result: CompositeResult,
    },
    ExecutionInputRecorded {
        execution_id: String,
        input: CompositeResult,
    },
    ExecutionResultRecorded {
        execution_id: String,
        result: CompositeResult,
    },
    ResultPublished {
        descriptor: ResultDescriptor,
    },
    ResultExecutionStarted {
        input: CompositeResult,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        args: Vec<String>,
    },
    ResultExecutionPrepared {
        input: CompositeResult,
    },
    ResultExecutionFinished {
        descriptor: ResultDescriptor,
    },
    ResultExecutionFailed {
        generation: String,
        error: String,
    },
    GraphRevised {
        /// Omitted when a review or follow-up Planner turn leaves the compiled
        /// graph unchanged, avoiding repeated multi-kilobyte graph copies in
        /// `events.sqlite`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        graph: Option<Graph>,
        planning_id: String,
        planning: PlanningSummary,
        invalidated: Vec<String>,
        /// Captured source head, only for Git projects.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_head: Option<String>,
    },
    /// A user-added node in an approved graph, without a synthetic Planner turn.
    ManualGraphRevised {
        graph: Graph,
        invalidated: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_head: Option<String>,
    },
    /// Replace an unstarted node's task without changing execution state.
    NodeTaskUpdated {
        node: String,
        task: String,
    },
    /// A manual edit of an unapproved draft. Keep its Run and Planner history.
    DraftEdited {
        graph: Graph,
        config: Config,
        #[serde(deserialize_with = "draft_invalidations")]
        invalidated: Option<Vec<String>>,
    },
    /// Imported Direct history, not a new agent run.
    ConversationBranched {
        execution_id: String,
        /// Compile keeps this immutable log without a task execution or Finished event.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        planner_history_bytes: Option<usize>,
        lineage: Vec<BranchPoint>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        opening_timestamp: Option<u64>,
        base_title: String,
    },
    /// User-assigned display title for the sidebar conversation card.
    ConversationRenamed {
        title: String,
    },
    Paused {
        paused: bool,
    },
    /// Dispatch halted before a node could own the error. Resume retries
    /// admission without discarding the pending turn.
    DispatchPaused {
        error: String,
    },
    /// No worker was started for the deferred copy. Continue re-probes both
    /// destinations instead of replaying a stale space measurement.
    WorkspaceDiskPaused {
        path: String,
        required_bytes: u64,
        available_bytes: Option<u64>,
    },
    NodeModelOverrideUpdated {
        node: String,
        settings: RoleModelConfig,
    },
    /// Conversation-scoped settings save. `nodes` receive Node Agent overrides;
    /// the full selection governs nodes this conversation creates later.
    ConversationModelsUpdated {
        settings: RunModelConfig,
        nodes: Vec<String>,
    },
    /// Marks failed/blocked work eligible for explicit recovery as ready
    /// for a new Execution Instance. This is deliberately separate from a
    /// human invalidation: it keeps the recovery decision in the Runtime and
    /// makes restart recovery append-only and replayable.
    RecoveryQueued {
        nodes: Vec<String>,
        #[serde(default)]
        continuation_nodes: Vec<String>,
        /// Explicitly records which failed attempts may continue.
        resume_failed: bool,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        source_direct_nodes: Vec<String>,
    },
    StopRequested,
    /// Explicit user interruption, pinned to attempts rather than a whole Run.
    ExecutionStopRequested {
        execution_ids: Vec<String>,
    },
    Rejected,
    Started {
        execution: Execution,
        /// Atomically claim exactly these queued turns for this execution.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message_sequences: Option<Vec<i64>>,
        /// This execution starts the node's conversation from zero (no session
        /// fork or resume), so prior attempts are superseded dead history.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        fresh_restart: bool,
    },
    Prepared {
        execution_id: String,
        head: String,
    },
    /// One immutable batch. The first worker and the turn have distinct IDs.
    NodeInputBound {
        node: String,
        turn_id: uuid::Uuid,
        channel: NodeChannel,
        execution_id: String,
        /// Previous dispatch whose unread input this attempt reuses. Started
        /// claims only the new queue suffix; this edge preserves the owner
        /// of the original message without claiming it a second time.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        replay_of: Option<String>,
        /// Body cursor excluding the header rewritten on fork/rebind.
        /// An absent writer is explicit null. Read errors abort admission.
        #[serde(deserialize_with = "Option::deserialize")]
        session_bytes: Option<u64>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        literal_slash: bool,
        instruction: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        images: Option<Vec<ImageAttachment>>,
    },
    /// A retry references the original payload. No second copy of the
    /// instruction or attachments and no new claim on the queue.
    NodeInputRetried {
        node: String,
        turn_id: uuid::Uuid,
        execution_id: String,
        replay_of: String,
        #[serde(deserialize_with = "Option::deserialize")]
        session_bytes: Option<u64>,
    },
    /// The first sign that Pi may have acted. Never a consumption receipt.
    NodeInputObserved {
        execution_id: String,
    },
    Steered {
        identity: InputIdentity,
        #[serde(deserialize_with = "delivery_identity")]
        execution_id: String,
        node: String,
        instruction: String,
        /// Every Piⁿ admission owns an ID, even when Pi rewrites its input.
        #[serde(deserialize_with = "delivery_identity")]
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        images: Option<Vec<ImageAttachment>>,
    },
    NodeSteerStatus {
        #[serde(deserialize_with = "delivery_identity")]
        execution_id: String,
        #[serde(deserialize_with = "delivery_identity")]
        request_id: String,
        status: DeliveryStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// Audit references for a batch of NodeSteerStatus::Withdrawn receipts.
    /// References alone cannot change delivery state.
    SteersWithdrawn {
        execution_id: String,
        message_sequences: Vec<i64>,
    },
    /// Retryable acknowledgement: removal and the returned draft commit together.
    QueueWithdrawalRecorded {
        request_id: String,
        node: Option<String>,
        scope: WithdrawalScope,
        messages: Vec<RecalledMessage>,
    },
    /// An intervention queued for the next normal dispatch.
    NodeMessaged {
        #[serde(skip_serializing_if = "Option::is_none")]
        identity: Option<InputIdentity>,
        node: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        literal_slash: bool,
        instruction: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        images: Option<Vec<ImageAttachment>>,
        #[serde(deserialize_with = "require_queued_input")]
        queued: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
    },
    Output {
        execution_id: String,
        #[cfg_attr(
            feature = "acceptance",
            serde(deserialize_with = "count_log_deserialization")
        )]
        text: String,
    },
    Finished {
        execution_id: String,
        head: String,
        #[serde(default)]
        #[cfg_attr(
            feature = "acceptance",
            serde(deserialize_with = "count_log_deserialization")
        )]
        output: String,
        #[serde(default)]
        output_bytes: usize,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        metrics: Option<ExecutionMetrics>,
    },
    Failed {
        node: String,
        execution_id: Option<String>,
        #[serde(flatten)]
        error: ExecutionFailure,
        #[serde(default)]
        output_bytes: usize,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        metrics: Option<ExecutionMetrics>,
    },
    Blocked {
        node: String,
        #[serde(flatten)]
        error: ExecutionFailure,
    },
    /// Human committed a conflicted Git preparation.
    WorkspaceResolved {
        execution_id: String,
        head: String,
        nodes: Vec<String>,
    },
    /// Committed with a failed attempt, independently of its diagnosis.
    /// No seal means the input needs reconciliation, not permission to edit.
    NodeInputDeferred {
        execution_id: String,
        writer_seal: Option<[u8; 20]>,
    },
    /// A delivered turn no longer owns pending claims. Late receipts can
    /// supersede a deferred decision before the next admission.
    NodeInputDelivered {
        execution_id: String,
    },
    FeedbackContinuationQueued {
        node: String,
        continuation: FeedbackContinuation,
    },
    Invalidated {
        #[serde(skip_serializing_if = "Option::is_none")]
        identity: Option<InputIdentity>,
        nodes: Vec<String>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        literal_slash: bool,
        target: String,
        instruction: String,
        human: bool,
        /// A replacement of the sole unclaimed follow-up. No Pi leaf moves.
        #[serde(skip_serializing_if = "Option::is_none")]
        replaces_sequence: Option<i64>,
        /// A saved Pi invocation is not a replayable prompt. Its request_id
        /// identifies the call; this identifies the only eligible writer.
        #[serde(skip_serializing_if = "Option::is_none")]
        prepared_session: Option<String>,
        /// Idempotency receipt for an accepted human follow-up, before dispatch.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        images: Option<Vec<ImageAttachment>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspace: Option<FeedbackWorkspace>,
        /// Standalone post-publication turn. A DAG still uses the node's
        /// planned workspace, but never reruns its dependency descendants.
        #[serde(default)]
        source_direct: bool,
    },
    /// Move Pi's active leaf before an earlier user turn. Old executions stay
    /// durable; only their prefix before the selected log cursor belongs to
    /// this branch, and retained prefixes are not runnable executions.
    ConversationEdited {
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        literal_slash: bool,
        nodes: Vec<String>,
        target: String,
        instruction: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        images: Option<Vec<ImageAttachment>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        writer_execution_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_cut: Option<NodeSessionCut>,
        /// Historical log and input claim to cut, even for an inherited turn.
        from_execution_id: String,
        from_event_sequence: i64,
        /// Exclusive execution-log cursor of the retained transcript prefix.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from_output_offset: Option<usize>,
        /// Authoritative ordered receipts for the retained transcript, including an empty cut.
        retained_steer_sequences: Vec<i64>,
        old_instruction: String,
        first_turn: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selected_version: Option<usize>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        source_direct: bool,
    },
    /// The Planner shares a Pi session across revisions. Preserve the old
    /// branch while replaying a replacement turn in the same Run.
    PlannerConversationEdited {
        // Return explicit false too: the replacement is sent in a second request.
        #[serde(default)]
        literal_slash: bool,
        old_instruction: String,
        instruction: String,
        first_turn: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selected_version: Option<usize>,
        /// Pi message timestamp of the abandoned user turn. The replayed
        /// transcript row carries the same value, so it identifies the turn
        /// even when its text repeats.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from_message_timestamp: Option<u64>,
        /// Chronological position of the abandoned turn among equal-text user
        /// turns of the whole session tree; a fallback when no timestamp exists.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from_occurrence: Option<usize>,
        /// A log reader must never reconstruct a cut from display text or clocks.
        planner_cut: ReservedPlannerCut,
    },
    FeedbackQueued {
        feedback: PendingFeedback,
    },
    FeedbackResolved {
        execution_id: String,
        disposition: String,
    },
    Feedback {
        from: String,
        to: String,
        accepted: bool,
    },
    /// Warning metadata only: no rework, failure, or downstream text injection.
    FeedbackExhausted {
        from: String,
        to: String,
        execution_id: String,
        count: usize,
        limit: usize,
    },
    PublicationStarted {
        repository: String,
        heads: Vec<String>,
    },
    PublicationCompleted {
        head: String,
    },
    PublicationFailed {
        error: String,
    },
    MergerStarted {
        execution: Execution,
    },
    /// Each validation repair is a distinct input on the same execution.
    MergerInputBound {
        execution_id: String,
        turn_id: uuid::Uuid,
        session_bytes: u64,
    },
    /// An opening on a new execution, committed alongside MergerStarted.
    /// The request is replayable but never enters a live Steer queue.
    MergerContinued {
        identity: InputIdentity,
        execution_id: String,
        previous_execution_id: String,
        node: String,
        request_id: String,
        instruction: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        images: Option<Vec<ImageAttachment>>,
    },
    MergerFinished {
        execution_id: String,
        head: String,
        #[serde(default)]
        output_bytes: usize,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        metrics: Option<ExecutionMetrics>,
    },
    MergerFailed {
        execution_id: String,
        #[serde(flatten)]
        error: ExecutionFailure,
        #[serde(default)]
        output_bytes: usize,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        metrics: Option<ExecutionMetrics>,
    },
    Settled,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Event {
    pub sequence: i64,
    pub timestamp: u64,
    #[serde(flatten)]
    pub kind: EventKind,
}

impl Event {
    pub(crate) fn planning_summary(&self) -> Option<&PlanningSummary> {
        match &self.kind {
            EventKind::PlanningStarted { planning, .. }
            | EventKind::PlannerWorkspaceSelected { planning }
            | EventKind::PlannerTurnProgress { planning }
            | EventKind::PlannerReviewStarted { planning }
            | EventKind::PlannerReviewFinished { planning, .. }
            | EventKind::PlannerTurnAborted { planning }
            | EventKind::PlanningFailed { planning }
            | EventKind::GraphRevised { planning, .. } => Some(planning),
            EventKind::Created {
                planning: Some(planning),
                ..
            } => Some(planning),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultExecution {
    pub input: CompositeResult,
    #[serde(default)]
    pub args: Vec<String>,
    pub result: Option<CompositeResult>,
    pub status: String,
    pub error: Option<String>,
}

fn current_handoff_recoveries<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<String>, D::Error> {
    let ids = Vec::<String>::deserialize(deserializer)?;
    if !ids.is_empty() {
        return Err(serde::de::Error::custom(
            "Unsupported batch recovery handoff format",
        ));
    }
    Ok(ids)
}

impl EventKind {
    /// The only durable transitions that can establish or change a Run's project.
    pub(crate) fn repository_binding(&self) -> Option<&str> {
        match self {
            Self::DirectOpened { config, .. } => Some(&config.repository),
            Self::Created { config, .. }
            | Self::PlanningStarted { config, .. }
            | Self::DraftEdited { config, .. } => Some(&config.repository),
            _ => None,
        }
    }

    pub(crate) fn validate_current_format(&self) -> Result<(), String> {
        match self {
            Self::DirectOpened { goal, images, literal_slash, origin, .. }
                if (*origin != DirectOrigin::Imported && !has_message_content(goal, images.as_deref()))
                    || (*literal_slash && !goal.starts_with('/')) =>
            {
                return Err("Invalid Direct opening input".into());
            }
            Self::Routed { plan_type, .. } if plan_type != "graph" => {
                return Err("Unsupported graph routing event".into());
            }
            Self::PlanningStarted { plan_type, .. } if plan_type.as_deref().is_some_and(|mode| mode != "graph") => {
                return Err("Unsupported Planner route".into());
            }
            Self::PlanningStarted { planning, .. } | Self::Created { planning: Some(planning), .. }
                if planning.plan_type.as_deref().is_some_and(|mode| mode != "graph") =>
            {
                return Err("Unsupported Planner summary route".into());
            }
            Self::Started { execution, .. } | Self::MergerStarted { execution } => {
                require_revision(execution.revision)?;
                if !execution.output.is_empty() {
                    return Err("Executions must start without inline output".into());
                }
            }
            Self::NodeMessaged { queued: false, .. } => {
                return Err("Unsupported non-queued node message".into());
            }
            Self::Invalidated { request_id, identity, .. }
            | Self::NodeMessaged { request_id, identity, .. }
                if identity.is_some() != request_id.is_some() =>
            {
                return Err("Incomplete node input request identity".into());
            }
            Self::Invalidated { prepared_session: Some(session), request_id, human, .. }
                if !human || session.is_empty() || request_id.as_deref().is_none_or(str::is_empty) =>
            {
                return Err("Invalid prepared node input owner".into());
            }
            Self::FeedbackQueued { feedback } => {
                require_revision(feedback.target_revision)?;
            }
            Self::Finished { output, .. } if !output.is_empty() => {
                return Err("Inline execution transcripts are unsupported; append output first".into());
            }
            Self::DraftEdited { invalidated: None, .. } => {
                return Err("Unsupported draft edit: missing invalidated nodes".into());
            }
            Self::BatchHandoffRequested { recovery_execution_ids, .. } if !recovery_execution_ids.is_empty() => {
                return Err("Unsupported batch recovery handoff format".into());
            }
            _ => {}
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchHandoff {
    #[serde(deserialize_with = "current_handoff_recoveries")]
    pub recovery_execution_ids: Vec<String>,
    pub consumers: Vec<String>,
}

/// Publication state is separate from node state. Retain the exact heads and
/// target across retries/restarts instead of replaying historical attempts.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Publication {
    pub repository: String,
    pub heads: Vec<String>,
    pub status: String,
    /// Internal result reference for reconstruction/diff; never a source commit
    /// created by publication.
    pub head: Option<String>,
    pub error: Option<String>,
    pub started_at: u64,
    pub completed_at: Option<u64>,
}

/// Observations, not permissions: a paused Run may still have draining writers,
/// and a Planner revision can retain a settled graph phase.
#[derive(Clone, Copy, Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct RunActivityFacts {
    pub planner_running: bool,
    pub execution_running: bool,
    pub node_running: bool,
    pub merger_running: bool,
    pub result_running: bool,
    pub publishing: bool,
}

impl RunActivityFacts {
    pub(crate) fn has_active_executions(self) -> bool {
        self.execution_running || self.node_running || self.merger_running || self.result_running
    }

    pub(crate) fn owns_workspace(self) -> bool {
        self.publishing || self.node_running || self.merger_running || self.result_running
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_graph: Option<Graph>,
    /// Display-only foreground Planner preview of the draft topology, not the
    /// unapproved graph itself. Cleared when the turn commits, fails or
    /// aborts, and whenever live work starts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_graph: Option<Graph>,
    pub run_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub planning_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub planning: Option<PlanningSummary>,
    /// Every Planning turn that produced a summary, keyed by planning ID.
    /// `planning` only retains the latest turn for display; Run metrics must
    /// keep earlier turns (notably the background review that follows the
    /// initial Planner turn). Rebuilt from `events` when loading a checkpoint.
    #[serde(skip)]
    pub planning_turns: BTreeMap<String, PlanningSummary>,
    /// The opening user message belongs to the Run, independent of graph revisions.
    pub original_goal: String,
    pub graph: Graph,
    pub config: Option<Config>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isolated_workspaces: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch_handoff: Option<BatchHandoff>,
    /// Model/thinking selection saved for this conversation. Missing on Runs
    /// that never changed models; those keep using their creation settings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_config: Option<RunModelConfig>,
    pub plan: Option<Plan>,
    pub nodes: BTreeMap<String, NodeState>,
    pub executions: Vec<Execution>,
    #[serde(default)]
    pub superseded_execution_ids: Vec<String>,
    /// Logical turn intent, frozen when Started claims the input. Neither a
    /// later revision nor a different working directory can reclassify it.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub standalone_execution_ids: BTreeSet<String>,
    #[serde(default)]
    pub mergers: Vec<Execution>,
    #[serde(default)]
    pub publication: Option<Publication>,
    pub events: Vec<Event>,
    /// Rebuilt from the journal, including the prefix before a checkpoint.
    #[doc(hidden)]
    #[serde(skip)]
    pub node_turns: NodeTurns,
    #[doc(hidden)]
    #[serde(skip)]
    pub review_history: ReviewHistory,
    #[serde(flatten)]
    pub lifecycle: RunState,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub execution_stop_requests: Vec<String>,
    pub base: String,
    /// Most recent sealed source, independent of the approval-time base.
    pub latest_source_base: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_branch: Option<String>,
    /// Last delivered internal Git result, not the user's source HEAD. Files-only
    /// publication leaves the user's branch/index unchanged.
    #[serde(default)]
    pub published_head: Option<String>,
    /// Every terminal head a completed publication already merged into the
    /// source, accumulated across this Run's publications. Later publications
    /// and retries deliver only heads that are not listed here: an already
    /// delivered result is part of the source snapshot, while its internal Git
    /// objects may already be reclaimed (a plain folder drops its snapshot
    /// database at completion).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub published_heads: Vec<String>,
    /// Private result head -> reviewer executions incorporated into its files.
    /// Successful repairs release live input pins but retain delivery evidence.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub feedback_dependencies: BTreeMap<String, BTreeSet<String>>,
    pub feedback_counts: BTreeMap<String, usize>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_feedback: Vec<PendingFeedback>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_baseline: Option<CompositeResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_policy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published_result: Option<ResultDescriptor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_execution: Option<ResultExecution>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_metrics: Option<RunMetrics>,
    /// A separate ledger survives checkpoint replacement and never enters a fork.
    #[serde(skip)]
    pub warm_usage: BTreeMap<String, TokenUsage>,
    /// Derived alongside Run metrics. Missing after deserialization until
    /// replay rebuilds the per-session context owners.
    #[doc(hidden)]
    #[serde(skip)]
    pub metric_context_index: Option<MetricContextIndex>,
}

impl Snapshot {
    /// Only Direct opts out of dependency scheduling. A draft with no
    /// nodes or no explicit workspace choices is still a graph.
    pub(crate) fn planner_workspaces(&self) -> bool {
        !self.is_direct()
    }

    /// Shared results have no commit. A sealed commit remains private until
    /// a completed publication names it, regardless of the Run's current phase.
    pub(crate) fn needs_writeback(&self, head: &str) -> bool {
        !head.is_empty() && !self.published_heads.iter().any(|published| published == head)
    }

    /// A handoff can finish while unrelated workers still owe results.
    /// Only the heads on its frozen receipt can count towards final delivery.
    pub(crate) fn results_covered_by(&self, receipt: &[String]) -> bool {
        self.pending_feedback.is_empty() && self.nodes.values().all(|node| {
            node.status == "completed"
                && node.head.as_ref().is_none_or(|head| {
                    !self.needs_writeback(head) || receipt.contains(head)
                })
        })
    }

    /// The batch flag is not an execution's binding in a mixed group. Use
    /// the workspace recorded at admission, not a possibly revised graph.
    pub(crate) fn execution_in_source(&self, execution: &Execution) -> bool {
        self.planner_workspaces()
            && self.config.as_ref().is_some_and(|config| {
                crate::path_identity::same_path(
                    std::path::Path::new(&execution.worktree),
                    std::path::Path::new(&config.repository),
                )
            })
    }

    pub(crate) fn is_standalone(&self, execution: &Execution) -> bool {
        self.standalone_execution_ids.contains(&execution.id)
    }

    pub(crate) fn latest_attempt(&self, node: &str) -> Option<&Execution> {
        self.executions.iter().rev().find(|execution| {
            execution.node == node && !self.superseded_execution_ids.contains(&execution.id)
        })
    }

    /// Pi keeps a session in its first attempt's directory, even after
    /// supersession. A new, not-yet-recorded session owns its own directory.
    pub(crate) fn node_session_origin<'a>(&'a self, execution: &'a Execution) -> &'a Execution {
        self.executions
            .iter()
            .find(|e| e.node == execution.node && e.session_id == execution.session_id)
            .unwrap_or(execution)
    }

    /// Read the latest edit for this node, not the latest edit matching
    /// a particular execution: a newer binding must never be skipped.
    pub(crate) fn pending_node_edit(&self, node: &str) -> Option<&EventKind> {
        self.nodes.get(node)?.edit_execution_id.as_ref()?;
        self.events.iter().rev().find_map(|event| match &event.kind {
            edit @ EventKind::ConversationEdited { target, .. } if target == node => Some(edit),
            _ => None,
        })
    }

    /// A pending edit supersedes runnable attempts but retains permission to
    /// write exactly one session. A broken binding cannot authorize a fallback.
    pub(crate) fn node_edit_writer(&self, node: &str) -> Option<&Execution> {
        let id = match self.nodes.get(node)?.edit_execution_id.as_deref() {
            None => return self.latest_attempt(node),
            Some("") => return None,
            Some(id) => id,
        };
        // Read-only projections can omit events. In a full Run the newest
        // receipt must agree with the projected binding, including on restart.
        if let Some(EventKind::ConversationEdited {
            writer_execution_id,
            from_execution_id,
            ..
        }) = self.pending_node_edit(node)
        {
            if writer_execution_id.as_ref().unwrap_or(from_execution_id) != id {
                return None;
            }
        }
        self.executions.iter().find(|e| e.id == id && e.node == node)
    }

    pub(crate) fn stale_node_attempt(&self, execution: &Execution) -> bool {
        self.superseded_execution_ids.contains(&execution.id)
            || self.nodes.get(&execution.node).is_some_and(|node| execution.revision != node.revision)
    }

    /// Reconcile the committed graph independently of who authored the edit.
    /// Approval gates dispatch, not the validity of retained work.
    fn apply_graph_revision(&mut self, graph: Option<&Graph>, invalidated: &[String], source_head: Option<&str>) {
        if let Some(head) = source_head.filter(|head| !head.is_empty()) {
            self.latest_source_base = head.into();
        }
        self.preview_graph = None;
        let changed = graph.is_some_and(|next| self.graph != *next);
        if let Some(graph) = graph {
            if changed {
                self.graph = graph.clone();
            }
            if changed || self.plan.is_none() {
                self.plan = crate::compiler::compile(graph, true).ok();
            }
            let ids: BTreeSet<_> = graph.nodes.iter().map(|n| n.id.as_str()).collect();
            let mut removed = Vec::new();
            self.nodes.retain(|id, _| {
                let keep = ids.contains(id.as_str());
                if !keep {
                    removed.push(id.clone());
                }
                keep
            });
            for name in &removed {
                for execution in &self.executions {
                    if execution.node == *name
                        && !self.superseded_execution_ids.contains(&execution.id)
                    {
                        self.superseded_execution_ids.push(execution.id.clone());
                    }
                }
            }
            for node in &graph.nodes {
                self.nodes.entry(node.id.clone()).or_default();
            }
            if !self.feedback_counts.is_empty() {
                let keys: BTreeSet<_> = graph.edges.iter().filter(|e| e.feedback)
                    .map(|e| feedback_key(&e.from, &e.to)).collect();
                self.feedback_counts.retain(|key, _| keys.contains(key));
            }
        }
        for name in invalidated {
            for execution in &self.executions {
                if execution.node == *name && !self.superseded_execution_ids.contains(&execution.id) {
                    self.superseded_execution_ids.push(execution.id.clone());
                }
            }
            let Some(node) = self.nodes.get_mut(name) else {
                continue;
            };
            let was_failed_or_blocked = matches!(node.status.as_str(), "failed" | "blocked");
            node.status = node.invalidated_status().into();
            node.head = None;
            node.result = None;
            node.error = None;
            node.invalidate_turn(name, &self.executions, &mut self.feedback_counts);
            node.baseline_head = None;
            if node.status == "dirty" || was_failed_or_blocked { node.revision += 1; }
        }
        if changed {
            self.reconcile_feedback_inputs();
        }
        if !self.approved() {
            self.lifecycle.advance(Transition::Draft { empty: self.graph.nodes.is_empty() });
        } else if changed {
            self.publication = None;
            self.lifecycle.advance(Transition::Schedule { standalone: false });
        }
    }

    /// A worker's input may be a private dependency, not the source.
    pub fn publication_base(&self) -> &str {
        if self.base.is_empty() { &self.latest_source_base } else { &self.base }
    }

    /// Passive additions do not change the recovery mode of their node. Use
    /// durable event identity to distinguish queued messages from follow-ups.
    pub(crate) fn node_has_pending_followup(&self, name: &str) -> bool {
        self.nodes.get(name).is_some_and(|node| node.pending_messages.iter().any(|message| {
            !self.events.iter().any(|event| event.sequence == message.sequence
                && matches!(&event.kind, EventKind::NodeMessaged { node, queued: true, .. } if node == name))
        }))
    }

    /// Only current repairs retain the private results they consume.
    pub(crate) fn resolved_feedback_sender_ids(&self) -> BTreeSet<&str> {
        self.nodes.values()
            .flat_map(|node| node.feedback_inputs.keys().map(String::as_str))
            .collect()
    }

    /// Current undelivered private node commits eligible for batch handoff:
    /// each completed node's latest non-superseded completed execution (never
    /// older pre-followup commits or non-sender descendants invalidated by
    /// feedback), plus resolved feedback senders whose commits have not yet
    /// been published.
    pub(crate) fn undelivered_private_heads(
        &self,
        scope: Option<&BTreeSet<String>>,
        repository: Option<&std::path::Path>,
    ) -> BTreeSet<String> {
        self.undelivered_private_heads_matching(repository, |execution| {
            scope.is_none_or(|ids| ids.contains(&execution.node))
        })
    }

    /// Select by the latest attempt, not just the node ID: a standalone turn
    /// can be delivered independently of the node's original branch.
    pub(crate) fn undelivered_private_heads_matching(
        &self,
        repository: Option<&std::path::Path>,
        in_scope: impl Fn(&Execution) -> bool,
    ) -> BTreeSet<String> {
        let feedback_senders = self.resolved_feedback_sender_ids();
        let mut heads = BTreeSet::new();
        let mut seen = BTreeSet::new();
        for execution in self.executions.iter().rev() {
            let name = &execution.node;
            if execution.status != "completed"
                || self.superseded_execution_ids.contains(&execution.id)
                || !seen.insert(name)
                || !in_scope(execution)
            {
                continue;
            }
            let Some(node) = self.nodes.get(name) else { continue };
            if node.status != "completed" && !feedback_senders.contains(execution.id.as_str()) {
                continue;
            }
            let Some(head) = execution.after.as_ref().filter(|head| {
                self.needs_writeback(head)
            }) else { continue };
            if !repository.is_some_and(|repo| {
                crate::path_identity::same_path(std::path::Path::new(&execution.worktree), repo)
            }) {
                heads.insert(head.clone());
            }
        }
        heads
    }

    fn record_planning_turn(&mut self, planning: &PlanningSummary) {
        if !planning.planning_id.is_empty() {
            self.planning_turns
                .insert(planning.planning_id.clone(), planning.clone());
        }
    }

    /// Rebuild the per-turn Planning history after replaying persisted events.
    /// Checkpoints skip derived state, so events are the source of truth.
    pub(crate) fn rebuild_planning_turns(&mut self) {
        self.review_history.rebuild(&self.events);
        self.planning_turns.clear();
        // The last event for each turn wins. Clone only those summaries, not
        // every intermediate progress update. The displayed turn is a fallback.
        let newest_first = self.events.iter().rev().filter_map(Event::planning_summary);
        for planning in newest_first.chain(&self.planning) {
            if !planning.planning_id.is_empty() {
                self.planning_turns
                    .entry(planning.planning_id.clone())
                    .or_insert_with(|| planning.clone());
            }
        }
    }

    /// Only used when the app has no saved defaults. Internal execution
    /// limits for a Direct slot must never become preferences for future Runs.
    pub(crate) fn settings_seed(&self) -> Option<Config> {
        let config = self.config.as_ref()?;
        Some(if self.is_direct() {
            Config::default().with_direct_selection(config)
        } else {
            config.clone()
        })
    }

    /// Creation config overlaid with this conversation's saved model selection.
    /// Non-model settings and repository stay with the original configuration.
    pub fn effective_config(&self) -> Option<Config> {
        let mut config = self.config.clone()?;
        if let Some(models) = &self.model_config {
            config.model = models.model.clone();
            config.thinking_level = models.thinking_level.clone();
            config.role_models = models.role_models.clone();
        }
        Some(config)
    }

    fn recovery_is_idle(&self) -> bool {
        self.execution_admitted()
            // Between DAG dispatch and delivery there may be no live writer.
            // An unrelated failure must not turn Pause into a run-wide retry.
            && !(self.planner_workspaces() && self.scheduling_in_progress() && !self.paused)
            && self.phase != RunPhase::Completed
            && !self.phase.owns_publication()
            && !self
                .executions
                .iter()
                .chain(self.mergers.iter())
                .any(|execution| execution.status == "running")
            && !self.nodes.values().any(|node| node.status == "running")
    }

    pub fn can_resume_interrupted(&self) -> bool {
        self.recovery_is_idle() && !self.interrupted_nodes().is_empty()
    }

    /// Run-wide and per-node browser hints share one indexed recovery pass.
    pub(crate) fn recovery_hints(&self) -> (bool, BTreeSet<String>) {
        self.recovery_hints_for(self.activity_facts())
    }

    pub(crate) fn recovery_hints_for(
        &self, activity: RunActivityFacts,
    ) -> (bool, BTreeSet<String>) {
        recovery_hints::project(self, activity)
    }

    pub fn resumable_nodes(&self) -> BTreeSet<String> {
        self.recovery_hints().1
    }

    /// Controls and browser hints must authorize exactly the same attempts.
    pub fn can_resume_node(&self, name: &str) -> bool {
        self.recovery_hints().1.contains(name)
    }

    /// Direct has no graph-wide Resume button. Stop or crash recovery can
    /// pause its only task before Started, with no failed attempt to retry.
    pub(crate) fn paused_direct_task(&self) -> bool {
        self.is_direct()
            && self.paused
            && self.phase == RunPhase::Paused
            && self.graph.nodes.len() == 1
            && self.nodes.get("task").is_some_and(|node| {
                matches!(node.status.as_str(), "waiting" | "dirty")
            })
            && !self.activity_facts().has_active_executions()
    }

    /// Backend-owned recovery hint; neither a retry nor a completion claim.
    pub fn can_resume(&self) -> bool {
        self.recovery_hints().0
    }

    pub fn activity_facts(&self) -> RunActivityFacts {
        RunActivityFacts {
            planner_running: self.current_planning().is_some_and(|p| p.status.as_deref() == Some("running")),
            execution_running: self.executions.iter().rev().any(|e| e.status == "running"),
            node_running: self.nodes.values().any(|n| n.status == "running"),
            merger_running: self.mergers.iter().rev().any(|m| m.status == "running"),
            result_running: self.result_execution.as_ref().is_some_and(|e| e.status == "running"),
            publishing: self.phase.publishing(),
        }
    }

    /// Whether any execution can still publish. A display-only Planner draft
    /// must not replace the committed topology while that is true, so a
    /// provisional edit never passes for running work.
    pub fn has_live_work(&self) -> bool {
        self.phase.owns_publication()
            || matches!(self.phase, RunPhase::Running | RunPhase::Followup)
            || self
                .executions
                .iter()
                .any(|execution| execution.status == "running")
            || self.mergers.iter().any(|merger| merger.status == "running")
            || self
                .nodes
                .values()
                .any(|node| node.status == "running" || (self.execution_admitted() && node.status == "dirty"))
    }

    pub fn is_node_user_paused(&self, node: &str) -> bool {
        self.nodes.get(node).is_some_and(|n| n.is_user_paused())
    }

    pub fn is_node_failed(&self, node: &str) -> bool {
        self.nodes.get(node).is_some_and(|n| n.is_real_failure())
    }

    pub fn user_paused_nodes(&self) -> Vec<String> {
        self.nodes
            .iter()
            .filter(|(_, node)| node.is_user_paused())
            .map(|(name, _)| name.clone())
            .collect()
    }

    pub fn failed_nodes(&self) -> Vec<String> {
        self.nodes
            .iter()
            .filter(|(_, node)| node.is_real_failure())
            .map(|(name, _)| name.clone())
            .collect()
    }

}

pub fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecalledMessage {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub images: Option<Vec<ImageAttachment>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageAttachment {
    #[serde(default = "default_image_type")]
    pub r#type: String,
    #[serde(rename = "mimeType")]
    pub mime_type: String,
    pub data: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(rename = "originalPath", default, skip_serializing_if = "Option::is_none")]
    pub original_path: Option<String>,
}

pub(crate) fn has_message_content(text: &str, images: Option<&[ImageAttachment]>) -> bool {
    !text.trim().is_empty() || images.is_some_and(|items| !items.is_empty())
}

impl ImageAttachment {
    pub(crate) fn safe_filename(&self, index: usize) -> String {
        crate::attachment_mentions::safe_image_filename(self.name.as_deref(), &self.mime_type, index)
    }

    /// Serialize only the fields expected by Pi RPC / upstream vision providers,
    /// stripping internal preview references such as `originalPath`.
    pub fn rpc_value(&self) -> serde_json::Value {
        let mut map = serde_json::Map::new();
        map.insert("type".into(), serde_json::json!(self.r#type));
        map.insert("mimeType".into(), serde_json::json!(self.mime_type));
        map.insert("data".into(), serde_json::json!(self.data));
        if let Some(name) = &self.name {
            map.insert("name".into(), serde_json::json!(name));
        }
        serde_json::Value::Object(map)
    }

    pub fn rpc_payload(images: &[Self]) -> serde_json::Value {
        serde_json::Value::Array(images.iter().map(Self::rpc_value).collect())
    }
}

fn default_image_type() -> String {
    "image".to_string()
}

#[cfg(test)]
mod metrics_tests;
