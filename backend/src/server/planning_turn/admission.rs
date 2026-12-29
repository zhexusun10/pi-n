//! Validate the selected Run and retained draft before allocating an attempt.
use super::*;
use std::time::Instant;

use crate::runtime::{PlannerIntent, PlannerTargetError};

use session::RetainedDraft;

pub(super) struct Admitted {
    pub request: TurnRequest,
    pub replacement_id: Option<String>,
    pub kind: TurnKind,
    pub root: PathBuf,
    pub repository: PathBuf,
    pub source: Arc<Mutex<()>>,
    pub original_goal: String,
    pub original_graph: Option<Arc<crate::compiler::CompiledGraph>>,
    pub continuation: Option<RetainedDraft>,
    pub started: Instant,
    pub created_at: u64,
}

pub(super) fn admit(lifecycle: &Lifecycle, mut request: TurnRequest) -> ApiResult<Admitted> {
    let (kind, original_graph, original_goal, root, replacement_id) = {
        let runtime = lifecycle.service.runtime.lock()?;
        let (kind, graph) = bind_run(&runtime, &mut request)?;
        let replacement_id = bind_replacement(&runtime.state, &mut request)?;
        if replacement_id.is_some() {
            crate::session_branch::ensure_planner_marker(&runtime.root, &runtime.state)?;
        }
        let goal = if kind == TurnKind::New {
            request.goal.clone()
        } else {
            runtime.state.original_goal.clone()
        };
        (kind, graph, goal, runtime.root.clone(), replacement_id)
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
    validate_planning_preflight(config)?;
    let continuation = if let Some(id) = request.target.continuation().map(str::to_owned) {
        let runtime = lifecycle.service.runtime.lock()?;
        if runtime.state.run_id != lifecycle.owner {
            return Err(ApiError::conflict("Run changed during graph revision"));
        }
        let unstarted = match validate_continuation(&runtime.state, &request, &id)? {
            PlannerContinuation::Review { unstarted, .. } if kind == TurnKind::Review => unstarted,
            PlannerContinuation::Ordinary { .. } if kind != TurnKind::Review => false,
            _ => return Err(ApiError::conflict("Planner continuation target changed")),
        };
        session::retained_draft(&runtime, &repository, &id, &mut request, unstarted)?
    } else {
        None
    };
    Ok(Admitted {
        request,
        replacement_id,
        kind,
        root,
        repository,
        source,
        original_goal,
        original_graph,
        continuation,
        started,
        created_at,
    })
}

/// Only the matching request can consume an edit. Unrelated revisions and
/// automatic reviews cannot occupy its position in the shared Pi session.
fn bind_replacement(state: &Snapshot, request: &mut TurnRequest) -> ApiResult<Option<String>> {
    let pending = request
        .target
        .run_id()
        .and_then(|_| state.pending_planner_edit());
    match (pending, request.target.edit_sequence()) {
        (None, None) => Ok(None),
        (Some(edit), Some(sequence))
            if edit.sequence == sequence
                && request.goal.trim() == edit.instruction
                && request.images.is_none() =>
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

fn bind_run(runtime: &Runtime, request: &mut TurnRequest) -> ApiResult<(TurnKind, Option<Arc<crate::compiler::CompiledGraph>>)> {
    let Some((run_id, intent)) = request.target.revision() else {
        runtime.apply_graph_settings(&mut request.config)?;
        return Ok((TurnKind::New, None));
    };
    if matches!(intent, PlannerIntent::Continue { .. }) && request.images.as_ref().is_some_and(|items| !items.is_empty()) {
        return Err(target_error(PlannerTargetError::Continuation(ContinuationError::Ineligible)));
    }
    let kind = intent.bind(&runtime.state, run_id, &mut request.config)
        .map_err(target_error)?;
    if kind == TurnKind::Review {
        request.target.pin_review(runtime.state.event_cursor());
    }
    Ok((kind, Some(runtime.state.compiled_handle().clone())))
}

fn target_error(error: PlannerTargetError) -> ApiError {
    match error {
        PlannerTargetError::Unavailable(reason) => ApiError::conflict(reason),
        PlannerTargetError::ReviewChanged => ApiError::conflict("Review target changed. Reload before continuing."),
        PlannerTargetError::Continuation(reason) => match reason {
            ContinuationError::MissingFailure => "The failed Planner turn is not recorded".into(),
            ContinuationError::Replaced => ApiError::conflict(
                "The graph changed after this Planner turn; its draft can no longer be resumed safely",
            ),
            ContinuationError::MissingWorkspace => "Missing Planner workspace".into(),
            _ => "The selected Planner turn is no longer eligible for continuation".into(),
        },
    }
}

fn validate_continuation<'a>(
    state: &'a Snapshot,
    request: &TurnRequest,
    id: &str,
) -> ApiResult<PlannerContinuation<'a>> {
    let ineligible = || target_error(PlannerTargetError::Continuation(ContinuationError::Ineligible));
    let Some((run, PlannerIntent::Continue { planning, review_at })) = request.target.revision() else {
        return Err(ineligible());
    };
    if run != state.run_id || id != planning || request.images.as_ref().is_some_and(|v| !v.is_empty()) {
        return Err(ineligible());
    }
    state.checked_planner_continuation(id, review_at).map_err(target_error)
}

#[test]
fn planner_continuation_detects_graph_changes_from_opening_message_edits() {
    let planning = PlanningSummary {
        planning_id: "interrupted".into(),
        run_id: Some("run".into()),
        worktree: Some("project".into()),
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
        images: None,
        target: TurnTarget::Continue {
            run: "run".into(),
            planning: planning.planning_id.clone(),
        },
    };
    let mut state = Snapshot {
        mode: crate::model::CompileState {
            config: Some(request.config.clone()),
            planning_id: Some(planning.planning_id.clone()),
            planning: Some(planning.clone()),
            ..Default::default()
        }.into(),
        run_id: "run".into(),
        lifecycle: crate::model::RunState::fixture("completed", true),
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
                retained_steer_sequences: vec![],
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
                planner_cut: crate::model::PlannerCut::default().for_attempt("next"),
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

    // Even a matching, eligible ordinary attempt cannot satisfy a pinned review.
    let mut pinned = request;
    pinned.target.pin_review(state.event_cursor());
    let err = validate_continuation(&state, &pinned, &planning.planning_id).unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict);
}
