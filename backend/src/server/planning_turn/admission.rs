//! Validate the selected Run and retained draft before allocating an attempt.
use super::*;
use std::time::Instant;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum TurnKind {
    New,
    InitialRetry,
    Revision,
    Review,
}

impl TurnKind {
    pub fn initial(self) -> bool {
        matches!(self, Self::New | Self::InitialRetry)
    }
}

pub(super) struct RetainedDraft {
    pub session_dir: PathBuf,
    pub graph: Vec<u8>,
}

pub(super) struct Admitted {
    pub request: TurnRequest,
    pub replacement_id: Option<String>,
    pub kind: TurnKind,
    pub root: PathBuf,
    pub repository: PathBuf,
    pub source: Arc<Mutex<()>>,
    pub original_goal: String,
    pub legacy_steers: crate::session_branch::LegacyPlannerSteers,
    pub original_graph: Option<Graph>,
    pub continuation: Option<RetainedDraft>,
    pub started: Instant,
    pub created_at: u64,
}

pub(super) fn admit(lifecycle: &Lifecycle, mut request: TurnRequest) -> ApiResult<Admitted> {
    let (kind, original_graph, original_goal, legacy_steers, root, replacement_id) = {
        let runtime = lifecycle.service.runtime.lock()?;
        let (kind, graph) = bind_run(&runtime, &mut request)?;
        let replacement_id = bind_replacement(&runtime.state, &mut request)?;
        if replacement_id.is_some() {
            crate::session_branch::ensure_planner_marker(&runtime.root, &runtime.state)?;
        }
        let (goal, receipts) = if kind == TurnKind::New {
            (request.goal.clone(), Default::default())
        } else {
            (
                runtime.state.original_goal.clone(),
                crate::session_branch::legacy_planner_steers(&runtime.state),
            )
        };
        (kind, graph, goal, receipts, runtime.root.clone(), replacement_id)
    };
    let started = Instant::now();
    let created_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let config = &request.config;
    let repository = PathBuf::from(&config.repository);
    // Reject invalid paths before resolving a lock key (which canonicalizes
    // the path), then revalidate in case the binding changed while waiting.
    crate::workspace::validate_binding(&repository)?;
    let source = source_lock(&repository)?;
    {
        let _guard = source.lock()?;
        crate::workspace::validate_binding(&repository)?;
    }
    lifecycle.check_cancelled()?;
    validate_planning_preflight(config, Some(request.mode))?;
    let continuation = if let Some(id) = &request.continue_planning_id {
        let runtime = lifecycle.service.runtime.lock()?;
        if runtime.state.run_id != lifecycle.owner {
            return Err(ApiError::conflict("Run changed during graph revision"));
        }
        validate_continuation(&runtime.state, &request, id)?;
        Some(retained_draft(&runtime, &repository, id)?)
    } else {
        None
    };
    // A user-initiated continuation is still the same kind of turn. Set this
    // only after validating the foreground request against the retained draft.
    request.background_review = kind == TurnKind::Review;
    Ok(Admitted {
        request,
        replacement_id,
        kind,
        root,
        repository,
        source,
        original_goal,
        legacy_steers,
        original_graph,
        continuation,
        started,
        created_at,
    })
}

/// Only the matching request can consume an edit. Unrelated revisions and
/// automatic reviews cannot occupy its position in the shared Pi session.
fn bind_replacement(state: &Snapshot, request: &mut TurnRequest) -> ApiResult<Option<String>> {
    let pending = request.revision_run_id.as_ref().and_then(|_| state.pending_planner_edit());
    match (pending, request.edit_sequence) {
        (None, None) => Ok(None),
        (Some(edit), Some(sequence)) if edit.sequence == sequence
            && !request.background_review && request.continue_planning_id.is_none()
            && request.goal.trim() == edit.instruction && request.images.is_none() =>
        {
            request.goal = edit.instruction.to_owned();
            request.literal_slash = edit.literal_slash;
            request.images.clone_from(&edit.input.images);
            Ok(Some(edit.input.planning_id.clone()))
        }
        (Some(_), None) => Err(ApiError::conflict("Start the saved Planner edit before submitting another turn")),
        _ => Err(ApiError::conflict("Planner edit has changed or already started")),
    }
}

