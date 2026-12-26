//! Branch a settled Pi JSONL session before a previous user turn. Keep the
//! abandoned branch in the same file, as Pi's /tree does; never truncate it.
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub(crate) mod conversation;
mod edit_tree;
pub(crate) use edit_tree::PlannerEditDelivery;
pub(crate) mod files;
mod lineage;

use edit_tree::{EditTree, SessionPin};
#[cfg(not(feature = "fixture"))]
pub(crate) use edit_tree::{session_stamp, SessionStamp};
pub(crate) use edit_tree::{ensure_planner_marker, legacy_input_delivered, read_session_entry, verify_edit_retry, verify_edited_session, writer_seal};
pub(crate) use files::find_session_path;
pub(crate) use lineage::prepare_execution_user_branch;

pub struct PreparedBranch {
    #[cfg(test)]
    path: PathBuf,
    file: fs::File,
    old_len: u64,
    marker: String,
    pub(crate) session_cut: crate::model::NodeSessionCut,
    pub first_user_turn: bool,
    /// Pi message timestamp of the edited user turn: a durable identity the
    /// replayed transcript row carries too, so equal text cannot alias it.
    pub selected_timestamp: Option<u64>,
    /// Chronological position of the edited turn among every user turn in the
    /// session tree whose text matched, abandoned branches included.
    pub selected_occurrence: usize,
    /// Only the goal extension's actual launch marks the persisted user entry.
    selected_goal: bool,
}

/// Editing text must never turn a quoted command into a new invocation. Only
/// an existing Goal can be resubmitted as another valid, attachment-free Goal.
pub(crate) fn literal_slash_for_edit(
    branch: Option<&PreparedBranch>,
    instruction: &str,
    has_images: bool,
) -> bool {
    let text = instruction.trim();
    let repeat_goal = branch.is_some_and(|entry| entry.selected_goal)
        && !has_images
        && text.strip_prefix("/goal").is_some_and(|args| {
            args.starts_with([' ', '\t']) && !args.trim().is_empty()
        });
    text.starts_with('/') && !repeat_goal
}

impl PreparedBranch {
    pub fn rollback(mut self) -> Result<(), String> {
        use std::io::{Read, Seek, SeekFrom};
        // Roll back on the append handle, never by path. Even a partial write
        // can be removed, but never truncate progress beyond our own marker.
        let mut restore = || -> std::io::Result<()> {
            self.file.seek(SeekFrom::Start(self.old_len))?;
            let mut tail = Vec::new();
            (&mut self.file)
                .take(self.marker.len() as u64 + 1)
                .read_to_end(&mut tail)?;
            if !self.marker.as_bytes().starts_with(&tail)
                || self.file.metadata()?.len() != self.old_len + tail.len() as u64
            {
                return Err(std::io::Error::other("Pi session changed during rollback"));
            }
            self.file.set_len(self.old_len)?;
            self.file.sync_data()
        };
        restore().map_err(|error| format!("Cannot restore Pi session after failed edit: {error}"))
    }
}

fn validate_session_header(header: &Value, directory: &Path, id: &str) -> Result<(), String> {
    if header["type"] != "session"
        || header["id"] != id
        || header["version"] != 3
        || header["piNFormat"] != 1
        || header["cwd"].as_str().is_none_or(|cwd| {
            let path = Path::new(cwd);
            !path.is_absolute()
                || cwd.contains('\0')
                || path
                    .components()
                    .any(|part| part == std::path::Component::ParentDir)
        })
    {
        return Err("Unsupported Pi^n Pi session format or identity".into());
    }
    // A malformed transfer boundary must not make inherited turns editable.
    if header.get("piNInheritedEntries").is_some_and(|n| !n.is_u64())
        || header.get("parentSession").is_some_and(|parent| {
            parent.as_str().is_none_or(str::is_empty) || header.get("piNInheritedEntries").is_none()
        })
    {
        return Err("Invalid Pi session inheritance boundary".into());
    }
    let run = header["piNRunId"]
        .as_str()
        .ok_or("Missing Pi session Run identity")?;
    Uuid::parse_str(run).map_err(|_| "Invalid Pi session Run identity")?;
    let parent = directory
        .parent()
        .ok_or("Missing session owner directory")?;
    match parent.file_name().and_then(|name| name.to_str()) {
        Some("planner-sessions")
            if id != run || directory.file_name().and_then(|name| name.to_str()) != Some(run) =>
        {
            return Err("Planner session belongs to another Run".into());
        }
        Some("sessions" | "mergers") => {
            let root = parent.parent().ok_or("Missing session data directory")?;
            let store = crate::store::Store::open_reader(&root.join("events.sqlite"))?;
            let execution_id = directory
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or("Missing session execution identity")?;
            if store.run_for_execution(execution_id)?.as_deref() != Some(run) {
                return Err("Pi session belongs to another Run".into());
            }
        }
        _ => {}
    }
    Ok(())
}

pub(crate) type Session = (PathBuf, std::io::BufReader<fs::File>, Value);

/// Pending edits outlive the Runtime. Dispatch, export and cross-Run forks
/// must agree on the writer that accepted the marker.
pub(crate) fn pending_writer_seal(
    state: &crate::model::Snapshot,
    node: &str,
) -> Result<Option<[u8; 20]>, String> {
    use crate::model::EventKind;
    match state.pending_node_edit(node) {
        Some(EventKind::ConversationEdited { session_cut: Some(cut), .. }) => Ok(Some(cut.writer_seal)),
        // Legacy edits predate transfers. An explicit fork can never
        // represent a failed start with no conversation to verify.
        Some(EventKind::ConversationEdited { writer_execution_id: Some(_), .. }) => {
            Err("Missing edited Pi writer evidence".into())
        }
        _ => Ok(None),
    }
}

pub(crate) fn session_file(directory: &Path, id: &str) -> Result<Session, String> {
    find_session_file(directory, id)?.ok_or_else(|| "Missing Pi session file".into())
}

/// Keep the reader positioned just after the checked header. A present but
/// damaged file must never turn into permission to start a new conversation.
pub(crate) fn find_session_file(directory: &Path, id: &str) -> Result<Option<Session>, String> {
    let Some((source, file, _)) = files::locate(directory, id, false)? else {
        return Ok(None);
    };
    let mut reader = std::io::BufReader::new(file);
    let (header, _) = read_session_header(&mut reader, directory, id)?;
    Ok(Some((source, reader, header)))
}

// Return the original line too: edit seals cover its exact spelling, not a
// reserialization. All consumers use the same managed handle and bounds.
fn read_session_header(
    reader: &mut std::io::BufReader<fs::File>,
    directory: &Path,
    id: &str,
) -> Result<(Value, String), String> {
    use std::io::{Read, Seek};
    let file = reader.get_mut();
    if file.metadata().map_err(|error| error.to_string())?.len() == 0 {
        return Err("Empty Pi session".into());
    }
    file.seek(std::io::SeekFrom::End(-1))
        .map_err(|error| error.to_string())?;
    let mut last = [0];
    file.read_exact(&mut last)
        .map_err(|error| error.to_string())?;
    if last != *b"\n" {
        return Err("Pi session has an incomplete last entry".into());
    }
    file.rewind().map_err(|error| error.to_string())?;
    read_header_line(reader, directory, id)
}

// A pending SQLite marker can have an interrupted final line. Its recovery
// verifies the exact tail separately before completing that one line.
fn read_header_line(
    reader: &mut std::io::BufReader<fs::File>,
    directory: &Path,
    id: &str,
) -> Result<(Value, String), String> {
    use std::io::{BufRead, Read};
    let mut first = String::new();
    reader
        .take(1024 * 1024)
        .read_line(&mut first)
        .map_err(|error| error.to_string())?;
    if !first.ends_with('\n') {
        return Err("Incomplete or oversized Pi session header".into());
    }
    let header: Value = serde_json::from_str(&first).map_err(|error| error.to_string())?;
    validate_session_header(&header, directory, id)?;
    Ok((header, first))
}

/// Inspect only entries after the dispatch boundary, not the inherited
/// prefix (whose header is rewritten on a fork). Never interpret a damaged
/// or truncated session as proof that sending the prompt again is safe.
pub(crate) fn input_delivered(
    mut reader: std::io::BufReader<fs::File>,
    cursor: u64,
) -> Result<bool, String> {
    use std::io::{BufRead, Read, Seek, SeekFrom};
    let start = reader.stream_position().map_err(|e| e.to_string())?;
    let offset = start.checked_add(cursor).ok_or("Invalid Pi input boundary")?;
    let size = reader.get_ref().metadata().map_err(|e| e.to_string())?.len();
    if size < offset {
        return Err("Pi session truncated before the input boundary".into());
    }
    if size == offset {
        return Ok(false);
    }
    reader.seek(SeekFrom::Start(offset - 1)).map_err(|e| e.to_string())?;
    let mut last = [0];
    reader.read_exact(&mut last).map_err(|e| e.to_string())?;
    if last != *b"\n" {
        return Err("Invalid Pi input boundary".into());
    }
    // Extensions can append metadata larger than the startup log preview.
    // Read one record at a time and stop at the first user turn.
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line).map_err(|e| e.to_string())? == 0 {
            return Ok(false);
        }
        if !line.ends_with('\n') {
            return Err("Incomplete Pi session entry".into());
        }
        let entry: Value = serde_json::from_str(&line).map_err(|e| e.to_string())?;
        if entry["type"] == "message" && entry["message"]["role"] == "user" {
            return Ok(true);
        }
        if !startup_metadata(&entry) {
            return Err("Unexpected Pi activity after the input boundary".into());
        }
    }
}

pub(crate) fn startup_metadata(entry: &Value) -> bool {
    match entry["type"].as_str() {
        Some("model_change" | "thinking_level_change" | "session_info") => true,
        Some("custom") => entry["customType"] != "pi-n-edit",
        Some("message") => entry["message"]["role"] == "system",
        _ => false,
    }
}

