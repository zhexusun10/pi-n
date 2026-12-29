//! Headless turns own execution, write-back and review, not just the first
//! delivered answer. Observe only the graph projection and settled outcome.
use super::*;

#[derive(Debug)]
pub(in crate::server) enum CompileError {
    PublicationFailed,
    ExecutionFailed(FailureKind),
    Stopped,
    Incomplete,
    Other(String),
}

impl<T: Into<String>> From<T> for CompileError {
    fn from(error: T) -> Self {
        Self::Other(error.into())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::server) enum CompilePhase {
    Execution,
    Delivery,
    Review,
    Completed,
    Cancelled,
    Failed,
}

#[derive(Debug, PartialEq, Eq)]
pub(in crate::server) struct CompileProgress {
    pub phase: CompilePhase,
    pub nodes: Vec<(String, String)>,
}

impl CompileProgress {
    /// A commit can change receipts, metrics or other private state without
    /// changing the public plan. Copy node strings only for a new frame.
    fn update(
        previous: &mut Option<Self>,
        state: &Snapshot,
        outcome: Option<&Result<(), CompileError>>,
    ) -> bool {
        if state.nodes.is_empty() {
            *previous = None;
            return false;
        }
        let activity = state.activity_facts();
        let phase = match outcome {
            Some(Ok(())) => CompilePhase::Completed,
            Some(Err(CompileError::Stopped)) => CompilePhase::Cancelled,
            Some(Err(_)) => CompilePhase::Failed,
            None if state.mode.compile_view().review_graph.is_some() => CompilePhase::Review,
            None if activity.publishing || activity.merger_running => CompilePhase::Delivery,
            None => CompilePhase::Execution,
        };
        let nodes = state.nodes.iter().map(|(id, node)| (id, node.status.as_str()));
        if previous.as_ref().is_some_and(|last| {
            last.phase == phase
                && nodes
                    .clone()
                    .eq(last.nodes.iter().map(|(id, status)| (id, status.as_str())))
        }) {
            return false;
        }
        let nodes = nodes
            .map(|(id, status)| (id.clone(), status.to_owned()))
            .collect();
        *previous = Some(Self { phase, nodes });
        true
    }
}

impl Service {
    pub(in crate::server) fn wait_for_compile(
        &self,
        owner: &str,
        cancelled: &AtomicBool,
        mut report: impl FnMut(&CompileProgress),
    ) -> Result<(), CompileError> {
        let mut progress = None;
        loop {
            let (observed, changed, outcome) = {
                let runtime = self.runtime.lock().map_err(|e| e.to_string())?;
                if runtime.state.run_id != owner {
                    return Err("Compile Run changed".into());
                }
                let observed = runtime.changes.observe();
                // A delivered graph can still enter review or another worker
                // batch. EOF changes the result, not the obligation to drain.
                let done =
                    !self.driving.load(Ordering::Acquire) && !self.planning.load(Ordering::Acquire);
                let outcome = done.then(|| {
                    if cancelled.load(Ordering::SeqCst) {
                        Err(CompileError::Stopped)
                    } else {
                        settled_result(&runtime.state)
                    }
                });
                let changed =
                    CompileProgress::update(&mut progress, &runtime.state, outcome.as_ref());
                (observed, changed, outcome)
            };
            if let Some(frame) = progress.as_ref().filter(|_| changed) {
                report(frame);
            }
            if let Some(outcome) = outcome {
                return outcome;
            }
            observed.wait();
        }
    }
}

pub(in crate::server) fn settled_result(state: &Snapshot) -> Result<(), CompileError> {
    let view = state.run_projection();
    let outcome = state.turn_outcome(view.activity);
    match outcome.status {
        TurnStatus::Completed => return Ok(()),
        TurnStatus::Stopped => return Err(CompileError::Stopped),
        TurnStatus::Failed if view.capabilities.retry_publication.allowed => {
            return Err(CompileError::PublicationFailed)
        }
        TurnStatus::Failed => Err(outcome
            .worker_failure
            .map(CompileError::ExecutionFailed)
            .unwrap_or_else(|| "Piⁿ Compile failed".into())),
        TurnStatus::Pending | TurnStatus::AwaitingApproval => Err(CompileError::Incomplete),
    }
}
