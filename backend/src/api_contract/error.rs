//! API failures have a code before they reach HTTP. The display text is opaque.
use super::ErrorCode;
use crate::model::{ExecutionFailure, FailureKind};
use std::fmt;

pub type ApiResult<T> = Result<T, ApiError>;

#[derive(Debug, Clone)]
pub struct ApiError {
    pub code: ErrorCode,
    pub message: String,
}

impl ErrorCode {
    pub fn status(self) -> u16 {
        match self {
            Self::RunNotFound | Self::NotFound => 404,
            Self::ProtocolMismatch => 415,
            Self::Conflict
            | Self::PlannerInactive
            | Self::OperationInProgress
            | Self::OperationOutcomeUnknown
            | Self::IdempotencyConflict => 409,
            Self::InternalError | Self::PlanningNotAdmitted => 500,
            Self::RunLookupBusy => 503,
            Self::CapacityExceeded => 429,
            Self::UnknownCommand | Self::InvalidRequest => 400,
        }
    }

    pub fn retryable(self) -> bool {
        matches!(
            self,
            Self::RunLookupBusy | Self::OperationInProgress | Self::CapacityExceeded
        )
    }
}

impl ApiError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidRequest, message)
    }
    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Conflict, message)
    }
    pub fn missing(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::NotFound, message)
    }
    pub fn internal(error: impl fmt::Display) -> Self {
        Self::new(ErrorCode::InternalError, error.to_string())
    }
    /// Only the admission boundary can certify that a server failure
    /// preceded dispatch. Preserve this evidence even in compact receipts.
    pub(crate) fn before_planning_admission(mut self) -> Self {
        if self.code == ErrorCode::InternalError {
            self.code = ErrorCode::PlanningNotAdmitted;
        }
        self
    }
    pub fn run_not_found() -> Self {
        Self::new(ErrorCode::RunNotFound, "Run not found")
    }
    pub fn lookup_busy() -> Self {
        Self::new(
            ErrorCode::RunLookupBusy,
            "Run lookup is busy; retry after the current workspace operation",
        )
    }
    pub fn planner_inactive() -> Self {
        Self::new(
            ErrorCode::PlannerInactive,
            "Planner is no longer accepting messages",
        )
    }
    pub fn unknown_command() -> Self {
        Self::new(ErrorCode::UnknownCommand, "Unknown command")
    }
}

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for ApiError {}

// Compatibility for non-HTTP callers of server helpers.
impl From<ApiError> for String {
    fn from(error: ApiError) -> Self {
        error.message
    }
}

// Legacy validation helpers return diagnostics, never protocol codes. In
// particular a diagnostic cannot authorize replay or declare a Run deleted.
impl From<String> for ApiError {
    fn from(message: String) -> Self {
        Self::invalid(message)
    }
}
impl From<&str> for ApiError {
    fn from(message: &str) -> Self {
        Self::invalid(message)
    }
}
impl<T> From<std::sync::PoisonError<T>> for ApiError {
    fn from(error: std::sync::PoisonError<T>) -> Self {
        Self::internal(error)
    }
}

impl From<ExecutionFailure> for ApiError {
    fn from(failure: ExecutionFailure) -> Self {
        let code = match failure.kind() {
            FailureKind::WorkspaceConflict
            | FailureKind::Admission
            | FailureKind::UpstreamBlocked
            | FailureKind::WorkspaceDisk
            | FailureKind::UserPaused
            | FailureKind::UserStopped => ErrorCode::Conflict,
            FailureKind::Authentication => ErrorCode::InvalidRequest,
            FailureKind::Persistence
            | FailureKind::Protocol
            | FailureKind::Transport
            | FailureKind::SessionStart
            | FailureKind::HostInterrupted
            | FailureKind::ProcessInterrupted
            | FailureKind::Unknown => ErrorCode::InternalError,
        };
        Self::new(code, failure.as_str())
    }
}
