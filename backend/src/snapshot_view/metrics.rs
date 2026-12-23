use super::{Cow, Snapshot};
use crate::model::RunMetrics;

// Full metadata and output-only deltas share this projection. Do not look
// at the host catalog while folding events or encoding a checkpoint. The
// ordinary path (Pi supplied its window) borrows the metrics unchanged.
pub(super) fn browser_run_metrics(state: &Snapshot) -> Option<Cow<'_, RunMetrics>> {
    let catalog = std::cell::OnceCell::new();
    project_run_metrics(state, |model| {
        catalog
            .get_or_init(crate::provider_auth::cached_model_windows)
            .estimate(model)
    })
}

fn project_run_metrics(
    state: &Snapshot,
    window: impl Fn(&str) -> Option<usize>,
) -> Option<Cow<'_, RunMetrics>> {
    let recorded = state.run_metrics.as_ref()?;
    let mut view = Cow::Borrowed(recorded);
    if let Some(index) = &state.metric_context_index {
        for (session, model) in &index.models_without_window {
            let Some(context) = recorded.session_context.get(session) else {
                continue;
            };
            if context.window.is_some() {
                continue;
            }
            if let Some(capacity) = window(model) {
                if let Some(context) = view.to_mut().session_context.get_mut(session) {
                    context.window = Some(capacity);
                }
            }
        }
    }
    Some(view)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Execution, PlanningRoleMetrics, PlanningSummary, SessionContext};
    use crate::snapshot_view::{checkpoint_projection, snapshot_metadata, OutputCursor};
    use serde_json::json;

    fn attempt(id: &str, model: &str, at: u64, tokens: usize, peak: usize) -> Execution {
        serde_json::from_value(json!({
            "id": id, "sessionId": "shared", "node": "build", "revision": 1, "attempt": 1,
            "worktree": "", "before": "", "startedAt": at, "status": "running",
            "metrics": { "model": model, "contextTokens": tokens, "contextPeak": peak }
        }))
        .unwrap()
    }

    #[test]
    fn catalog_estimates_follow_the_winning_context_and_never_enter_replay() {
        let mut state = Snapshot {
            run_id: "windows".into(),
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
            executions: vec![attempt("older", "provider/old", 10, 100, 100)],
            ..Default::default()
        };
        state.rebuild_run_metrics();
        let projected = project_run_metrics(&state, |model| {
            assert_eq!(model, "provider/planner");
            Some(512)
        })
        .unwrap();
        assert_eq!(projected.session_context["shared"].window, Some(512));

        // At equal timestamps the Merger wins, even if a later turn
        // contributes only a peak. Neither role nor peak selects the model.
        state
            .executions
            .push(attempt("worker", "provider/worker", 20, 60, 60));
        state
            .mergers
            .push(attempt("merge", "provider/merge", 20, 40, 40));
        state
            .mergers
            .push(attempt("only-peak", "provider/other", 30, 0, 200));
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
        for capacity in [None, Some(1024), Some(4096)] {
            let view = project_run_metrics(&state, |model| {
                assert_eq!(model, "provider/merge");
                capacity
            })
            .unwrap();
            let context = &view.session_context["shared"];
            assert_eq!(
                (context.tokens, context.peak, context.window),
                (40, 200, capacity)
            );
            assert_eq!(state.run_metrics, Some(state.compute_run_metrics()));
            assert_eq!(checkpoint_projection(&state), checkpoint);
        }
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
    fn live_window_changes_clear_estimates_and_match_full_metadata_on_both_delta_paths() {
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
                state.metric_context_index.as_mut().unwrap(),
                0,
                &state.executions[0],
                &old,
            )
            .unwrap();
        let projected =
            project_run_metrics(&state, |_| panic!("recorded window needs no catalog")).unwrap();
        assert!(matches!(projected, Cow::Borrowed(_)));
        assert_eq!(projected.session_context["shared"].window, Some(8192));
        assert!(state
            .metric_context_index
            .as_ref()
            .unwrap()
            .models_without_window
            .is_empty());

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
                    state.metric_context_index.as_mut().unwrap(),
                    0,
                    &state.executions[0],
                    &old,
                )
                .unwrap();
            let view = project_run_metrics(&state, |id| {
                assert_eq!(Some(id), model);
                Some(16384)
            })
            .unwrap();
            assert_eq!(view.session_context["shared"].window, model.map(|_| 16384));
            assert_eq!(state.run_metrics, Some(state.compute_run_metrics()));
            let full = snapshot_metadata(&state).unwrap();
            for sparse in [false, true] {
                let mut cursor = OutputCursor::new("v1".into(), &base).unwrap();
                assert!(cursor.record(&state, &[("worker".into(), 1, false)], true));
                let delta = cursor.delta(&state, "v1", "v2", sparse).unwrap().unwrap();
                assert_eq!(delta.set["runMetrics"], full["runMetrics"]);
            }
        }
    }
}
