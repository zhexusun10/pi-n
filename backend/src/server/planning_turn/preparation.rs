//! Persist a recoverable attempt before publishing its identity or starting Pi.
use super::*;

pub(super) struct Turn {
    pub input: Admitted,
    pub directory: PathBuf,
    pub running: PlanningSummary,
    pub dispatched: bool,
    #[cfg(not(feature = "fixture"))]
    pub launch: Option<crate::engine::LaunchBinding>,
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
    // A crash immediately after publication must leave the draft retryable.
    if let Some(draft) = &input.continuation {
        draft.stage(&planning_id)?;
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
        dispatch: input.continued_dispatch(),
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
        launch: pending.first_turn.map(crate::engine::LaunchBinding::Home),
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
}
