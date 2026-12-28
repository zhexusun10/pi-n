//! Persist a recoverable attempt before publishing its identity or starting Pi.
use super::*;

pub(super) struct Turn {
    pub input: Admitted,
    pub directory: PathBuf,
    pub running: PlanningSummary,
    pub dispatched: bool,
    #[cfg(not(feature = "fixture"))]
    pub first_turn: Option<crate::engine::home::FirstTurnBinding>,
}

/// Decide the source once, while the Run still owns admission. Only user
/// turns have editable text and a possible literal-slash preference.
pub(super) enum PlannerTask {
    Continue,
    Review(String),
    User { text: String, literal_slash: bool, rework: Option<&'static str> },
}

impl PlannerTask {
    pub(super) fn input(&self) -> crate::engine::ExecutionInput<'_> {
        use crate::engine::ExecutionInput;
        match self {
            Self::Continue => ExecutionInput::Continue,
            Self::Review(text) => ExecutionInput::PlannerReview { text },
            Self::User { text, literal_slash, rework } => match rework {
                Some(note) => ExecutionInput::PlannerRework { text, literal_slash: *literal_slash, note },
                None => ExecutionInput::Text { text, literal_slash: *literal_slash },
            },
        }
    }
}

#[cfg(all(test, feature = "fixture"))]
pub(super) fn prepare(lifecycle: &Lifecycle, input: Admitted) -> ApiResult<Turn> {
    prepare_turn(lifecycle, input, PendingAdmission::default())
}

pub(super) fn prepare_turn(
    lifecycle: &Lifecycle,
    input: Admitted,
    mut pending: PendingAdmission<'_>,
) -> ApiResult<Turn> {
    lifecycle.check_cancelled()?;
    let request = &input.request;
    let owner = &lifecycle.owner;
    // Reserve the new project binding before writing any recoverable files.
    // Once PlanningStarted commits, deletion checks the live Run instead.
    let gate = if input.kind == TurnKind::New {
        let app = lifecycle.service.runtime.lock()?.app.clone();
        Some(
            app.binding_gate(&request.config.repository)
                .map_err(ApiError::internal)?,
        )
    } else {
        None
    };
    let _binding = gate
        .as_ref()
        .map(|gate| {
            gate.try_read()
                .map_err(|_| ApiError::conflict("Project removal in progress; retry the operation"))
        })
        .transpose()?;
    let planning_id = input.replacement_id.clone().unwrap_or_else(|| Uuid::new_v4().to_string());
    let directory = input.root.join("planning").join(&planning_id);
    reserve_files(lifecycle, &input, &planning_id)?;
    fs::create_dir_all(&directory).map_err(ApiError::internal)?;
    // A crash after PlanningStarted must still leave a retryable draft.
    if let Some(draft) = &input.continuation {
        if !input.continues_context() {
            // Preflight may have failed before Pi created its first session.
            fs::create_dir_all(&draft.session_dir).map_err(ApiError::internal)?;
        }
        fs::write(
            draft.session_dir.join(format!("graph-{planning_id}.json")),
            &draft.graph,
        )
        .map_err(ApiError::internal)?;
    }
    let record = serde_json::json!({
        "formatVersion": 1,
        // A copied review draft is provisional until PlannerReviewStarted.
        // Recovery must not expose a rejected start as a foreground revision.
        "requiresPlanningStarted": input.replacement_id.is_some() || input.kind != TurnKind::Revision,
        "editSequence": request.target.edit_sequence(),
        "goal": request.goal,
        "literalSlash": request.literal_slash,
        "config": request.config,
        "mode": request.target.mode(),
        "revisionRunId": request.target.run_id(),
        "runId": owner,
        "backgroundReview": input.kind == TurnKind::Review,
        "continuePlanningId": request.target.continuation(),
        "continuationInitial": input.kind == TurnKind::InitialRetry
    });
    fs::write(
        directory.join("request.json"),
        serde_json::to_vec(&record).map_err(ApiError::internal)?,
    )
    .map_err(ApiError::internal)?;
    let mut running = PlanningSummary {
        workbench_input: pending.workbench_input(),
        planning_id,
        literal_slash: request.literal_slash,
        status: Some("running".into()),
        created_at: Some(input.created_at),
        repository: Some(request.config.repository.clone()),
        plan_type: Some(request.target.mode().to_string()),
        goal: Some(if input.kind == TurnKind::Review {
            input.original_goal.clone()
        } else {
            request.goal.clone()
        }),
        run_id: Some(owner.clone()),
        continued_from: request.target.continuation().map(str::to_owned),
        ..Default::default()
    };
    if request.target.mode() == "graph" {
        running.worktree = Some(
            crate::native::host_path(&input.repository)
                .to_string_lossy()
                .into_owned(),
        );
        running
            .roles
            .insert("planner".into(), PlanningRoleMetrics::default());
    }
    if input.kind == TurnKind::Review {
        let runtime = lifecycle.service.runtime.lock()?;
        let execution = runtime.state.planner_projection().delivery_id()
            .ok_or("No graph delivery to review")?;
        running.review = Some(ReviewDelivery { execution_id: execution.to_owned() });
    }
    write_planning_summary(&directory, &running).map_err(ApiError::internal)?;
    publish(lifecycle, &input, &running, &mut pending)?;
    lifecycle.publish_identity(&input.root, &running.planning_id);
    Ok(Turn {
        input,
        directory,
        running,
        dispatched: false,
        #[cfg(not(feature = "fixture"))]
        first_turn: pending.first_turn,
    })
}

