//! A feedback fork transfers history, not permission to write its source.
//! The Run chooses the files. A parentSession string is only a claim about
//! one of those files, never a path to open or even canonicalize.
use super::*;
use crate::model::{Execution, Snapshot};
use edit_tree::ReadFor;

fn recorded<'a>(state: &'a Snapshot, execution: &Execution) -> Result<(usize, &'a Execution), String> {
    state
        .executions
        .iter()
        .enumerate()
        .find(|(_, e)| {
            e.id == execution.id
                && e.node == execution.node
                && e.session_id == execution.session_id
                && e.worktree == execution.worktree
        })
        .ok_or_else(|| "Unknown Pi session execution".into())
}

// Extract only a lookup key. The *whole* string must later match the
// exact host spelling of the known file (Path equality would admit './').
fn parent_owner(link: &str) -> Option<&str> {
    Path::new(link).parent()?.file_name()?.to_str()
}

pub(crate) fn prepare_execution_user_branch(
    root: &Path,
    state: &Snapshot,
    delivery: &Execution,
    writer: &Execution,
    old_text: &str,
    selector: Option<&OutputUserTurn>,
) -> Result<UserBranch, String> {
    let (delivered, delivery) = recorded(state, delivery)?;
    let (_, writer) = recorded(state, writer)?;
    if writer.node != delivery.node {
        return Err("Pi session belongs to another node".into());
    }
    let same = delivery.session_id == writer.session_id;
    let origin = state.node_session_origin(delivery);
    // Only this execution's historical tree and time window may resolve
    // the cursor. Never rerun text, timestamp or occurrence matching in a fork.
    let mut branch = prepare_node_user_branch(
        &files::node_directory(root, &origin.id)?,
        &delivery.session_id,
        Path::new(if same {
            &writer.worktree
        } else {
            &delivery.worktree
        }),
        old_text,
        delivery.started_at,
        delivery.completed_at.unwrap_or(u64::MAX),
        selector,
    )?;
    if branch.writer.file.run.as_deref() != Some(&state.run_id) {
        return Err("Pi session belongs to another Run".into());
    }
    if same {
        return Ok(branch);
    }
    if !branch.active {
        return Err("The selected user turn is no longer active".into());
    }

    // The delivery can itself have inherited a prefix (even from a
    // different Run). Don't follow it, but reject a back-edge into this chain.
    if let Some(parent) = branch.writer.file.parent.as_deref().and_then(parent_owner) {
        if state
            .executions
            .iter()
            .skip_while(|e| e.id != origin.id)
            .any(|e| e.id == parent)
        {
            return Err("Cycle in Pi session lineage".into());
        }
    }

    // Walk strictly backwards by the *first* attempt in each session.
    // Resumes use that directory, but the latest attempt before the fork
    // supplies the actual cwd. A failed, never-written fork may be skipped.
    let mut earlier = state.executions.as_slice();
    let mut current = writer;
    let mut chain = Vec::new();
    while current.session_id != delivery.session_id {
        let owner = state.node_session_origin(current);
        let index = earlier
            .iter()
            .rposition(|e| e.id == owner.id)
            .filter(|index| *index > delivered)
            .ok_or("Pi session does not descend from the selected execution")?;
        earlier = &earlier[..index];
        let tree = EditTree::read(
            &files::node_directory(root, &owner.id)?,
            &current.session_id,
            Path::new(&current.worktree),
            ReadFor::Fork,
        )?;
        if tree.pin.file.run.as_deref() != Some(&state.run_id) {
            return Err("Pi session belongs to another Run".into());
        }
        tree.require_active(&branch.selected_id)?;
        let parent_id = tree
            .pin
            .file
            .parent
            .as_deref()
            .and_then(parent_owner)
            .ok_or("Invalid Pi session parent")?;
        let source = earlier
            .iter()
            .find(|e| e.node == writer.node && e.id == parent_id)
            .ok_or("Not an earlier Pi session of this node")?;
        current = earlier
            .iter()
            .rev()
            .find(|e| e.node == source.node && e.session_id == source.session_id)
            .ok_or("Missing Pi session source")?;
        // Only the writer can append while draining. Ancestors need seals, not indexes.
        if chain.is_empty() {
            branch.writer_index = tree.index;
        }
        chain.push((
            tree.pin,
            tree.prefix.ok_or("Invalid Pi session inheritance boundary")?,
        ));
    }

    // Every child must inherit its parent's *entire* ordered body. Together
    // with unique, backwards-only IDs and active membership at every tip,
    // this proves the selected entry and all its parents, not just its ID.
    for (child, inherited) in chain.into_iter().rev() {
        let path = crate::native::host_path(&branch.writer.file.path);
        if child.file.parent.as_deref() != path.to_str() || inherited != branch.writer.history {
            return Err("Pi session does not inherit the selected history".into());
        }
        branch
            .ancestors
            .push(std::mem::replace(&mut branch.writer, child));
    }
    Ok(branch)
}

#[cfg(test)]
mod tests;
