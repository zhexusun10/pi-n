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
            EditTarget::Node { node, .. } | EditTarget::Unstarted { node } => RunDecision::NodeEdit(node),
        };
        if !runtime.state.observed(&edit.run_id, edit.branch_sequence)
            || !decision.is_current(&runtime.state, edit.branch_sequence)
        {
            return Err(ApiError::conflict("Conversation changed. Reload before editing this message."));
        }
        match target {
            EditTarget::Planner { request_id, images, selector } => {
                let event = edit_planner(&mut runtime, edit, request_id, images, selector)?;
                self.publish(runtime, vec![event], AfterCommit::PlannerMarker)
            }
            EditTarget::Unstarted { node } => {
                // A task that started since opening the editor cannot become a history cut.
                let events = runtime.node_task_events(&node, &edit.old_text, &edit.instruction)?;
                self.publish(runtime, events, AfterCommit::Return)
            }
            EditTarget::Node { node, execution_id, images, user_turn_offset } => {
                self.intent(&runtime, ExternalEffect::EditSession)?;
                runtime.edit_node_with_commit(
                    &node, &execution_id, &edit.old_text, &edit.instruction, images, edit.version_index,
                    user_turn_offset, |runtime, events| self.commit(runtime, events),
                )?;
                self.publish(runtime, Vec::new(), AfterCommit::Drive)
            }
        }
    }
}

fn edit_planner(
    runtime: &mut Runtime,
    edit: BranchEdit,
    request_id: String,
    images: Option<Vec<ImageAttachment>>,
    selector: Option<OutputUserTurn>,
) -> ApiResult<EventKind> {
    let BranchEdit {
        old_text,
        instruction,
        version_index: selected_version,
        ..
    } = edit;
    let state = &runtime.state;
    if !state.run_projection().capabilities.edit_planner.allowed {
        return Err(ApiError::conflict("Planner history is no longer editable"));
    }
    let has_images = images.as_ref().is_some_and(|items| !items.is_empty());
    if Uuid::parse_str(&request_id).is_err() {
        return Err(ApiError::invalid("Invalid Planner edit request ID"));
    }
    if instruction.trim().is_empty() && !has_images {
        return Err("Enter a Planner message".into());
    }
    let repository = PathBuf::from(&state.config.as_ref().ok_or("Missing config")?.repository);
    crate::workspace::validate_binding(&repository)?;
    crate::session_branch::ensure_planner_marker(&runtime.root, state)?;
    let (branch, planner_cut) = planner_edit::prepare(
        runtime,
        &repository,
        old_text.trim(),
        selector,
        selected_version,
    )?;
    // A local preflight can fail before the next RPC. Bind original files
    // and persist the actual input in the same event as the active cut.
    crate::attachment_inputs::adopt_for_run(&runtime.root, &runtime.store, &state.run_id, &[&instruction])?;
    if let Some(items) = images.as_deref() {
        crate::attachment_inputs::adopt_images_for_run(&runtime.root, &runtime.store, &state.run_id, items)?;
    }
    let first_turn = branch.as_ref().is_none_or(|branch| branch.first_user_turn);
    let branch = branch
        .map(crate::session_branch::UserBranch::stage)
        .transpose()?;
    let literal_slash = crate::session_branch::literal_slash_for_edit(branch.as_ref(), &instruction, has_images);
    let from_message_timestamp = branch.as_ref().and_then(|branch| branch.selected_timestamp);
    let from_occurrence = branch.as_ref().map(|branch| branch.selected_occurrence);
    let planner_cut = planner_cut.reserve_replacement(request_id, images, branch.map(|b| b.session_cut));
    Ok(EventKind::PlannerConversationEdited {
        literal_slash,
        old_instruction: old_text.trim().into(),
        instruction: instruction.trim().into(),
        first_turn,
        selected_version,
        from_message_timestamp,
        from_occurrence,
        planner_cut,
    })
}
