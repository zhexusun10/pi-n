//! Role policy, model selection and borrowed turn input. A request holds no worker or lease.
use crate::model::{Config, DirectConfig, EnvironmentConfig, ExecutionConfig, RoleModelConfig};
use std::path::{Path, PathBuf};

mod sealed {
    pub trait Profile {}
}

/// A borrowed host input, with no conversion back to global preferences.
/// Planner retains its own settings. A dispatched graph node gets its frozen
/// workspace decision on ExecutionBinding, outside the execution profile.
pub trait PiConfig: sealed::Profile + Sync {
    fn repository(&self) -> &str;
    fn model(&self) -> &str;
    fn thinking_level(&self) -> &str;
    fn role_model(&self, key: &str) -> Option<&RoleModelConfig>;
    fn with_model(&self, model: String) -> Self where Self: Sized;

    fn environment(&self) -> Option<&EnvironmentConfig> { None }
    fn graph_isolation(&self) -> Option<bool> { None }
    fn planner_feedback(&self) -> Option<bool> { None }

    #[cfg(feature = "fixture")]
    fn engine(&self) -> &str;
    #[cfg(feature = "fixture")]
    fn pi_command(&self) -> &str;
    #[cfg(feature = "fixture")]
    fn pi_args(&self) -> &[String];
}

macro_rules! pi_profile {
    ($profile:ty $(, $extra:item)*) => {
        impl sealed::Profile for $profile {}
        impl PiConfig for $profile {
            fn repository(&self) -> &str { &self.repository }
            fn model(&self) -> &str { &self.model }
            fn thinking_level(&self) -> &str { &self.thinking_level }
            fn with_model(&self, model: String) -> Self { Self { model, ..self.clone() } }

            #[cfg(feature = "fixture")]
            fn engine(&self) -> &str { &self.engine }
            #[cfg(feature = "fixture")]
            fn pi_command(&self) -> &str { &self.pi_command }
            #[cfg(feature = "fixture")]
            fn pi_args(&self) -> &[String] { &self.pi_args }
            $($extra)*
        }
    };
}

pi_profile!(DirectConfig,
    fn role_model(&self, key: &str) -> Option<&RoleModelConfig> {
        if key != "nodeAgent" { return None; }
        self.role_models.as_ref()?.node_agent.as_ref()
    }
);
pi_profile!(ExecutionConfig,
    fn role_model(&self, key: &str) -> Option<&RoleModelConfig> { self.role_models.get(key) },
    fn environment(&self) -> Option<&EnvironmentConfig> { self.environment.as_ref() }
);
pi_profile!(Config,
    fn role_model(&self, key: &str) -> Option<&RoleModelConfig> { self.role_models.get(key) },
    fn environment(&self) -> Option<&EnvironmentConfig> { self.environment.as_ref() },
    fn graph_isolation(&self) -> Option<bool> { Some(self.isolated_workspaces_enabled) },
    fn planner_feedback(&self) -> Option<bool> { Some(self.feedback_enabled) }
);

/// Runtime agent identity, separate from Pi's model/settings role.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum AgentKind {
    Serial,
    Node,
}

impl AgentKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Serial => "serial",
            Self::Node => "node",
        }
    }
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum PiRole {
    Planner,
    NodeAgent,
    Merger,
}

impl PiRole {
    /// Pi resolves the loadout, including defaults, extension tools and MCP.
    /// Express role restrictions once, including for drafts promoted in place.
    pub(super) fn tool_args(self, requested: Option<&str>) -> Vec<&str> {
        match (self, requested) {
            (_, Some(tools)) if tools.trim().is_empty() => vec!["--no-tools"],
            (Self::Merger, _) => vec!["--tools", "read,write,bash,edit"],
            (Self::NodeAgent, Some(tools)) => vec!["--tools", tools],
            (Self::Planner, _) | (Self::NodeAgent, None) => vec![],
        }
    }

