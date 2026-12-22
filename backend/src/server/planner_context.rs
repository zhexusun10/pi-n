//! Planner prompts, session continuation and graph previews.
use super::*;
use crate::session_branch;
use std::path::Path;

pub(super) const PLANNER_PROMPT: &str = include_str!("../../resources/prompts/planner.md");
pub(super) const PLANNER_REVIEW_RULE: &str =
    "Once all nodes you assigned have completed, the harness will resume your session.";
pub(super) const POST_TASK_REVIEW_PROMPT: &str = "All nodes are completed. Consider your next move.";

const LEGACY_REWORK_NOTE: &str = "Modifying a completed node's task re-runs that node in a fresh session and invalidates all its downstream dependents (they re-run their previous tasks with the updated dependencies' workspace states); unrelated branches keep their work.";

pub(super) fn planner_system_prompt(prompt: &str, post_task_review: bool) -> Result<String, String> {
    if !post_task_review {
        return Ok(prompt.to_string());
    }
    // Preserve the existing inline-or-file override contract when adding rules.
    let prompt = if std::path::Path::new(prompt).is_file() {
        fs::read_to_string(prompt)
            .map_err(|error| format!("Cannot read Planner system prompt: {error}"))?
    } else {
        prompt.to_string()
    };
    Ok(match prompt.rsplit_once("</rules>") {
        Some((rules, rest)) => {
            let separator = if rules.ends_with('\n') { "" } else { "\n" };
            format!("{rules}{separator}- {PLANNER_REVIEW_RULE}\n</rules>{rest}")
        }
        None => format!("{prompt}\n\n<rules>\n- {PLANNER_REVIEW_RULE}\n</rules>"),
    })
}

pub(super) fn post_task_review_task(include_rework_note: bool) -> String {
    if include_rework_note {
        format!("{POST_TASK_REVIEW_PROMPT}\n\n{PLANNER_REWORK_NOTE}")
    } else {
        POST_TASK_REVIEW_PROMPT.to_string()
    }
}

fn is_post_task_review_task(task: &str) -> bool {
    // A resumed session can contain a synthetic review from an earlier version.
    task == POST_TASK_REVIEW_PROMPT || task.strip_prefix(POST_TASK_REVIEW_PROMPT)
        .and_then(|tail| tail.strip_prefix("\n\n"))
        .is_some_and(|note| note == PLANNER_REWORK_NOTE || note == LEGACY_REWORK_NOTE)
}

// Keep the synthetic turn in Pi's own session, not in the UI transcript.
fn hidden_review_turn(line: &str, background_review: bool) -> bool {
    if !background_review {
        return false;
    }
    let Ok(event) = serde_json::from_str::<serde_json::Value>(line) else {
        return false;
    };
    matches!(
        event["type"].as_str(),
        Some("message_start" | "message_end")
    ) && event["message"]["role"] == "user"
        && event["message"]["content"].as_array().is_some_and(|parts| {
            is_post_task_review_task(
                &parts
                    .iter()
                    .filter_map(|part| part["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n"),
            )
        })
}

/// Transcript projection of one Planner engine output line. Background-review
/// user records of the synthetic turn are dropped; lifecycle records that
/// embed the conversation (`agent_end`) lose the synthetic user message while
/// keeping their own metrics and retry accounting.
pub(super) fn review_transcript_line(
    line: &str,
    background_review: bool,
) -> Option<std::borrow::Cow<'_, str>> {
    if !background_review {
        return Some(std::borrow::Cow::Borrowed(line));
    }
    if hidden_review_turn(line, true) {
        return None;
    }
    let Ok(mut event) = serde_json::from_str::<serde_json::Value>(line) else {
        return Some(std::borrow::Cow::Borrowed(line));
    };
    let synthetic = |message: &serde_json::Value| -> bool {
        message.get("role").and_then(|role| role.as_str()) == Some("user")
            && message
                .get("content")
                .and_then(|content| content.as_array())
                .is_some_and(|parts| {
                    is_post_task_review_task(
                        &parts
                            .iter()
                            .filter_map(|part| part.get("text").and_then(|text| text.as_str()))
                            .collect::<Vec<_>>()
                            .join("\n"),
                    )
                })
    };
    let Some(messages) = event
        .get_mut("messages")
        .and_then(|messages| messages.as_array_mut())
    else {
        return Some(std::borrow::Cow::Borrowed(line));
    };
    let before = messages.len();
    messages.retain(|message| !synthetic(message));
    if messages.len() == before {
        return Some(std::borrow::Cow::Borrowed(line));
    }
    let mut redacted = serde_json::to_string(&event).ok()?;
    if line.ends_with('\n') {
        redacted.push('\n');
    }
    Some(std::borrow::Cow::Owned(redacted))
}

pub(super) fn planner_rework_note_pending(snapshot: &Snapshot, revision_run_id: Option<&str>) -> bool {
    revision_run_id == Some(snapshot.run_id.as_str())
        && snapshot.approved
        && snapshot.phase != "awaiting_approval"
        && snapshot.plan_type.as_deref() == Some("graph")
        && !snapshot
            .events
            .iter()
            .any(|event| matches!(event.kind, EventKind::PlannerReworkNoteInjected))
}

