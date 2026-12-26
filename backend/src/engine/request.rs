//! Role policy, model selection and borrowed turn input. A request holds no worker or lease.
use crate::model::Config;
use std::path::Path;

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
    pub(super) fn tool_args(self, planner_write_tools: bool, requested: Option<&str>) -> Vec<&str> {
        match (self, requested) {
            (_, Some(tools)) if tools.trim().is_empty() => vec!["--no-tools"],
            (Self::Planner, _) if !planner_write_tools => vec!["--exclude-tools", "write,edit"],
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

/// The caller owns the original text and whether a slash is literal. Only the
/// RPC mailbox encodes those fields, after the execution transport is chosen.
#[derive(Clone, Copy)]
pub struct PiPrompt<'a> {
    pub text: &'a str,
    pub literal_slash: bool,
}

impl<'a> From<&'a str> for PiPrompt<'a> {
    fn from(text: &'a str) -> Self {
        Self {
            text,
            literal_slash: false,
        }
    }
}

pub struct PiRequest<'request> {
    pub role: PiRole,
    pub config: &'request Config,
    pub cwd: &'request Path,
    pub task: PiPrompt<'request>,
    pub session_dir: &'request Path,
    pub extension: Option<&'request Path>,
    /// Optional Node tool selection. An empty list disables tools for any role.
    pub tools: Option<&'request str>,
    pub session_id: Option<&'request str>,
    pub extra_args: Vec<&'request str>,
    pub environment: Vec<(&'request str, String)>,
    /// Appended to Pi's default prompt for Merger; replaces it for other roles.
    pub system_prompt: Option<&'request str>,
    pub images: Option<&'request [crate::model::ImageAttachment]>,
}

impl PiRequest<'_> {
    pub(super) fn binding(&self, name: &str) -> Option<&str> {
        self.environment
            .iter()
            .find(|(key, _)| *key == name)
            .map(|(_, value)| value.as_str())
            .filter(|value| !value.is_empty())
    }
}