/// An edit selects a new leaf in an otherwise populated session. A retry
/// can resend its bound input only if that cut is still the tip, allowing
/// startup metadata but no persisted user or model activity after the cut.
pub(crate) fn edit_awaits_input(directory: &Path, session_id: &str) -> bool {
    use std::io::{Read, Seek, SeekFrom};

    let Ok((_, mut file, _)) = session_file(directory, session_id) else {
        return false;
    };
    // Do not scan a long abandoned conversation during scheduler admission.
    // Missing, damaged or ambiguous evidence must never cause a second send.
    let Ok(size) = file.get_ref().metadata().map(|m| m.len()) else {
        return false;
    };
    let mut tail = Vec::new();
    if file
        .seek(SeekFrom::Start(size.saturating_sub(64 * 1024)))
        .is_err()
        || file.read_to_end(&mut tail).is_err()
    {
        return false;
    }
    for line in tail.rsplit(|&b| b == b'\n').filter(|line| !line.is_empty()) {
        let Ok(entry) = serde_json::from_slice::<Value>(line) else {
            return false;
        };
        match entry["type"].as_str() {
            Some("custom") if entry["customType"] == "pi-n-edit" => {
                return entry["data"]["fromId"].is_string() && entry["id"].is_string();
            }
            _ if startup_metadata(&entry) => {}
            _ => return false,
        }
    }
    false
}

pub(crate) fn open_session(
    source_dir: &Path,
    source_id: &str,
    source_cwd: &Path,
) -> Result<Session, String> {
    let (source, reader, header) = session_file(source_dir, source_id)?;
    validate_session_cwd(&header, source_cwd)?;
    Ok((source, reader, header))
}

pub(crate) fn validate_node_binding(
    header: &Value,
    run: &str,
    execution: &crate::model::Execution,
) -> Result<(), String> {
    if header["piNRunId"] != run || header["id"] != execution.session_id {
        return Err("Pi session belongs to another Run or conversation".into());
    }
    validate_session_cwd(header, Path::new(&execution.worktree))
}

pub(crate) fn validate_session_cwd(header: &Value, source_cwd: &Path) -> Result<(), String> {
    let expected =
        crate::path_identity::actual_path(source_cwd).unwrap_or_else(|_| source_cwd.to_path_buf());
    let matches_cwd = header
        .get("cwd")
        .and_then(Value::as_str)
        .is_some_and(|cwd| crate::path_identity::same_path(Path::new(cwd), &expected));
    if !matches_cwd {
        return Err("Node session history belongs to another workspace or identity".into());
    }
    Ok(())
}

/// The spelling Pi will report from `process.cwd()`. Windows preserves the
/// launched spelling (including 8.3 aliases), while Unix resolves symlinks and
/// reports the filesystem spelling.
pub(crate) fn session_cwd(cwd: &Path) -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        Ok(crate::native::host_path(cwd))
    }
    #[cfg(not(windows))]
    {
        Ok(crate::native::host_path(
            &crate::path_identity::actual_path(cwd)?,
        ))
    }
}

#[cfg(test)]
pub(crate) fn validate_session(directory: &Path, id: &str, cwd: &Path) -> Result<(), String> {
    open_session(directory, id, cwd).map(|_| ())
}

fn rewrite_session_header(
    path: &Path,
    mut input: std::io::BufReader<fs::File>,
    mut header: Value,
    actual: &Path,
) -> Result<(), String> {
    header["cwd"] = json!(actual);
    let temporary = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    let result = (|| -> Result<(), String> {
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|error| error.to_string())?;
        serde_json::to_writer(&mut output, &header).map_err(|error| error.to_string())?;
        output.write_all(b"\n").map_err(|error| error.to_string())?;
        std::io::copy(&mut input, &mut output).map_err(|error| error.to_string())?;
        output.sync_all().map_err(|error| error.to_string())?;
        drop(output);
        drop(input);
        fs::rename(&temporary, path).map_err(|error| error.to_string())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

#[cfg(all(test, target_os = "macos"))]
fn rebind_session_cwd(directory: &Path, id: &str, cwd: &Path) -> Result<(), String> {
    rebind_header(session_file(directory, id)?, cwd)
}

/// Pi compares the literal header cwd with the child's process.cwd().
/// Rewrite only the first line, and only after checking the caller's binding.
pub(crate) fn rebind_header((path, input, header): Session, cwd: &Path) -> Result<(), String> {
    let actual = session_cwd(cwd)?;
    if header["cwd"].as_str() == Some(actual.to_string_lossy().as_ref()) {
        return Ok(());
    }
    rewrite_session_header(&path, input, header, &actual)
}

/// Node follow-ups must keep the original workspace. Use the header already
/// checked by open_session on the common, unchanged-cwd path. If a writer
/// has to drain, validate the new bytes again before rewriting anything.
pub(crate) fn validate_and_rebind_session_cwd(
    directory: &Path,
    id: &str,
    cwd: &Path,
    before_rewrite: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let (_, _, header) = open_session(directory, id, cwd)?;
    let actual = session_cwd(cwd)?;
    if header["cwd"].as_str() == Some(actual.to_string_lossy().as_ref()) {
        return Ok(());
    }
    before_rewrite()?;
    let (path, input, header) = open_session(directory, id, cwd)?;
    rewrite_session_header(&path, input, header, &actual)
}

/// Rebind a current Run's session after validating format, identity and tail.
pub(crate) fn rebind_session_cwd_by_header(
    directory: &Path,
    id: &str,
    cwd: &Path,
) -> Result<(), String> {
    if let Some(session) = find_session_file(directory, id)? {
        rebind_header(session, cwd)?;
    }
    Ok(())
}

/// Move a node's own conversation to a new cwd without rewriting the original
/// history or loading its transcript into memory. Pi discovers this new binding
/// by its new session ID and cwd; parentSession keeps the lineage inspectable.
pub fn fork_session(
    source_dir: &Path,
    source_id: &str,
    source_cwd: &Path,
    target_dir: &Path,
    target_id: &str,
    target_cwd: &Path,
) -> Result<(), String> {
    fork_session_checked(source_dir, source_id, source_cwd, target_dir, target_id, target_cwd, None)
}

pub(crate) fn fork_session_checked(
    source_dir: &Path,
    source_id: &str,
    source_cwd: &Path,
    target_dir: &Path,
    target_id: &str,
    target_cwd: &Path,
    edit_seal: Option<&[u8; 20]>,
) -> Result<(), String> {
    use sha1_checked::{Digest, Sha1};
    Uuid::parse_str(target_id).map_err(|_| "Invalid target session ID")?;
    if target_id == source_id {
        return Err("A forked node session needs a new identity".into());
    }
    // For an edit, verify the bytes actually copied from the opened
    // writer. A path check followed by another open could fork a substitute.
    let mut proof = None;
    let (source, mut reader, mut header) = if let Some(seal) = edit_seal {
        let (file, reader, header) =
            edit_tree::SessionFile::open(source_dir, source_id, source_cwd, false)?;
        let path = file.path.clone();
        proof = Some((file, Sha1::new(), seal));
        (path, reader, header)
    } else {
        open_session(source_dir, source_id, source_cwd)?
    };
    header["id"] = json!(target_id);
    header["cwd"] = json!(session_cwd(target_cwd)?);
    header["parentSession"] = json!(crate::native::host_path(&source));
    // Reserve space for the exact inherited count. A missing boundary would
    // also suppress reconciliation of the new session's own future refreshes.
    header["piNInheritedEntries"] = json!(u64::MAX);
    if find_session_path(target_dir, target_id)?.is_some() {
        return Err("Cannot overwrite an existing forked node session".into());
    }
    validate_session_header(&header, target_dir, target_id)?;
    fs::create_dir_all(target_dir).map_err(|error| error.to_string())?;
    let target = target_dir.join(format!("pi_n_{target_id}.jsonl"));
    let temporary = target_dir.join(format!("fork-{}.pending", Uuid::new_v4()));
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|error| error.to_string())?;
        use std::io::{BufRead, Seek};
        let header_len = header.to_string().len();
        file.seek(std::io::SeekFrom::Start(header_len as u64 + 1)).map_err(|e| e.to_string())?;
        // The source was checked for a complete final line in session_file.
        // Count records while copying; never buffer a whole image-bearing line.
        let mut inherited = 0u64;
        loop {
            let chunk = reader.fill_buf().map_err(|e| e.to_string())?;
            if chunk.is_empty() { break; }
            if let Some((_, hash, _)) = &mut proof {
                hash.update(chunk);
            }
            inherited += chunk.iter().filter(|&&byte| byte == b'\n').count() as u64;
            file.write_all(chunk).map_err(|e| e.to_string())?;
            let len = chunk.len();
            reader.consume(len);
        }
        if let Some((source, hash, expected)) = proof {
            source.verify(hash, expected)?;
        }
        header["piNInheritedEntries"] = json!(inherited);
        let mut bytes = serde_json::to_vec(&header).map_err(|e| e.to_string())?;
        bytes.resize(header_len, b' ');
        bytes.push(b'\n');
        file.rewind().map_err(|e| e.to_string())?;
        file.write_all(&bytes).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|error| error.to_string())?;
        drop(file);
        fs::rename(&temporary, &target).map_err(|error| error.to_string())
    })();
    let _ = fs::remove_file(temporary);
    result
}

pub(crate) fn user_text(value: &Value) -> Option<String> {
    let message = value.get("message")?;
    if value.get("type")?.as_str()? != "message" || message.get("role")?.as_str()? != "user" {
        return None;
    }
    let content = message.get("content")?;
    if let Some(text) = content.as_str() {
        return Some(crate::engine::feedback_input::strip(text));
    }
    content
        .as_array()
        .map(|parts| {
            parts
                .iter()
                .filter_map(|part| {
                    (part.get("type")?.as_str()? == "text")
                        .then(|| part.get("text")?.as_str())
                        .flatten()
                })
                .collect::<Vec<_>>()
                .join("")
        })
        .map(|text| crate::engine::feedback_input::strip(&text))
}

pub fn branch_before_user(
    session_dir: &Path,
    session_id: &str,
    cwd: &Path,
    old_text: &str,
    started_at: u64,
    completed_at: u64,
) -> Result<PreparedBranch, String> {
    prepare_user_branch(
        session_dir,
        session_id,
        cwd,
        old_text,
        started_at,
        completed_at,
        None,
        None,
    )?
    .commit()
}

