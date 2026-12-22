//! Distinguish a blocked composition from an ordinary preparation failure.
//! Neither Git nor the environment adapter needs to know about Run events.
#[derive(Debug)]
pub(crate) enum PreparationError {
    Conflict(String),
    Failed(String),
}

impl PreparationError {
    pub(crate) fn into_message(self) -> String {
        match self {
            Self::Conflict(message) | Self::Failed(message) => message,
        }
    }
}

impl From<String> for PreparationError {
    fn from(message: String) -> Self {
        Self::Failed(message)
    }
}

impl From<&str> for PreparationError {
    fn from(message: &str) -> Self {
        Self::Failed(message.to_owned())
    }
}

impl std::fmt::Display for PreparationError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Conflict(message) | Self::Failed(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for PreparationError {}