fn bind_run(runtime: &Runtime, request: &mut TurnRequest) -> ApiResult<(TurnKind, Option<Graph>)> {
    request.config.clear_legacy_workspace_settings();
    let Some(run_id) = &request.revision_run_id else {
        if request.continue_planning_id.is_some() {
            return Err("Select the original Run to continue the Planner".into());
        }
        request.config.feedback_enabled =
            runtime.feedback_enabled(request.config.feedback_enabled)?;
        return Ok((TurnKind::New, None));
    };
    if request.mode != "graph" {
        return Err("Graph revisions require graph mode".into());
    }
    let config = &request.config;
    if runtime.result_writer_active() {
        return Err(ApiError::conflict(
            "Wait for the published result to finish before revising the graph",
        ));
    }
    if runtime.state.run_id != *run_id
        || runtime.state.plan_type.as_deref() != Some("graph")
        || matches!(
            runtime.state.phase.as_str(),
            "publishing" | "merging" | "publication_failed"
        )
    {
        return Err(ApiError::conflict(
            "Graph is no longer available for revision",
        ));
    }
    let Some(bound_repository) = runtime.state.config.as_ref().and_then(|current| {
        (current.repository == config.repository
            || crate::path_identity::same_repository_binding(
                &current.repository,
                &config.repository,
            ))
        .then(|| current.repository.clone())
    }) else {
        return Err(ApiError::conflict(
            "Graph is no longer available for revision",
        ));
    };
    request.config.repository = bound_repository;
    let review = if let Some(id) = &request.continue_planning_id {
        // A failed review's draft has not been approved. Retrying it as an
        // ordinary revision would dispatch its changes on the old approval.
        matches!(
            validate_continuation(&runtime.state, request, id)?,
            EventKind::PlannerReviewFinished { .. }
        )
    } else {
        request.background_review
    };
    let config = &mut request.config;
    let initial = !runtime.state.events.iter().any(|event| {
        matches!(
            event.kind,
            EventKind::Created { .. } | EventKind::GraphRevised { .. }
        )
    });
    // Freeze session-level Planner settings on the Run so mid-session
    // Settings edits only apply to new sessions and never bust the KV cache.
    if let Some(frozen) = runtime.state.config.as_ref() {
        config.feedback_enabled = frozen.feedback_enabled;
        config.post_task_review = frozen.post_task_review;
        config.planner_write_tools = frozen.planner_write_tools;
    }
    let kind = if initial {
        TurnKind::InitialRetry
    } else if review {
        TurnKind::Review
    } else {
        TurnKind::Revision
    };
    Ok((kind, Some(runtime.state.graph.clone())))
}

fn validate_continuation<'a>(
    state: &'a Snapshot,
    request: &TurnRequest,
    id: &str,
) -> ApiResult<&'a EventKind> {
    let latest = state
        .planning
        .as_ref()
        .ok_or("No Planner turn to continue")?;
    if request.background_review
        || !is_valid_planning_id(id)
        || request
            .images
            .as_ref()
            .is_some_and(|items| !items.is_empty())
        || latest.planning_id != id
        || latest.status.as_deref() != Some("failed")
        || latest.plan_type.as_deref() != Some("graph")
    {
        return Err("The selected Planner turn is no longer eligible for continuation".into());
    }
    let failure = state
        .events
        .iter()
        .rev()
        .find(|event| match &event.kind {
            EventKind::PlanningFailed { planning }
            | EventKind::PlannerTurnAborted { planning }
            | EventKind::PlannerReviewFinished { planning, .. } => {
                planning.planning_id == id && planning.status.as_deref() == Some("failed")
            }
            _ => false,
        })
        .ok_or("The failed Planner turn is not recorded")?;
    if !RunDecision::PlannerContinuation.is_current(state, failure.sequence) {
        return Err(ApiError::conflict(
            "The graph changed after this Planner turn; its draft can no longer be resumed safely",
        ));
    }
    Ok(&failure.kind)
}