pub(super) fn planner_followup_prompt_text(
    instruction: &str,
    snapshot: &Snapshot,
    include_rework_note: bool,
) -> String {
    if include_rework_note && snapshot.approved && snapshot.phase != "awaiting_approval" {
        format!("{PLANNER_REWORK_NOTE}\n\n{instruction}")
    } else {
        instruction.to_string()
    }
}

#[cfg(test)]
pub(super) fn planner_followup_prompt(
    instruction: &str,
    revision_run_id: Option<&str>,
    snapshot: &Snapshot,
) -> String {
    if revision_run_id == Some(snapshot.run_id.as_str())
        && snapshot.approved
        && snapshot.plan_type.as_deref() == Some("graph")
    {
        planner_followup_prompt_text(instruction, snapshot, true)
    } else {
        instruction.to_string()
    }
}

fn matches_planner_workspace(workspace: &Path, cwd: &Path) -> Result<bool, String> {
    if !crate::path_identity::same_path(cwd, workspace) {
        return Ok(false);
    }
    // Only a recorded node checkout may still match after publication
    // reclaimed it. A redirected path is not a reclaimed checkout.
    let Some(bucket) = workspace
        .parent()
        .and_then(Path::parent)
        .filter(|dir| crate::workspace_state::is_managed_worktrees_bucket(dir))
    else {
        return Ok(workspace.canonicalize().is_ok());
    };
    let root = bucket.parent().ok_or("Missing workspace parent")?;
    if crate::path_safety::real_child_path(root, workspace, false)?.is_some() {
        return Ok(true);
    }
    let owner = workspace
        .parent()
        .and_then(Path::file_name)
        .and_then(|name| name.to_str());
    let leaf = workspace
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("");
    Ok(owner.is_some_and(|id| Uuid::parse_str(id).is_ok())
        && crate::cleanup::valid_workspace_checkout(leaf)
        && !crate::cleanup::is_publication_workspace_checkout(leaf)
        && !leaf.starts_with('.'))
}

pub(super) fn validate_planner_cwd(
    header: &serde_json::Value,
    snapshot: &Snapshot,
    repository: &Path,
    original: &Path,
) -> Result<(), String> {
    let cwd = Path::new(header["cwd"].as_str().ok_or("Missing Planner cwd")?);
    if crate::path_identity::same_path(cwd, repository) {
        return Ok(());
    }
    // Only a recorded workspace can explain a previous (possibly reclaimed)
    // checkout. Read the session once, not once per historical candidate.
    let recorded = snapshot
        .events
        .iter()
        .rev()
        .filter_map(|event| match &event.kind {
            EventKind::PlannerWorkspaceSelected { planning } => {
                planning.worktree.as_deref().map(Path::new)
            }
            _ => None,
        });
    for workspace in recorded.chain([original]) {
        if matches_planner_workspace(workspace, cwd)? {
            return Ok(());
        }
    }
    Err("Planner session belongs to another repository or is invalid".into())
}

