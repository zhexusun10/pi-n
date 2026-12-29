//! A cross-Run fork copies only the selected Pi leaf's ancestry. Keep entry IDs
//! (compactions reference them), but never reuse the session or its Run owner.
use super::*;
use crate::model::{BranchPoint, ImageAttachment};
use super::entry::{Input, Projection, Row};
use super::topology::Topology;
use serde::Deserialize;
use std::borrow::Cow;

mod background;
mod call_ids;

#[derive(Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename = "ReplyCheckpoint")]
pub(crate) struct Checkpoint {
    #[ts(optional)]
    pub execution_id: Option<String>,
    #[ts(optional)]
    pub entry_id: Option<String>,
    #[ts(optional, type = "number")]
    pub timestamp: Option<u64>,
}

// Keep only checkpoint and projection fields, never prompts, tool bodies
// or attachment bytes. The original line is borrowed until the fork is saved.
struct Entry<'a> {
    id: Cow<'a, str>,
    kind: Cow<'a, str>,
    custom_type: Option<Cow<'a, str>>,
    input: Input,
    opening: bool,
    issue: Option<&'static str>,
    role: Option<Cow<'a, str>>,
    timestamp: Option<u64>,
    completed_reply: bool,
    tool_call_id: Option<Cow<'a, str>>,
    is_error: Option<bool>,
}

pub(crate) struct Prefix<'a> {
    header: Value,
    entries: Vec<(Entry<'a>, &'a str)>,
    pub lineage: Vec<BranchPoint>,
}

pub(crate) enum Destination<'a> {
    Direct(&'a str),
    Planner,
}

#[derive(Default)]
pub(crate) struct History {
    pub output: String,
    pub images: Option<Vec<ImageAttachment>>,
    pub opening_timestamp: Option<u64>,
}

pub(crate) fn parse_prefix<'a>(
    raw: &'a str,
    path: &Path,
    session: &str,
    run: &str,
    checkpoint: Option<&Checkpoint>,
    ancestors: &[BranchPoint],
) -> Result<Prefix<'a>, String> {
    if !raw.ends_with('\n') {
        return Err("Incomplete Pi session; try again after the turn finishes".into());
    }
    let mut lines = raw.lines();
    let header: Value = serde_json::from_str(lines.next().ok_or("Missing Pi session header")?)
        .map_err(|_| "Invalid Pi session header")?;
    validate_session_header(
        &header,
        path.parent().ok_or("Missing session directory")?,
        session,
    )?;
    if header["piNRunId"] != run {
        return Err("Pi session belongs to another Run".into());
    }
    let mut tree = Topology::<Cow<'_, str>>::default();
    let mut entries = Vec::new();
    for line in lines {
        let row = Row::parse(line, Projection::Fork)?;
        let link = tree.push(&row)?;
        let completed_reply = row.completed_reply();
        let message = row.message.unwrap_or_default();
        entries.push((Entry {
            id: row.id, kind: row.kind, custom_type: row.custom_type,
            input: link.input, opening: link.opens_conversation(), issue: row.issue,
            role: message.role, timestamp: message.timestamp, completed_reply,
            tool_call_id: message.tool_call_id, is_error: message.is_error,
        }, line));
    }
    tree.mark_active();
    let mut active: Vec<_> = entries
        .into_iter()
        .zip(tree.entries)
        .filter_map(|(entry, link)| link.active.then_some(entry))
        .collect();
    // RPC message_end carries Pi's message timestamp; session replay also has
    // the exact entry ID. Never fall back to equal text or a newer reply.
    let mut replies = active.iter().enumerate().rev().filter(|(_, (entry, _))| {
        entry.completed_reply
            && checkpoint.is_none_or(|point| {
                (point.entry_id.is_some() || point.timestamp.is_some())
                    && point.entry_id.as_deref().is_none_or(|id| entry.id == id)
                    && point
                        .timestamp
                        .is_none_or(|time| entry.timestamp == Some(time))
            })
    });
    let (end, (selected, _)) = replies.next().ok_or(if checkpoint.is_some() {
        "This reply is no longer on the active conversation branch"
    } else {
        "There is no completed reply to branch from yet"
    })?;
    if checkpoint.is_some() && replies.next().is_some() {
        return Err("Ambiguous Pi reply checkpoint".into());
    }
    // Branching an inherited reply makes a sibling, not an empty nested fork.
    let mut lineage = Vec::new();
    let mut parent = run;
    for point in ancestors {
        if !active[..end]
            .iter()
            .any(|(entry, _)| entry.id == point.entry_id)
        {
            parent = &point.parent;
            break;
        }
        lineage.push(point.clone());
    }
    lineage.push(BranchPoint {
        parent: parent.into(),
        ordinal: 0,
        entry_id: selected.id.to_string(),
    });
    // Preserve trailing compaction/model state on a sidebar fork, never the
    // next prompt. A clicked checkpoint ends exactly at that reply.
    let mut limit = end + 1;
    if checkpoint.is_none() {
        for (entry, _) in &active[limit..] {
            if entry.kind == "message" || entry.input.starts_turn() { break; }
            limit += 1;
        }
    }
    active.truncate(limit);
    for (entry, _) in &active {
        if let Some(error) = entry.issue {
            return Err(format!("{error} in session entry {}", entry.id));
        }
        if entry.role.as_deref() == Some("toolResult") {
            crate::transcript::validate_tool_result(entry.tool_call_id.as_deref(), entry.is_error)
                .map_err(|error| format!("{error} in session entry {}", entry.id))?;
        }
    }
    Ok(Prefix {
        header,
        entries: active,
        lineage,
    })
}

