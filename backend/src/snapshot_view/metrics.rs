use super::{checkpoint_projection, snapshot_metadata, OutputCursor, Snapshot};
use crate::model::{Execution, PlanningRoleMetrics, PlanningSummary, SessionContext};
use serde_json::json;

fn attempt(id: &str, model: &str, at: u64, tokens: usize, peak: usize) -> Execution {
    serde_json::from_value(json!({
        "id": id, "sessionId": "shared", "node": "build", "revision": 1, "attempt": 1,
        "worktree": "", "before": "", "startedAt": at, "status": "running",
        "metrics": crate::model::ExecutionMetrics {
            model: Some(model.into()), context_tokens: tokens, context_peak: peak, ..Default::default()
        }
    }))
    .unwrap()
}

#[test]
fn session_metrics_keep_only_recorded_windows_and_independent_peaks() {
    let mut state = Snapshot {
        mode: crate::model::CompileState {
            planning: Some(PlanningSummary {
                planning_id: "plan".into(),
                roles: [(
                    "planner".into(),
                    PlanningRoleMetrics {
                        model: "provider/planner".into(),
                        session_id: Some("shared".into()),
                        context_tokens: 50,
                        last_event: Some("20".into()),
                        ..Default::default()
                    },
                )]
                .into(),
                ..Default::default()
            }),
            ..Default::default()
        }.into(),
        run_id: "windows".into(),
        executions: vec![attempt("older", "provider/old", 10, 100, 100)],
        ..Default::default()
    };
    state.rebuild_run_metrics();
    let view = snapshot_metadata(&state).unwrap();
    let context = &view["runMetrics"]["sessionContext"]["shared"];
    assert_eq!(context["tokens"], 50);
    assert!(context.get("window").is_none());

    // At equal timestamps the Merger wins, even if a later turn
    // contributes only a peak. Neither role nor peak selects the model.
    state
        .executions
        .push(attempt("worker", "provider/worker", 20, 60, 60));
    state.mode.compile_mut().mergers.push(Execution {
        merger_target: Some(crate::model::MergerTarget::Node("build".into())),
        ..attempt("merge", "provider/merge", 20, 40, 40)
    });
    state.mode.compile_mut().mergers.push(Execution {
        merger_target: Some(crate::model::MergerTarget::Publication),
        ..attempt("only-peak", "provider/other", 30, 0, 200)
    });
    state.rebuild_run_metrics();
    crate::model::apply(
        &mut state,
        &crate::model::Event {
            sequence: 1,
            timestamp: 40,
            kind: crate::model::EventKind::Output {
                execution_id: "merge".into(),
                text: "ordinary output\n".into(),
            },
        },
    );
    let checkpoint = checkpoint_projection(&state);
    let view = snapshot_metadata(&state).unwrap();
    let context = &view["runMetrics"]["sessionContext"]["shared"];
    assert_eq!(context["tokens"], 40);
    assert_eq!(context["peak"], 200);
    assert!(context.get("window").is_none());
    assert_eq!(state.run_metrics, Some(state.compute_run_metrics()));
    assert_eq!(checkpoint_projection(&state), checkpoint);
    assert!(checkpoint["runMetrics"]["sessionContext"]["shared"]
        .get("window")
        .is_none());
    assert!(checkpoint.get("metricContextIndex").is_none());
    assert_eq!(
        state.run_metrics.unwrap().session_context["shared"].window,
        None
    );
}

#[test]
fn live_window_changes_match_full_metadata_on_output_deltas() {
    let mut state = Snapshot {
        run_id: "windows".into(),
        executions: vec![attempt("worker", "provider/first", 1, 42, 42)],
        ..Default::default()
    };
    state.rebuild_run_metrics();
    let base = snapshot_metadata(&state).unwrap();
    let old = state.executions[0].metrics.clone().unwrap();
    let metrics = state.executions[0].metrics.as_mut().unwrap();
    metrics.context_usage = Some(SessionContext {
        tokens: 42,
        peak: 42,
        window: Some(8192),
    });
    state
        .run_metrics
        .as_mut()
        .unwrap()
        .advance_execution(
            state.indexes.metric_context_index.as_mut().unwrap(),
            0,
            &state.executions[0],
            &old,
        )
        .unwrap();
    let view = snapshot_metadata(&state).unwrap();
    assert_eq!(view["runMetrics"]["sessionContext"]["shared"]["window"], 8192);

    for model in [Some("provider/next"), None] {
        let old = state.executions[0].metrics.clone().unwrap();
        let metrics = state.executions[0].metrics.as_mut().unwrap();
        metrics.model = model.map(str::to_owned);
        metrics.context_usage.as_mut().unwrap().window = None;
        state
            .run_metrics
            .as_mut()
            .unwrap()
            .advance_execution(
                state.indexes.metric_context_index.as_mut().unwrap(),
                0,
                &state.executions[0],
                &old,
            )
            .unwrap();
        assert!(state.run_metrics.as_ref().unwrap().session_context["shared"].window.is_none());
        assert_eq!(state.run_metrics, Some(state.compute_run_metrics()));
        let full = snapshot_metadata(&state).unwrap();
        let mut cursor = OutputCursor::new("v1".into(), &base).unwrap();
        assert!(cursor.record(&state, &[("worker".into(), 1, false)], true));
        let delta = cursor.delta(&state, "v1", "v2").unwrap().unwrap();
        assert_eq!(delta.set["runMetrics"], full["runMetrics"]);
    }
}
