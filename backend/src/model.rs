pub use crate::environment_contract::EnvironmentConfig;
use crate::environment_contract::{CompositeResult, ResultDescriptor};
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
mod direct;
pub use direct::DirectState;
pub use lifecycle::{RunPhase, RunState, RunView};
use lifecycle::Transition;
mod outcome;
pub(crate) use outcome::{TurnOutcome, TurnStatus};
mod delivery;
mod failure;
mod feedback;
pub use feedback::FeedbackState;
mod published;
pub use published::PublishedState;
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
mod indexes;
pub use indexes::JournalIndexes;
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
    pub(crate) fn validate_direct_roles(&self) -> Result<(), String> {
        if self.role_models.keys().any(|role| role != "nodeAgent") {
            return Err("Unsupported model role in Direct conversation".into());
        }
        Ok(())
    }

    pub(crate) fn from_execution(config: &ExecutionConfig) -> Self {
        Self {
            model: config.model.clone(),
            thinking_level: config.thinking_level.clone(),
            role_models: config.role_models.clone(),
        }
    }

    pub(crate) fn validate(&self) -> Result<(), String> {
        validate_selection(&self.model, &self.thinking_level, &self.role_models)
    }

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
#[ts(rename = "Config")]
pub struct CompileConfig {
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
    fn from(config: Config) -> Self {
        Self::from(&config)
    }
}

impl From<ExecutionConfig> for DirectConfig {
    fn from(mut config: ExecutionConfig) -> Self {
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
        ExecutionConfig::from(config).into()
    }
}

impl Default for DirectConfig {
    fn default() -> Self {
        Self {
            repository: String::new(),
            model: String::new(),
            thinking_level: default_thinking_level(),
            role_models: Some(DirectRoles { node_agent: Some(default_node_role()) }),
            #[cfg(feature = "fixture")]
            engine: test_engine(),
            #[cfg(feature = "fixture")]
            pi_command: test_command(),
            #[cfg(feature = "fixture")]
            pi_args: test_args(),
        }
    }
}

/// The worker receives only execution data. Private checkout policy is
/// resolved by the DAG before a job is created. A source job has no
/// environment and a Direct conversation has no graph settings.
#[derive(Clone, Debug, Default)]
pub struct ExecutionConfig {
    pub repository: String,
    pub model: String,
    pub thinking_level: String,
    pub role_models: BTreeMap<String, RoleModelConfig>,
    pub environment: Option<EnvironmentConfig>,
    #[cfg(feature = "fixture")]
    pub engine: String,
    #[cfg(feature = "fixture")]
    pub pi_command: String,
    #[cfg(feature = "fixture")]
    pub pi_args: Vec<String>,
}