impl Prefix<'_> {
    pub fn save(
        &mut self,
        root: &Path,
        directory: &Path,
        source: &Path,
        cwd: &Path,
        run: &str,
        destination: Destination<'_>,
        mut rebind: impl FnMut(&mut String) -> Result<(), String>,
    ) -> Result<History, String> {
        // Direct branches retain the original prompt and tool loadout.
        // Persist the effective route, not a link requiring a live parent Run.
        let affinity = crate::session_metadata::CODEX_AFFINITY;
        let header = self.header.as_object_mut().ok_or("Invalid Pi session header")?;
        let session = match destination {
            Destination::Direct(id) => {
                let parent = header["id"].clone();
                header.entry(affinity).or_insert(parent);
                id
            }
            Destination::Planner => {
                header.remove(affinity);
                run
            }
        };
        let path = directory.join(format!("pi_n_{session}.jsonl"));
        self.header["id"] = json!(session);
        self.header["piNRunId"] = json!(run);
        self.header["parentSession"] = json!(crate::native::host_path(source));
        // Inherited usage belongs to the original Run, not the new branch.
        self.header["piNInheritedEntries"] = json!(self.entries.len());
        self.header["cwd"] = json!(session_cwd(cwd)?);
        crate::session_metadata::validate(&self.header)?;
        let file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(path)
            .map_err(|e| e.to_string())?;
        let mut file = std::io::BufWriter::new(file);
        writeln!(file, "{}", self.header).map_err(|e| e.to_string())?;
        let mut history = History::default();
        let mut calls = background::BackgroundCalls::default();
        let mut ids = call_ids::DisplayIds::default();
        for (entry, raw) in &self.entries {
            let mut line = std::borrow::Cow::Borrowed(*raw);
            if entry.kind == "custom"
                && entry.custom_type.as_deref() == Some("pi-n:background-stop")
            {
                line = std::borrow::Cow::Owned(background::inherited_stop(raw)?);
            }
            if matches!(destination, Destination::Planner) {
                // Pi persists both the system prompt and tool declarations on
                // the branch. Do not restore Direct's loadout in a new role.
                if entry.kind == "message"
                    && entry.role.as_deref() == Some("system")
                {
                    // Keep the tree link and ID for compaction/label references,
                    // but make it inert in Pi's model context and display log.
                    let mut marker: serde_json::Map<String, Value> =
                        serde_json::from_str(raw).map_err(|e| e.to_string())?;
                    marker.remove("message");
                    marker.insert("type".into(), json!("custom"));
                    marker.insert("customType".into(), json!("pi-n:inherited-system"));
                    writeln!(file, "{}", Value::Object(marker)).map_err(|e| e.to_string())?;
                    continue;
                }
                if entry.kind == "compaction" {
                    let mut compact: serde_json::Map<String, Value> =
                        serde_json::from_str(raw).map_err(|e| e.to_string())?;
                    if compact.remove("systemMessage").is_some() {
                        line = std::borrow::Cow::Owned(Value::Object(compact).to_string());
                    }
                }
            }
            if entry.input.user_message() {
                if entry.opening || raw.contains(crate::attachment_inputs::BUCKET) {
                    let mut value: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
                    let content = &mut value["message"]["content"];
                    if let Value::String(text) = content {
                        rebind(text)?;
                    }
                    if let Some(parts) = content.as_array_mut() {
                        for part in parts {
                            if part["type"] == "text" {
                                if let Value::String(text) = &mut part["text"] {
                                    rebind(text)?;
                                }
                            } else if entry.opening && part["type"] == "image" {
                                history.images.get_or_insert_with(Vec::new).push(
                                    serde_json::from_value(part.clone())
                                        .map_err(|e| e.to_string())?,
                                );
                            }
                        }
                    }
                    if raw.contains(crate::attachment_inputs::BUCKET) {
                        line = std::borrow::Cow::Owned(value.to_string());
                    }
                }
                if entry.opening {
                    history.opening_timestamp = entry.timestamp;
                }
            }
            writeln!(file, "{line}").map_err(|e| e.to_string())?;
            // The native line has already been written. Resolve aliases and
            // receipts before publishing the same message fields as live RPC.
            let mut background_end = None;
            if entry.kind == "message" && !entry.opening {
                let mut display: Value = serde_json::from_str(&line).map_err(|e| e.to_string())?;
                let msg = &mut display["message"];
                if msg["role"] == "assistant" {
                    ids.assistant(msg)?;
                } else if msg["role"] == "toolResult" {
                    let raw_id = entry.tool_call_id.as_deref().unwrap_or_default();
                    let id = ids.result(raw_id);
                    background_end = calls.receipt(msg, &id);
                    if id != raw_id {
                        call_ids::remap_result(msg, raw_id, &id);
                    }
                }
                if crate::engine::project_inherited_message(&mut display, root, run) {
                    history.output.push_str(&display.to_string());
                    history.output.push('\n');
                }
            } else if entry.kind == "custom" {
                background_end = calls.completion(raw);
            } else if entry.kind == "usage" {
                let mut display: Value = serde_json::from_str(&line).map_err(|e| e.to_string())?;
                crate::transcript::projection::usage_entry(&mut display);
                history.output.push_str(&display.to_string());
                history.output.push('\n');
            } else if matches!(entry.kind.as_ref(), "compaction" | "branch_summary") {
                history.output.push_str(&line);
                history.output.push('\n');
            }
            if let Some(end) = background_end {
                history.output.push_str(&end.to_string());
                history.output.push('\n');
            }
        }
        file.flush()
            .and_then(|_| file.get_ref().sync_all())
            .map_err(|e| e.to_string())?;
        Ok(history)
    }
}
