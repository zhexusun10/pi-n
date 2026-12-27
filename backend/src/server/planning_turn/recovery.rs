//! Record failed attempts without replacing the last committed graph.
use super::*;

pub(super) fn record_failure(
    lifecycle: &mut Lifecycle,
    turn: &Turn,
    error: &ApiError,
) -> PlanningSummary {
    let mut summary = failure_summary(turn, error);
    summary.stopped_by_user = lifecycle.stop_requested();
    if let Err(error) = write_planning_summary(&turn.directory, &summary) {
        eprintln!("Cannot persist planning failure: {error}");
    }
    if let Err(error) = record_terminal_event(lifecycle, turn.input.kind, &mut summary) {
        eprintln!("Cannot persist failed planning Run: {error}");
    }
    summary
}

fn failure_summary(turn: &Turn, error: &ApiError) -> PlanningSummary {
    let config = &turn.input.request.config;
    let mut summary = PlanningSummary {
        total_planning_duration: turn.input.started.elapsed().as_secs_f64(),
        roles: Default::default(),
        ..turn.running.clone()
    };
    summary.fail(error.message.clone());
    // A failed attempt to continue a real draft still owns that draft.
    // Only a fresh review rejected before dispatch can start from scratch.
    summary.review_unstarted = turn.input.kind == TurnKind::Review
        && !turn.dispatched && !turn.input.continues_context();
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
    summary
}

fn record_terminal_event(
    lifecycle: &Lifecycle,
    kind: TurnKind,
    summary: &mut PlanningSummary,
) -> ApiResult<()> {
    let mut runtime = lifecycle.service.runtime.lock()?;
    // A switched-away Run is recovered from the attempt directory at startup.
    if runtime.state.run_id != lifecycle.owner {
        return Ok(());
    }
    // Cancellation takes this same Run lock. Include any Stop admitted
    // while writing the diagnostic sidecar, before releasing the owner.
    summary.stopped_by_user = lifecycle.stop_requested();
    let planning = summary.clone();
    runtime.emit(match kind {
        TurnKind::New | TurnKind::InitialRetry => EventKind::PlanningFailed { planning },
        TurnKind::Revision => EventKind::PlannerTurnAborted { planning },
        TurnKind::Review => EventKind::PlannerReviewFinished {
            planning,
            approval_required: false,
        },
    })?;
    if kind == TurnKind::Review {
        let prune = runtime.plan_stale_environment_snapshot_prune();
        drop(runtime);
        lifecycle::prune_snapshots(prune);
    }
    Ok(())
}
