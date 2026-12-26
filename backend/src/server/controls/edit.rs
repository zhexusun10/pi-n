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
            request_id,
            images,
            selector,
        } => {
            edit_planner(&mut runtime, edit, request_id, images, selector)?;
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
    request_id: String,
    images: Option<Vec<ImageAttachment>>,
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
    let (branch, mut planner_cut) = planner_edit::prepare(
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
    planner_cut.reserve_replacement(request_id, images, branch.as_ref().map(|b| b.planned_marker()));
    runtime.emit(EventKind::PlannerConversationEdited {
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
    })?;
    // Never append a marker without the Run event that owns it. A failure
    // here leaves a saved edit, which must repair its marker before launch.
    if let Err(error) = crate::session_branch::ensure_planner_marker(&runtime.root, &runtime.state) {
        eprintln!("Planner edit saved; marker pending: {error}");
    }
    Ok(())
}
