//! Run Pi against the private draft and stream progress. This stage cannot commit a graph.
use super::*;
use output::{PlannerOutput, PlanningWriter};
use progress::PlannerProgress;
use tools::PlannerTools;

pub(super) struct Candidate {
    pub graph: Graph,
    pub metrics: Option<PlanningRoleMetrics>,
}

pub(super) fn execute(
    lifecycle: &Lifecycle,
    turn: &mut Turn,
    callbacks: &mut Callbacks<'_>,
) -> ApiResult<Candidate> {
    let mut writer = PlanningWriter::new(lifecycle, turn);
    (callbacks.started)(&lifecycle.owner, &turn.running.planning_id);
    lifecycle.check_cancelled()?;
    let route = Route {
        plan_type: turn.input.request.target.mode().into(),
    };
    fs::write(
        turn.directory.join("route.json"),
        serde_json::to_vec_pretty(&route).map_err(ApiError::internal)?,
    )
    .map_err(ApiError::internal)?;
    (callbacks.route)(&route);
    if turn.input.kind == TurnKind::New {
        lifecycle.service.runtime.lock()?.emit(EventKind::Routed {
            plan_type: route.plan_type.clone(),
            images: None,
        })?;
    }
    if route.plan_type == "serial" {
        let goal = &turn.input.request.goal;
        return Ok(Candidate {
            graph: Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "task".into(),
                    task: goal.clone(),
                }],
                edges: Vec::new(),
            },
            metrics: None,
        });
    }
    turn.select_workspace(lifecycle)?;
    writer.track(&turn.input.root);
    run_planner(lifecycle, turn, callbacks)
}

fn run_planner(
    lifecycle: &Lifecycle,
    turn: &mut Turn,
    callbacks: &mut Callbacks<'_>,
) -> ApiResult<Candidate> {
    let model = PiModelConfig::resolve(PiRole::Planner, &turn.input.request.config);
    let planner_config = model.effective_config(&turn.input.request.config);
    let planner_system_prompt = planner_system_prompt(
        &std::env::var("PLANNER_SYSTEM_PROMPT")
            .unwrap_or_else(|_| bundled_planner_prompt(planner_config.isolated_workspaces_enabled)),
        planner_config.post_task_review,
    )?;
    let task = turn.task(lifecycle)?;
    let session = turn.session(lifecycle)?;
    let mut output = PlannerOutput::open(turn)?;
    let batch_gate = Arc::default();
    let mut tools = PlannerTools::open(
        lifecycle,
        &turn.input,
        &session.graph_path,
        &batch_gate,
        callbacks.preview.take(),
    )?;
    let binding = tools.binding();
    #[cfg(not(feature = "fixture"))]
    {
        use crate::engine::LaunchBinding;
        let saved = matches!(
            turn.input.request.target,
            TurnTarget::CommandRevision { .. }
        );
        let valid = match (&turn.launch, turn.running.workbench_input, saved) {
            (Some(LaunchBinding::Home(first)), Some(input), false) => first.input() == input,
            (Some(LaunchBinding::Saved(_)), None, true) | (None, None, false) => true,
            _ => false,
        };
        if !valid {
            return Err(ApiError::new(
                ErrorCode::SessionContinuityLost,
                "Missing the admitted Planner host",
            ));
        }
    }
    let turn_id =
        task.bind_dispatch(lifecycle, &turn.input, &mut turn.running, session.session_bytes)?;
    write_planning_summary(&turn.directory, &turn.running).map_err(ApiError::internal)?;
    let mut progress = PlannerProgress::new(&turn.running, &planner_config.model);
    let start = std::time::Instant::now();
    // From here on even an error cannot prove that Pi did not receive input.
    turn.dispatched = true;
    let result = crate::engine::run_planner_turn(
        PiRequest {
            role: PiRole::Planner,
            config: &planner_config,
            cwd: &turn.input.repository,
            task: task.input(&turn_id),
            session_dir: &session.directory,
            extension: Some(&lifecycle.service.extension),
            tools: None,
            session_id: Some(&session.id),
            thinking: model.thinking.as_deref(),
            binding,
            system_prompt: Some(&planner_system_prompt),
            images: turn.input.request.images.as_deref(),
        },
        &turn.running.planning_id,
        |text| {
            output.capture(lifecycle, &text, |event| {
                progress.observe(lifecycle, event);
                #[cfg(not(feature = "fixture"))]
                if event["type"] == "pi_n_process_started" && turn.input.kind != TurnKind::Review {
                    crate::engine::warm_source_graph_node(&turn.input.request.config);
                }
                tools.observe(event);
            });
            (callbacks.line)(&text);
        },
        #[cfg(not(feature = "fixture"))]
        turn.launch.take(),
    );
    // Close admission before inspecting the final graph, including on Pi failure.
    drop(tools);
    output.finish()?;
    let metrics = progress.finish(start.elapsed().as_secs_f64());
    lifecycle.check_cancelled()?;
    result?;
    if turn.input.kind == TurnKind::Review {
        notify_planning_output(&lifecycle.owner, &turn.running.planning_id);
    }
    let bytes = fs::read(&session.graph_path).map_err(ApiError::internal)?;
    let graph = serde_json::from_slice(&bytes).map_err(ApiError::internal)?;
    fs::write(turn.directory.join("graph.json"), bytes).map_err(ApiError::internal)?;
    Ok(Candidate {
        graph,
        metrics: Some(metrics),
    })
}