    pub fn name(&self) -> &'static str {
        match self {
            PiRole::Planner => "Planner",
            PiRole::NodeAgent => "NodeAgent",
            PiRole::Merger => "Merger",
        }
    }

    pub fn model_env_var(&self) -> &'static str {
        match self {
            PiRole::Planner => "PLANNER_MODEL",
            PiRole::NodeAgent => "NODE_AGENT_MODEL",
            PiRole::Merger => "MERGER_MODEL",
        }
    }

    pub fn thinking_env_var(&self) -> &'static str {
        match self {
            PiRole::Planner => "PLANNER_THINKING",
            PiRole::NodeAgent => "NODE_AGENT_THINKING",
            PiRole::Merger => "MERGER_THINKING",
        }
    }

    pub fn from_mode(mode: Option<&str>) -> Self {
        match mode {
            Some("planner") => PiRole::Planner,
            Some("merger") => PiRole::Merger,
            _ => PiRole::NodeAgent,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PiModelConfig {
    pub model: String,
    pub thinking: Option<String>,
}

impl PiModelConfig {
    pub fn resolve(role: PiRole, base_config: &dyn PiConfig) -> Self {
        let key = match role {
            PiRole::Planner => "planner",
            // Merger follows the effective Node Agent profile, including its
            // environment overrides, unless MERGER_MODEL / MERGER_THINKING win.
            PiRole::NodeAgent | PiRole::Merger => "nodeAgent",
        };
        let settings = base_config.role_model(key);
        let env_value = |key| {
            std::env::var(key)
                .ok()
                .filter(|value| !value.trim().is_empty())
        };
        let model = env_value(role.model_env_var())
            .or_else(|| {
                if role == PiRole::Merger {
                    env_value(PiRole::NodeAgent.model_env_var())
                } else {
                    None
                }
            })
            .or_else(|| {
                settings
                    .map(|value| value.model.clone())
                    .filter(|value| !value.trim().is_empty())
            })
            .unwrap_or_else(|| base_config.model().to_owned());
        let thinking = env_value(role.thinking_env_var())
            .or_else(|| {
                if role == PiRole::Merger {
                    env_value(PiRole::NodeAgent.thinking_env_var())
                } else {
                    None
                }
            })
            .or_else(|| settings.and_then(|value| value.thinking_level.clone()))
            .unwrap_or_else(|| base_config.thinking_level().to_owned());
        Self {
            model: model.trim().into(),
            thinking: Some(thinking),
        }
    }

    pub fn effective_config<C: PiConfig>(&self, base_config: &C) -> C {
        base_config.with_model(self.model.clone())
    }
}

use crate::execution_contract::ExecutionInput;

/// The host owns these identities even when a process is resumed in place.
/// Only the process adapter translates them into worker environment keys.
#[derive(Clone, Default)]
pub struct ExecutionBinding {
    pub run_id: Option<String>,
    pub execution_id: Option<String>,
    pub agent_kind: Option<AgentKind>,
    pub feedback_source: bool,
    /// Frozen Compile workspace policy. Direct never receives this option.
    pub isolated_workspaces_enabled: Option<bool>,
    pub data_root: Option<PathBuf>,
    pub git_dir: Option<PathBuf>,
    pub planner: Option<PlannerBinding>,
    #[cfg(any(test, feature = "fixture"))]
    pub test_environment: Vec<(&'static str, String)>,
}

#[derive(Clone, Default)]
pub struct PlannerBinding {
    pub revision_run_id: Option<String>,
    pub graph_path: PathBuf,
    pub unremovable_nodes: Vec<String>,
    pub rpc: Option<(String, String)>,
}

impl ExecutionBinding {
    pub(super) fn validate(&self, role: PiRole) -> Result<(), &'static str> {
        let revision = self.planner.as_ref().and_then(|planner| planner.revision_run_id.as_deref());
        if [self.run_id.as_deref(), self.execution_id.as_deref(), revision]
            .into_iter().flatten().any(|id| id.trim().is_empty())
        {
            return Err("Empty execution binding identity");
        }
        if (role != PiRole::Planner && self.planner.is_some())
            || (role == PiRole::Planner && self.execution_id.is_some())
            || (role != PiRole::NodeAgent && (self.agent_kind.is_some() || self.feedback_source))
            || (self.isolated_workspaces_enabled.is_some() && self.agent_kind != Some(AgentKind::Node))
            || (role != PiRole::Merger && self.git_dir.is_some())
        {
            return Err("Execution binding does not match its role");
        }
        Ok(())
    }
}

#[derive(Clone)]
pub struct PiRequest<'request> {
    pub role: PiRole,
    pub config: &'request dyn PiConfig,
    pub cwd: &'request Path,
    pub task: ExecutionInput<'request>,
    pub session_dir: &'request Path,
    pub extension: Option<&'request Path>,
    /// Optional Node tool selection. An empty list disables tools for any role.
    pub tools: Option<&'request str>,
    pub session_id: Option<&'request str>,
    pub thinking: Option<&'request str>,
    pub binding: ExecutionBinding,
    /// Appended to Pi's default prompt for Merger; replaces it for other roles.
    pub system_prompt: Option<&'request str>,
    pub images: Option<&'request [crate::model::ImageAttachment]>,
}