impl From<&DirectConfig> for ExecutionConfig {
    fn from(config: &DirectConfig) -> Self {
        Self {
            repository: config.repository.clone(),
            model: config.model.clone(),
            thinking_level: config.thinking_level.clone(),
            role_models: config.role_models.as_ref().and_then(|roles| roles.node_agent.clone())
                .map(|node| ("nodeAgent".to_owned(), node)).into_iter().collect(),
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

impl From<&CompileConfig> for ExecutionConfig {
    fn from(config: &CompileConfig) -> Self {
        Self {
            repository: config.repository.clone(),
            model: config.model.clone(),
            thinking_level: config.thinking_level.clone(),
            role_models: config.role_models.get("nodeAgent").cloned()
                .map(|node| ("nodeAgent".to_owned(), node)).into_iter().collect(),
            environment: config.environment.clone(),
            #[cfg(feature = "fixture")]
            engine: config.engine.clone(),
            #[cfg(feature = "fixture")]
            pi_command: config.pi_command.clone(),
            #[cfg(feature = "fixture")]
            pi_args: config.pi_args.clone(),
        }
    }
}

impl ExecutionConfig {
    pub fn node_agent_settings(&self) -> RoleModelConfig {
        node_agent_settings(&self.model, &self.thinking_level, &self.role_models)
    }

    pub(crate) fn validate_model_selection(&self) -> Result<(), String> {
        if self.role_models.keys().any(|role| role != "nodeAgent") {
            return Err("Unexpected model role in worker configuration".into());
        }
        validate_selection(&self.model, &self.thinking_level, &self.role_models)
    }

    fn apply_selection(&mut self, selection: &RunModelConfig) {
        self.model.clone_from(&selection.model);
        self.thinking_level.clone_from(&selection.thinking_level);
        self.role_models.clear();
        if let Some(settings) = selection.role_models.get("nodeAgent") {
            self.role_models.insert("nodeAgent".into(), settings.clone());
        }
    }
}

// Global preferences and the Compile request have the same V1 shape.
pub use CompileConfig as Config;

impl Default for CompileConfig {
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
    pub(crate) fn with_direct_selection(mut self, source: &ExecutionConfig) -> Self {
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
        validate_selection(&self.model, &self.thinking_level, &self.role_models)
    }
}

fn validate_selection(
    model: &str,
    thinking: &str,
    roles: &BTreeMap<String, RoleModelConfig>,
) -> Result<(), String> {
    if !Config::qualified(model)
        || roles
            .values()
            .any(|settings| !Config::qualified(&settings.model))
    {
        return Err("Model selection must include provider/model".into());
    }
    if !Config::THINKING_LEVELS.contains(&thinking) {
        return Err(format!(
            "Invalid default thinking level: {}",
            thinking
        ));
    }
    for (role, settings) in roles {
        if !ModelRole::accepts(role) {
            return Err(format!("Unknown model role: {role}"));
        }
        if let Some(level) = &settings.thinking_level {
            if !Config::THINKING_LEVELS.contains(&level.as_str()) {
                return Err(format!("Invalid {role} thinking level: {level}"));
            }
        }
    }
    Ok(())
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

fn default_node_role() -> RoleModelConfig {
    RoleModelConfig { model: String::new(), thinking_level: Some("high".into()) }
}

// Keep the Planner's budget independent when Node changes the shared settings.
fn default_role_models() -> BTreeMap<String, RoleModelConfig> {
    let planner = RoleModelConfig { model: String::new(), thinking_level: Some(default_thinking_level()) };
    [("planner".into(), planner), ("nodeAgent".into(), default_node_role())].into()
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

mod events;
pub(crate) use events::EntryCheck;
pub use events::{Event, EventKind};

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
    /// The opening user message belongs to the Run, independent of graph revisions.
    pub original_goal: String,
    /// Compile-only topology. Direct owns a single source slot and never
    /// constructs a dependency graph or a compiled plan during execution.
    pub graph: Graph,
    pub config: Option<CompileConfig>,
    #[serde(skip)]
    pub direct: Option<DirectState>,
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
    /// Reconstructed from event evidence at every full or checkpoint replay.
    #[serde(skip)]
    pub indexes: JournalIndexes,
    #[serde(flatten)]
    pub lifecycle: RunState,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub execution_stop_requests: Vec<String>,
    pub base: String,
    /// Most recent sealed source, independent of the approval-time base.
    pub latest_source_base: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_branch: Option<String>,
    #[serde(flatten)]
    pub published: PublishedState,
    #[serde(flatten)]
    pub feedback: FeedbackState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_baseline: Option<CompositeResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_policy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_metrics: Option<RunMetrics>,
    /// A separate ledger survives checkpoint replacement and never enters a fork.
    #[serde(skip)]
    pub warm_usage: BTreeMap<String, TokenUsage>,
}

impl Snapshot {
    /// Only Direct opts out of dependency scheduling. A draft with no
    /// nodes or no explicit workspace choices is still a graph.
    pub(crate) fn planner_workspaces(&self) -> bool {
        !self.is_direct()
    }

    /// A handoff can finish while unrelated workers still owe results.
    /// Only the heads on its frozen receipt can count towards final delivery.
    pub(crate) fn results_covered_by(&self, receipt: &[String]) -> bool {
        self.feedback.pending.is_empty() && self.nodes.values().all(|node| {
            node.status == "completed"
                && node.head.as_ref().is_none_or(|head| {
                    !self.published.needs_writeback(head) || receipt.contains(head)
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
            if !self.feedback.counts.is_empty() {
                let keys: BTreeSet<_> = graph.edges.iter().filter(|e| e.feedback)
                    .map(|e| feedback_key(&e.from, &e.to)).collect();
                self.feedback.counts.retain(|key, _| keys.contains(key));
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
            node.invalidate_turn(name, &self.executions, &mut self.feedback.counts);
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
                self.published.needs_writeback(head)
            }) else { continue };
            if !repository.is_some_and(|repo| {
                crate::path_identity::same_path(std::path::Path::new(&execution.worktree), repo)
            }) {
                heads.insert(head.clone());
            }
        }
        heads
    }

    pub(crate) fn settings_seed(&self) -> Option<Config> {
        if self.is_direct() {
            return self.execution_config().map(|config| Config::default().with_direct_selection(&config));
        }
        self.config.clone()
    }

    /// Compile and Planner callers alone can request graph settings.
    pub fn effective_config(&self) -> Option<CompileConfig> {
        if self.is_direct() { return None; }
        let mut config = self.config.clone()?;
        if let Some(models) = &self.model_config {
            config.model.clone_from(&models.model);
            config.thinking_level.clone_from(&models.thinking_level);
            config.role_models.clone_from(&models.role_models);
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
            && self.nodes.len() == 1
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
            result_running: self.published.execution.as_ref().is_some_and(|e| e.status == "running"),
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
