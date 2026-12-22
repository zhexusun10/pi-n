//! A source observation is not a retry policy. Only the reader knows whether
//! the operation that observed a change can still be repeated.
use std::fmt;

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum SourceError {
    Changed(String),
    LeaseBusy(String),
    Failed(String),
}

impl SourceError {
    pub(crate) fn into_message(self) -> String {
        match self {
            Self::Changed(message) | Self::LeaseBusy(message) | Self::Failed(message) => message,
        }
    }
}

impl fmt::Display for SourceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Changed(message) | Self::LeaseBusy(message) | Self::Failed(message) => {
                f.write_str(message)
            }
        }
    }
}

impl std::error::Error for SourceError {}

// A path, Git diagnostic, or arbitrary callback can contain any text. Only
// explicit observations may signal a change or a contended lease.
impl From<String> for SourceError {
    fn from(message: String) -> Self {
        Self::Failed(message)
    }
}

impl From<&str> for SourceError {
    fn from(message: &str) -> Self {
        Self::Failed(message.to_owned())
    }
}
