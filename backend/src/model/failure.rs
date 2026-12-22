//! Classify unstructured provider/legacy failures once, at the event boundary.
//! The durable kind, not localized display text, drives replay and recovery.
use super::{is_credential_error, is_interrupted_error, is_transport_error};
use serde::{Deserialize, Serialize};

const UPSTREAM_BLOCKED: &str = "Required upstream branch failed or is blocked";

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureKind {
    UserPaused,
    UserStopped,
    HostInterrupted,
    ProcessInterrupted,
    WorkspaceDisk,
    Authentication,
    Transport,
    SessionStart,
    WorkspaceConflict,
    UpstreamBlocked,
    Persistence,
    Protocol,
    Unknown,
}

impl FailureKind {
    pub(crate) fn classify(message: &str) -> Self {
        if message == UPSTREAM_BLOCKED {
            Self::UpstreamBlocked
        } else if message.starts_with("Cannot persist Pi output:")
            || message.starts_with("Output writer ")
        {
            Self::Persistence
        } else if message.starts_with("Application stopped during this execution") {
            Self::HostInterrupted
        } else if message.starts_with("Cannot resume node session")
            || message.starts_with("Cannot open node session")
        {
            Self::SessionStart
        } else if message.contains("Workspace composition blocked")
            || message.contains("Workspace composition failed")
            || message.contains("Merger:")
        {
            Self::WorkspaceConflict
        } else if is_interrupted_error(message) {
            Self::ProcessInterrupted
        } else if is_credential_error(message) {
            Self::Authentication
        } else if is_transport_error(message) {
            Self::Transport
        } else {
            Self::Unknown
        }
    }

    pub(crate) fn interrupted(self) -> bool {
        matches!(
            self,
            Self::UserPaused
                | Self::UserStopped
                | Self::HostInterrupted
                | Self::ProcessInterrupted
                | Self::WorkspaceDisk
        )
    }

    pub(crate) fn resumable(self) -> bool {
        self.interrupted() || matches!(self, Self::Authentication | Self::Transport)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ExecutionFailure {
    error: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    failure_kind: Option<FailureKind>,
    /// Only an in-place, blocked follow-up can retain a writer at failure.
    /// A legacy failure or a failed read cannot authorize a later tip edit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    preflight_writer_seal: Option<[u8; 20]>,
}

impl ExecutionFailure {
    pub(crate) fn upstream_blocked() -> Self {
        Self::new(FailureKind::UpstreamBlocked, UPSTREAM_BLOCKED)
    }

    pub(crate) fn new(kind: FailureKind, message: impl Into<String>) -> Self {
        Self {
            failure_kind: Some(kind),
            preflight_writer_seal: None,
            error: message.into(),
        }
    }

    pub(crate) fn preflight_conflict(message: String, seal: Option<[u8; 20]>) -> Self {
        Self {
            preflight_writer_seal: seal,
            ..Self::new(FailureKind::WorkspaceConflict, message)
        }
    }

    // The seal identifies a file, not the reason a launch stopped. Never
    // infer edit authority from the display text of an untyped failure.
    pub(crate) fn blocked_writer_seal(&self) -> Option<&[u8; 20]> {
        match self.failure_kind {
            Some(FailureKind::WorkspaceConflict) => self.preflight_writer_seal.as_ref(),
            _ => None,
        }
    }

    pub fn kind(&self) -> FailureKind {
        self.failure_kind
            .unwrap_or_else(|| FailureKind::classify(&self.error))
    }
    // Only a recorded cause can authorize returning queued input. Legacy
    // diagnostics may be classified for display, never as proof of a user stop.
    pub(crate) fn user_interrupted(&self) -> bool {
        matches!(self.failure_kind, Some(FailureKind::UserPaused | FailureKind::UserStopped))
    }
    pub fn as_str(&self) -> &str {
        &self.error
    }
    pub(crate) fn into_message(self) -> String {
        self.error
    }
}

impl std::fmt::Display for ExecutionFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.error)
    }
}

impl From<String> for ExecutionFailure {
    fn from(message: String) -> Self {
        Self::new(FailureKind::classify(&message), message)
    }
}
impl From<&str> for ExecutionFailure {
    fn from(message: &str) -> Self {
        Self::from(message.to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::EventKind;
    #[test]
    fn runtime_pipeline_failure_kind_survives_localization_and_reads_old_events() {
        let mut value = serde_json::json!({"type":"failed","node":"x","execution_id":"a","error":"unauthorized"});
        let decode = |v| match serde_json::from_value(v).unwrap() {
            EventKind::Failed { error, .. } => error.kind(),
            _ => unreachable!(),
        };
        assert_eq!(decode(value.clone()), FailureKind::Authentication);
        value["failure_kind"] = "user_paused".into();
        let event: EventKind = serde_json::from_value(value).unwrap();
        let payload = serde_json::to_value(&event).unwrap();
        assert_eq!(payload["error"], "unauthorized");
        assert_eq!(decode(payload), FailureKind::UserPaused);

        let block = EventKind::Blocked {
            node: "child".into(),
            error: ExecutionFailure::upstream_blocked(),
        };
        let mut value = serde_json::to_value(block).unwrap();
        assert_eq!(value["failure_kind"], "upstream_blocked");
        value["error"] = "上游任务失败".into();
        let blocked_kind = |v| match serde_json::from_value(v).unwrap() {
            EventKind::Blocked { error, .. } => error.kind(),
            _ => unreachable!(),
        };
        assert_eq!(blocked_kind(value), FailureKind::UpstreamBlocked);
        let legacy = serde_json::json!({"type":"blocked","node":"child","error":UPSTREAM_BLOCKED});
        assert_eq!(blocked_kind(legacy), FailureKind::UpstreamBlocked);
    }
}
