//! Planner and node edits must still address the branch that supplied
//! their selectors. Validate under the lock that commits the session cut.
use super::*;
use crate::api_contract::BranchEdit;
use crate::session_branch::OutputUserTurn;

pub(in crate::server) enum EditTarget {
    Planner {
        has_images: bool,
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

pub(in crate::server) fn edit_conversation(
    edit: BranchEdit,
    target: EditTarget,
    service: &Arc<Service>,
) -> ApiResult<Snapshot> {
    let check_planning = || {
        if service.planning.load(Ordering::SeqCst) {
            return Err(ApiError::conflict(
                "Wait for planning to finish before editing history",
            ));
        }
        Ok(())
    };
    check_planning()?;
    let mut runtime = service.runtime.lock()?;
    check_planning()?;
    let decision = match &target {
        EditTarget::Planner { .. } => RunDecision::PlannerEdit,
        EditTarget::Node { node, .. } | EditTarget::Unstarted { node } => {
            RunDecision::NodeEdit(node)
        }
    };
    if runtime.state.run_id != edit.run_id
        || !decision.is_current(&runtime.state, edit.branch_sequence)
    {
        return Err(ApiError::conflict(
            "Conversation changed. Reload before editing this message.",
        ));
    }
    match target {
        EditTarget::Planner {
            has_images,
            selector,
        } => {
            edit_planner(&mut runtime, edit, has_images, selector)?;
            Ok(runtime.state.clone())
        }
        EditTarget::Unstarted { node } => {
            // Never upgrade an objective edit into a history cut if a worker
            // started while the editor was open.
            runtime.update_unstarted_node_task(&node, &edit.old_text, &edit.instruction)?;
            Ok(runtime.state.clone())
        }
        EditTarget::Node {
            node,
            execution_id,
            images,
            user_turn_offset,
        } => {
            runtime.edit_node_message_at(
                &node,
                &execution_id,
                &edit.old_text,
                &edit.instruction,
                images,
                edit.version_index,
                user_turn_offset,
            )?;
            let snapshot = runtime.state.clone();
            drop(runtime);
            drive(service.clone());
            Ok(snapshot)
        }
    }
}

fn edit_planner(
    runtime: &mut Runtime,
    edit: BranchEdit,
    has_images: bool,
    selector: Option<OutputUserTurn>,
) -> ApiResult<()> {
    let BranchEdit {
        old_text,
        instruction,
        version_index: selected_version,
        ..
    } = edit;
    let state = &runtime.state;
    if state.plan_type.as_deref() != Some("graph") {
        return Err("Select the active Graph Planner conversation".into());
    }
    if matches!(
        state.phase.as_str(),
        "publishing" | "merging" | "publication_failed"
    ) {
        return Err(ApiError::conflict(
            "Wait for publication before editing the Planner",
        ));
    }
    // The replacement planning request sends and validates the actual images.
    if instruction.trim().is_empty() && !has_images {
        return Err("Enter a Planner message".into());
    }
    let repository = PathBuf::from(&state.config.as_ref().ok_or("Missing config")?.repository);
    crate::workspace::validate_binding(&repository)?;
    let (branch, planner_cut) = planner_edit::prepare(
        runtime,
        &repository,
        old_text.trim(),
        selector,
        selected_version,
    )?;
    let first_turn = branch.as_ref().is_none_or(|branch| branch.first_user_turn);
    let branch = branch
        .map(crate::session_branch::UserBranch::commit)
        .transpose()?;
    if let Err(error) = runtime.emit(EventKind::PlannerConversationEdited {
        literal_slash: crate::session_branch::literal_slash_for_edit(
            branch.as_ref(),
            &instruction,
            has_images,
        ),
        old_instruction: old_text.trim().into(),
        instruction: instruction.trim().into(),
        first_turn,
        selected_version,
        from_message_timestamp: branch.as_ref().and_then(|branch| branch.selected_timestamp),
        from_occurrence: branch.as_ref().map(|branch| branch.selected_occurrence),
        planner_cut: Some(planner_cut),
    }) {
        return Err(ApiError::internal(match branch {
            Some(branch) => match branch.rollback() {
                Ok(()) => error,
                Err(rollback) => format!("{error}; {rollback}"),
            },
            None => error,
        }));
    }
    Ok(())
}