/// A header alone does not prove Pi received the task. Restore the body
/// cursor: a cwd rebind must copy the same bytes we just checked.
pub(super) fn validate_planner_continuation_history(
    session: &mut session_branch::Session,
) -> Result<(), String> {
    use std::io::Seek;
    let reader = &mut session.1;
    let start = reader.stream_position().map_err(|e| e.to_string())?;
    let mut has_user = false;
    let mut line = String::new();
    while let Some(entry) = session_branch::read_session_entry(reader, &mut line)? {
        has_user |= entry.role() == Some("user");
    }
    if !has_user {
        return Err("Planner session is missing its original user turn or is ambiguous".into());
    }
    reader.seek(std::io::SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    Ok(())
}

/// Attempts have separate logs and drafts, but each Run owns one Planner
/// session. Keep the checked handle for validation or rebind within this phase.
pub(super) fn planner_session_for_workspace(
    root: &Path,
    repository: &Path,
    workspace: &Path,
    snapshot: &Snapshot,
) -> Result<(PathBuf, Option<session_branch::Session>), String> {
    Uuid::parse_str(&snapshot.run_id).map_err(|_| "Invalid run identity for Planner session")?;
    let session = root.join("planner-sessions").join(&snapshot.run_id);
    if let Some(file) = session_branch::find_session_file(&session, &snapshot.run_id)? {
        validate_planner_cwd(&file.2, snapshot, repository, workspace)?;
        return Ok((session, Some(file)));
    }
    // A transfer already owns a session before the first Planner turn.
    // Fixtures may omit sessions for simulated turns, but not for transfers.
    let requires_session = snapshot.events.iter().any(|event| match &event.kind {
        EventKind::ConversationBranched { planner_history_bytes: Some(_), .. } => true,
        EventKind::Created { planning_id: Some(_), .. }
        | EventKind::Created { planning: Some(_), .. }
        | EventKind::GraphRevised { .. } => !cfg!(feature = "fixture"),
        _ => false,
    });
    if requires_session {
        return Err("Planner conversation is missing; cannot silently start a new session".into());
    }
    Ok((session, None))
}

/// Give each tool call a bounded, portable filename without trusting its ID as
/// a path. The Planner verifies the full ID in the response before using it.
pub(super) fn planner_revision_context_path(graph_path: &std::path::Path, tool_call_id: &str) -> PathBuf {
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in tool_call_id.as_bytes() {
        hash = (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3);
    }
    let mut path = graph_path.as_os_str().to_os_string();
    path.push(format!(".impact-{hash:016x}.json"));
    PathBuf::from(path)
}

/// A Planner tool cannot read the Run database from its sandbox. Capture the
/// current Runtime state at tool start, in that attempt's own session directory.
pub(super) fn write_planner_revision_context(
    service: &Arc<Service>,
    owner: &str,
    graph_path: &std::path::Path,
    tool_call_id: &str,
) -> Result<PathBuf, String> {
    let (context, protected) = {
        let runtime = service.runtime.lock().map_err(|error| error.to_string())?;
        if runtime.state.run_id != owner {
            return Err("Run changed during Planner edit".into());
        }
        (runtime.planner_revision_context(), runtime.planner_unremovable_nodes())
    };
    write_planner_tool_snapshot(graph_path, tool_call_id, serde_json::json!({
        "toolCallId": tool_call_id,
        "unremovableNodes": protected,
        "revisionContext": context,
    }))
}

/// When the Planner has no RPC, send its read the same status projection via
/// the existing per-call snapshot handoff used for edits.
pub(super) fn write_planner_read_snapshot(
    service: &Arc<Service>,
    owner: &str,
    graph_path: &std::path::Path,
    tool_call_id: &str,
) -> Result<PathBuf, String> {
    let bytes = fs::read(graph_path).map_err(|error| error.to_string())?;
    let candidate = serde_json::from_slice::<Graph>(&bytes).map_err(|error| error.to_string())?;
    let statuses = {
        let runtime = service.runtime.lock().map_err(|error| error.to_string())?;
        if runtime.state.run_id != owner {
            return Err("Run changed during Planner read".into());
        }
        runtime.planner_node_statuses(&candidate)
    };
    write_planner_tool_snapshot(graph_path, tool_call_id, serde_json::json!({
        "toolCallId": tool_call_id,
        "nodeStatuses": statuses,
    }))
}

fn write_planner_tool_snapshot(
    graph_path: &std::path::Path,
    tool_call_id: &str,
    snapshot: serde_json::Value,
) -> Result<PathBuf, String> {
    let path = planner_revision_context_path(graph_path, tool_call_id);
    let mut temporary = path.as_os_str().to_os_string();
    temporary.push(format!(".{}.tmp", Uuid::new_v4()));
    let temporary = PathBuf::from(temporary);
    let bytes = serde_json::to_vec(&snapshot).map_err(|error| error.to_string())?;
    fs::write(&temporary, bytes).map_err(|error| error.to_string())?;
    if let Err(error) = fs::rename(&temporary, &path) {
        let _ = fs::remove_file(&temporary);
        return Err(error.to_string());
    }
    Ok(path)
}

/// Project the Planner's current graph file as a display-only candidate. The
/// extension writes that file only after an edit validated, so an accepted
/// tool end publishes the whole draft topology; storing it durably lets a
/// reload keep building the same preview while the committed graph stays
/// authoritative for execution. A missing preview defers batch delivery until
/// commit, which reads the same file and reports a real read/parse failure.
pub(super) fn project_planner_graph_preview(
    service: &Arc<Service>,
    owner: &str,
    graph_path: &std::path::Path,
    background_review: bool,
) {
    let candidate = fs::read(graph_path)
        .map_err(|error| error.to_string())
        .and_then(|bytes| {
            serde_json::from_slice::<Graph>(&bytes).map_err(|error| error.to_string())
        });
    let mut runtime = match service.runtime.lock() {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("[Pi^n] [Planner] Cannot project the draft graph: {error}");
            return;
        }
    };
    // A switched-away Planner must never project its draft into another conversation.
    if runtime.state.run_id != owner {
        return;
    }
    let graph = match candidate {
        Ok(graph) => graph,
        Err(error) => {
            runtime.planner_batch_gate = Default::default();
            eprintln!("[Pi^n] [Planner] Cannot read the draft graph for preview: {error}");
            return;
        }
    };
    let emitted = if background_review {
        if runtime.state.review_graph.as_ref() == Some(&graph) {
            return;
        }
        runtime.emit(EventKind::PlannerReviewProgress { graph })
    } else {
        if runtime.state.preview_graph.as_ref() == Some(&graph) {
            return;
        }
        runtime.emit(EventKind::PlannerPreviewProgress { graph })
    };
    if let Err(error) = emitted {
        runtime.planner_batch_gate = Default::default();
        eprintln!("[Pi^n] [Planner] Cannot persist the draft graph preview: {error}");
    }
}
