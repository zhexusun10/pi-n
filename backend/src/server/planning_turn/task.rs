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
    pub(super) fn input(&self) -> crate::engine::ExecutionInput<'_> {
        use crate::engine::ExecutionInput;
        match self {
            Self::Continue => ExecutionInput::Continue,
            Self::Review(text) => ExecutionInput::PlannerReview { text },
            Self::User {
                text,
                literal_slash,
                rework,
            } => match rework {
                Some(note) => ExecutionInput::PlannerRework {
                    text,
                    literal_slash: *literal_slash,
                    note,
                },
                None => ExecutionInput::Text {
                    text,
                    literal_slash: *literal_slash,
                },
            },
        }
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
