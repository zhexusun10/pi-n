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
    pub edit: Option<crate::session_branch::PlannerEditDelivery>,
}

impl Admitted {
    /// Only a turn already in the Pi session can use the private continuation
    /// prompt. The graph still belongs to the same draft in either case.
    pub(super) fn continues_context(&self) -> bool {
        self.continuation.as_ref().is_some_and(|draft| {
            draft.edit.as_ref().is_none_or(|edit| edit.delivered)
        })
    }
}

pub(super) struct Admitted {
    pub request: TurnRequest,
    pub replacement_id: Option<String>,
    pub kind: TurnKind,
    pub root: PathBuf,
    pub repository: PathBuf,
    pub source: Arc<Mutex<()>>,
    pub original_goal: String,
    pub original_graph: Option<Graph>,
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
    validate_planning_preflight(config, Some(request.target.mode()))?;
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
        retained_draft(&runtime, &repository, &id, &mut request, unstarted)?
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

fn bind_run(runtime: &Runtime, request: &mut TurnRequest) -> ApiResult<(TurnKind, Option<Graph>)> {
    let Some(run_id) = request.target.run_id() else {
        runtime.apply_graph_settings(&mut request.config)?;
        return Ok((TurnKind::New, None));
    };
    let config = &request.config;
    if let Some(reason) = runtime.state.planner_revision_blocker(run_id) {
        return Err(ApiError::conflict(reason));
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
    let review = if let Some(id) = request.target.continuation() {
        // A failed review's draft has not been approved. Retrying it as an
        // ordinary revision would dispatch its changes on the old approval.
        match validate_continuation(&runtime.state, request, id)? {
            PlannerContinuation::Ordinary { .. } => false,
            PlannerContinuation::Review { .. } => {
                request.target.pin_review(runtime.state.event_cursor());
                true
            }
        }
    } else {
        request.target.is_automatic_review()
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
        config.isolated_workspaces_enabled = frozen.isolated_workspaces_enabled;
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
) -> ApiResult<PlannerContinuation<'a>> {
    let ineligible = || ApiError::from("The selected Planner turn is no longer eligible for continuation");
    if request.target.run_id() != Some(&state.run_id)
        || request.target.continuation() != Some(id)
        || request.images.as_ref().is_some_and(|items| !items.is_empty())
    {
        return Err(ineligible());
    }
    let planner = state.planner_projection();
    let continuation = planner.continuation.map_err(|reason| match reason {
        ContinuationError::MissingFailure => "The failed Planner turn is not recorded".into(),
        ContinuationError::Replaced => ApiError::conflict(
            "The graph changed after this Planner turn; its draft can no longer be resumed safely",
        ),
        ContinuationError::MissingWorkspace => "Missing Planner workspace".into(),
        _ => ineligible(),
    })?;
    let (target, review) = match continuation {
        PlannerContinuation::Review { planning_id, .. } => (planning_id, true),
        PlannerContinuation::Ordinary { planning_id } => (planning_id, false),
    };
    if target != id {
        return Err(ineligible());
    }
    // Preserve the first observation through preflight, including Compile selection.
    if let TurnTarget::ContinueReview { seen, .. } = &request.target {
        if !review || !state.observed(&state.run_id, *seen) || !planner.review_current(*seen) {
            return Err(ApiError::conflict("Review target changed. Reload before continuing."));
        }
    }
    Ok(continuation)
}

fn retained_draft(
    runtime: &Runtime,
    repository: &std::path::Path,
    previous_id: &str,
    request: &mut TurnRequest,
    unstarted_review: bool,
) -> ApiResult<Option<RetainedDraft>> {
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
    if !crate::path_identity::same_path(&workspace, repository) {
        return Err("Unsupported Planner workspace: expected the bound source project".into());
    }
    if !workspace.is_dir() {
        return Err("The retained Planner workspace is missing".into());
    }
    // Admission must be read-only: even a valid session may have a missing
    // or invalid draft. Rebind only after the new attempt is admitted.
    let saved = runtime.state.planner_edit_for_attempt(previous_id);
    let (session_dir, session) =
        planner_session_for_workspace(root, repository, &runtime.state).map_err(|e| {
            if saved.is_some() { uncertain_edit(e) } else { ApiError::from(e) }
        })?;
    // The durable failure proves this review never reached Pi. Validate
    // the original binding before allowing it to start without a draft.
    // A missing file alone never authorizes resending a prompt.
    if unstarted_review {
        if let Some(mut session) = session {
            validate_planner_continuation_history(&mut session)
                .map_err(|error| ApiError::internal(format!("Cannot continue Planner session: {error}")))?;
        }
        return Ok(None);
    }
    let edit = if let Some((edit, attempts)) = saved {
        let proof = crate::session_branch::PlannerEditDelivery::inspect(
            &session_dir, &runtime.state.run_id, &workspace,
            edit.input.session_cut.as_ref(), edit.instruction,
            edit.input.images.as_deref().unwrap_or_default(),
        ).map_err(uncertain_edit)?;
        request.goal = edit.instruction.to_owned();
        request.literal_slash = !proof.delivered && edit.literal_slash;
        if !proof.delivered {
            for attempt in attempts {
                require_no_planner_activity(root, attempt).map_err(uncertain_edit)?;
            }
            request.images.clone_from(&edit.input.images);
            // A crash immediately after the claim can predate even creation
            // of the draft. No Pi input means the admitted graph is untouched.
            let graph = serde_json::to_vec(&runtime.state.graph).map_err(ApiError::internal)?;
            return Ok(Some(RetainedDraft { session_dir, graph, edit: Some(proof) }));
        }
        Some(proof)
    } else {
        let mut session = session.ok_or("Cannot continue: the Planner session is missing")?;
        validate_planner_continuation_history(&mut session)
            .map_err(|error| ApiError::internal(format!("Cannot continue Planner session: {error}")))?;
        None
    };
    let graph =
        fs::read(session_dir.join(format!("graph-{previous_id}.json"))).map_err(|error| {
            ApiError::internal(format!("Cannot read retained Planner draft: {error}"))
        })?;
    let graph: Graph = serde_json::from_slice(&graph)
        .map_err(|error| ApiError::internal(format!("Invalid retained Planner draft: {error}")))?;
    let graph = serde_json::to_vec(&graph).map_err(ApiError::internal)?;
    Ok(Some(RetainedDraft { session_dir, graph, edit }))
}

pub(super) fn uncertain_edit(error: String) -> ApiError {
    ApiError::conflict(format!(
        "Cannot verify delivery of the saved Planner edit ({error}). Check the conversation and send a new Planner message if needed."
    ))
}

/// A missing session user is not enough if Pi already reported progress to
/// the attempt log. Replaying a tool call in that case could repeat a write.
fn require_no_planner_activity(root: &std::path::Path, attempt: &str) -> Result<(), String> {
    if !is_valid_planning_id(attempt) {
        return Err("Invalid Planner attempt".into());
    }
    let log = root.join("planning").join(attempt).join("planner.jsonl");
    let Some(path) = crate::path_safety::real_child_path(root, &log, true)? else {
        return Ok(());
    };
    let file = crate::session_branch::files::find_private_file(&path)?
        .ok_or("Planner log disappeared")?;
    let mut reader = std::io::BufReader::new(file);
    let mut line = String::new();
    loop {
        line.clear();
        if std::io::BufRead::read_line(&mut reader, &mut line).map_err(|e| e.to_string())? == 0 {
            return Ok(());
        }
        if !line.ends_with('\n') {
            return Err("Incomplete Planner output".into());
        }
        if line.trim().is_empty() || line.starts_with("[stderr] ") {
            continue;
        }
        let row: serde_json::Value = serde_json::from_str(&line).map_err(|_| "Unexpected Planner output")?;
        if !matches!(row["type"].as_str(), Some("pi_n_process_started" | "pi_n_session_resumed" | "pi_n_process_exited")) {
            return Err("Planner output contains activity after the edit".into());
        }
    }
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
        run_id: "run".into(),
        plan_type: Some("graph".into()),
        config: Some(request.config.clone()),
        planning_id: Some(planning.planning_id.clone()),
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
