use super::*;

// Preserve happens-before within each lane. No timing, random seed, or
// filtering of failed actions: an unexpected rejection fails the trace.
fn shuffles(left: &[Op], right: &[Op]) -> Vec<Vec<Op>> {
    if left.is_empty() || right.is_empty() {
        return vec![[left, right].concat()];
    }
    let mut traces = Vec::new();
    for (first, other) in [(left, right), (right, left)] {
        for mut rest in shuffles(&first[1..], other) {
            rest.insert(0, first[0]);
            traces.push(rest);
        }
    }
    traces
}

fn shared() -> Graph {
    let mut graph = single();
    graph.nodes[0].isolated_workspace = Some(false);
    graph
}

#[test]
fn reviewer_callback_and_driver_drain_race_user_controls() {
    for (hold, callbacks) in [(Pause, [Feedback, Drain]), (Stop, [Drain, Feedback])] {
        for race in shuffles(&callbacks, &[hold, Restart, Resume]) {
            let trace = [
                &[Dispatch, Finish, Dispatch, Finish][..],
                &race,
                &[Feedback, Drain],
            ]
            .concat();
            let state = run(review_graph(), &trace);
            assert_eq!(state.mode.compile_view().feedback.counts["review->owner"], 1);
            assert!(state.mode.compile_view().feedback.pending.is_empty());
            assert_eq!(state.nodes["owner"].instruction, "Feedback:\nrepair");
        }
    }
}

#[test]
fn identical_recheck_after_repair_exhausts_only_the_second_verdict() {
    for race in shuffles(&[Feedback, Drain], &[Restart, Resume]) {
        // Both verdicts have identical text and an empty source head. Only
        // their execution identities distinguish the charged and spent rounds.
        let trace = [
            &[Dispatch, Finish, Dispatch, Finish, Drain][..],
            &[Dispatch, Finish, Dispatch, Finish],
            &race,
            &[Drain, Feedback],
        ]
        .concat();
        let state = run(review_graph(), &trace);
        assert_eq!(state.mode.compile_view().feedback.counts["review->owner"], 1);
        assert_eq!(state.nodes["owner"].status, "completed");
        assert!(state.nodes["owner"].feedback_inputs.is_empty());
        let resolutions = state
            .events
            .iter()
            .filter_map(|e| match &e.kind {
                EventKind::FeedbackResolved {
                    execution_id,
                    disposition,
                } => Some((execution_id, disposition.as_str())),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(
            resolutions,
            [
                (&state.executions[1].id, "applied"),
                (&state.executions[3].id, "exhausted"),
            ]
        );
    }
}

#[test]
fn revision_withdraws_unstarted_repair_even_across_restart() {
    for race in shuffles(&[Revision], &[Drain, Restart, Resume]) {
        let trace = [&[Dispatch, Finish, Dispatch, Finish][..], &race, &[Drain]].concat();
        let state = run(review_graph(), &trace);
        assert!(state.mode.compile_view().feedback.counts.is_empty());
        assert!(state.mode.compile_view().feedback.pending.is_empty());
        assert!(state.nodes["owner"].feedback_inputs.is_empty());
    }
}

#[test]
fn recovered_worker_callbacks_race_replacement_generation() {
    for race in shuffles(&[Resume, Dispatch, Finish], &[LateSuccess, LateFailure]) {
        let state = run(
            shared(),
            &[&[Dispatch, Restart, Revision][..], &race].concat(),
        );
        assert_eq!(state.executions.len(), 2);
        assert!(state.executions[1].revision > state.executions[0].revision);
        assert_eq!(state.nodes["task"].status, "completed");
        assert_eq!(state.executions[1].revision, state.nodes["task"].revision);
    }
}

#[test]
fn superseded_writer_drains_across_stop_and_recovery() {
    for callback in [LateSuccess, LateFailure] {
        for race in shuffles(&[callback], &[Stop, Restart]) {
            let trace = [&[Dispatch, Prepare, Reply, Edit][..], &race, &[Tick]].concat();
            let state = run(shared(), &trace);
            assert_eq!(state.nodes["task"].status, "dirty");
            assert_eq!(state.nodes["task"].instruction, "replace the opening");
        }
    }
}

#[test]
fn input_receipt_races_failure_and_restart() {
    for terminal in [[Fail, Restart], [Restart, LateFailure], [Stop, Restart]] {
        for receipt in [&[][..], &[Receipt]] {
            for race in shuffles(&terminal, receipt) {
                let trace = [&[Dispatch, Prepare][..], &race, &[Resume, Retry, Finish]].concat();
                let state = run(shared(), &trace);
                assert_eq!(state.nodes["task"].status, "completed");
            }
        }
    }
}

#[test]
fn automatic_repair_races_stop_restart_and_manual_resolution() {
    for race in shuffles(&[Repair], &[Stop, Restart, Resolve]) {
        let trace = [
            &[Dispatch, Conflict, StartMerger, Resolve][..],
            &race,
            &[Repair, Resolve, Tick, Resume, LateSuccess],
        ]
        .concat();
        let state = run(single(), &trace);
        assert_eq!(state.nodes["task"].status, "dirty");
        assert!(state.executions[0].after.is_none());
    }
}

#[test]
fn lost_publication_ack_races_stop_and_delayed_failure() {
    for race in shuffles(&[LatePublicationFailure], &[Stop, Restart]) {
        let trace = [
            &[
                Dispatch,
                Finish,
                Publication,
                LatePublicationFailure,
                RetryPublication,
                LoseAck,
                RetryPublication,
            ][..],
            &race,
            &[Restart],
        ]
        .concat();
        let state = run(single(), &trace);
        assert!(!state.phase.publishing());
    }
}
