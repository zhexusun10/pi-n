//! Drain affected writers, then commit under the source and Run locks, in that order.
use crate::model::RunPhase;
use super::*;
use execution::Candidate;

pub(super) fn commit(
    lifecycle: &mut Lifecycle,
    turn: &Turn,
    candidate: Candidate,
) -> ApiResult<Snapshot> {
    let Candidate { mut graph, metrics } = candidate;
    // Only historical/imported graphs without any workspace choices use
    // batch scheduling. An omitted field in a new plan means shared source,
    // even if every node omitted it. Normalize before revision analysis.
    if turn.input.request.target.mode() == "graph" {
        graph.normalize_workspaces(
            turn.input.kind.initial()
                || turn.input.original_graph.as_ref().is_some_and(|old| {
                    old.nodes.is_empty() || old.planner_workspaces()
                }),
        );
    }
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

    if !turn.input.kind.initial() {
        drain_revision(lifecycle, &graph)?;
    }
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
        apply(&mut runtime, &turn.input, graph, &mut summary)?;
        let repository = if runtime.state.phase == RunPhase::Completed
            && !runtime.is_serial()
            && !lifecycle.service.driving.load(Ordering::SeqCst)
        {
            runtime.source_repository().ok().flatten()
        } else {
            None
        };
        (
            runtime.state.clone(),
            runtime.plan_stale_environment_snapshot_prune(),
            repository,
        )
    };
    lifecycle::prune_snapshots(prune);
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

fn drain_revision(lifecycle: &mut Lifecycle, graph: &Graph) -> ApiResult<()> {
    let service = lifecycle.service.clone();
    let mut validated = false;
    loop {
        let mut runtime = service.runtime.lock()?;
        check_owner(&runtime, lifecycle)?;
        if !runtime.state.approved {
            return Ok(());
        }
        match runtime.state.phase {
            // An admitted handoff owns this phase. Never pause the publication
            // merger, and never hold either lock across the wait.
            RunPhase::Publishing | RunPhase::Merging => validated = false,
            RunPhase::PublicationFailed => {
                return Err(ApiError::conflict(
                    "Batch publication failed during planning; retry publication before revising the graph",
                ));
            }
            _ => {
                if !validated {
                    // An invalid edit must not interrupt workers on the committed graph.
                    runtime.validate_feedback_revision(graph)?;
                    runtime.validate_published_nodes(graph)?;
                    compiler::compile(graph, true)
                        .map_err(|errors| serde_json::to_string(&errors).unwrap_or_default())?;
                    validated = true;
                }
                if !runtime.revision_writers_active(&runtime.revision_affected(graph)) {
                    return Ok(());
                }
                lifecycle.pause_for_revision(&mut runtime)?;
            }
        }
        drop(runtime);
        thread::sleep(std::time::Duration::from_millis(50));
    }
}

fn apply(
    runtime: &mut Runtime,
    input: &Admitted,
    graph: Graph,
    summary: &mut PlanningSummary,
) -> ApiResult<()> {
    let request = &input.request;
    // A settings save during Pi execution must decide this draft's approval.
    let auto_approve = saved_auto_approve(runtime).unwrap_or(request.config.auto_approve);
    let id = summary.planning_id.clone();
    if input.kind.initial() {
        let mut config = request.config.clone();
        config.auto_approve = auto_approve;
        runtime.create_with_planning(
            runtime.state.original_goal.clone(),
            graph,
            config,
            Some(id),
            Some(summary.clone()),
        )?;
        let images = if request.target.mode() == "serial" {
            request.images.clone()
        } else {
            None
        };
        runtime.set_route_with_images(request.target.mode(), images)?;
    } else if runtime.state.approved {
        runtime.commit_graph_revision(
            graph,
            summary,
            (input.kind == TurnKind::Review).then_some(auto_approve),
        )?;
    } else {
        runtime.update_draft_graph(graph, id, summary.clone())?;
    }
    lifecycle::approve_committed(runtime, request.target.mode(), auto_approve)
}