// Persist provisional ownership before the first filesystem write so startup
// can reclaim an attempt that never reached PlanningStarted.
fn reserve_files(lifecycle: &Lifecycle, input: &Admitted, planning_id: &str) -> ApiResult<()> {
    let owner = &lifecycle.owner;
    let runtime = lifecycle.service.runtime.lock()?;
    runtime.store.remember_cleanup_targets(
        owner,
        &BTreeSet::from([crate::cleanup::Target::data("planning", planning_id)]),
    )?;
    crate::attachment_inputs::adopt_for_run(
        &input.root,
        &runtime.store,
        owner,
        &[input.request.goal.as_str()],
    )?;
    if let Some(images) = input.request.images.as_deref() {
        crate::attachment_inputs::adopt_images_for_run(&input.root, &runtime.store, owner, images)?;
    }
    Ok(())
}

fn publish(
    lifecycle: &Lifecycle,
    input: &Admitted,
    running: &PlanningSummary,
    pending: &mut PendingAdmission<'_>,
) -> ApiResult<()> {
    let mut runtime = lifecycle.service.runtime.lock()?;
    // Stop also needs this Run lock. Recheck after the provisional files
    // are ready and keep the lock through the actual admission.
    lifecycle.check_cancelled()?;
    if input.kind == TurnKind::New {
        runtime.replace_state(Snapshot {
            run_id: lifecycle.owner.clone(),
            ..Default::default()
        })?;
    } else if runtime.state.run_id != lifecycle.owner {
        return Err(ApiError::conflict("Run changed during graph revision"));
    }
    if let Some(id) = &input.replacement_id {
        // The claim and the last ownership check share the Run lock. The
        // running summary and request sidecar are still provisional here.
        if !runtime.state.pending_planner_edit().is_some_and(|edit| {
            Some(edit.sequence) == input.request.target.edit_sequence()
                && edit.input.planning_id == *id
        }) {
            return Err(ApiError::conflict(
                "Planner edit has changed or already started",
            ));
        }
        if !input.kind.initial() {
            runtime.emit(EventKind::PlannerTurnProgress { planning: running.clone() })?;
        }
    }
    if input.kind.initial() {
        return pending.start(&mut runtime, input, running);
    }
    if input.kind == TurnKind::Review {
        if !runtime.start_review(running.clone(), lifecycle.review.as_ref())? {
            return Err(ApiError::conflict(
                "Run is no longer ready for post-task review",
            ));
        }
    }
    pending.publish_existing(&lifecycle.owner, &running.planning_id);
    Ok(())
}

