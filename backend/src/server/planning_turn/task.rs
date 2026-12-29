//! Translate the admitted input into exactly one Pi task. A prepared
//! command or continuation must not receive an extra host-authored prompt.
use super::*;

pub(super) enum PlannerTask {
    Continue,
    Review(String),
    User {
        text: String,
        literal_slash: bool,
        rework: Option<&'static str>,
    },
}

impl PlannerTask {
    pub(super) fn input<'a>(&'a self, turn_id: &'a str) -> crate::engine::ExecutionInput<'a> {
        use crate::engine::ExecutionInput;
        match self {
            Self::Continue => ExecutionInput::Continue,
            Self::Review(text) => ExecutionInput::PlannerReview { text, turn_id },
            Self::User {
                text,
                literal_slash,
                rework,
            } => ExecutionInput::PlannerTurn {
                text, literal_slash: *literal_slash, note: *rework, turn_id,
            },
        }
    }

    /// Commit the logical identity and writer cursor before any host can
    /// receive the prompt. A failed Continue keeps the original binding.
    pub(super) fn bind_dispatch(
        &self,
        lifecycle: &Lifecycle,
        input: &Admitted,
        running: &mut PlanningSummary,
        session_bytes: u64,
    ) -> ApiResult<String> {
        use crate::model::{PlannerChannel, PlannerDispatch};
        let channel = match self {
            Self::Continue => {
                return running.dispatch.map(|d| d.turn_id.to_string())
                    .ok_or_else(|| ApiError::conflict("Missing Planner continuation binding"));
            }
            Self::Review(_) => PlannerChannel::Review,
            Self::User { rework: Some(_), .. } => PlannerChannel::Rework,
            Self::User { .. } if running.workbench_input == Some(WorkbenchInput::Prepared)
                || matches!(input.request.target, TurnTarget::CommandRevision { .. }) => PlannerChannel::Prepared,
            Self::User { .. } => PlannerChannel::User,
        };
        let turn_id = match input.replacement_turn_id() {
            Some(id) => id,
            None => Uuid::parse_str(&running.planning_id).map_err(|_| ApiError::conflict("Invalid Planner turn"))?,
        };
        let mut runtime = lifecycle.service.runtime.lock()?;
        lifecycle.check_cancelled()?;
        if runtime.state.run_id != lifecycle.owner || runtime.state.mode.compile_view().planning_id.as_ref() != Some(&running.planning_id) {
            return Err(ApiError::conflict("Planner changed before input dispatch"));
        }
        // A refused append cannot leave an apparent dispatch on the
        // failure summary or sidecar.
        let mut bound = running.clone();
        bound.dispatch = Some(PlannerDispatch { turn_id, channel, session_bytes });
        runtime.emit(EventKind::PlannerTurnProgress { planning: bound.clone() })?;
        *running = bound;
        Ok(turn_id.to_string())
    }
}

impl Turn {
    pub(super) fn task(&self, lifecycle: &Lifecycle) -> ApiResult<PlannerTask> {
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
        let note = if prepared {
            None
        } else {
            pending_rework_note(&runtime.state, request.target.run_id())
        };
        // Reviews and follow-ups share the one-shot marker.
        if note.is_some() {
            runtime.emit(EventKind::PlannerReworkNoteInjected)?;
        }
        if self.input.kind == TurnKind::Review {
            return Ok(PlannerTask::Review(post_task_review_task(note)));
        }
        Ok(PlannerTask::User {
            text: goal,
            literal_slash: request.literal_slash,
            rework: note,
        })
    }
}