pub(crate) fn without_image_dimension_hints(mut text: &str) -> &str {
    loop {
        let Some((prefix, hint)) = text.rsplit_once("[Image: original ") else {
            return text;
        };
        if !hint.ends_with(']') {
            return text;
        }
        let inner = &hint[..hint.len() - 1];
        let Some((orig, rest)) = inner.split_once(", displayed at ") else {
            return text;
        };
        let is_dims = |dims: &str| {
            dims.split_once('x').is_some_and(|(w, h)| {
                !w.is_empty()
                    && !h.is_empty()
                    && w.bytes().all(|b| b.is_ascii_digit())
                    && h.bytes().all(|b| b.is_ascii_digit())
            })
        };
        let valid_rest = rest.strip_suffix('.').is_some_and(is_dims)
            || rest.strip_suffix(" to map to original image.")
                .and_then(|value| value.split_once(". Multiply coordinates by "))
                .is_some_and(|(dims, scale)| {
                    is_dims(dims)
                        && !scale.is_empty()
                        && scale.bytes().all(|b| b.is_ascii_digit() || b == b'.')
                });
        if !is_dims(orig) || !valid_rest {
            return text;
        }
        let Some(trimmed) = prefix
            .strip_suffix("\r\n\r\n")
            .or_else(|| prefix.strip_suffix("\n\n"))
            .or_else(|| prefix.strip_suffix("\r\n"))
            .or_else(|| prefix.strip_suffix('\n'))
        else {
            return text;
        };
        text = trimmed;
    }
}

/// Timestamp bounds belong to the actual submission, not to the turn that
/// resumes it. A later turn can quote a real receipt verbatim.
pub(crate) type LegacyPlannerSteers = HashMap<String, [u64; 2]>;

pub(crate) fn legacy_planner_steers(state: &crate::model::Snapshot) -> LegacyPlannerSteers {
    use crate::model::{DeliveryHistory, DeliveryStatus, EventKind};
    let mut history = DeliveryHistory::default();
    for event in &state.events {
        if matches!(event.kind, EventKind::PlannerSteerSubmitted { .. } | EventKind::PlannerSteerStatus { .. }) {
            history.read(event);
        }
    }
    history.submissions().filter_map(|(event, receipt)| {
        let EventKind::PlannerSteerSubmitted { request_id, receipt_in_metadata: false, .. } = &event.kind else {
            return None;
        };
        let receipt = receipt?;
        matches!(receipt.kind, EventKind::PlannerSteerStatus { status: DeliveryStatus::Consumed, .. })
            .then(|| (request_id.clone(), [event.timestamp, receipt.timestamp]))
    }).collect()
}

/// The same Pi user object is projected from the RPC log and the persisted
/// tree. The outer RPC ID alone is never evidence (legacy prompts could quote it).
#[derive(PartialEq, Eq)]
pub(crate) struct PlannerUser {
    pub timestamp: Option<u64>,
    pub request_id: Option<String>,
    pub legacy: bool,
    text: String,
}

fn planner_user(message: &Value, receipts: &LegacyPlannerSteers) -> Option<PlannerUser> {
    if message["role"] != "user" {
        return None;
    }
    let timestamp = message["timestamp"].as_u64();
    let request = message["piNPlannerSteerId"].as_str();
    if message.get("timestamp").is_some() && timestamp.is_none()
        || message.get("piNPlannerSteerId").is_some() && request.is_none()
    {
        return None;
    }
    let parts: Vec<&str> = match &message["content"] {
        Value::String(text) => vec![text],
        Value::Array(blocks) => blocks
            .iter()
            .filter(|part| part["type"] == "text")
            .filter_map(|part| part["text"].as_str())
            .collect(),
        _ => return None,
    };
    Some(planner_parts(timestamp, request, parts, receipts))
}

fn planner_parts<'a>(
    timestamp: Option<u64>,
    mut request: Option<&'a str>,
    mut parts: Vec<&'a str>,
    receipts: &LegacyPlannerSteers,
) -> PlannerUser {
    // Old extensions could append another block after the marked block.
    // Only a confirmed legacy delivery in its time window can strip a suffix.
    let mut legacy = false;
    for part in &mut parts {
        *part = without_image_dimension_hints(part);
        if request.is_some() || receipts.is_empty() {
            continue;
        }
        let Some((body, suffix)) = part.rsplit_once("\n\n<pi-n-steer-id>") else {
            continue;
        };
        let Some(id) = suffix.strip_suffix("</pi-n-steer-id>") else {
            continue;
        };
        if receipts.get(id).is_some_and(|[start, end]| timestamp.is_some_and(|at| *start <= at && at <= *end))
        {
            *part = body;
            request = Some(id);
            legacy = true;
        }
    }
    PlannerUser {
        timestamp,
        request_id: request.map(str::to_owned),
        legacy,
        text: crate::engine::feedback_input::strip(&parts.join("\n")),
    }
}

pub(crate) struct PlannerFrame {
    pub offset: u64,
    pub opening: bool,
    pub entry_id: Option<String>,
    pub user: PlannerUser,
}

/// Offsets refer to the original bytes, including stderr, CRLF and UTF-8.
/// An interrupted start or an end on its own is one row. A paired end is
/// never a second selectable cursor.
pub(crate) fn planner_user_frames(
    log: impl std::io::BufRead,
    receipts: &LegacyPlannerSteers,
) -> Result<Vec<PlannerFrame>, String> {
    let mut frames: Vec<PlannerFrame> = Vec::new();
    let mut offset = 0;
    let mut pending = false;
    let mut can_open = true;
    for line in log.split(b'\n') {
        let line = line.map_err(|e| e.to_string())?;
        let start = offset;
        offset += line.len() as u64 + 1;
        let Ok(line) = std::str::from_utf8(&line) else { continue };
        if !line.trim_start().starts_with('{')
            || !(line.contains("\"user\"") || (can_open && line.contains("\"assistant\"")))
        {
            continue;
        }
        let frame: Value = serde_json::from_str(line).map_err(|_| "Invalid Planner message record")?;
        let message = &frame["message"];
        let (is_start, is_end, id) = match frame["type"].as_str() {
            Some("message_start") => (true, false, &message["id"]),
            Some("message_end") => (false, true, &message["id"]),
            Some("message") => (false, false, &frame["id"]),
            _ => continue,
        };
        if message["role"] != "user" {
            if message["role"] == "assistant" {
                can_open = false;
            }
            continue;
        }
        let entry_id = id.as_str().map(str::to_owned);
        if !id.is_null() && entry_id.as_deref().is_none_or(str::is_empty) {
            return Err("Invalid Planner entry identity".into());
        }
        let user = planner_user(message, receipts).ok_or("Invalid Planner user frame")?;
        if user
            .request_id
            .as_ref()
            .is_some_and(|id| frame.get("piNRequestId").is_some_and(|outer| outer != id))
        {
            return Err("Conflicting Planner user receipt".into());
        }
        if is_end && pending {
            let previous = frames.last_mut().ok_or("Missing Planner user start")?;
            if previous.user != user
                || matches!((&previous.entry_id, &entry_id), (Some(a), Some(b)) if a != b)
            {
                return Err("Conflicting Planner user start and end".into());
            }
            previous.entry_id = previous.entry_id.take().or(entry_id);
        } else {
            // A resumed turn can start with a response, not a new prompt.
            let opening = can_open && user.request_id.is_none();
            frames.push(PlannerFrame { offset: start, opening, entry_id, user });
            can_open = false;
        }
        pending = is_start;
    }
    let mut ids = HashSet::new();
    let mut requests = HashSet::new();
    for row in &frames {
        if row.entry_id.as_ref().is_some_and(|id| !ids.insert(id))
            || row.user.request_id.as_ref().is_some_and(|id| !requests.insert(id))
        {
            return Err("Duplicate Planner user identity in saved output".into());
        }
    }
    Ok(frames)
}

pub(crate) fn prepare_planner_user_branch(
    session_dir: &Path,
    session_id: &str,
    cwd: &Path,
    old_text: &str,
    selector: Option<OutputUserTurn>,
    receipts: &LegacyPlannerSteers,
) -> Result<UserBranch, String> {
    prepare_user_branch(
        session_dir,
        session_id,
        cwd,
        old_text,
        0,
        u64::MAX,
        Some(receipts),
        selector.as_ref(),
    )
}

/// A durable output row. Only a checked raw cursor supplies an ordinal.
#[derive(Default)]
pub struct OutputUserTurn {
    occurrence: Option<(usize, usize)>,
    pub(crate) node_entry_end: Option<usize>,
    timestamp: Option<u64>,
    entry_id: Option<String>,
    planner_request: Option<String>,
    pub(crate) planner_source: Option<(String, u64)>,
}

impl OutputUserTurn {
    pub(crate) fn planner(timestamp: Option<u64>, planner_request: Option<String>) -> Option<Self> {
        (timestamp.is_some() || planner_request.is_some()).then_some(Self {
            timestamp,
            planner_request,
            ..Self::default()
        })
    }

    pub(crate) fn planner_at(
        timestamp: Option<u64>,
        planner_request: Option<String>,
        planning_id: Option<String>,
        offset: Option<u64>,
    ) -> Result<Option<Self>, String> {
        match (planning_id, offset) {
            (None, None) => Ok(Self::planner(timestamp, planner_request)),
            (Some(id), Some(offset)) => Ok(Some(Self {
                timestamp,
                planner_request,
                planner_source: Some((id, offset)),
                ..Self::default()
            })),
            _ => Err("A Planner cursor requires both planningId and userTurnOffset".into()),
        }
    }

    /// Bind the browser's selector to the actual frame before choosing an
    /// equal-text session entry. A cursor never overrides contrary evidence.
    pub(crate) fn bind_planner_frame(
        &mut self,
        frames: &[PlannerFrame],
        offset: u64,
        old_text: &str,
    ) -> Result<(), String> {
        let (index, frame) = frames
            .iter()
            .enumerate()
            .find(|(_, row)| row.offset == offset)
            .ok_or("Not a Planner user cursor")?;
        if !matches_user_text(&frame.user.text, old_text, true)
            || self.timestamp.is_some() && self.timestamp != frame.user.timestamp
            || self.planner_request.is_some() && self.planner_request != frame.user.request_id
        {
            return Err("The selected Planner cursor identifies a different user turn".into());
        }
        self.timestamp = frame.user.timestamp;
        self.planner_request = frame.user.request_id.clone();
        self.entry_id = frame.entry_id.clone();
        // Count exactly the same displayed users as the session matcher,
        // including older prompts with a workspace or attachment prefix.
        let equal = |row: &&PlannerFrame| {
            row.user.timestamp == self.timestamp
                && row.user.request_id == self.planner_request
                && matches_user_text(&row.user.text, old_text, true)
        };
        self.occurrence =
            Some((frames[..index].iter().filter(equal).count(), frames.iter().filter(equal).count()));
        Ok(())
    }
}

