//! One Pi conversation per Run, one graph draft per attempt. Inspect without
//! writing at admission, stage before publication, recheck at dispatch.
use super::*;
use std::path::Path;

pub(super) struct RetainedDraft {
    session_dir: PathBuf,
    graph: Vec<u8>,
    edit: Option<crate::session_branch::PlannerEditDelivery>,
}

impl Admitted {
    /// Only a turn already in the Pi session can use the private continuation
    /// prompt. The graph still belongs to the same draft in either case.
    pub(super) fn continues_context(&self) -> bool {
        self.continuation
            .as_ref()
            .is_some_and(RetainedDraft::continues_context)
    }
}

impl RetainedDraft {
    fn continues_context(&self) -> bool {
        self.edit.as_ref().is_none_or(|edit| edit.delivered)
    }

    pub(super) fn stage(&self, planning_id: &str) -> ApiResult<()> {
        if !self.continues_context() {
            // An undelivered edit may not have created its first session.
            fs::create_dir_all(&self.session_dir).map_err(ApiError::internal)?;
        }
        fs::write(draft_path(&self.session_dir, planning_id), &self.graph)
            .map_err(ApiError::internal)
    }
}

fn draft_path(directory: &Path, planning_id: &str) -> PathBuf {
    directory.join(format!("graph-{planning_id}.json"))
}

pub(super) fn retained_draft(
    runtime: &Runtime,
    repository: &Path,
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
    let (session_dir, session) = planner_session_for_workspace(root, repository, &runtime.state)
        .map_err(|e| {
            if saved.is_some() {
                uncertain_edit(e)
            } else {
                ApiError::from(e)
            }
        })?;
    // The durable failure proves this review never reached Pi. Validate
    // the original binding before allowing it to start without a draft.
    // A missing file alone never authorizes resending a prompt.
    let opening = planner_opening(&runtime.state);
    if unstarted_review {
        if let Some(mut session) = session {
            validate_planner_continuation_history(&mut session, opening).map_err(|error| {
                ApiError::internal(format!("Cannot continue Planner session: {error}"))
            })?;
        }
        return Ok(None);
    }
    let edit = if let Some((edit, attempts)) = saved {
        let proof = crate::session_branch::PlannerEditDelivery::inspect(
            &session_dir,
            &runtime.state.run_id,
            &workspace,
            edit.input.session_cut.as_ref(),
            edit.instruction,
            edit.input.images.as_deref().unwrap_or_default(),
        )
        .map_err(uncertain_edit)?;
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
            return Ok(Some(RetainedDraft {
                session_dir,
                graph,
                edit: Some(proof),
            }));
        }
        Some(proof)
    } else {
        let mut session = session.ok_or("Cannot continue: the Planner session is missing")?;
        validate_planner_continuation_history(&mut session, opening).map_err(|error| {
            ApiError::internal(format!("Cannot continue Planner session: {error}"))
        })?;
        None
    };
    let graph = fs::read(draft_path(&session_dir, previous_id)).map_err(|error| {
        ApiError::internal(format!("Cannot read retained Planner draft: {error}"))
    })?;
    let graph: Graph = serde_json::from_slice(&graph)
        .map_err(|error| ApiError::internal(format!("Invalid retained Planner draft: {error}")))?;
    let graph = serde_json::to_vec(&graph).map_err(ApiError::internal)?;
    Ok(Some(RetainedDraft {
        session_dir,
        graph,
        edit,
    }))
}

fn uncertain_edit(error: String) -> ApiError {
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
    let file =
        crate::session_branch::files::find_private_file(&path)?.ok_or("Planner log disappeared")?;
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
        let row: serde_json::Value =
            serde_json::from_str(&line).map_err(|_| "Unexpected Planner output")?;
        if !matches!(
            row["type"].as_str(),
            Some("pi_n_process_started" | "pi_n_session_resumed" | "pi_n_process_exited")
        ) {
            return Err("Planner output contains activity after the edit".into());
        }
    }
}

pub(super) struct PlannerSession {
    pub directory: PathBuf,
    pub id: String,
    pub graph_path: PathBuf,
}

impl Turn {
    pub(super) fn session(&self, lifecycle: &Lifecycle) -> ApiResult<PlannerSession> {
        let repository = &self.input.repository;
        let id = lifecycle.owner.clone();
        let ((directory, session), opening) = {
            let runtime = lifecycle.service.runtime.lock()?;
            if runtime.state.run_id != id {
                return Err(ApiError::conflict("Run changed during Planner preparation"));
            }
            (
                planner_session_for_workspace(&self.input.root, repository, &runtime.state)?,
                planner_opening(&runtime.state),
            )
        };
        // Admission and launch straddle a published attempt. Do not reuse
        // an earlier path check, or silently replace a lost continuation.
        let edit = self
            .input
            .continuation
            .as_ref()
            .and_then(|draft| draft.edit.as_ref());
        if let Some(edit) = edit {
            edit.recheck(&directory, &id, repository)
                .map_err(uncertain_edit)?;
        }
        if let Some(mut session) = session {
            if self.input.kind == TurnKind::Review
                || (self.input.continues_context() && edit.is_none())
            {
                validate_planner_continuation_history(&mut session, opening)
                    .map_err(|error| format!("Cannot resume Planner session: {error}"))?;
            }
        } else if self.input.continues_context() {
            return Err("Cannot continue: the Planner session is missing".into());
        }
        fs::create_dir_all(&directory).map_err(ApiError::internal)?;
        let graph_path = draft_path(&directory, &self.running.planning_id);
        // A continuation's draft was already copied before publishing the turn.
        if self.input.continuation.is_none() {
            let graph = self.input.original_graph.as_ref();
            let empty = Graph::default();
            let bytes = serde_json::to_vec(graph.unwrap_or(&empty)).map_err(ApiError::internal)?;
            fs::write(&graph_path, bytes).map_err(ApiError::internal)?;
        }
        Ok(PlannerSession {
            directory,
            id,
            graph_path,
        })
    }
}
