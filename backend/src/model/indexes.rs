//! Event offsets, latest turn summaries and live metric ownership are all
//! derived. Checkpoints never persist them. A streaming replay indexes each
//! input before appending it, then folds only the newest Planner summaries.
use super::*;

#[derive(Clone, Debug, Default)]
pub struct JournalIndexes {
    pub node_turns: NodeTurns,
    pub review_history: ReviewHistory,
    pub planning_turns: BTreeMap<String, PlanningSummary>,
    pub metric_context_index: Option<MetricContextIndex>,
}

impl JournalIndexes {
    pub(crate) fn index_input(&mut self, prefix: &[Event], executions: &[Execution], kind: &EventKind) {
        self.node_turns.append(prefix, kind, executions);
    }

    pub(super) fn observe(&mut self, prefix: &[Event], executions: &[Execution], event: &Event) {
        self.index_input(prefix, executions, &event.kind);
        self.review_history.append(prefix, event);
        if let Some(turn) = event.planning_summary().filter(|p| !p.planning_id.is_empty()) {
            self.planning_turns.insert(turn.planning_id.clone(), turn.clone());
        }
    }

    fn rebuild_planner(&mut self, events: &[Event], latest: Option<&PlanningSummary>) {
        self.review_history.rebuild(events);
        self.planning_turns.clear();
        // Retain the last summary per turn without cloning intermediate progress.
        let newest_first = events.iter().rev().filter_map(Event::planning_summary);
        for turn in newest_first.chain(latest) {
            if !turn.planning_id.is_empty() {
                self.planning_turns
                    .entry(turn.planning_id.clone())
                    .or_insert_with(|| turn.clone());
            }
        }
    }
}

impl Snapshot {
    pub(crate) fn rebuild_planning_turns(&mut self) {
        self.indexes.rebuild_planner(&self.events, self.mode.compile_view().planning.as_ref());
    }
}