pub(crate) struct ExecutionUser {
    pub offset: usize,
    pub request_id: Option<String>,
    text: String,
    start_text: Option<String>,
    timestamp: Option<u64>,
    entry_id: Option<String>,
}

impl ExecutionUser {
    pub(crate) fn session_text(&self) -> &str {
        without_image_dimension_hints(&self.text)
    }

    fn matches(&self, text: &str) -> bool {
        self.text.trim() == text.trim() || self.session_text().trim() == text.trim()
    }

    pub(crate) fn select<'a>(
        users: &'a [Self],
        offset: Option<usize>,
        text: &str,
        original_matches: impl FnOnce(&str) -> bool,
    ) -> Result<Option<&'a Self>, String> {
        if let Some(offset) = offset {
            // Only the identity at this cursor can also validate the original
            // instruction when Pi's input hook changed the displayed text.
            let row = users.iter().find(|row| row.offset == offset)
                .ok_or("The selected output row is not a user turn")?;
            if !row.matches(text)
                && !row.start_text.as_deref().is_some_and(|start| without_image_dimension_hints(start).trim() == text.trim())
                && !row.request_id.as_deref().is_some_and(original_matches)
            {
                return Err("The selected output row is not that user turn".into());
            }
            return Ok(Some(row));
        }
        let mut matches = users.iter().filter(|row| row.matches(text));
        let row = matches.next();
        if matches.next().is_some() {
            return Err("Multiple identical user turns match this Pi conversation".into());
        }
        Ok(row)
    }

    pub(crate) fn selector(&self, users: &[Self]) -> OutputUserTurn {
        let equal = |row: &&Self| row.matches(self.session_text());
        let before = users.iter().take_while(|row| row.offset < self.offset);
        OutputUserTurn {
            occurrence: Some((before.filter(equal).count(), users.iter().filter(equal).count())),
            timestamp: self.timestamp,
            entry_id: self.entry_id.clone(),
            ..Default::default()
        }
    }
}

/// Keep the raw cursor and the outer RPC identity together. Pi doesn't
/// persist execution request IDs in its session tree. A paired end isn't
/// another turn, and assistant display text is never RPC evidence.
pub(crate) fn execution_users(output: &str) -> Result<Vec<ExecutionUser>, String> {
    let mut cursor = 0;
    let mut users: Vec<ExecutionUser> = Vec::new();
    let mut pending_start = false;
    for line in output.split_inclusive('\n') {
        let offset = cursor;
        cursor += line.len();
        if line.trim_end() == "── Final response ──" {
            break;
        }
        if !line.contains("\"user\"") {
            continue;
        }
        let Ok(mut event) = serde_json::from_str::<Value>(line) else { continue };
        let kind = event["type"].as_str().unwrap_or_default();
        if !matches!(kind, "message_start" | "message_end" | "message")
            || event["message"]["role"] != "user"
        {
            continue;
        }
        let paired = kind == "message_end" && pending_start;
        pending_start = kind == "message_start";
        let id = if kind == "message" { &event["id"] } else { &event["message"]["id"] };
        let entry_id = id.as_str().map(str::to_owned);
        if !id.is_null() && entry_id.as_deref().is_none_or(str::is_empty) {
            return Err("Invalid execution user entry identity".into());
        }
        let request_id = execution_request_id(&event).map(str::to_owned);
        let timestamp = event["message"]["timestamp"].as_u64();
        event["type"] = json!("message");
        let text = user_text(&event).ok_or("Invalid execution user row")?;
        if paired {
            // A message_end hook can change the body before Pi persists it.
            // Keep the start cursor but align the tree with the final body.
            let row = users.last_mut().ok_or("Missing execution user start")?;
            if matches!((&row.request_id, &request_id), (Some(a), Some(b)) if a != b)
                || matches!((&row.entry_id, &entry_id), (Some(a), Some(b)) if a != b)
            {
                return Err("Conflicting execution user identities".into());
            }
            row.request_id = row.request_id.take().or(request_id);
            row.entry_id = row.entry_id.take().or(entry_id);
            row.timestamp = timestamp.or(row.timestamp);
            if row.text != text {
                row.start_text = Some(std::mem::replace(&mut row.text, text));
            }
        } else {
            users.push(ExecutionUser { offset, text, request_id, entry_id, timestamp, start_text: None });
        }
    }
    Ok(users)
}

pub(crate) fn execution_request_id(event: &Value) -> Option<&str> {
    if !matches!(event["type"].as_str(), Some("message_start" | "message_end"))
        || event["message"]["role"] != "user" || event["message"].get("piNPlannerSteerId").is_some()
    {
        return None;
    }
    event["piNRequestId"].as_str().filter(|id| !id.is_empty())
}

pub fn unique_output_user_turn_offset(output: &str, old_text: &str) -> Option<usize> {
    ExecutionUser::select(&execution_users(output).ok()?, None, old_text, |_| false)
        .ok().flatten().map(|row| row.offset)
}

/// Truncate a live in-memory transcript to a byte cursor, never splitting a
/// UTF-8 scalar. `None` keeps the whole output.
pub fn truncate_output(output: &str, end: Option<usize>) -> String {
    match end {
        Some(end) if end < output.len() => {
            let mut boundary = end;
            while boundary > 0 && !output.is_char_boundary(boundary) {
                boundary -= 1;
            }
            output[..boundary].to_string()
        }
        _ => output.to_string(),
    }
}

pub fn output_user_turn(output: &str, offset: usize, old_text: &str) -> Result<OutputUserTurn, String> {
    let users = execution_users(output)?;
    let row = ExecutionUser::select(&users, Some(offset), old_text, |_| false)?
        .ok_or("The selected output row is not that user turn")?;
    Ok(row.selector(&users))
}

/// Read-only validation happens before stopping a writer. Only commit mutates
/// the session, and it rechecks membership after the writer has stopped.
pub struct UserBranch {
    writer: SessionPin,
    writer_index: edit_tree::WriterIndex,
    ancestors: Vec<SessionPin>,
    selected_goal: bool,
    pub(crate) selected_id: String,
    /// None keeps the entire tip for an input which never reached Pi.
    selected_index: Option<usize>,
    pub(crate) selected_timestamp: Option<u64>,
    pub(crate) selected_occurrence: usize,
    pub(crate) planner_user: Option<PlannerUser>,
    pub(crate) retained_requests: HashSet<String>,
    pub(crate) active: bool,
    /// Nearest editable user ancestor, excluding an inherited Direct prefix.
    pub(crate) previous_user: Option<PlannerUser>,
    previous_user_index: Option<usize>,
    parent: Option<String>,
    pub first_user_turn: bool,
    pub first_in_execution: bool,
}

/// A blocked, never-launched prompt has no Pi ID. Pin the leaf following
/// the verified deliveries instead; its exclusive cut retains every entry.
pub(crate) fn prepare_followup_branch(
    directory: &Path,
    run: &str,
    writer: &crate::model::Execution,
    delivered: &[ExecutionUser],
    seal: &[u8; 20],
) -> Result<UserBranch, String> {
    let tree = EditTree::read(
        directory,
        &writer.session_id,
        Path::new(&writer.worktree),
        edit_tree::ReadFor::Followup(delivered, seal),
    )?;
    if tree.pin.file.run.as_deref() != Some(run) {
        return Err("Pi session belongs to another Run".into());
    }
    let entries = &tree.index.topology.entries;
    let leaf = entries.last().ok_or("Missing Pi session history")?.id.to_string();
    Ok(UserBranch {
        writer: tree.pin,
        ancestors: Vec::new(),
        selected_goal: false,
        selected_id: leaf.clone(),
        selected_index: None,
        selected_timestamp: None,
        selected_occurrence: 0,
        planner_user: None,
        retained_requests: HashSet::new(),
        active: true,
        previous_user: None,
        previous_user_index: None,
        parent: Some(leaf),
        first_user_turn: false,
        first_in_execution: true,
        writer_index: tree.index,
    })
}

pub fn prepare_node_user_branch(
    session_dir: &Path,
    session_id: &str,
    cwd: &Path,
    old_text: &str,
    started_at: u64,
    completed_at: u64,
    selector: Option<&OutputUserTurn>,
) -> Result<UserBranch, String> {
    prepare_user_branch(
        session_dir,
        session_id,
        cwd,
        old_text,
        started_at,
        completed_at,
        None,
        selector,
    )
}

fn matches_user_text(text: &str, old_text: &str, planner: bool) -> bool {
    let normalized = without_image_dimension_hints(text);
    if text == old_text || normalized == old_text {
        return true;
    }
    if !planner {
        return false;
    }
    // Match the whole instruction, not arbitrary suffixes of a quoted or
    // multiline prompt. Older Planner turns included a workspace/status list.
    let matches = |body: &str| {
        let body = body.trim();
        body == old_text || crate::attachment_mentions::strip_leading_managed_mentions(body) == old_text
    };
    if matches(normalized) {
        return true;
    }
    let mut body = normalized.strip_prefix("User query:\n").unwrap_or(normalized).trim_start();
    if let Some((workspace, rest)) = body.split_once('\n') {
        if workspace.starts_with("You are now at ") && workspace.ends_with("'s workspace.") {
            body = rest.trim_start();
        }
    }
    let rework = |line: &str| {
        line == crate::planner_protocol::PLANNER_REWORK_NOTE
            || line.starts_with("Modifying a completed node's task re-runs that node in a fresh session")
    };
    if let Some(status) = body.strip_prefix("Current graph node status:\n") {
        body = status;
        while let Some((line, rest)) = body.split_once('\n') {
            if !line.starts_with("- ") && !line.starts_with("Already published in this run:") && !rework(line)
            {
                break;
            }
            body = rest;
        }
        body = body.trim_start();
    }
    if let Some((note, rest)) = body.split_once('\n') {
        if rework(note) {
            body = rest;
        }
    }
    matches(body)
}

