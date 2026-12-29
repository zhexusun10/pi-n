//! Choose scheduling policy from the durable entry. Both strategies enter
//! the same admission transaction after selecting their eligible work.
pub(crate) mod batch;
pub(crate) mod dag;
pub(crate) mod feedback;
mod direct;

pub(crate) use direct::DirectStep;
use crate::model::{RunPhase, Snapshot};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum DispatchMode {
    Normal,
    DeferPublication,
    PublicationOnly,
}

#[derive(Debug, PartialEq)]
pub(crate) enum ExecutionStrategy {
    Wait,
    Direct(DirectStep),
    Dag,
}

impl ExecutionStrategy {
    pub(crate) fn select(state: &Snapshot, mode: DispatchMode) -> Self {
        if !state.execution_admitted() || state.paused || state.stop_requested
            || state.phase == RunPhase::Completed
        {
            return Self::Wait;
        }
        if state.is_direct() {
            return direct::next(state).map_or(Self::Wait, Self::Direct);
        }
        if state.result_writer_active() || state.phase == RunPhase::PublicationFailed
            || (mode == DispatchMode::PublicationOnly && !state.scheduling_in_progress())
        {
            return Self::Wait;
        }
        Self::Dag
    }
}

#[cfg(test)]
mod dispatch_tests;
