//! Provider diagnostics are classified before the failure event is written.
//! Local failures must never acquire recovery authority from their wording.
//! The durable kind, not localized display text, drives replay and recovery.
use serde::{Deserialize, Serialize};

const UPSTREAM_BLOCKED: &str = "Required upstream branch failed or is blocked";

wire_enum! {
    #[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize, ts_rs::TS)]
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
        /// Admission stopped before Started. No attempt owns this block.
        Admission,
        UpstreamBlocked,
        Persistence,
        Protocol,
        Unknown,
    }
}

impl super::NodeState {
    pub(crate) fn failure(&self) -> Option<FailureKind> {
        matches!(self.status.as_str(), "failed" | "blocked")
            .then(|| self.failure_kind.unwrap_or(FailureKind::Unknown))
    }
}

impl FailureKind {
    fn provider(message: &str) -> Self {
        if is_credential_error(message) {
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
    failure_kind: FailureKind,
    /// Pin the writer for a tip edit only when failure preceded delivery.
    /// A failed read can defer retry, but cannot authorize a tip edit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    preflight_writer_seal: Option<[u8; 20]>,
    /// The RPC signal is provisional. Only the runtime can turn it into
    /// durable recovery evidence after checking the output and Pi writer.
    #[serde(skip)]
    pub(crate) prompt_rejected: bool,
    /// Keep claims pending until admission rechecks the Pi append window.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) input_pending: bool,
    /// The pause won publication, not termination. A worker that returned
    /// normally cannot prove a queue interruption.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    completion_discarded: bool,
}

impl ExecutionFailure {
    pub(crate) fn upstream_blocked() -> Self {
        Self::new(FailureKind::UpstreamBlocked, UPSTREAM_BLOCKED)
    }

    // Pi can still supply an unstructured provider failure. It is not proof of
    // a local stop, session-open failure, persistence fault or blocked checkout.
    pub(crate) fn provider(message: String) -> Self {
        Self::new(FailureKind::provider(&message), message)
    }

    /// Only the negative response to the dispatch RPC has this meaning.
    /// An assistant error with identical text is not a prompt rejection.
    pub(crate) fn rejected_prompt(message: String) -> Self {
        Self { prompt_rejected: true, ..Self::provider(message) }
    }

    pub(crate) fn settle_input(&mut self, pending: bool, seal: Option<[u8; 20]>) {
        self.prompt_rejected = false;
        self.input_pending = pending;
        self.preflight_writer_seal = seal;
    }

    pub(crate) fn pending_writer_seal(&self) -> Option<&[u8; 20]> {
        self.preflight_writer_seal.as_ref().filter(|_| self.input_pending)
    }

    pub fn new(kind: FailureKind, message: impl Into<String>) -> Self {
        Self {
            failure_kind: kind,
            preflight_writer_seal: None,
            prompt_rejected: false,
            input_pending: false,
            completion_discarded: false,
            error: message.into(),
        }
    }

    pub(crate) fn unpublished_completion() -> Self {
        Self {
            completion_discarded: true,
            ..Self::new(FailureKind::UserPaused, "执行已返回，但暂停请求先提交；本次结果未发布。")
        }
    }

    // The seal identifies a file, not the reason a launch stopped. Never
    // infer edit authority from the display text of an untyped failure.
    pub(crate) fn blocked_writer_seal(&self) -> Option<&[u8; 20]> {
        match self.failure_kind {
            FailureKind::WorkspaceConflict => self.preflight_writer_seal.as_ref(),
            _ => None,
        }
    }

    pub fn kind(&self) -> FailureKind {
        self.failure_kind
    }

    pub(crate) fn user_interrupted(&self) -> bool {
        !self.completion_discarded && matches!(
            self.failure_kind,
            FailureKind::UserPaused | FailureKind::UserStopped
        )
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

impl std::error::Error for ExecutionFailure {}

impl From<String> for ExecutionFailure {
    fn from(message: String) -> Self {
        Self::new(FailureKind::Unknown, message)
    }
}
impl From<&str> for ExecutionFailure {
    fn from(message: &str) -> Self {
        Self::from(message.to_owned())
    }
}

/// Credential failures live outside the Run: the task and its session are
/// untouched, only the Provider authorization changed. Re-authenticating in
/// Settings is the fix, so an explicit Continue may resume the same session
/// instead of requiring a fabricated user instruction. Ordinary task failures
/// are deliberately excluded: they keep requiring an intervention or a
/// changed Node Agent model selection.
fn is_credential_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("oauth refresh failed")
        || lower.contains("oauth refresh returned a token that expires too soon")
        || lower.contains("oauth auth derivation failed")
        || lower.contains("credential store read failed")
        || lower.contains("credential store modify failed")
        // A credential that cannot be encoded into an HTTP header fails before
        // the provider request leaves the process. Re-entering the key fixes it.
        || lower.contains("cannot convert argument to a bytestring because the character")
        || lower.starts_with("no api key found for ")
        || lower.contains("api key auth failed")
        || lower.contains("provider is not configured")
        || lower.contains("invalid_grant")
        || lower.contains("invalid_token")
        || lower.contains("not authenticated")
        || lower.contains("unauthenticated")
        || lower.contains("authentication failed")
        || lower.contains("unauthorized")
}

/// Provider transport failures (DNS/TCP/TLS/socket/proxy) end the turn before
/// the task or its Pi session changed. Pi has already spent its automatic retry
/// budget, so an explicit Continue may resume the unfinished turn instead of
/// demanding a fabricated intervention message. Permanent or deterministic
/// causes are deliberately excluded so Continue cannot loop on an unchanged
/// failure: certificate validation, authentication, quota and context overflow
/// keep their ordinary-failure or dedicated recovery paths.
fn is_transport_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    if is_credential_error(error)
        || lower.contains("certificate")
        || lower.contains("cert_")
        || lower.contains("x509")
        || lower.contains("unable to verify")
        || lower.contains("context length")
        || lower.contains("context_length")
        || lower.contains("context window")
        || lower.contains("maximum context")
        || lower.contains("insufficient balance")
        || lower.contains("quota")
    {
        return false;
    }
    lower.starts_with("connection error")
        || lower.contains("connection reset")
        || lower.contains("connection refused")
        || lower.contains("connection lost")
        || lower.contains("connection closed")
        || lower.contains("client network socket disconnected")
        || lower.contains("peer connection was lost")
        || lower.contains("socket hang up")
        || lower.contains("socket connection was closed")
        || lower.contains("network error")
        || lower.contains("fetch failed")
        || lower.contains("failed to fetch")
        || lower.contains("tls handshake failed")
        || lower.contains("ssl handshake failed")
        || lower.contains("premature close")
        || lower.contains("unexpected eof")
        || lower.contains("econnreset")
        || lower.contains("econnrefused")
        || lower.contains("econnaborted")
        || lower.contains("etimedout")
        || lower.contains("enotfound")
        || lower.contains("eai_again")
        || lower.contains("und_err_")
        || lower.contains("err_network_changed")
        || lower.contains("err_http2_")
        || lower.contains("err_stream_")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::EventKind;

    #[test]
    fn transport_recovery_classification_stays_narrow() {
        for error in [
            "Connection error.",
            "Connection error. This may be caused by passing an undici dispatcher",
            "read ECONNRESET",
            "socket hang up",
            "fetch failed",
            "TLS handshake failed: stream closed",
        ] {
            assert!(is_transport_error(error), "{error}");
            assert!(!ExecutionFailure::provider(error.into()).kind().interrupted(), "{error}");
        }
        for error in [
            "Provider quota exhausted",
            "boom",
            "user paused",
            "application stopped during this execution",
            "Authentication failed",
            "OAuth refresh failed for openai: invalid_grant",
            "context length exceeded",
            "context_length_exceeded",
            "TLS handshake failed: certificate has expired",
            "insufficient balance",
        ] {
            assert!(!is_transport_error(error), "{error}");
        }
    }

    #[test]
    fn credential_recovery_classification_stays_narrow() {
        for error in [
            "OAuth refresh failed for openai: OpenAI OAuth token request failed (400): { \"error\": \"invalid_grant\" }",
            "OAuth refresh returned a token that expires too soon for openai",
            "Credential store read failed for openai",
            "API key auth failed for provider openai",
            "Provider is not configured: openai",
            "No API key found for openai-codex.\n\nUse /login to log into a provider",
            "Cannot convert argument to a ByteString because the character at index 45 has a value of 19978 which is greater than 255.",
        ] {
            assert!(is_credential_error(error), "{error}");
            assert!(!ExecutionFailure::provider(error.into()).kind().interrupted(), "{error}");
        }
        for error in [
            "Provider quota exhausted",
            "Pi exited with exit code: 1",
            "boom",
            "user paused",
            "application stopped during this execution",
        ] {
            assert!(!is_credential_error(error), "{error}");
        }
    }

    #[test]
    fn missing_failure_causes_are_rejected_and_provider_text_has_no_local_authority() {
        for (message, expected) in [
            (
                "Workspace composition blocked: Merger failed: conflict",
                FailureKind::WorkspaceConflict,
            ),
            ("Output writer unavailable", FailureKind::Persistence),
            ("Cannot resume node session", FailureKind::SessionStart),
            (
                "Application stopped during this execution",
                FailureKind::HostInterrupted,
            ),
            (
                "Pi exited with exit code: 130",
                FailureKind::ProcessInterrupted,
            ),
            (UPSTREAM_BLOCKED, FailureKind::UpstreamBlocked),
        ] {
            assert!(serde_json::from_value::<ExecutionFailure>(serde_json::json!({"error": message})).is_err());
            let recorded = ExecutionFailure::new(expected, message);
            assert_eq!(recorded.kind(), expected);
            assert_eq!(
                ExecutionFailure::provider(message.into()).kind(),
                FailureKind::Unknown
            );
            let local = ExecutionFailure::from(message);
            let recorded = serde_json::to_value(local).unwrap();
            assert_eq!(recorded["error"], message);
            assert_eq!(recorded["failure_kind"], "unknown");
        }
        assert_eq!(
            ExecutionFailure::provider("unauthorized".into()).kind(),
            FailureKind::Authentication
        );
        assert_eq!(
            ExecutionFailure::provider("ECONNRESET".into()).kind(),
            FailureKind::Transport
        );
        assert_eq!(
            ExecutionFailure::from("ECONNRESET").kind(),
            FailureKind::Unknown
        );
    }

    #[test]
    fn runtime_pipeline_failure_kind_survives_localization_and_rejects_untyped_events() {
        let mut value = serde_json::json!({"type":"failed","node":"x","execution_id":"a","error":"unauthorized"});
        let decode = |v| match serde_json::from_value(v).unwrap() {
            EventKind::Failed { error, .. } => error.kind(),
            _ => unreachable!(),
        };
        assert!(serde_json::from_value::<EventKind>(value.clone()).is_err());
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
        assert!(serde_json::from_value::<EventKind>(legacy).is_err());
    }
}