#[allow(clippy::too_many_arguments)]
fn prepare_user_branch(
    session_dir: &Path,
    session_id: &str,
    cwd: &Path,
    old_text: &str,
    started_at: u64,
    completed_at: u64,
    planner_receipts: Option<&LegacyPlannerSteers>,
    selector: Option<&OutputUserTurn>,
) -> Result<UserBranch, String> {
    let planner = planner_receipts.is_some();
    let mut tree = EditTree::read(
        session_dir,
        session_id,
        cwd,
        edit_tree::ReadFor::Selection(old_text, planner_receipts),
    )?;
    let entries = &tree.index.topology.entries;
    let users = &mut tree.users;
    // /tree can select a node from an abandoned branch, so search the whole
    // durable tree instead of following only the current leaf's parent chain.
    // An inherited prefix was not delivered in this session. Conversely,
    // after a cross-session cut the abandoned suffix can *still be active*
    // in the sealed delivery. Align ordinals only inside the retained range.
    let inherited = usize::try_from(tree.pin.file.inherited_count.unwrap_or(0))
        .map_err(|_| "Invalid Pi session inheritance boundary")?;
    let end = selector.and_then(|s| s.node_entry_end).unwrap_or(entries.len());
    if inherited > end || end > entries.len() {
        return Err("Invalid Pi session edit boundary".into());
    }
    let mut active_requests = HashSet::new();
    let mut first = None;
    let mut matches = Vec::new();
    for (&index, user) in users.range(inherited..end) {
        let entry = &entries[index];
        if planner {
            let user = user.planner.as_ref().ok_or("Invalid Planner user")?;
            if entry.active
                && user.request_id.as_ref().is_some_and(|request| !active_requests.insert(request))
            {
                return Err("Multiple Pi user turns claim the same Planner request".into());
            }
        }
        if (started_at..=completed_at).contains(&user.timestamp.unwrap_or(0)) {
            if entry.active && user.has_content {
                first.get_or_insert(index);
            }
            if user.matched {
                matches.push(index);
            }
        }
    }
    let candidate = if let Some(selector) = selector {
        let active: Vec<_> = matches
            .iter()
            .copied()
            .filter(|&index| {
                let Some(user) = users[&index].planner.as_ref() else {
                    return entries[index].active;
                };
                if !entries[index].active {
                    return false;
                }
                if selector.occurrence.is_some() {
                    user.timestamp == selector.timestamp && user.request_id == selector.planner_request
                } else {
                    (selector.timestamp.is_none() || user.timestamp == selector.timestamp)
                        && (selector.planner_request.is_none() || user.request_id == selector.planner_request)
                }
            })
            .collect();
        // An explicit identity is authoritative. Falling back to time or
        // occurrence could edit an equal-text turn on a different branch.
        let by_id = selector
            .entry_id
            .as_deref()
            .map(|id| {
                active
                    .iter()
                    .copied()
                    .find(|&index| entries[index].id.as_ref() == id)
                    .ok_or("The selected Pi user turn is no longer in the active branch")
            })
            .transpose()?;
        let by_time: Vec<_> = active
            .iter()
            .copied()
            .filter(|index| selector.timestamp.is_some() && users[index].timestamp == selector.timestamp)
            .collect();
        let candidate = if planner {
            // Only trust position if the identical user counts agree. A
            // contradictory ID is never a reason to switch to another row.
            let ordinal = match selector.occurrence {
                Some((index, count)) if count == active.len() => active.get(index).copied(),
                None if active.len() == 1 => Some(active[0]),
                _ => None,
            };
            if matches!((by_id, ordinal), (Some(exact), Some(row)) if exact != row) {
                return Err("Planner cursor and Pi entry identity disagree".into());
            }
            by_id.or(ordinal).ok_or("Cannot align this user with the active Planner path")?
        } else if let Some(candidate) = by_id {
            candidate
        } else if by_time.len() == 1 {
            by_time[0]
        } else if let Some((index, _)) = selector.occurrence.filter(|(_, count)| active.len() == *count) {
            *active.get(index).ok_or("The selected user turn is no longer in the active Pi branch")?
        } else {
            return Err("Cannot unambiguously align this output row with the active Pi user turns".into());
        };
        if selector.timestamp.is_some() && users[&candidate].timestamp != selector.timestamp {
            return Err("The output row does not match the persisted Pi user turn".into());
        }
        candidate
    } else {
        match matches.as_slice() {
            [] => return Err("Cannot locate that user turn in the Pi conversation tree".into()),
            [single] => *single,
            many => {
                let mut active = many.iter().copied().filter(|&index| entries[index].active);
                match (active.next(), active.next()) {
                    (Some(index), None) => index,
                    _ => return Err("Multiple identical user turns match this Pi conversation".into()),
                }
            }
        }
    };
    let selected = &entries[candidate];
    let parent = selected.parent;
    if planner && !selected.active && parent.is_some_and(|index| !entries[index].active) {
        return Err("This saved Planner version no longer has an active parent".into());
    }
    // One execution can contain the opening prompt and many consumed steers.
    // Only a turn with no user ancestor may replace the node's original task.
    let mut retained_requests = HashSet::new();
    let mut previous_user = None;
    let mut previous_user_index = None;
    let mut first_user_turn = true;
    for index in std::iter::successors(parent, |&index| entries[index].parent) {
        if let Some(user) = users.remove(&index).filter(|user| user.has_content) {
            first_user_turn = false;
            previous_user_index.get_or_insert(index);
            if !planner {
                break;
            }
            if let Some(user) = user.planner.filter(|_| index >= inherited) {
                if let Some(request) = &user.request_id {
                    retained_requests.insert(request.clone());
                }
                previous_user.get_or_insert(user);
            }
        }
    }
    let user = users.remove(&candidate).unwrap();
    Ok(UserBranch {
        writer: tree.pin,
        ancestors: Vec::new(),
        selected_goal: user.goal,
        selected_id: selected.id.to_string(),
        selected_index: Some(candidate),
        selected_timestamp: user.timestamp,
        selected_occurrence: matches.iter().position(|&index| index == candidate).unwrap_or(0),
        planner_user: user.planner,
        retained_requests,
        active: selected.active,
        previous_user,
        previous_user_index,
        parent: parent.map(|index| entries[index].id.to_string()),
        first_user_turn,
        first_in_execution: first == Some(candidate),
        writer_index: tree.index,
    })
}

impl UserBranch {
    /// A retry may own the first actual user after a reserved edit. A later
    /// user with equal text has its own parent and must not inherit that cut.
    pub(crate) fn follows_planner_marker(&self, marker: &str) -> bool {
        let Ok(marker) = serde_json::from_str::<Value>(marker) else { return false };
        let Some(id) = marker["id"].as_str() else { return false };
        let entries = &self.writer_index.topology.entries;
        let parent = self.selected_index.and_then(|index| entries[index].parent);
        std::iter::successors(parent, |&index| entries[index].parent)
            .take_while(|&index| Some(index) != self.previous_user_index)
            .any(|index| entries[index].id.as_ref() == id)
    }

    pub fn commit(self) -> Result<PreparedBranch, String> {
        self.stage()?.append()
    }

    /// The Planner first commits a recoverable marker in its edit event.
    pub(crate) fn stage(self) -> Result<PreparedBranch, String> {
        // The complete ancestor files and the writer prefix (including
        // headers) must still be the ones whose fork links we proved.
        for ancestor in &self.ancestors {
            ancestor.recheck_ancestor()?;
        }
        let tree = self.writer.recheck_writer(self.writer_index)?;
        if self.active && self.selected_index.is_some() {
            tree.require_active(&self.selected_id)?;
        } else if tree.pin.history != self.writer.history {
            // Neither a saved version nor an undelivered input can reselect
            // a different tip, even after append-only progress.
            return Err("Pi session changed while selecting the edit boundary".into());
        }
        let marker = json!({
            "type": "custom", "id": Uuid::new_v4().to_string(), "parentId": self.parent,
            "timestamp": tree.index.leaf_timestamp,
            "customType": "pi-n-edit", "data": {"fromId": tree.index.topology.entries.last().unwrap().id.as_ref()},
        });
        let line = format!("{marker}\n");
        Ok(PreparedBranch {
            session_cut: crate::model::NodeSessionCut {
                entry_index: self.selected_index.unwrap_or(tree.index.topology.entries.len()),
                writer_bytes: tree.len + line.len() as u64,
                writer_seal: tree.seal_after(&line)?,
            },
            #[cfg(test)]
            path: self.writer.file.path,
            file: tree.handle,
            old_len: tree.len,
            marker: line,
            first_user_turn: self.first_user_turn,
            selected_timestamp: self.selected_timestamp,
            selected_occurrence: self.selected_occurrence,
            selected_goal: self.selected_goal,
        })
    }
}

impl PreparedBranch {
    pub(crate) fn planned_marker(&self) -> (crate::model::NodeSessionCut, String) {
        (self.session_cut, self.marker.clone())
    }

