//! Drain affected writers, then commit under the source and Run locks, in that order.
use crate::model::RunPhase;
use crate::runtime::{RevisionGate, RevisionPlan, RevisionPolicy};
use super::*;
use execution::Candidate;

#[cfg(all(test, feature = "fixture"))]
mod tests;

enum PendingGraph {
    Initial(Graph),
    Revision(RevisionPlan),
}

pub(super) fn commit(
    lifecycle: &mut Lifecycle,
    turn: &Turn,
    candidate: Candidate,
) -> ApiResult<CapturedSnapshot> {
    let Candidate { graph, metrics } = candidate;
    let mut summary = PlanningSummary {
        status: Some("success".into()),
        total_planning_duration: turn.input.started.elapsed().as_secs_f64(),
        roles: Default::default(),
        ..turn.running.clone()
    };
    if let Some(m) = metrics {
        eprintln!(
            "[Pi^n] [Planner] Plan compiled: {} nodes, {} edges in {:.2}s (tokens: {}, tools: {}, errors: {})",
            graph.nodes.len(),
            graph.edges.len(),
            m.duration_seconds,
            m.usage.total_tokens,
            m.tools,
            m.tool_errors
        );
        summary.model_duration = m.duration_seconds;
        summary.roles.insert("planner".into(), m);
    }

    let change = if turn.input.kind.initial() {
        PendingGraph::Initial(graph)
    } else {
        let plan = RevisionPlan::prepare(graph, &lifecycle.owner, &turn.input.request.config)?;
        let service = lifecycle.service.clone();
        drain_revision(lifecycle, &plan, service.runtime.lock()?)?;
        PendingGraph::Revision(plan)
    };
    let (snapshot, prune, repository) = {
        let _source = turn.input.source.lock()?;
        let mut runtime = lifecycle.service.runtime.lock()?;
        check_owner(&runtime, lifecycle)?;
        if turn.input.kind == TurnKind::Review
            && !runtime.state.planner_projection().allows_commit(&summary)
        {
            return Err(ApiError::conflict(
                "Delivery changed while the Planner was reviewing it.",
            ));
        }
        apply(&mut runtime, &turn.input, change, &summary)?;
        let repository = if runtime.state.phase == RunPhase::Completed
            && !runtime.is_serial()
            && !lifecycle.service.driving.load(Ordering::SeqCst)
        {
            runtime.source_repository().ok().flatten()
        } else {
            None
        };
        (
            runtime.capture_snapshot(),
            runtime.plan_stale_environment_snapshot_prune(),
            repository,
        )
    };
    RunLifecycle::prune_snapshots(prune);
    if let Some(repository) = repository {
        reclaim_source_snapshot(&lifecycle.service, &repository);
    }
    project_committed_planning_summary(&turn.directory, &summary);
    Ok(snapshot)
}

fn check_owner(runtime: &Runtime, lifecycle: &Lifecycle) -> ApiResult<()> {
    if runtime.state.run_id != lifecycle.owner {
        return Err(ApiError::conflict("Run changed during graph revision"));
    }
    lifecycle.check_cancelled()
}

fn drain_revision(
    lifecycle: &mut Lifecycle,
    plan: &RevisionPlan,
    initial: std::sync::MutexGuard<'_, Runtime>,
) -> ApiResult<()> {
    let service = lifecycle.service.clone();
    let mut runtime = initial;
    loop {
        check_owner(&runtime, lifecycle)?;
        match plan.gate(&runtime)? {
            RevisionGate::Ready(_) => return Ok(()),
            RevisionGate::WaitForPublication => {
                // Files may already be installed even though the final
                // SQLite commit is unconfirmed. No worker remains to wake us.
                if runtime.publication_verification().is_some()
                    || !lifecycle.service.driving.load(Ordering::SeqCst)
                {
                    return Err(ApiError::conflict(
                        "Publication outcome is unconfirmed; restart to verify it before revising the graph",
                    ));
                }
            }
            RevisionGate::PublicationFailed => return Err(ApiError::conflict(
                "Batch publication failed during planning; retry publication before revising the graph",
            )),
            RevisionGate::UnconfirmedWriter => {
                // Do not undo a scheduling hold when the writer's terminal
                // could not be persisted. Recovery must decide its outcome.
                lifecycle.pause_for_revision(&mut runtime)?;
                lifecycle.retain_revision_pause();
                return Err(ApiError::conflict(
                    "Cannot confirm an affected writer's result; restart to recover before revising the graph",
                ));
            }
            RevisionGate::DrainWriters => lifecycle.pause_for_revision(&mut runtime)?,
        }
        // Gate changes, Stop and driver retirement take this Run lock.
        // Capture the generation before releasing it, after any own pause.
        let observed = runtime.changes.observe();
        drop(runtime);
        observed.wait();
        runtime = service.runtime.lock()?;
    }
}

fn apply(
    runtime: &mut Runtime,
    input: &Admitted,
    change: PendingGraph,
    summary: &PlanningSummary,
) -> ApiResult<()> {
    let request = &input.request;
    // A settings save during Pi execution must decide this draft's approval.
    let auto_approve = saved_auto_approve(runtime).unwrap_or(request.config.auto_approve);
    match change {
        PendingGraph::Initial(graph) => {
            let mut config = request.config.clone();
            config.auto_approve = auto_approve;
            runtime.create_with_planning(
                runtime.state.original_goal.clone(),
                graph,
                config,
                Some(summary.planning_id.clone()),
                Some(summary.clone()),
            )?;
            let images = if request.target.mode() == "serial" {
                request.images.clone()
            } else {
                None
            };
            runtime.set_route_with_images(request.target.mode(), images)?;
        }
        PendingGraph::Revision(plan) => {
            let policy = if input.kind == TurnKind::Review {
                RevisionPolicy::Review { auto_approve }
            } else {
                RevisionPolicy::Edit
            };
            plan.commit(runtime, summary.clone(), policy)?;
        }
    }
    lifecycle::approve_committed(runtime, request.target.mode(), auto_approve)
}
