//! One source writer. A retired attempt still occupies the slot until its
//! terminal event commits, even if an edit has already replaced its input.
use crate::model::{Node, NodePhase, RunPhase, Snapshot};

#[derive(Debug, PartialEq)]
pub(crate) enum DirectStep {
    Start(Node),
    Settle,
}

pub(super) fn next(state: &Snapshot) -> Option<DirectStep> {
    if state.executions.iter().rev().any(|attempt| attempt.status == "running") {
        return None;
    }
    match state.nodes.get("task")?.status {
        NodePhase::Waiting | NodePhase::Dirty => state.direct_node().map(DirectStep::Start),
        NodePhase::Completed | NodePhase::Failed | NodePhase::Blocked if state.phase != RunPhase::NeedsAttention => {
            Some(DirectStep::Settle)
        }
        _ => None,
    }
}
