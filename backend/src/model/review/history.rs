//! Positions in Snapshot.events. Store no duplicated goals, images or outputs.
//! Append under the same projection ownership as the event itself. Rebuild
//! once from history on checkpoint restore.
use super::{Event, EventKind};
use std::{borrow::Cow, sync::OnceLock};

#[cfg(test)]
thread_local! {
    pub(super) static REPLAYED_EVENTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[derive(Debug, Clone, Default)]
pub struct ReviewHistory(OnceLock<Positions>);

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(in crate::model) struct Positions {
    count: usize,
    last: Option<i64>,
    pub admitted_claim: Option<usize>,
    pub(super) owner: Owner,
    pub failure: Option<usize>,
    pub pending_edit: Option<usize>,
    pub turn: crate::model::outcome::history::TurnHistory,
    pub draft: Option<usize>,
    pub graph: Option<usize>,
    pub scheduling: Option<usize>,
    pub recovery: Vec<usize>,
    pub(super) generation: i64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum Owner {
    #[default]
    None,
    Started(usize),
    Finished(usize),
}

impl Positions {
    fn observe(&mut self, events: &[Event], event: &Event) {
        use EventKind::*;
        let index = events.len();
        self.count = index + 1;
        self.last = Some(event.sequence);
        if event.changes_draft() {
            self.draft = Some(index);
        }
        if event.changes_graph() {
            self.graph = Some(index);
        }
        // A partial prefix is recovery evidence, not a new reply.
        if matches!(event.kind, Started { .. } | Prepared { .. } | Failed { .. }
            | Blocked { .. } | MergerFailed { .. })
        {
            self.recovery.push(index);
        }
        if !self.turn.observe(events, event) {
            return;
        }
        if event.scheduling_event() {
            self.scheduling = Some(index);
        }
        if let Some(planning) = event.planning_summary() {
            if self.pending_edit.is_some_and(|i| matches!(&events[i].kind,
                PlannerConversationEdited { planner_cut: cut, .. }
                    if cut.replacement.planning_id == planning.planning_id))
            {
                self.pending_edit = None;
            }
            if matches!(
                event.kind,
                PlanningFailed { .. } | PlannerTurnAborted { .. } | PlannerReviewFinished { .. }
            ) && planning.status.as_deref() == Some("failed")
            {
                self.failure = Some(index);
            }
        }
        if matches!(event.kind, PlannerConversationEdited { .. }) {
            self.pending_edit = Some(index);
        }
        match &event.kind {
            SharedWorkspaceReviewRequested { .. } => self.admitted_claim = Some(index),
            PlannerReviewStarted { .. } => self.owner = Owner::Started(index),
            PlannerReviewFinished { .. } => self.owner = Owner::Finished(index),
            // A passive note on a completed node never dispatches work.
            // It must neither revoke a failed review nor invalidate a
            // reservation or a running reviewer of the same delivery.
            NodeMessaged { queued: false, .. } => {}
            Started { .. }
            | MergerStarted { .. }
            | PublicationCompleted { .. }
            | ExecutionBatchStarted { .. }
            | NodeMessaged { queued: true, .. }
            | Invalidated { .. }
            | ConversationEdited { .. }
            | PlannerConversationEdited { .. }
            | DraftEdited { .. }
            | NodeTaskUpdated { .. }
            | GraphRevised { .. }
            | ManualGraphRevised { .. } => {
                self.generation = event.sequence;
                self.owner = Owner::None;
            }
            _ => {}
        }
    }

    fn replay(events: &[Event]) -> Self {
        #[cfg(test)]
        REPLAYED_EVENTS.set(REPLAYED_EVENTS.get() + events.len());
        let mut positions = Self::default();
        for (index, event) in events.iter().enumerate() {
            positions.observe(&events[..index], event);
        }
        positions
    }

    fn covers(&self, events: &[Event]) -> bool {
        self.count == events.len()
            && self.last == events.last().map(|e| e.sequence)
            // Hand-built projections may replace the tail at the same
            // sequence (notably a first-turn vs inline edit). Never carry
            // approval or continuation authority across that change.
            && events.last().is_none_or(|event| {
                let tail = Some(events.len() - 1);
                event.changes_graph() == (self.graph == tail)
                    && event.changes_draft() == (self.draft == tail)
            })
    }
}

impl ReviewHistory {
    pub(in crate::model) fn read(&self, events: &[Event]) -> Cow<'_, Positions> {
        let positions = self.0.get_or_init(|| Positions::replay(events));
        if positions.covers(events) {
            Cow::Borrowed(positions)
        } else {
            // Hand-built snapshots can replace the event vector directly.
            // The next append also reconciles such a prefix before advancing.
            Cow::Owned(Positions::replay(events))
        }
    }

    pub(in crate::model) fn append(&mut self, prefix: &[Event], event: &Event) {
        if let Some(positions) = self.0.get_mut().filter(|p| p.covers(prefix)) {
            positions.observe(prefix, event);
        } else {
            let mut positions = Positions::replay(prefix);
            positions.observe(prefix, event);
            self.0 = OnceLock::from(positions);
        }
    }

    pub(in crate::model) fn rebuild(&mut self, events: &[Event]) {
        self.0 = OnceLock::from(Positions::replay(events));
    }
}
