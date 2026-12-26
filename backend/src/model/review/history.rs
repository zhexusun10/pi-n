//! Positions in Snapshot.events. Store no duplicated goals, images,
//! checklists or identifiers. Append under the same projection ownership as
//! the event itself. Rebuild once from history on checkpoint restore.
use super::{Event, EventKind};
use std::sync::OnceLock;

#[cfg(test)]
thread_local! {
    pub(super) static REPLAYED_EVENTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[derive(Debug, Clone, Default)]
pub struct ReviewHistory(OnceLock<Positions>);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(in crate::model) struct Positions {
    count: usize,
    last: Option<i64>,
    // Older sessions could commit a request and crash before admission.
    claim: Option<usize>,
    pub admitted_claim: Option<usize>,
    legacy: Legacy,
    pub(super) owner: Owner,
    pub failure: Option<usize>,
    pub pending_edit: Option<usize>,
    pub turn_event: Option<usize>,
    pub(super) generation: i64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Legacy {
    #[default]
    None,
    Claim(usize),
    Started {
        claim: usize,
        start: usize,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Finish {
    pub event: usize,
    // Only an uninterrupted claim -> start -> finish proves the delivery
    // of old, checklist-free attempts.
    pub legacy: Option<(usize, usize)>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum Owner {
    #[default]
    None,
    Started(usize),
    Finished(Finish),
    Answered {
        finish: Finish,
        answer: usize,
        retry: Option<usize>,
    },
}

impl Positions {
    fn observe(&mut self, events: &[Event], event: &Event) {
        use EventKind::*;
        let index = events.len();
        self.count = index + 1;
        self.last = Some(event.sequence);
        if event.kind.turn_evidence() {
            self.turn_event = Some(index);
        }
        if let Some(planning) = event.planning_summary() {
            if self.pending_edit.is_some_and(|i| matches!(&events[i].kind,
                PlannerConversationEdited { planner_cut: Some(cut), .. }
                    if cut.replacement.as_ref().is_some_and(|input| input.planning_id == planning.planning_id)))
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
        if let PlannerConversationEdited { planner_cut, .. } = &event.kind {
            self.pending_edit = planner_cut
                .as_ref()
                .and_then(|cut| cut.replacement.as_ref())
                .map(|_| index);
        }
        match &event.kind {
            SharedWorkspaceReviewRequested { .. } => {
                self.claim = Some(index);
                self.legacy = Legacy::Claim(index);
            }
            PlannerReviewStarted { .. } => {
                self.admitted_claim = self.claim;
                self.owner = Owner::Started(index);
                self.legacy = match self.legacy {
                    Legacy::Claim(claim) => Legacy::Started {
                        claim,
                        start: index,
                    },
                    _ => Legacy::None,
                };
            }
            PlannerReviewFinished { .. } => {
                self.admitted_claim = self.claim;
                let legacy = match self.legacy {
                    Legacy::Started { claim, start } => Some((claim, start)),
                    _ => None,
                };
                self.owner = Owner::Finished(Finish {
                    event: index,
                    legacy,
                });
                self.legacy = Legacy::None;
            }
            PlannerReviewRetryRequested { .. } => {
                self.legacy = Legacy::None;
                if let Owner::Answered { retry, .. } = &mut self.owner {
                    retry.get_or_insert(index);
                }
            }
            GraphRevised {
                graph: None,
                invalidated,
                ..
            } if invalidated.is_empty() => {
                // A question can change the next checklist without changing
                // the delivery or forgiving its outstanding verdict.
                self.generation = event.sequence;
                self.legacy = Legacy::None;
                self.owner = match self.owner {
                    Owner::Finished(finish) | Owner::Answered { finish, .. } => Owner::Answered {
                        finish,
                        answer: index,
                        retry: None,
                    },
                    _ => Owner::None,
                };
            }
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
                self.legacy = Legacy::None;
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
        self.count == events.len() && self.last == events.last().map(|e| e.sequence)
    }
}

impl ReviewHistory {
    pub(in crate::model) fn read(&self, events: &[Event]) -> Positions {
        let positions = self.0.get_or_init(|| Positions::replay(events));
        if positions.covers(events) {
            *positions
        } else {
            // Hand-built snapshots can replace the event vector directly.
            // The next append also reconciles such a prefix before advancing.
            Positions::replay(events)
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
