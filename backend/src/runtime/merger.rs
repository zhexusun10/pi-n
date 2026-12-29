//! A terminal is a workspace handoff. If Stop wins the commit lock or
//! storing success fails, an inline caller cannot continue composition.
//! A standalone caller needs to know whether *any* terminal was saved.
use super::*;
use crate::graph_merge::{merger_terminal, MergerResult};

enum Commit {
    Saved,
    Replaced(ExecutionFailure),
}

impl Runtime {
    pub(crate) fn emit_inline_merger(&mut self, event: EventKind) -> Result<(), String> {
        match self.commit_merger_event(event)? {
            Commit::Saved => Ok(()),
            Commit::Replaced(error) => Err(error.into_message()),
        }
    }

    pub(crate) fn finish_merger(&mut self, id: &str, result: MergerResult) -> Result<(), String> {
        self.commit_merger_event(merger_terminal(id.to_owned(), result))
            .map(|_| ())
    }

    fn commit_merger_event(&mut self, event: EventKind) -> Result<Commit, String> {
        let (id, success) = match &event {
            EventKind::MergerFinished { execution_id, .. } => (execution_id.clone(), true),
            EventKind::MergerFailed { execution_id, .. } => (execution_id.clone(), false),
            _ => {
                // Only the execution's terminal releases its checkout.
                return self.emit(event).map(|_| Commit::Saved);
            }
        };
        if !self
            .state
            .mode.compile_view().mergers
            .iter()
            .any(|merger| merger.id == id && merger.status == "running")
        {
            return Err("Merger execution is no longer active".into());
        }
        // A late Stop can win after Git validation. Do not report that Pi
        // was killed, or replace a real provider/validation failure.
        let stopped = success && self.state.execution_stop_requests.contains(&id);
        let replacement = stopped.then(ExecutionFailure::unpublished_completion);
        let terminal = match &replacement {
            Some(error) => merger_terminal(id.clone(), Err(error.clone())),
            None => event,
        };
        if let Err(error) = self.emit(terminal) {
            // The success and its node recovery rolled back together.
            // If failure cannot be saved either, retain the writer fence.
            let failure = ExecutionFailure::new(FailureKind::Persistence, error);
            self.emit(merger_terminal(id, Err(failure.clone())))?;
            return Ok(Commit::Replaced(failure));
        }
        Ok(replacement.map_or(Commit::Saved, Commit::Replaced))
    }
}
