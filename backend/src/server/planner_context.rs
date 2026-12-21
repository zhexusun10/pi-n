//! Planner prompts, session continuation and graph previews.
use super::*;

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

/// Planning attempts have separate logs and graph files. Each Run owns one
/// Planner conversation in planner-sessions/<runId>.
pub(super) fn stored_planner_session_id(
    directory: &std::path::Path,
    repository: &std::path::Path,
    workspace: &std::path::Path,
    expected: &str,
) -> Result<Option<String>, String> {
    if !directory.is_dir() {
        return Ok(None);
    }
    let repository = repository
        .canonicalize()
        .map_err(|error| error.to_string())?;
    // A previously selected checkout may have been reclaimed after publication.
    // Its recorded layout/identity still permits rebinding the same conversation.
    let erased_workspace = (|| -> Result<Option<String>, String> {
        let Some(leaf) = workspace.file_name().and_then(|name| name.to_str()) else {
            return Ok(None);
        };
        let Some(owner_dir) = workspace.parent() else {
            return Ok(None);
        };
        let Some(owner) = owner_dir.file_name().and_then(|name| name.to_str()) else {
            return Ok(None);
        };
        let Some(bucket) = owner_dir.parent() else {
            return Ok(None);
        };
        let node = crate::workspace_state::is_managed_worktrees_bucket(bucket)
            && crate::cleanup::valid_workspace_checkout(leaf)
            && !crate::cleanup::is_publication_workspace_checkout(leaf)
            && !leaf.starts_with('.');
        if Uuid::parse_str(owner).is_err() || !node {
            return Ok(None);
        }
        let Some(parent) = bucket
            .parent()
            .and_then(|parent| parent.canonicalize().ok())
        else {
            return Ok(None);
        };
        let recorded = parent
            .join(bucket.file_name().ok_or("Missing workspace bucket")?)
            .join(owner)
            .join(leaf);
        if crate::path_safety::real_child_path(&parent, &recorded, false)?.is_some() {
            return Ok(None);
        }
        Ok(Some(session_path_identity(workspace)))
    })()?;
    let workspace = workspace.canonicalize().ok();
    let mut ids = std::collections::BTreeSet::new();
    let mut file_count = 0usize;
    for entry in fs::read_dir(directory).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        if entry.path().extension().is_none_or(|ext| ext != "jsonl")
            || !entry
                .file_type()
                .map_err(|error| error.to_string())?
                .is_file()
        {
            continue;
        }
        file_count += 1;
        // Pi's first JSONL entry is the session header. A corrupt or foreign
        // session must not silently start a second conversation.
        let mut header = String::new();
        BufReader::new(fs::File::open(entry.path()).map_err(|error| error.to_string())?)
            .take(8192)
            .read_line(&mut header)
            .map_err(|error| error.to_string())?;
        let value: serde_json::Value = serde_json::from_str(&header)
            .map_err(|_| "Invalid Planner session header".to_string())?;
        let id = value
            .get("id")
            .and_then(|id| id.as_str())
            .ok_or("Missing Planner session ID")?;
        let cwd = value
            .get("cwd")
            .and_then(|cwd| cwd.as_str())
            .ok_or("Missing Planner session repository")?;
        if value.get("type").and_then(|kind| kind.as_str()) != Some("session")
            || id != expected
            || value.get("version").and_then(serde_json::Value::as_u64) != Some(3)
            || value
                .get("piNFormat")
                .and_then(serde_json::Value::as_u64)
                != Some(1)
            || value
                .get("piNRunId")
                .and_then(serde_json::Value::as_str)
                != Some(expected)
            || !entry
                .file_name()
                .to_string_lossy()
                .ends_with(&format!("_{expected}.jsonl"))
            || !(crate::path_identity::same_path(std::path::Path::new(cwd), &repository)
                || workspace.as_deref().is_some_and(|workspace| {
                    crate::path_identity::same_path(std::path::Path::new(cwd), workspace)
                })
                || erased_workspace
                    .as_ref()
                    .is_some_and(|path| *path == session_path_identity(std::path::Path::new(cwd))))
        {
            return Err("Planner session belongs to another repository or is invalid".into());
        }
        ids.insert(id.to_string());
    }
    if file_count == 0 {
        return Ok(None);
    }
    if file_count > 1 || ids.len() > 1 {
        return Err(
            "Multiple Planner conversations found for one run; cannot select one safely".into(),
        );
    }
    if ids.contains(expected) {
        return Ok(Some(expected.to_string()));
    }
    Err("Planner session does not match its Run identity".into())
}

fn session_path_identity(path: &std::path::Path) -> String {
    crate::path_identity::path_key(path)
}

