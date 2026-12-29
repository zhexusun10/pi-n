//! Planner and node edits must still address the branch that supplied
//! their selectors. Validate under the lock that commits the session cut.
use super::*;
use crate::api_contract::BranchEdit;
use crate::session_branch::OutputUserTurn;

pub(in crate::server) enum EditTarget {
    Planner {
        request_id: String,
        images: Option<Vec<ImageAttachment>>,
        selector: Option<OutputUserTurn>,
    },
    Unstarted {
        node: String,
    },
    Pending {
        node: String,
        sequence: i64,
        images: Option<Vec<ImageAttachment>>,
    },
    Node {
        node: String,
        execution_id: String,
        images: Option<Vec<ImageAttachment>>,
        user_turn_offset: Option<usize>,
    },
}

#[cfg(all(test, feature = "fixture"))]
pub(in crate::server) fn edit_conversation(
    edit: BranchEdit,
    target: EditTarget,
    service: &Arc<Service>,
) -> ApiResult<Snapshot> {
    RunCommand::new(service, None).edit(edit, target).map(CapturedSnapshot::into_state)
}

fn check_branch(runtime: &Runtime, edit: &BranchEdit, decision: RunDecision<'_>) -> ApiResult<()> {
    if !runtime.state.observed(&edit.run_id, edit.branch_sequence)
        || !decision.is_current(&runtime.state, edit.branch_sequence)
    {
        return Err(ApiError::conflict("Conversation changed. Reload before editing this message."));
    }
    Ok(())
}

impl RunCommand<'_> {
    pub(in crate::server) fn edit(mut self, edit: BranchEdit, target: EditTarget) -> ApiResult<CapturedSnapshot> {
        let mut runtime = self.acquire(Some(&edit.run_id), |service| {
            if service.planning.load(Ordering::SeqCst) {
                return Err(ApiError::conflict("Wait for planning to finish before editing history"));
            }
            Ok(())
        })?;
        let decision = match &target {
            EditTarget::Planner { .. } => RunDecision::PlannerEdit,
            EditTarget::Node { node, .. } | EditTarget::Pending { node, .. }
            | EditTarget::Unstarted { node } => RunDecision::NodeEdit(node),
        };
        check_branch(&runtime, &edit, decision)?;
        match target {
            EditTarget::Planner { request_id, images, selector } => {
                saved_session::Access::edit(self.service, runtime, &edit.run_id, None, |access, runtime| {
                    let plan = prepare_planner(&runtime, &edit, request_id, images, selector)?;
                    #[cfg(not(feature = "fixture"))]
                    self.intent(&runtime, ExternalEffect::EditSession)?;
                    drop(runtime);
                    #[cfg(not(feature = "fixture"))]
                    crate::engine::idle::retire_for_replacement(
                        &edit.run_id, &plan.repository, &edit.run_id, None,
                    ).map_err(ApiError::conflict)?;
                    let runtime = access.runtime()?;
                    check_branch(&runtime, &edit, RunDecision::PlannerEdit)?;
                    let event = plan.stage(&runtime, &edit)?;
                    self.publish(runtime, vec![event], AfterCommit::PlannerMarker)
                })
            }
            EditTarget::Unstarted { node } => {
                if runtime.state.is_direct() {
                    return Err(ApiError::conflict("A Direct opening cannot be replaced by a graph task edit"));
                }
                // A task that started since opening the editor cannot become a history cut.
                let events = runtime.node_task_events(&node, &edit.old_text, &edit.instruction)?;
                self.publish(runtime, events, AfterCommit::Return)
            }
            EditTarget::Pending { node, sequence, images } => {
                // Admission and commit share the Run lock with Started.
                let replacement = runtime.pending_followup_edit(
                    &node, sequence, &edit.old_text, &edit.instruction, images,
                )?;
                self.publish(runtime, vec![replacement], AfterCommit::Drive)
            }
            EditTarget::Node { node, execution_id, images, user_turn_offset } => {
                let plan = runtime.prepare_node_edit(
                    &node, &execution_id, &edit.old_text, &edit.instruction, images, edit.version_index, user_turn_offset,
                )?;
                let session = plan.session().to_owned();
                saved_session::Access::edit(self.service, runtime, &session, Some(&node), |access, mut runtime| {
                    self.intent(&runtime, ExternalEffect::EditSession)?;
                    let drain = plan.request_stop(&mut runtime)?;
                    drop(runtime);
                    let drained = drain().map_err(ApiError::conflict)?;
                    let mut runtime = access.runtime()?;
                    check_branch(&runtime, &edit, RunDecision::NodeEdit(&node))?;
                    drained.commit(&mut runtime, |runtime, events| self.commit(runtime, events))?;
                    self.publish(runtime, Vec::new(), AfterCommit::Drive)
                })
            }
        }
    }
}