    fn append(self) -> Result<Self, String> {
        let mut branch = self;
        if let Err(error) = branch
            .file
            .write_all(branch.marker.as_bytes())
            .and_then(|()| branch.file.sync_data())
        {
            return Err(match branch.rollback() {
                Ok(()) => error.to_string(),
                Err(rollback) => format!("{error}; {rollback}"),
            });
        }
        Ok(branch)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // All positive fixtures model sessions written by the current Pi binding.
    macro_rules! json {
        ($($value:tt)+) => {{
            let mut value = serde_json::json!($($value)+);
            if value.get("type").and_then(Value::as_str) == Some("session") {
                value["version"] = serde_json::json!(3);
                value["piNFormat"] = serde_json::json!(1);
                value["piNRunId"] = value["id"].clone();
            }
            value
        }};
    }

    #[test]
    fn retired_session_headers_are_rejected_before_rebind_fork_or_branch() {
        for (version, format) in [
            (None, None),
            (Some(2), Some(1)),
            (Some(3), None),
            (Some(4), Some(1)),
        ] {
            let temp = tempfile::tempdir().unwrap();
            let id = Uuid::new_v4().to_string();
            let file = temp.path().join(format!("test_{id}.jsonl"));
            let header = serde_json::json!({"type":"session","id":id,"cwd":temp.path(),
                "version":version,"piNFormat":format,"piNRunId":id});
            let turn = serde_json::json!({"type":"message","id":"u1","parentId":null,
                "message":{"role":"user","content":"old","timestamp":1}});
            let original = format!("{header}\n{turn}\n");
            fs::write(&file, &original).unwrap();
            assert!(session_file(temp.path(), &id).is_err());
            assert!(rebind_session_cwd_by_header(temp.path(), &id, temp.path()).is_err());
            let target = temp.path().join("fork");
            assert!(fork_session(
                temp.path(),
                &id,
                temp.path(),
                &target,
                &Uuid::new_v4().to_string(),
                temp.path()
            )
            .is_err());
            assert!(branch_before_user(temp.path(), &id, temp.path(), "old", 0, 2)
                .err()
                .expect("retired session header must be rejected")
                .contains("Unsupported Pi^n Pi session format"));
            assert_eq!(fs::read_to_string(&file).unwrap(), original);
            assert!(!target.exists());
        }
    }

    #[test]
    fn resume_revalidates_workspace_after_draining_a_writer() {
        let temp = tempfile::tempdir().unwrap();
        let id = Uuid::new_v4().to_string();
        let file = temp.path().join(format!("test_{id}.jsonl"));
        let cwd = session_cwd(temp.path()).unwrap();
        let mut header = serde_json::json!({"type":"session","id":id,"cwd":cwd,
            "version":3,"piNFormat":1,"piNRunId":id});
        fs::write(&file, format!("{header}\n")).unwrap();
        validate_and_rebind_session_cwd(temp.path(), &id, &cwd, || panic!("unneeded drain")).unwrap();
        header["cwd"] = serde_json::json!(cwd.join("."));
        fs::write(&file, format!("{header}\n")).unwrap();
        header["cwd"] = serde_json::json!(cwd.join("foreign"));
        let replacement = format!("{header}\n");
        let result = validate_and_rebind_session_cwd(temp.path(), &id, &cwd, || {
            fs::write(&file, &replacement).unwrap();
            Ok(())
        });
        assert!(result.unwrap_err().contains("another workspace"));
        assert_eq!(fs::read_to_string(&file).unwrap(), replacement);
    }

    #[test]
    fn a_foreign_run_header_is_rejected_before_planner_rebinding() {
        let temp = tempfile::tempdir().unwrap();
        let run = Uuid::new_v4().to_string();
        let directory = temp.path().join("planner-sessions").join(&run);
        fs::create_dir_all(&directory).unwrap();
        let header = serde_json::json!({"type":"session","version":3,"piNFormat":1,
            "piNRunId":Uuid::new_v4().to_string(),"id":run,"cwd":temp.path()});
        let turn = serde_json::json!({"type":"message","id":"u1","parentId":null,
            "message":{"role":"user","content":"goal","timestamp":1}});
        let original = format!("{header}\n{turn}\n");
        let file = directory.join(format!("test_{run}.jsonl"));
        fs::write(&file, &original).unwrap();
        assert!(rebind_session_cwd_by_header(&directory, &run, temp.path())
            .unwrap_err()
            .contains("another Run"));
        assert!(prepare_planner_user_branch(
            &directory,
            &run,
            temp.path(),
            "goal",
            None,
            &Default::default()
        )
        .err()
        .expect("foreign run header must be rejected")
        .contains("another Run"));
        assert_eq!(fs::read_to_string(file).unwrap(), original);
    }

    #[test]
    fn image_only_turn_matches_after_pi_appends_resize_hints() {
        let hint = "[Image: original 3000x2000, displayed at 1500x1000. Multiply coordinates by 2.00 to map to original image.]";
        let text = format!("\n\n{hint}\n{hint}");
        assert_eq!(without_image_dimension_hints(&text), "");
        let output = json!({"type":"message_start", "message":{"role":"user", "content":text}});
        assert_eq!(unique_output_user_turn_offset(&output.to_string(), ""), Some(0));
    }

    #[test]
    fn legacy_planner_steer_requires_an_owned_receipt_in_the_right_time_window() {
        use crate::model::{Event, EventKind, Snapshot};
        let temp = tempfile::tempdir().unwrap();
        let id = Uuid::new_v4().to_string();
        let request = Uuid::new_v4().to_string();
        let mut state = Snapshot::default();
        let submitted = json!({"type":"planner_steer_submitted", "planning_id":"plan",
            "request_id":request, "instruction":"inspect"});
        let event = |sequence, timestamp, kind| Event { sequence, timestamp, kind };
        state.events.push(event(1, 10, serde_json::from_value(submitted.clone()).unwrap()));
        assert!(legacy_planner_steers(&state).is_empty());
        state.events.push(event(
            2,
            30,
            EventKind::PlannerSteerStatus {
                user_turn_offset: None,
                planning_id: "plan".into(),
                request_id: request.clone(),
                status: crate::model::DeliveryStatus::Consumed,
                error: None,
            },
        ));
        let receipts = legacy_planner_steers(&state);
        assert_eq!(receipts[&request], [10, 30]);
        let mut recalled = state.clone();
        recalled.events[1].sequence = 3;
        recalled.events.insert(1, event(2, 15, serde_json::from_value(json!({
            "type":"planner_steer_status", "planning_id":"plan", "request_id":request, "status":"withdrawn"
        })).unwrap()));
        assert!(legacy_planner_steers(&recalled).is_empty());
        let mut modern = submitted;
        modern["receipt_in_metadata"] = json!(true);
        state.events[0].kind = serde_json::from_value(modern).unwrap();
        assert!(legacy_planner_steers(&state).is_empty());

        let path = temp.path().join(format!("test_{id}.jsonl"));
        let marked = format!("inspect\n\n<pi-n-steer-id>{request}</pi-n-steer-id>");
        let single = json!({"type":"message",
            "message":{"role":"user", "timestamp":20, "content":marked}});
        assert_eq!(
            planner_user(&single["message"], &receipts)
                .map(|user| user.text)
                .as_deref(),
            Some("inspect")
        );
        let rows = [
            json!({"type":"session", "id":id, "cwd":temp.path()}),
            json!({"type":"message", "id":"goal", "parentId":null,
                "message":{"role":"user", "timestamp":1, "content":marked}}),
            json!({"type":"message", "id":"old", "parentId":"goal",
                "message":{"role":"user", "timestamp":20,
                    "content":[
                        {"type":"text", "text":format!("{marked}\n\n[Image: original 3000x2000, displayed at 1500x1000.]")},
                        {"type":"image", "mimeType":"image/png", "data":"abc"},
                        {"type":"text", "text":"extension note"}
                    ]}}),
            json!({"type":"message", "id":"quote", "parentId":"old",
                "message":{"role":"user", "timestamp":40, "content":marked}}),
        ];
        let raw = rows.iter().map(|row| format!("{row}\n")).collect::<String>();
        fs::write(&path, &raw).unwrap();
        let branch = |text, time| {
            prepare_planner_user_branch(
                temp.path(),
                &id,
                temp.path(),
                text,
                OutputUserTurn::planner(time, None),
                &receipts,
            )
        };
        let old = branch("inspect\nextension note", None).unwrap();
        // The legacy host put an outer ID on both the real steer and
        // literal examples. The log and tree must identify the same user.
        let output = [2, 3].map(|i| format!("{}\n", json!({
            "type":"message_start", "message":rows[i]["message"], "piNRequestId":request,
        }))).concat();
        let frames = planner_user_frames(output.as_bytes(), &receipts).unwrap();
        assert!(Some(&frames[0].user) == old.planner_user.as_ref());
        assert!(frames[1].user.request_id.is_none());
        assert_eq!(old.selected_timestamp, Some(20));
        assert_eq!(
            old.planner_user
                .as_ref()
                .and_then(|user| user.request_id.as_deref()),
            Some(request.as_str())
        );
        old.commit().unwrap().rollback().unwrap();
        assert!(branch("inspect", Some(40)).is_err());
        branch(&marked, Some(40))
            .unwrap()
            .commit()
            .unwrap()
            .rollback()
            .unwrap();
        assert_eq!(fs::read_to_string(path).unwrap(), raw);
    }

    #[test]
    fn planner_steer_identity_does_not_break_editing_the_recorded_turn() {
        let temp = tempfile::tempdir().unwrap();
        let id = Uuid::new_v4().to_string();
        let steer = Uuid::new_v4().to_string();
        let path = temp.path().join(format!("test_{id}.jsonl"));
        let entries = [
            json!({"type":"session", "id":id, "cwd":temp.path()}),
            // Stripping a literal suffix would make the two turns ambiguous.
            json!({"type":"message", "id":"goal", "parentId":null, "message":{"role":"user",
                "content":format!("inspect\n\n<pi-n-steer-id>{steer}</pi-n-steer-id>")}}),
            json!({"type":"message", "id":"steer", "parentId":"goal", "message":{"role":"user",
                "piNPlannerSteerId":steer,
                "content":"inspect\n\n[Image: original 3000x2000, displayed at 1500x1000. Multiply coordinates by 2.00 to map to original image.]"}}),
        ];
        fs::write(
            &path,
            entries
                .iter()
                .map(|entry| format!("{entry}\n"))
                .collect::<String>(),
        )
        .unwrap();
        let branch = prepare_planner_user_branch(
            temp.path(),
            &id,
            temp.path(),
            "inspect",
            None,
            &Default::default(),
        )
        .unwrap()
        .commit()
        .unwrap();
        assert!(!branch.first_user_turn);
        let marker: Value =
            serde_json::from_str(fs::read_to_string(path).unwrap().lines().last().unwrap())
                .unwrap();
        assert_eq!(marker["parentId"], "goal");
    }

    #[test]
    fn feedback_delivery_marker_does_not_break_editing_normalized_user_turns() {
        let temp = tempfile::tempdir().unwrap();
        let id = Uuid::new_v4().to_string();
        let delivery = Uuid::new_v4().to_string();
        let path = temp.path().join(format!("test_{id}.jsonl"));
        let hint = "\n\n[Image: original 3000x2000, displayed at 2000x1333.]";
        let marked = format!(
            "{}{hint}",
            crate::engine::feedback_input::prompt("inspect", Some(&delivery))
        );
        let entries = [
            json!({"type":"session", "id":id, "cwd":temp.path()}),
            json!({"type":"message", "id":"goal", "parentId":null, "message":{"role":"user","content":"goal","timestamp":1}}),
            json!({"type":"message", "id":"feedback", "parentId":"goal", "message":{"role":"user",
                "content":[{"type":"text","text":marked}],"timestamp":2}}),
        ];
        let original = entries
            .iter()
            .map(|entry| format!("{entry}\n"))
            .collect::<String>();
        fs::write(&path, &original).unwrap();
        let branch = branch_before_user(
            temp.path(),
            &id,
            temp.path(),
            &format!("inspect{hint}"),
            0,
            10,
        )
        .unwrap();
        assert!(!branch.first_user_turn);
        let stripped = branch_before_user(temp.path(), &id, temp.path(), "inspect", 0, 10).unwrap();
        assert!(!stripped.first_user_turn);
        assert_eq!(stripped.path, path);
        let contents = fs::read_to_string(&path).unwrap();
        assert!(
            contents.starts_with(&original),
            "branching must not rewrite receipt evidence"
        );
        let marker: Value = serde_json::from_str(contents.lines().last().unwrap()).unwrap();
        assert_eq!(marker["parentId"], "goal");
    }

    #[test]
    fn explicit_output_identity_never_falls_back_to_another_equal_user_turn() {
        for selected_id in [Some("old"), Some("missing"), None] {
            let temp = tempfile::tempdir().unwrap();
            let id = Uuid::new_v4().to_string();
            let path = temp.path().join(format!("test_{id}.jsonl"));
            let entries = [
                json!({"type":"session", "id":id, "cwd":temp.path()}),
                json!({"type":"message", "id":"root", "parentId":null, "message":{"role":"system", "content":"system"}}),
                json!({"type":"message", "id":"old", "parentId":"root", "message":{"role":"user", "content":"again", "timestamp":10}}),
                json!({"type":"custom", "id":"branch", "parentId":"root", "customType":"pi-n-edit"}),
                json!({"type":"message", "id":"current", "parentId":"branch", "message":{"role":"user", "content":"again", "timestamp":10}}),
            ];
            let original = entries
                .iter()
                .map(|entry| format!("{entry}\n"))
                .collect::<String>();
            fs::write(&path, &original).unwrap();
            let mut row = json!({"type":"message_start", "message":{"role":"user", "content":"again", "timestamp":10}});
            if let Some(selected_id) = selected_id {
                row["message"]["id"] = json!(selected_id);
            }
            let selector = output_user_turn(&format!("{row}\n"), 0, "again").unwrap();
            let pending = prepare_node_user_branch(
                temp.path(),
                &id,
                temp.path(),
                "again",
                0,
                20,
                Some(&selector),
            );
            if selected_id.is_some() {
                assert!(
                    pending.is_err(),
                    "an absent or abandoned identity must not select the current equal-text turn"
                );
            } else {
                assert!(
                    pending.is_ok(),
                    "legacy rows without an ID retain unambiguous timestamp matching"
                );
            }
            assert_eq!(fs::read_to_string(&path).unwrap(), original);
        }
    }

    #[test]
    fn session_edit_commit_rejects_rewritten_history_but_allows_append_only_progress() {
        for change in [
            "identity",
            "workspace",
            "parent",
            "text",
            "truncate",
            "append",
        ] {
            let temp = tempfile::tempdir().unwrap();
            let id = Uuid::new_v4().to_string();
            let path = temp.path().join(format!("test_{id}.jsonl"));
            let mut entries = vec![
                json!({"type":"session", "id":id, "cwd":temp.path()}),
                json!({"type":"message", "id":"root", "parentId":null, "message":{"role":"system", "content":"system"}}),
                json!({"type":"message", "id":"target", "parentId":"root", "message":{"role":"user", "content":"edit me", "timestamp":10}}),
            ];
            let encode = |entries: &[Value]| {
                entries
                    .iter()
                    .map(|entry| format!("{entry}\n"))
                    .collect::<String>()
            };
            fs::write(&path, encode(&entries)).unwrap();
            let pending =
                prepare_node_user_branch(temp.path(), &id, temp.path(), "edit me", 0, 20, None)
                    .unwrap();
            match change {
                "identity" => entries[0]["id"] = json!(Uuid::new_v4().to_string()),
                "workspace" => entries[0]["cwd"] = json!(temp.path().join("another-workspace")),
                "parent" => entries[2]["parentId"] = Value::Null,
                "text" => entries[2]["message"]["content"] = json!("different input"),
                "truncate" => { entries.pop(); },
                _ => entries.push(json!({"type":"message", "id":"answer", "parentId":"target", "message":{"role":"assistant", "content":[]}})),
            }
            let current = encode(&entries);
            fs::write(&path, &current).unwrap();
            let result = pending.commit();
            if change == "append" {
                let branch = result.expect("a live writer may append before it is drained");
                assert!(fs::read_to_string(&path).unwrap().starts_with(&current));
                branch.rollback().unwrap();
            } else {
                assert!(
                    result.is_err(),
                    "changed {change} must not receive a branch marker"
                );
            }
            assert_eq!(fs::read_to_string(&path).unwrap(), current);
        }
    }

    #[test]
    fn duplicate_pi_entry_ids_are_rejected_before_and_after_edit_preparation() {
        for after_prepare in [false, true] {
            let temp = tempfile::tempdir().unwrap();
            let id = Uuid::new_v4().to_string();
            let path = temp.path().join(format!("test_{id}.jsonl"));
            let history = [
                json!({"type":"session", "id":id, "cwd":temp.path()}),
                json!({"type":"message", "id":"root", "parentId":null, "message":{"role":"system", "content":"system"}}),
                json!({"type":"message", "id":"target", "parentId":"root", "message":{"role":"user", "content":"edit me", "timestamp":10}}),
            ].iter().map(|entry| format!("{entry}\n")).collect::<String>();
            fs::write(&path, &history).unwrap();
            let pending = if after_prepare {
                Some(
                    prepare_node_user_branch(temp.path(), &id, temp.path(), "edit me", 0, 20, None)
                        .unwrap(),
                )
            } else {
                None
            };
            let current = format!(
                "{history}{}\n",
                json!({"type":"message", "id":"target", "parentId":"root", "message":{"role":"assistant", "content":[]}})
            );
            fs::write(&path, &current).unwrap();
            if let Some(pending) = pending {
                assert!(
                    pending.commit().is_err(),
                    "an appended duplicate ID must not pass commit validation"
                );
            } else {
                assert!(
                    prepare_node_user_branch(temp.path(), &id, temp.path(), "edit me", 0, 20, None)
                        .is_err(),
                    "ambiguous Pi identities must fail before a writer is stopped"
                );
            }
            assert_eq!(fs::read_to_string(&path).unwrap(), current);
        }
    }

    #[test]
    fn truncating_a_live_transcript_keeps_utf8_scalars_intact() {
        let text = "a中文🚀z";
        assert_eq!(truncate_output(text, None), text);
        assert_eq!(truncate_output(text, Some(text.len())), text);
        assert_eq!(truncate_output(text, Some(1)), "a");
        assert_eq!(truncate_output(text, Some(4)), "a中");
        assert_eq!(
            truncate_output(text, Some(2)),
            "a",
            "a cursor inside a scalar floors to the previous boundary"
        );
    }

    #[test]
    fn cursor_alignment_rejects_missing_identical_rows_unless_the_pi_identity_is_known() {
        for identified in [false, true] {
            let temp = tempfile::tempdir().unwrap();
            let id = Uuid::new_v4().to_string();
            let file = temp.path().join(format!("test_{id}.jsonl"));
            let history = [
                json!({"type":"session", "id":id,"cwd":temp.path()}),
                json!({"type":"message", "id":"opening","parentId":null,"message":{"role":"user","content":"again","timestamp":10}}),
                json!({"type":"message", "id":"steer","parentId":"opening","message":{"role":"user","content":"again","timestamp":10}}),
            ].iter().map(|entry| format!("{entry}\n")).collect::<String>();
            fs::write(&file, &history).unwrap();
            let mut row = json!({"type":"message_start","message":{"role":"user","content":"again","timestamp":10}});
            if identified {
                row["message"]["id"] = json!("steer");
            }
            let selector = output_user_turn(&format!("{row}\n"), 0, "again").unwrap();
            let pending = prepare_node_user_branch(
                temp.path(),
                &id,
                temp.path(),
                "again",
                0,
                20,
                Some(&selector),
            );
            if identified {
                let pending = pending.unwrap();
                assert!(!pending.first_user_turn);
                pending.commit().unwrap();
                let marker: Value = serde_json::from_str(
                    fs::read_to_string(&file).unwrap().lines().last().unwrap(),
                )
                .unwrap();
                assert_eq!(marker["parentId"], "opening");
            } else {
                assert!(pending.is_err(), "a missing opening row must not shift an ambiguous occurrence onto the wrong turn");
                assert_eq!(fs::read_to_string(&file).unwrap(), history);
            }
        }
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn session_header_is_rebound_to_the_filesystem_case_spelling() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("MixedCaseWorkspace");
        let sessions = temp.path().join("sessions");
        fs::create_dir(&workspace).unwrap();
        fs::create_dir(&sessions).unwrap();
        let id = Uuid::new_v4().to_string();
        let path = sessions.join(format!("test_{id}.jsonl"));
        let lower = workspace.to_string_lossy().to_lowercase();
        fs::write(
            &path,
            format!("{}\n", json!({"type":"session","id":id,"cwd":lower})),
        )
        .unwrap();
        rebind_session_cwd(&sessions, &id, &workspace).unwrap();
        let first = fs::read_to_string(&path).unwrap();
        let header: Value = serde_json::from_str(first.lines().next().unwrap()).unwrap();
        assert_eq!(
            Path::new(header["cwd"].as_str().unwrap()),
            crate::path_identity::actual_path(&workspace).unwrap()
        );
        validate_session(&sessions, &id, &workspace).unwrap();
    }

    #[test]
    fn workspace_transfer_forks_only_the_owners_history_and_preserves_original_bytes() {
        let temp = tempfile::tempdir().unwrap();
        let old = temp.path().join("owner");
        let new = temp.path().join("review");
        let source = temp.path().join("source-session");
        let target = temp.path().join("target-session");
        for path in [&old, &new, &source] {
            fs::create_dir(path).unwrap();
        }
        let id = Uuid::new_v4().to_string();
        let next = Uuid::new_v4().to_string();
        let body = format!("{}\n{}\n",
            json!({"type":"message","id":"turn","parentId":null,"message":{"role":"user","content":"OWNER HISTORY".repeat(1024)}}),
            json!({"type":"usage","kind":"cache_warm","id":"charge","parentId":"turn"}));
        let bytes = format!(
            "{}\n{body}",
            json!({"type":"session", "version":3, "id":id, "cwd":old, "piNInheritedEntries":1})
        );
        let path = source.join(format!("test_{id}.jsonl"));
        fs::write(&path, &bytes).unwrap();
        fork_session(&source, &id, &old, &target, &next, &new).unwrap();
        let result = fs::read_to_string(target.join(format!("pi_n_{next}.jsonl"))).unwrap();
        let (header, preserved) = result.split_once('\n').unwrap();
        let header: Value = serde_json::from_str(header).unwrap();
        assert_eq!(header["id"], next);
        // Windows deliberately keeps the launched 8.3 spelling Pi reports from
        // process.cwd(); Unix resolves the filesystem spelling. Assert the
        // platform policy independently of the fork implementation's helper.
        #[cfg(windows)]
        let expected_cwd = crate::native::host_path(&new);
        #[cfg(not(windows))]
        let expected_cwd =
            crate::native::host_path(&crate::path_identity::actual_path(&new).unwrap());
        assert_eq!(header["cwd"], json!(expected_cwd));
        assert_eq!(
            header["parentSession"],
            json!(crate::native::host_path(&path))
        );
        assert_eq!(header["piNInheritedEntries"], 2, "a transfer must reset the reconciliation boundary");
        assert_eq!(preserved, body);
        assert_eq!(fs::read_to_string(path).unwrap(), bytes);
        assert!(fork_session(
            &source,
            &id,
            &new,
            &target,
            &Uuid::new_v4().to_string(),
            &old
        )
        .is_err());
    }

    #[test]
    fn feedback_source_history_edits_match_the_original_task() {
        let dir = tempfile::tempdir().unwrap();
        let id = Uuid::new_v4().to_string();
        let path = dir.path().join(format!("test_{id}.jsonl"));
        fs::write(
            &path,
            [
                json!({"type":"session", "id":id, "cwd":dir.path()}),
                json!({"type":"message", "id":"task", "parentId":null,
                "message":{"role":"user", "content":"Review code", "timestamp":1}}),
            ]
            .iter()
            .map(|entry| format!("{entry}\n"))
            .collect::<String>(),
        )
        .unwrap();
        let branch = branch_before_user(dir.path(), &id, dir.path(), "Review code", 0, 2).unwrap();
        let marker: Value =
            serde_json::from_str(fs::read_to_string(&path).unwrap().lines().last().unwrap())
                .unwrap();
        assert_eq!(marker["parentId"], Value::Null);
        branch.rollback().unwrap();
    }

    #[test]
    fn planner_rework_notes_do_not_break_history_edits() {
        for note in [crate::planner_protocol::PLANNER_REWORK_NOTE, "Modifying a completed node's task re-runs that node in a fresh session and invalidates all its downstream dependents."] {
            let dir = tempfile::tempdir().unwrap();
            let id = Uuid::new_v4().to_string();
            let path = dir.path().join(format!("test_{id}.jsonl"));
            fs::write(&path, [
                json!({"type":"session", "id":id, "cwd":dir.path()}),
                json!({"type":"message", "id":"turn", "parentId":null,
                    "message":{"role":"user", "content":format!("{note}\n\nrevise"), "timestamp":1}}),
            ].iter().map(|entry| format!("{entry}\n")).collect::<String>()).unwrap();
            prepare_planner_user_branch(dir.path(), &id, dir.path(), "revise", None, &Default::default())
                .unwrap()
                .commit()
                .unwrap()
                .rollback()
                .unwrap();
        }
    }

    #[test]
    fn planner_turn_with_dynamic_status_can_branch_without_matching_a_node_turn() {
        let dir = tempfile::tempdir().unwrap();
        let id = Uuid::new_v4().to_string();
        let path = dir.path().join(format!("test_{id}.jsonl"));
        fs::write(&path, [
            json!({"type":"session", "id":id, "cwd":dir.path()}),
            json!({"type":"message", "id":"root", "parentId":null,
                "message":{"role":"user", "content":"original", "timestamp":1}}),
            json!({"type":"message", "id":"next", "parentId":"root",
                "message":{"role":"user", "content":"Current graph node status:\n- task: completed\n\nlater", "timestamp":2}}),
        ].iter().map(|entry| format!("{entry}\n")).collect::<String>()).unwrap();
        let branch = prepare_planner_user_branch(
            dir.path(),
            &id,
            dir.path(),
            "later",
            None,
            &Default::default(),
        )
        .unwrap()
        .commit()
        .unwrap();
        let value: Value =
            serde_json::from_str(fs::read_to_string(&path).unwrap().lines().last().unwrap())
                .unwrap();
        assert_eq!(value["parentId"], "root");
        branch.rollback().unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap().lines().count(), 3);
    }

