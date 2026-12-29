use super::*;
use serde_json::{json, Value};

// The live output preview isn't in a checkpoint. Its byte count and metrics
// are durable. Include the turn index and Planner history omitted by serde.
fn projection(state: &Snapshot) -> Value {
    let mut value = json!(state);
    for key in ["executions", "mergers"] {
        for execution in value[key].as_array_mut().unwrap() {
            execution.as_object_mut().unwrap().remove("output");
        }
    }
    value["planningTurns"] = json!(state.indexes.planning_turns);
    value["turns"] = Value::Array(
        state
            .executions
            .iter()
            .map(|e| {
                let input = state.turn_input(&e.id);
                json!({
                    "id": input.map(|i| i.turn_id),
                    "text": input.map(|i| i.text),
                    "prepared": input.map(|i| i.prepared),
                    "retry": input.and_then(|i| i.replay_of),
                    "channel": input.map(|i| i.channel),
                    "cursor": input.and_then(|i| i.session_bytes),
                    "observed": state.indexes.node_turns.observed(&e.id),
                })
            })
            .collect(),
    );
    value
}

pub(super) fn check(rt: &Runtime, receipts: &BTreeSet<Uuid>, first_cut: usize) {
    let state = &rt.state;
    let mut terminals = BTreeMap::new();
    let mut resolved = BTreeSet::new();
    let mut queued = BTreeMap::new();
    let mut applied = BTreeMap::new();
    let mut charges = BTreeMap::new();
    for event in &state.events {
        use EventKind::*;
        match &event.kind {
            Finished { execution_id, .. } | MergerFinished { execution_id, .. } => {
                assert!(terminals.insert(execution_id, "completed").is_none());
            }
            Failed {
                execution_id: Some(execution_id),
                ..
            }
            | MergerFailed { execution_id, .. } => {
                assert!(terminals.insert(execution_id, "failed").is_none());
            }
            // Resolution repairs the checkout, not a second worker result.
            WorkspaceResolved { execution_id, .. } => {
                assert_eq!(terminals.insert(execution_id, "resolved"), Some("failed"));
            }
            NodeInputDelivered { execution_id } => {
                assert!(receipts.contains(&state.turn_input(execution_id).unwrap().turn_id));
            }
            FeedbackQueued { feedback } => {
                let key = feedback_key(&feedback.from, &feedback.to);
                assert!(!resolved.contains(&feedback.execution_id));
                assert!(queued
                    .insert(&feedback.execution_id, (key, feedback.accepted))
                    .is_none());
            }
            FeedbackResolved {
                execution_id,
                disposition,
            } => {
                let (key, accepted) = queued.remove(execution_id).unwrap();
                assert!(resolved.insert(execution_id));
                match (accepted, disposition.as_str()) {
                    (false, "applied") => *applied.entry(key).or_insert(0) += 1,
                    (true, "accepted") | (false, "exhausted") | (_, "superseded") => {}
                    _ => panic!("invalid disposition {disposition} for {execution_id}"),
                }
            }
            Feedback {
                from,
                to,
                accepted: false,
            } => {
                *charges.entry(feedback_key(from, to)).or_insert(0) += 1;
            }
            _ => {}
        }
    }
    assert_eq!(
        charges, applied,
        "each charge needs a distinct applied verdict"
    );
    // A revision can refund a repair before dispatch. The event ledger
    // remains cumulative: a refund never licenses a second charge.
    let limit = state
        .mode.compile_view().config
        .as_ref()
        .unwrap()
        .max_feedback
        .min(MAX_FEEDBACK);
    for (edge, count) in &state.mode.compile_view().feedback.counts {
        assert!(*count <= limit, "budget exceeded on {edge}");
        assert!(
            *count <= applied[edge],
            "unearned feedback charge on {edge}"
        );
    }
    assert_eq!(
        queued.keys().copied().collect::<BTreeSet<_>>(),
        state
            .mode.compile_view().feedback.pending
            .iter()
            .map(|f| &f.execution_id)
            .collect()
    );
    for e in state.executions.iter().chain(&state.mode.compile_view().mergers) {
        assert_eq!(
            e.status,
            terminals.remove(&e.id).unwrap_or("running"),
            "{}",
            e.id
        );
        if matches!(
            state.indexes.node_turns.delivery(&e.id),
            Some(InputDelivery::Delivered | InputDelivery::Completed)
        ) {
            let input = state.turn_input(&e.id).unwrap();
            assert!(
                receipts.contains(&input.turn_id),
                "consumed without Pi receipt: {}",
                e.id
            );
        }
    }
    assert!(terminals.is_empty());

    let live = projection(state);
    rt.store.check_replay_from(state, first_cut, |cut, replay| {
        for e in &state.executions {
            assert_eq!(
                state.indexes.node_turns.delivery(&e.id),
                replay.indexes.node_turns.delivery(&e.id),
                "delivery at cut {cut} for {}",
                e.id
            );
        }
        let actual = projection(replay);
        for (key, expected) in live.as_object().unwrap() {
            assert_eq!(expected, &actual[key], "replay cut {cut}: {key}");
        }
        assert_eq!(live, actual, "unexpected replay fields at cut {cut}");
    });
}