struct PlannerEdit {
    repository: PathBuf,
    branch: Option<crate::session_branch::UserBranch>,
    cut: PlannerCut,
    request_id: String,
    images: Option<Vec<ImageAttachment>>,
}

fn prepare_planner(
    runtime: &Runtime,
    edit: &BranchEdit,
    request_id: String,
    images: Option<Vec<ImageAttachment>>,
    selector: Option<OutputUserTurn>,
) -> ApiResult<PlannerEdit> {
    let state = &runtime.state;
    if !state.run_projection().capabilities.edit_planner.allowed {
        return Err(ApiError::conflict("Planner history is no longer editable"));
    }
    let has_images = images.as_ref().is_some_and(|items| !items.is_empty());
    if Uuid::parse_str(&request_id).is_err() {
        return Err(ApiError::invalid("Invalid Planner edit request ID"));
    }
    if edit.instruction.trim().is_empty() && !has_images {
        return Err("Enter a Planner message".into());
    }
    let repository = PathBuf::from(&state.config.as_ref().ok_or("Missing config")?.repository);
    crate::workspace::validate_binding(&repository)?;
    crate::session_branch::ensure_planner_marker(&runtime.root, state)?;
    let (branch, cut) = planner_edit::prepare(runtime, &repository, edit.old_text.trim(), selector, edit.version_index)?;
    Ok(PlannerEdit { repository, branch, cut, request_id, images })
}

impl PlannerEdit {
    fn stage(self, runtime: &Runtime, edit: &BranchEdit) -> ApiResult<EventKind> {
        let state = &runtime.state;
        if !state.run_projection().capabilities.edit_planner.allowed {
            return Err(ApiError::conflict("Planner history is no longer editable"));
        }
        crate::workspace::validate_binding(&self.repository)?;
        if self.branch.is_none()
            && planner_session_for_workspace(&runtime.root, &self.repository, state)?.1.is_some()
        {
            return Err(ApiError::conflict("A Planner session appeared during the edit"));
        }
        // Recheck the original physical branch, never resolve equal text
        // against a different tip after waiting for the resident writer.
        let first_turn = self.branch.as_ref().is_none_or(|branch| branch.first_user_turn);
        let branch = self.branch.map(crate::session_branch::UserBranch::stage).transpose()?;
        crate::attachment_inputs::adopt_for_run(&runtime.root, &runtime.store, &state.run_id, &[&edit.instruction])?;
        if let Some(items) = self.images.as_deref() {
            crate::attachment_inputs::adopt_images_for_run(&runtime.root, &runtime.store, &state.run_id, items)?;
        }
        let has_images = self.images.as_ref().is_some_and(|items| !items.is_empty());
        Ok(EventKind::PlannerConversationEdited {
            literal_slash: crate::session_branch::literal_slash_for_edit(branch.as_ref(), &edit.instruction, has_images),
            old_instruction: edit.old_text.trim().into(),
            instruction: edit.instruction.trim().into(),
            first_turn,
            selected_version: edit.version_index,
            from_message_timestamp: branch.as_ref().and_then(|b| b.selected_timestamp),
            from_occurrence: branch.as_ref().map(|b| b.selected_occurrence),
            planner_cut: self.cut.reserve_replacement(self.request_id, self.images, branch.map(|b| b.session_cut)),
        })
    }
}
