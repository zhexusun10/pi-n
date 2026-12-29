//! A publication attempt can fail or be retired. Delivered heads remain
//! evidence even after cleanup removes their internal Git objects.
use super::*;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PublishedState {
    /// Internal Git result. Files-only publication leaves the user's HEAD intact.
    #[serde(rename = "publishedHead", default)]
    pub head: Option<String>,
    #[serde(rename = "publishedHeads", default, skip_serializing_if = "Vec::is_empty")]
    pub heads: Vec<String>,
    #[serde(rename = "publishedResult", default, skip_serializing_if = "Option::is_none")]
    pub result: Option<ResultDescriptor>,
    #[serde(rename = "resultExecution", default, skip_serializing_if = "Option::is_none")]
    pub execution: Option<ResultExecution>,
}

impl PublishedState {
    pub(crate) fn needs_writeback(&self, head: &str) -> bool {
        !head.is_empty() && !self.heads.iter().any(|published| published == head)
    }

    pub(super) fn complete(&mut self, head: &str, attempt: Option<&mut Publication>, timestamp: u64) {
        self.head = Some(head.to_owned());
        let Some(attempt) = attempt else { return };
        for delivered in &attempt.heads {
            if !self.heads.contains(delivered) {
                self.heads.push(delivered.clone());
            }
        }
        attempt.status = "completed".into();
        attempt.head = self.head.clone();
        attempt.completed_at = Some(timestamp);
        attempt.error = None;
    }
}