/// Keep the same Pi identity/history when the Planner's cwd changes between
/// turns. Pi matches a custom-session-dir resume by the literal header cwd
/// (`SessionManager.findById` -> `sessionCwdMatches`), and the resumed child's
/// `process.cwd()` spelling is platform-dependent: Windows keeps the launched
/// path as-is (8.3 short names are not expanded), while Unix resolves
/// symlinks through `getcwd`. Record exactly that spelling.
pub(super) fn rebind_planner_session(
    directory: &std::path::Path,
    id: &str,
    workspace: &std::path::Path,
) -> Result<(), String> {
    crate::session_branch::rebind_session_cwd_by_header(directory, id, workspace)
}

#[cfg(all(test, feature = "fixture"))]
pub(super) fn planner_session_directory(
    root: &std::path::Path,
    attempt: &std::path::Path,
    repository: &std::path::Path,
    revision: Option<&Snapshot>,
) -> Result<(PathBuf, String), String> {
    planner_session_directory_for_workspace(root, attempt, repository, repository, revision)
}

/// A session header alone does not prove Pi ever received the original task.
/// Continuing such a file would start a context-free turn instead of resuming.
pub(super) fn validate_planner_continuation_history(
    directory: &std::path::Path,
    id: &str,
) -> Result<(), String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut matching = 0;
    let mut has_user = false;
    for entry in fs::read_dir(directory).map_err(|error| error.to_string())? {
        let path = entry.map_err(|error| error.to_string())?.path();
        if path.extension().is_none_or(|ext| ext != "jsonl") || !path.is_file() {
            continue;
        }
        let mut file = fs::File::open(&path).map_err(|error| error.to_string())?;
        if file.metadata().map_err(|error| error.to_string())?.len() == 0 {
            continue;
        }
        file.seek(SeekFrom::End(-1))
            .map_err(|error| error.to_string())?;
        let mut last = [0];
        file.read_exact(&mut last)
            .map_err(|error| error.to_string())?;
        file.seek(SeekFrom::Start(0))
            .map_err(|error| error.to_string())?;
        let mut reader = BufReader::new(file);
        let mut line = String::new();
        reader
            .read_line(&mut line)
            .map_err(|error| error.to_string())?;
        let header: serde_json::Value =
            serde_json::from_str(&line).map_err(|error| error.to_string())?;
        if header["type"] != "session" || header["id"] != id {
            continue;
        }
        matching += 1;
        if last != *b"\n" {
            return Err("Planner session has an incomplete last entry".into());
        }
        loop {
            line.clear();
            if reader
                .read_line(&mut line)
                .map_err(|error| error.to_string())?
                == 0
            {
                break;
            }
            let entry: serde_json::Value = serde_json::from_str(&line)
                .map_err(|error| format!("Invalid Planner session entry: {error}"))?;
            if entry["type"] == "message" && entry["message"]["role"] == "user" {
                has_user = true;
                break;
            }
        }
    }
    if matching != 1 || !has_user {
        return Err("Planner session is missing its original user turn or is ambiguous".into());
    }
    Ok(())
}

pub(super) fn planner_session_directory_for_workspace(
    root: &std::path::Path,
    _attempt: &std::path::Path,
    repository: &std::path::Path,
    workspace: &std::path::Path,
    revision: Option<&Snapshot>,
) -> Result<(PathBuf, String), String> {
    let snapshot = revision.ok_or("Missing Run identity for Planner session")?;
    if Uuid::parse_str(&snapshot.run_id).is_err() {
        return Err("Invalid run identity for Planner session".into());
    }
    // The session header follows the latest cwd, while the conversation stays
    // in its original directory. Accept only source or recorded turn workspaces.
    let stored = |session: &std::path::Path, original: &std::path::Path, id: &str| {
        let candidates = snapshot
            .events
            .iter()
            .rev()
            .filter_map(|event| match &event.kind {
                EventKind::PlannerWorkspaceSelected { planning } => {
                    planning.worktree.as_deref().map(std::path::Path::new)
                }
                _ => None,
            })
            .chain(std::iter::once(original));
        let mut error = None;
        for cwd in candidates {
            match stored_planner_session_id(session, repository, cwd, id) {
                Ok(value) => return Ok(value),
                Err(err) => error = Some(err),
            }
        }
        Err(error.unwrap_or_else(|| "Invalid Planner session".into()))
    };
    let session = root.join("planner-sessions").join(&snapshot.run_id);
    if let Some(id) = stored(&session, workspace, &snapshot.run_id)? {
        return Ok((session, id));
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
    Ok((session, snapshot.run_id.clone()))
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