    #[test]
    fn planner_edit_records_the_timestamp_and_tree_position_of_an_equal_text_turn() {
        let dir = tempfile::tempdir().unwrap();
        let id = Uuid::new_v4().to_string();
        let path = dir.path().join(format!("test_{id}.jsonl"));
        fs::write(&path, [
            json!({"type":"session", "id":id, "cwd":dir.path()}),
            json!({"type":"message", "id":"root", "parentId":null,
                "message":{"role":"system", "content":"system"}}),
            json!({"type":"message", "id":"abandoned", "parentId":"root",
                "message":{"role":"user", "content":"go", "timestamp":5}}),
            json!({"type":"custom", "id":"edit", "parentId":"root", "customType":"pi-n-edit"}),
            json!({"type":"message", "id":"active", "parentId":"edit",
                "message":{"role":"user", "content":"go", "timestamp":9}}),
        ].iter().map(|entry| format!("{entry}\n")).collect::<String>()).unwrap();
        let branch = prepare_planner_user_branch(
            dir.path(),
            &id,
            dir.path(),
            "go",
            None,
            &Default::default(),
        )
        .unwrap()
        .commit()
        .unwrap();
        // The active equal-text turn is identified, and the abandoned one precedes it in the tree.
        assert_eq!(branch.selected_timestamp, Some(9));
        assert_eq!(branch.selected_occurrence, 1);
        branch.rollback().unwrap();
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(file, "{}", json!({"type":"message", "id":"again", "parentId":"active",
            "message":{"role":"user", "content":"go", "timestamp":12}})).unwrap();
        drop(file);
        let before = fs::read_to_string(&path).unwrap();
        assert!(prepare_planner_user_branch(
            dir.path(),
            &id,
            dir.path(),
            "go",
            OutputUserTurn::planner(Some(5), None),
            &Default::default()
        )
        .is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), before);
        let branch = prepare_planner_user_branch(
            dir.path(),
            &id,
            dir.path(),
            "go",
            OutputUserTurn::planner(Some(12), None),
            &Default::default(),
        )
        .unwrap()
        .commit()
        .unwrap();
        assert!(!branch.first_user_turn);
        assert_eq!(branch.selected_timestamp, Some(12));
        assert_eq!(branch.selected_occurrence, 2);
        branch.rollback().unwrap();
    }

    #[test]
    fn editing_a_turn_from_an_abandoned_tree_branch_keeps_the_old_path() {
        let dir = tempfile::tempdir().unwrap();
        let id = Uuid::new_v4().to_string();
        let path = dir.path().join(format!("test_{id}.jsonl"));
        let entries = [
            json!({"type":"session","id":id,"cwd":dir.path()}),
            json!({"type":"message","id":"root","parentId":null,"message":{"role":"system","content":"system"}}),
            json!({"type":"message","id":"target","parentId":"root","message":{"role":"user","content":"edit me","timestamp":100}}),
            json!({"type":"message","id":"old-answer","parentId":"target","message":{"role":"assistant","content":[]}}),
            json!({"type":"custom","id":"branch","parentId":"root","customType":"pi-n-edit"}),
            json!({"type":"message","id":"new-target","parentId":"branch","message":{"role":"user","content":"replacement","timestamp":300}}),
        ];
        fs::write(
            &path,
            entries
                .iter()
                .map(|entry| format!("{entry}\n"))
                .collect::<String>(),
        )
        .unwrap();
        let branch = branch_before_user(dir.path(), &id, dir.path(), "edit me", 90, 150).unwrap();
        let marker: Value =
            serde_json::from_str(fs::read_to_string(&path).unwrap().lines().last().unwrap())
                .unwrap();
        assert_eq!(marker["parentId"], "root");
        branch.rollback().unwrap();
    }
    #[test]
    fn editing_a_turn_branches_without_deleting_the_abandoned_path() {
        let dir = tempfile::tempdir().unwrap();
        let id = Uuid::new_v4().to_string();
        let path = dir.path().join(format!("test_{id}.jsonl"));
        let entries = [
            json!({"type":"session","id":id,"cwd":dir.path()}),
            json!({"type":"message","id":"root","parentId":null,"message":{"role":"system","content":"system"}}),
            json!({"type":"message","id":"a","parentId":"root","message":{"role":"user","content":"first","timestamp":100}}),
            json!({"type":"message","id":"b","parentId":"a","message":{"role":"assistant","content":[]}}),
            json!({"type":"message","id":"c","parentId":"b","message":{"role":"user","content":"edit me","timestamp":200}}),
            json!({"type":"message","id":"d","parentId":"c","message":{"role":"assistant","content":[]}}),
            json!({"type":"message","id":"e","parentId":"d","message":{"role":"user","content":"later","timestamp":300}}),
        ];
        fs::write(
            &path,
            entries
                .iter()
                .map(|entry| format!("{entry}\n"))
                .collect::<String>(),
        )
        .unwrap();
        assert!(branch_before_user(dir.path(), &id, dir.path(), "edit me", 300, 400).is_err());
        let branch = branch_before_user(dir.path(), &id, dir.path(), "edit me", 180, 240).unwrap();
        let data = fs::read_to_string(&path).unwrap();
        let marker: Value = serde_json::from_str(data.lines().last().unwrap()).unwrap();
        assert_eq!(marker["parentId"], "b");
        assert!(data.contains("\"id\":\"e\""));
        branch.rollback().unwrap();
        assert_eq!(
            fs::read_to_string(&path).unwrap().lines().count(),
            entries.len()
        );
    }
}
