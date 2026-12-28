//! Live progress and the successful candidate use one metrics fold.
//! Failure recovery replays only the output that actually reached disk.
use super::*;

pub(super) struct PlannerProgress<'a> {
    running: &'a PlanningSummary,
    metrics: PlanningRoleMetrics,
}

impl<'a> PlannerProgress<'a> {
    pub(super) fn new(running: &'a PlanningSummary, model: &str) -> Self {
        Self {
            running,
            metrics: PlanningRoleMetrics {
                model: model.into(),
                ..Default::default()
            },
        }
    }

    pub(super) fn observe(&mut self, lifecycle: &Lifecycle, event: &serde_json::Value) {
        if !accumulate_planning_role_value(&mut self.metrics, event) {
            return;
        }
        if let Ok(mut runtime) = lifecycle.service.runtime.lock() {
            if runtime.state.run_id == lifecycle.owner {
                let mut planning = self.running.clone();
                planning
                    .roles
                    .insert("planner".into(), self.metrics.clone());
                let _ = runtime.emit(EventKind::PlannerTurnProgress { planning });
            }
        }
    }

    pub(super) fn finish(mut self, wall_seconds: f64) -> PlanningRoleMetrics {
        finalize_planning_role_metrics(&mut self.metrics);
        if self.metrics.duration_seconds == 0.0 {
            self.metrics.duration_seconds = wall_seconds;
        }
        self.metrics
    }
}

pub(super) fn replay(turn: &Turn, summary: &mut PlanningSummary) {
    let config = &turn.input.request.config;
    if let Ok(log) = fs::read_to_string(turn.directory.join("planner.jsonl")) {
        let model = PiModelConfig::resolve(PiRole::Planner, config).effective_config(config);
        summary.roles.insert(
            "planner".into(),
            parse_planning_role_metrics(&model.model, &log),
        );
    }
    if let Ok(log) = fs::read_to_string(turn.directory.join("merger.jsonl")) {
        if !log.is_empty() {
            let model = PiModelConfig::resolve(PiRole::Merger, config);
            summary.roles.insert(
                "merger".into(),
                parse_planning_role_metrics(&model.model, &log),
            );
        }
    }
    summary.model_duration = summary
        .roles
        .values()
        .map(|role| role.duration_seconds)
        .sum();
}
