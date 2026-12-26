//! Adapt the server entry points to a single normalized Planner request.
use super::*;

pub(super) struct TurnRequest {
    pub goal: String,
    pub literal_slash: bool,
    pub config: Config,
    pub mode: &'static str,
    pub images: Option<Vec<ImageAttachment>>,
    pub revision_run_id: Option<String>,
    pub background_review: bool,
    pub continue_planning_id: Option<String>,
    pub edit_sequence: Option<i64>,
}

pub(super) struct Callbacks<'a> {
    pub started: &'a mut dyn FnMut(&str, &str),
    pub route: &'a mut dyn FnMut(&Route),
    pub line: &'a mut dyn FnMut(&str),
    pub preview: Option<GraphPreviewCallback>,
}

#[allow(clippy::too_many_arguments)]
pub(in crate::server) fn plan_goal_internal(
    goal: String,
    config: Config,
    mode: Option<&str>,
    images: Option<Vec<ImageAttachment>>,
    revision_run_id: Option<String>,
    service: &Arc<Service>,
    on_route: impl FnMut(&Route),
    on_planner_line: impl FnMut(&str),
) -> PlanningResult {
    plan_goal_internal_with_started(
        goal,
        config,
        mode,
        images,
        revision_run_id,
        service,
        false,
        |_| {},
        on_route,
        on_planner_line,
    )
}

#[allow(clippy::too_many_arguments)]
pub(in crate::server) fn plan_goal_internal_with_started(
    goal: String,
    config: Config,
    mode: Option<&str>,
    images: Option<Vec<ImageAttachment>>,
    revision_run_id: Option<String>,
    service: &Arc<Service>,
    background_review: bool,
    on_started: impl FnMut(&str),
    on_route: impl FnMut(&Route),
    on_planner_line: impl FnMut(&str),
) -> PlanningResult {
    plan_goal_internal_with_options(
        goal,
        config,
        mode,
        images,
        revision_run_id,
        service,
        background_review,
        None,
        on_started,
        on_route,
        on_planner_line,
    )
}

#[allow(clippy::too_many_arguments)]
pub(in crate::server) fn plan_goal_internal_with_options(
    goal: String,
    config: Config,
    mode: Option<&str>,
    images: Option<Vec<ImageAttachment>>,
    revision_run_id: Option<String>,
    service: &Arc<Service>,
    background_review: bool,
    continue_planning_id: Option<&str>,
    on_started: impl FnMut(&str),
    on_route: impl FnMut(&Route),
    on_planner_line: impl FnMut(&str),
) -> PlanningResult {
    plan_goal_internal_with_preview(
        goal,
        false,
        config,
        mode,
        images,
        revision_run_id,
        service,
        background_review,
        continue_planning_id,
        None,
        on_started,
        on_route,
        on_planner_line,
    )
}

#[allow(clippy::too_many_arguments)]
pub(in crate::server) fn plan_goal_internal_with_preview(
    goal: String,
    literal_slash: bool,
    config: Config,
    mode: Option<&str>,
    images: Option<Vec<ImageAttachment>>,
    revision_run_id: Option<String>,
    service: &Arc<Service>,
    background_review: bool,
    continue_planning_id: Option<&str>,
    on_graph_preview: Option<GraphPreviewCallback>,
    mut on_started: impl FnMut(&str),
    on_route: impl FnMut(&Route),
    on_planner_line: impl FnMut(&str),
) -> PlanningResult {
    service.plan_goal_with_admission(
        goal,
        literal_slash,
        config,
        mode,
        images,
        revision_run_id,
        background_review,
        continue_planning_id,
        None,
        on_graph_preview,
        |run_id, _| on_started(run_id),
        on_route,
        on_planner_line,
    )
}

pub(super) fn bounded_config(mut config: Config) -> Config {
    config.max_feedback = config.max_feedback.min(MAX_FEEDBACK);
    config.max_parallel = config.max_parallel.min(MAX_GRAPH_NODE_WORKERS);
    config
}

impl Service {
    /// Report the admitted (Run, attempt) before routing or Pi output. During a
    /// revision the Run snapshot can still describe the preceding attempt.
    #[allow(clippy::too_many_arguments)]
    pub(in crate::server) fn plan_goal_with_admission(
        self: &Arc<Self>,
        goal: String,
        literal_slash: bool,
        config: Config,
        mode: Option<&str>,
        images: Option<Vec<ImageAttachment>>,
        revision_run_id: Option<String>,
        background_review: bool,
        continue_planning_id: Option<&str>,
        edit_sequence: Option<i64>,
        on_graph_preview: Option<GraphPreviewCallback>,
        mut on_started: impl FnMut(&str, &str),
        mut on_route: impl FnMut(&Route),
        mut on_planner_line: impl FnMut(&str),
    ) -> PlanningResult {
        // A continuation resumes the validated retained turn, not a new prompt.
        if edit_sequence.is_none() && continue_planning_id.is_none()
            && !crate::model::has_message_content(&goal, images.as_deref())
        {
            return Err(("Enter a goal".into(), None));
        }
        let resolved_mode =
            resolve_plan_mode(mode).map_err(|error| (ApiError::invalid(error), None))?;
        let config = bounded_config(config);
        #[cfg(feature = "fixture")]
        if config.engine != "pi" {
            return Err((
                "Automatic planning requires the Execution Instance Engine".into(),
                None,
            ));
        }
        let request = TurnRequest {
            literal_slash: literal_slash && goal.starts_with('/'),
            goal,
            config,
            mode: resolved_mode,
            images,
            revision_run_id,
            background_review,
            continue_planning_id: continue_planning_id.map(str::to_owned),
            edit_sequence,
        };
        run(
            self,
            request,
            Callbacks {
                started: &mut on_started,
                route: &mut on_route,
                line: &mut on_planner_line,
                preview: on_graph_preview,
            },
        )
    }
}

pub(in crate::server) fn plan_goal(
    goal: String,
    config: Config,
    mode: Option<String>,
    images: Option<Vec<ImageAttachment>>,
    service: &Arc<Service>,
) -> ApiResult<Snapshot> {
    plan_goal_internal(
        goal,
        config,
        mode.as_deref(),
        images,
        None,
        service,
        |_| {},
        |_| {},
    )
    .map_err(|(error, _)| error)
}
