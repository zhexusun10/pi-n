//! Role policy, model selection and borrowed turn input. A request holds no worker or lease.
use crate::model::Config;
use std::path::{Path, PathBuf};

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
    /// Only nodes (including Direct) grant Pi general project trust. Give the
    /// Planner's MCP loader just the selected root, never the fallback Home cwd.
    pub(super) fn bind_project(self, command: &mut std::process::Command, project: Option<&Path>) {
        let project = project.filter(|path| !path.as_os_str().is_empty());
        command.arg(if self == Self::NodeAgent && project.is_some() { "--approve" } else { "--no-approve" });
        if let (Self::Planner, Some(root)) = (self, project) {
            command.env("PI_N_PLANNER_MCP_ROOT", crate::native::host_path(root));
        }
    }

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
    pub fn resolve(role: PiRole, base_config: &Config) -> Self {
        let key = match role {
            PiRole::Planner => "planner",
            // Merger follows the effective Node Agent profile, including its
            // environment overrides, unless MERGER_MODEL / MERGER_THINKING win.
            PiRole::NodeAgent | PiRole::Merger => "nodeAgent",
        };
        let settings = base_config.role_models.get(key);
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
            .unwrap_or_else(|| base_config.model.clone());
        let thinking = env_value(role.thinking_env_var())
            .or_else(|| {
                if role == PiRole::Merger {
                    env_value(PiRole::NodeAgent.thinking_env_var())
                } else {
                    None
                }
            })
            .or_else(|| settings.and_then(|value| value.thinking_level.clone()))
            .unwrap_or_else(|| base_config.thinking_level.clone());
        Self {
            model: model.trim().into(),
            thinking: Some(thinking),
        }
    }

    pub fn effective_config(&self, base_config: &Config) -> Config {
        let mut cfg = base_config.clone();
        cfg.model = self.model.clone();
        cfg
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
    pub config: &'request Config,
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