fn retained_draft(
    runtime: &Runtime,
    repository: &std::path::Path,
    previous_id: &str,
) -> ApiResult<RetainedDraft> {
    let root = &runtime.root;
    let previous = runtime
        .state
        .planning
        .as_ref()
        .ok_or("Missing Planner turn")?;
    let workspace = PathBuf::from(
        previous
            .worktree
            .as_ref()
            .ok_or("Missing Planner workspace")?,
    );
    // Never silently replay a legacy private turn against source:
    // its edits and draft may depend on unpublished files.
    if previous.workspace_execution_id.is_some()
        || !crate::path_identity::same_path(&workspace, repository)
    {
        return Err("Cannot continue this Planner turn: the workspace policy now uses source. Its private workspace and history are retained; send a new Planner message to work in source.".into());
    }
    if !workspace.is_dir() {
        return Err("The retained Planner workspace is missing".into());
    }
    // Admission must be read-only: even a valid session may have a missing
    // or invalid draft. Rebind only after the new attempt is admitted.
    let (session_dir, session) =
        planner_session_for_workspace(root, repository, &workspace, &runtime.state)?;
    let mut session = session.ok_or("Cannot continue: the Planner session is missing")?;
    validate_planner_continuation_history(&mut session)
        .map_err(|error| ApiError::internal(format!("Cannot continue Planner session: {error}")))?;
    let graph =
        fs::read(session_dir.join(format!("graph-{previous_id}.json"))).map_err(|error| {
            ApiError::internal(format!("Cannot read retained Planner draft: {error}"))
        })?;
    // Pre-migration drafts carried the opening message. Never copy it into a new IR.
    let mut value: serde_json::Value = serde_json::from_slice(&graph)
        .map_err(|error| ApiError::internal(format!("Invalid retained Planner draft: {error}")))?;
    if let Some(object) = value.as_object_mut() {
        object.remove("originalGoal");
    }
    let graph: Graph = serde_json::from_value(value)
        .map_err(|error| ApiError::internal(format!("Invalid retained Planner draft: {error}")))?;
    let graph = serde_json::to_vec(&graph).map_err(ApiError::internal)?;
    Ok(RetainedDraft { session_dir, graph })
}

#[test]
fn planner_continuation_detects_graph_changes_from_opening_message_edits() {
    let planning = PlanningSummary {
        planning_id: "interrupted".into(),
        status: Some("failed".into()),
        plan_type: Some("graph".into()),
        ..Default::default()
    };
    let request = TurnRequest {
        goal: "continue".into(),
        literal_slash: false,
        config: serde_json::from_value(serde_json::json!({
            "repository": "project", "model": "mock/model"
        }))
        .unwrap(),
        mode: "graph",
        images: None,
        revision_run_id: Some("run".into()),
        background_review: false,
        continue_planning_id: Some(planning.planning_id.clone()),
        edit_sequence: None,
    };
    let mut state = Snapshot {
        planning: Some(planning.clone()),
        events: vec![Event {
            sequence: 1,
            timestamp: 1,
            kind: EventKind::PlannerTurnAborted {
                planning: planning.clone(),
            },
        }],
        ..Default::default()
    };
    for first_turn in [false, true] {
        for kind in [
            EventKind::ConversationEdited {
                literal_slash: false,
                nodes: vec!["worker".into()],
                target: "worker".into(),
                instruction: "new task".into(),
                images: None,
                writer_execution_id: None,
                session_cut: None,
                from_execution_id: "attempt".into(),
                from_event_sequence: 0,
                from_output_offset: None,
                retained_steer_sequences: None,
                old_instruction: "old task".into(),
                first_turn,
                selected_version: None,
                source_direct: false,
            },
            EventKind::PlannerConversationEdited {
                literal_slash: false,
                old_instruction: "old goal".into(),
                instruction: "new goal".into(),
                first_turn,
                selected_version: None,
                from_message_timestamp: None,
                from_occurrence: None,
                planner_cut: None,
            },
        ] {
            state.events.push(Event {
                sequence: 2,
                timestamp: 2,
                kind,
            });
            let result = validate_continuation(&state, &request, &planning.planning_id);
            if first_turn {
                assert_eq!(result.unwrap_err().code, ErrorCode::Conflict);
            } else {
                result.unwrap();
            }
            state.events.pop();
        }
    }
}