pub(super) struct PlannerSession {
    pub directory: PathBuf,
    pub id: String,
    pub graph_path: PathBuf,
}

impl Turn {
    pub fn select_workspace(&self, lifecycle: &Lifecycle) -> ApiResult<()> {
        lifecycle.check_cancelled()?;
        fs::write(
            self.directory.join("planner-workspace"),
            self.input.request.config.repository.as_bytes(),
        )
        .map_err(ApiError::internal)?;
        let mut runtime = lifecycle.service.runtime.lock()?;
        if runtime.state.run_id != lifecycle.owner {
            return Err(ApiError::conflict("Run changed during workspace selection"));
        }
        runtime.emit(EventKind::PlannerWorkspaceSelected {
            planning: self.running.clone(),
        })?;
        Ok(())
    }

    pub fn task(&self, lifecycle: &Lifecycle) -> ApiResult<PlannerTask> {
        let request = &self.input.request;
        if self.input.continues_context() {
            return Ok(PlannerTask::Continue);
        }
        let owner = &lifecycle.owner;
        let mut goal = request.goal.clone();
        let prepared = self.running.workbench_input == Some(WorkbenchInput::Prepared)
            || matches!(request.target, TurnTarget::CommandRevision { .. });
        if let Some(images) = request
            .images
            .as_deref()
            .filter(|images| !images.is_empty() && self.input.kind != TurnKind::Review)
        {
            if Uuid::parse_str(owner).is_ok() {
                lifecycle
                    .service
                    .runtime
                    .lock()?
                    .store
                    .remember_cleanup_targets(
                        owner,
                        &BTreeSet::from([crate::cleanup::Target::data(
                            crate::attachment_inputs::BUCKET,
                            owner,
                        )]),
                    )?;
            }
            let stored =
                crate::attachment_inputs::store_run_images(&self.input.root, owner, images)?;
            // Pi has already prepared the extension's exact input, including
            // images. Only a new prompt needs filesystem mentions.
            if !prepared {
                goal = crate::attachment_inputs::prepend_mentions(&stored, &goal);
            }
        }
        let mut runtime = lifecycle.service.runtime.lock()?;
        // A suspended Pi call cannot consume an extra rework message. Keep
        // the one-shot note for the next host-authored Planner prompt.
        let note = if prepared { None } else { pending_rework_note(&runtime.state, request.target.run_id()) };
        // Reviews and follow-ups share the one-shot marker.
        if note.is_some() {
            runtime.emit(EventKind::PlannerReworkNoteInjected)?;
        }
        if self.input.kind == TurnKind::Review {
            return Ok(PlannerTask::Review(post_task_review_task(note)));
        }
        Ok(PlannerTask::User { text: goal, literal_slash: request.literal_slash, rework: note })
    }

    pub fn session(&self, lifecycle: &Lifecycle) -> ApiResult<PlannerSession> {
        let repository = &self.input.repository;
        let id = lifecycle.owner.clone();
        let (directory, session) = {
            let runtime = lifecycle.service.runtime.lock()?;
            if runtime.state.run_id != id {
                return Err(ApiError::conflict("Run changed during Planner preparation"));
            }
            planner_session_for_workspace(&self.input.root, repository, &runtime.state)?
        };
        // Admission and launch straddle a published attempt. Do not reuse
        // an earlier path check, or silently replace a lost continuation.
        let edit = self.input.continuation.as_ref().and_then(|draft| draft.edit.as_ref());
        if let Some(edit) = edit {
            edit.recheck(&directory, &id, repository).map_err(admission::uncertain_edit)?;
        }
        if let Some(mut session) = session {
            if self.input.kind == TurnKind::Review || (self.input.continues_context() && edit.is_none()) {
                validate_planner_continuation_history(&mut session)
                    .map_err(|error| format!("Cannot resume Planner session: {error}"))?;
            }
        } else if self.input.continues_context() {
            return Err("Cannot continue: the Planner session is missing".into());
        }
        fs::create_dir_all(&directory).map_err(ApiError::internal)?;
        let graph_path = directory.join(format!("graph-{}.json", self.running.planning_id));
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
