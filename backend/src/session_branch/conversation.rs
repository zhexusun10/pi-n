//! A cross-Run fork copies only the selected Pi leaf's ancestry. Keep entry IDs
//! (compactions reference them), but never reuse the session or its Run owner.
use super::*;
use crate::model::{BranchPoint, ImageAttachment};
use edit_tree::Text;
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

// Index only identities, not tool bodies or base64 data, even for abandoned paths.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry<'a> {
    #[serde(borrow)]
    id: Cow<'a, str>,
    // An explicit null starts a path. A missing field must not silently discard its ancestors.
    #[serde(borrow, deserialize_with = "Option::deserialize")]
    parent_id: Option<Text<'a>>,
    #[serde(rename = "type", borrow)]
    kind: Cow<'a, str>,
    #[serde(borrow)]
    custom_type: Option<Text<'a>>,
    #[serde(borrow)]
    message: Option<Message<'a>>,
}

impl Entry<'_> {
    // Only the host's turn receipt distinguishes a native input from
    // extension metadata. Use the same validation as delivery and edits.
    fn is_custom_turn(&self, raw: &str) -> Result<bool, String> {
        Ok(self.kind == "custom_message" && edit_tree::Row::parse(raw, true)?.is_custom_turn())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Message<'a> {
    #[serde(borrow)]
    role: Cow<'a, str>,
    #[serde(borrow)]
    tool_call_id: Option<Text<'a>>,
    #[serde(default, deserialize_with = "read_verdict")]
    is_error: Option<bool>,
    #[serde(default, rename = "piNPlannerContext", deserialize_with = "read_planner_context")]
    review: Option<Result<bool, &'static str>>,
    timestamp: Option<u64>,
    #[serde(borrow)]
    stop_reason: Option<Text<'a>>,
}

// A malformed verdict can occur after the selected checkpoint. Only the
// selected tool results must carry a boolean, checked before creating a fork.
fn read_verdict<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Option<bool>, D::Error> {
    Value::deserialize(input).map(|value| value.as_bool())
}

// As with verdicts, validate only the ancestry selected for this fork.
fn read_planner_context<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Option<Result<bool, &'static str>>, D::Error> {
    let value = Value::deserialize(input)?;
    Ok(Some(crate::session_metadata::PlannerContext::decode(&value).map(|context| context.is_review())))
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
    let mut tree = edit_tree::Topology::default();
    let mut entries = Vec::new();
    for line in lines {
        let entry: Entry = serde_json::from_str(line).map_err(|_| "Invalid Pi session entry")?;
        tree.push(&entry.kind, entry.id.clone(), entry.parent_id.as_deref())?;
        entries.push((entry, line));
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
        let Some(message) = &entry.message else {
            return false;
        };
        entry.kind == "message"
            && message.role == "assistant"
            && !matches!(
                message.stop_reason.as_deref(),
                Some("toolUse" | "aborted" | "error")
            )
            && checkpoint.is_none_or(|point| {
                (point.entry_id.is_some() || point.timestamp.is_some())
                    && point.entry_id.as_deref().is_none_or(|id| entry.id == id)
                    && point
                        .timestamp
                        .is_none_or(|time| message.timestamp == Some(time))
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
        for (entry, raw) in &active[limit..] {
            if entry.kind == "message" || entry.is_custom_turn(raw)? { break; }
            limit += 1;
        }
    }
    active.truncate(limit);
    for (entry, _) in &active {
        if let Some(Err(error)) = entry.message.as_ref().and_then(|m| m.review) {
            return Err(format!("{error} in session entry {}", entry.id));
        }
        if let Some(message) = entry.message.as_ref().filter(|m| m.role == "toolResult") {
            crate::transcript::validate_tool_result(message.tool_call_id.as_deref(), message.is_error)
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
        let mut opening = true;
        let mut calls = background::BackgroundCalls::default();
        let mut ids = call_ids::DisplayIds::default();
        for (entry, raw) in &self.entries {
            let user = entry.message.as_ref().filter(|msg| msg.role == "user" && msg.review != Some(Ok(true)));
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
                    && entry.message.as_ref().is_some_and(|m| m.role == "system")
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
            // A native opening already has a Run goal. Do not consume the
            // next user row or move its attachments onto that goal.
            if opening && entry.is_custom_turn(raw)? { opening = false; }
            let is_opening = opening && user.is_some();
            if let Some(user) = user {
                if opening || raw.contains(crate::attachment_inputs::BUCKET) {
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
                            } else if opening && part["type"] == "image" {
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
                if opening {
                    history.opening_timestamp = user.timestamp;
                    opening = false;
                }
            }
            writeln!(file, "{line}").map_err(|e| e.to_string())?;
            // The native line has already been written. Resolve aliases and
            // receipts before publishing the same message fields as live RPC.
            let mut background_end = None;
            if entry.kind == "message" && !is_opening {
                let mut display: Value = serde_json::from_str(&line).map_err(|e| e.to_string())?;
                let msg = &mut display["message"];
                if msg["role"] == "assistant" {
                    ids.assistant(msg)?;
                } else if msg["role"] == "toolResult" {
                    let raw_id = entry.message.as_ref().and_then(|m| m.tool_call_id.as_deref()).unwrap_or_default();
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
