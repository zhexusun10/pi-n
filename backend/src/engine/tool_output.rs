//! Projection of Pi events into Pi^n's display log, never back into Pi.
//! Cumulative progress snapshots are redundant with the start/end records and
//! can otherwise turn a single long-running tool into hundreds of MB of logs.
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
};

const PREVIEW_BYTES: usize = 100 * 1024;
const ELLIPSIS: &str = "\n...";

struct ReadImageStore {
    root: PathBuf,
    run: String,
}

#[derive(Default)]
pub(super) struct ToolOutputProjection {
    progress_seen: HashSet<String>,
    ended_tool_calls: HashSet<String>,
    pending_reads: HashMap<String, String>,
    read_images: Option<ReadImageStore>,
}

impl ReadImageStore {
    fn accepts(event: &Value) -> bool {
        matches!(event["toolName"].as_str(), Some("read" | "view_file")) && event["isError"] != true
    }
}

/// Decode the same terminal fact for the live reader and a saved branch.
/// Never derive an outcome from the notification or pass extension metadata
/// and file evidence from a hidden message into a display event.
pub(crate) fn project_background_end(frame: &Value) -> Option<Value> {
    if frame["type"] != "pi_n_bash_result" {
        return None;
    }
    let id = frame["toolCallId"].as_str().filter(|id| !id.is_empty())?;
    let job = frame["jobId"].as_str().filter(|id| !id.is_empty())?;
    let tool = frame["toolName"].as_str()?;
    let result = &frame["result"];
    let details = &result["details"];
    let status = details["backgroundStatus"].as_str()?;
    // The engine owns the verdict. Reject inconsistent envelopes rather than
    // reconstructing it from an exit code or the text of a notification.
    let is_error = frame["isError"].as_bool()?;
    if !matches!((status, is_error), ("completed", false) | ("failed" | "stopped", true)) {
        return None;
    }
    let mut projected = json!({
        "backgroundStatus": status,
        "truncation": {"truncated": details["truncation"]["truncated"].as_bool()?}
    });
    match tool {
        "codemode" => {
            projected["piNCalls"] =
                crate::compact_transcript::background_script_summary(details, id)?;
            for key in ["piNOutputStart", "piNOutputEnd"] {
                if let Some(offset) = details[key].as_u64() {
                    projected[key] = offset.into();
                }
            }
        }
        "bash" => {
            let bash = details["bashStatus"].as_str()?;
            if !matches!(
                (status, bash),
                // Delivery may stop after the command exits, during review.
                ("stopped", "cancelled" | "completed" | "failed" | "timed_out")
                    | ("completed", "completed")
                    // A successful process may have a rejected result.
                    | ("failed", "completed" | "failed" | "timed_out")
            ) {
                return None;
            }
            projected["bashStatus"] = bash.into();
            projected["exitCode"] = details["exitCode"].as_i64().into();
        }
        _ => return None,
    }
    Some(json!({
        "type":"tool_execution_end", "toolName":tool, "toolCallId":id, "jobId":job,
        "durationMs":frame["durationMs"].as_u64(), "isError":is_error,
        "result":{"content":[{"type":"text","text":result["content"][0]["text"].as_str()?}],
            "details":projected}
    }))
}

/// A fork rebuilds its display log from Pi's original session, so its image
/// references must belong to the new Run even if the source is later deleted.
pub(crate) fn project_session_read_image(message: &mut Value, root: &Path, run: &str) -> bool {
    if !message["content"]
        .as_array()
        .is_some_and(|parts| parts.iter().any(|part| part["type"] == "image"))
    {
        return false;
    }
    // Strip media data and supplied IDs from every tool's display copy.
    // Only a successful read is allowed to create a preview in the new Run.
    let store = ReadImageStore::accepts(message).then(|| ReadImageStore {
        root: root.to_owned(),
        run: run.to_owned(),
    });
    limit_result(message, store.as_ref());
    true
}

// Keep counts and failures without child events. Do not repeat child arguments
// in the result and message_end.
fn project_codemode(result: &mut Value) {
    let Some(counts) = crate::compact_transcript::codemode_summary(&result["details"]) else {
        return;
    };
    if let Some(details) = result["details"].as_object_mut() {
        details.remove("calls");
        details.insert("piNCalls".into(), counts);
    }
    if let Some(object) = result.as_object_mut() {
        object.remove("nestedCalls");
    }
}

impl ToolOutputProjection {
    pub(super) fn for_request(request: &super::PiRequest<'_>) -> Self {
        let read_images = request
            .environment
            .iter()
            .find(|(key, _)| *key == "PI_N_ACTIVE_RUN_ID")
            .and_then(|(_, run)| {
                // All Pi sessions, including planner-sessions/<run>, live two
                // levels below the owning Runtime's data directory.
                Some(ReadImageStore {
                    root: request.session_dir.parent()?.parent()?.to_owned(),
                    run: run.clone(),
                })
            });
        Self {
            read_images,
            ..Self::default()
        }
    }

    // Some transports only name the tool on its start record. Recover the
    // name before discarding media so a later history tail is self-contained.
    fn finish_read(&mut self, event: &mut Value) {
        let Some(name) = event["toolCallId"]
            .as_str()
            .and_then(|id| self.pending_reads.remove(id))
        else {
            return;
        };
        if matches!(event["toolName"].as_str(), None | Some("" | "tool")) {
            event["toolName"] = name.into();
        }
    }

    /// False means a redundant progress or duplicate lifecycle event has no
    /// display-log payload.
    pub(super) fn project(&mut self, event: &mut Value) -> bool {
        match event["type"].as_str().unwrap_or_default() {
            "message_update" => {
                // Usage is authoritative on message_end, not on every token.
                // The UI uses complete tool args from toolcall_end/start, not
                // the partial JSON fragments emitted while generating them.
                if let Some(object) = event.as_object_mut() {
                    object.remove("usage");
                }
                let update = &mut event["assistantMessageEvent"];
                match update["type"].as_str() {
                    Some("toolcall_delta") => return false,
                    Some("text_delta" | "thinking_delta") => {
                        // Some Pi transports also repeat cumulative snapshots;
                        // these consumers only need the lossless delta itself.
                        if let Some(object) = update.as_object_mut() {
                            object.remove("partial");
                        }
                        if let Some(object) = event.as_object_mut() {
                            object.remove("message");
                        }
                        // Text/thinking deltas carry no tool results or tool arguments;
                        // skip the recursive `limit_arguments` walk on the 95%+ hot path.
                        return true;
                    }
                    _ => {}
                }
            }
            "tool_execution_start" => {
                if let Some(id) = event["toolCallId"].as_str() {
                    self.progress_seen.remove(id);
                    self.ended_tool_calls.remove(id);
                    self.pending_reads.remove(id);
                    if let Some(name @ ("read" | "view_file")) = event["toolName"].as_str() {
                        self.pending_reads.insert(id.to_owned(), name.to_owned());
                    }
                }
            }
            "tool_execution_update" => {
                if let Some(id) = event["toolCallId"].as_str() {
                    if !self.progress_seen.insert(id.to_owned()) {
                        return false;
                    }
                }
                // Keep one identity/args record for a tail that starts mid-tool,
                // but never persist repeated, cumulative partial-result bodies.
                if let Some(object) = event.as_object_mut() {
                    object.remove("partialResult");
                }
            }
            "tool_execution_end" => {
                if let Some(id) = event["toolCallId"].as_str() {
                    self.progress_seen.remove(id);
                    self.ended_tool_calls.insert(id.to_owned());
                }
                self.finish_read(event);
                let images = self
                    .read_images
                    .as_ref()
                    .filter(|_| ReadImageStore::accepts(event));
                let codemode = event["toolName"] == "codemode";
                if let Some(result) = event.get_mut("result") {
                    // Pi may leave the pre-filter flag inside result. The
                    // execution event alone carries the committed verdict.
                    if let Some(object) = result.as_object_mut() {
                        object.remove("isError");
                    }
                    if codemode {
                        project_codemode(result);
                    }
                    limit_result(result, images);
                }
            }
            "message_start" => {
                // Tool results are already carried by `tool_execution_end`; no
                // display, hydration, search or metrics consumer reads
                // `message_start` for `role: "toolResult"`.
                if event["message"]["role"] == "toolResult" {
                    return false;
                }
            }
            "message_end" => {
                if event["message"]["role"] == "toolResult" {
                    if event["message"]["toolName"] == "codemode" {
                        project_codemode(&mut event["message"]);
                    }
                    let already_recorded = event["message"]["toolCallId"]
                        .as_str()
                        .is_some_and(|id| self.ended_tool_calls.contains(id));
                    // Pi message_end middleware may replace the body, but
                    // never the committed execution facts or fee.
                    if already_recorded && event["message"]["piNResultBody"] != true {
                        if let Some(msg) = event.get_mut("message").and_then(Value::as_object_mut) {
                            // Keep `role`, `toolCallId`, `toolName`, `isError`,
                            // `details.exitCode`, `timestamp` for metadata/file-change
                            // readers, but omit the duplicate `content` payload already
                            // persisted on `tool_execution_end`.
                            msg.remove("content");
                            msg.remove("structuredContent");
                            if let Some(truncation) = msg
                                .get_mut("details")
                                .and_then(|d| d.get_mut("truncation"))
                                .and_then(Value::as_object_mut)
                            {
                                truncation.remove("content");
                            }
                        }
                        return true;
                    }
                }
            }
            "turn_end" => {
                // Runtime error/context checks already read the original event
                // before projection; every assistant message and tool result
                // was already persisted individually.
                if let Some(object) = event.as_object_mut() {
                    object.remove("message");
                    object.remove("toolResults");
                }
                return true;
            }
            "agent_end" => {
                // Runtime error/source-write checks already read the original
                // event before projection; omitting `messages` avoids repeating
                // the entire conversation history (often >1 MB per retry/end).
                if let Some(object) = event.as_object_mut() {
                    object.remove("messages");
                    object.remove("message");
                    object.remove("toolResults");
                }
                return true;
            }
            _ => {}
        }
        // Limit any remaining standalone tool result copies while retaining
        // errors, assistant replies, exit status and timing for runtime consumers.
        if let Some(message) = event
            .get_mut("message")
            .filter(|m| m["role"] == "toolResult")
        {
            self.finish_read(message);
            let images = self
                .read_images
                .as_ref()
                .filter(|_| ReadImageStore::accepts(message));
            limit_result(message, images);
        }
        // `write`/`edit` arguments carry whole file bodies; the browser only
        // needs a preview and would otherwise hold megabytes per card.
        limit_arguments(event);
        true
    }
}

fn limit_result(result: &mut Value, images: Option<&ReadImageStore>) {
    if let Some(object) = result.as_object_mut() {
        // `structuredContent` duplicates raw bash output or base64 image
        // payloads already summarized in `content` and is never read by the UI.
        object.remove("structuredContent");
        if let Some(truncation) = object
            .get_mut("details")
            .and_then(|d| d.get_mut("truncation"))
            .and_then(Value::as_object_mut)
        {
            // Keep boolean/counter metadata (`truncated`, `totalLines`, ...),
            // but drop the redundant raw `content` copy.
            truncation.remove("content");
        }
    }
    // ReadImageStore::accepts has already checked the committed verdict.
    let Some(content) = result.get_mut("content") else {
        return;
    };
    strip_media_data(content, images);
    if !limit_content(content) {
        return;
    }
    let Some(object) = result.as_object_mut() else {
        return;
    };
    let details = object.entry("details").or_insert_with(|| json!({}));
    if !details.is_object() {
        *details = json!({});
    }
    // This is a display-log projection, not the tool's own truncation signal.
    details["displayTruncated"] = true.into();
}

/// Never retain inline media or trust a snapshot ID supplied by a tool. Pi's read
/// returns one image. A failed snapshot must not affect the tool's result.
fn strip_media_data(content: &mut Value, mut images: Option<&ReadImageStore>) {
    let Some(parts) = content.as_array_mut() else {
        return;
    };
    for part in parts {
        let Some(obj) = part.as_object_mut() else {
            continue;
        };
        obj.remove("piNReadImageId");
        let kind = obj.get("type").and_then(Value::as_str);
        if kind == Some("text") {
            continue;
        }
        let owner = if kind == Some("image") {
            images.take()
        } else {
            None
        };
        let Some(data) = obj.get("data").and_then(Value::as_str) else {
            continue;
        };
        let snapshot = owner.and_then(|owner| {
            let mime = obj.get("mimeType")?.as_str()?;
            crate::attachment_inputs::store_read_image(&owner.root, &owner.run, mime, data)
        });
        obj.remove("data");
        obj.insert("omitted".into(), true.into());
        if let Some(id) = snapshot {
            obj.insert("piNReadImageId".into(), id.into());
        }
    }
}

/// Bound every `args`/`arguments` subtree in place and mark its owner so the UI
/// can report the preview. The JSON shape, keys and small values stay intact.
fn limit_arguments(value: &mut Value) {
    match value {
        Value::Object(object) => {
            let mut truncated = false;
            for key in ["args", "arguments"] {
                if let Some(arguments) = object.get_mut(key) {
                    truncated |= limit_strings(arguments);
                }
            }
            if truncated {
                object.insert("argsTruncated".into(), true.into());
            }
            for (key, child) in object.iter_mut() {
                if matches!(key.as_str(), "args" | "arguments") {
                    continue;
                }
                limit_arguments(child);
            }
        }
        Value::Array(items) => {
            for item in items {
                limit_arguments(item);
            }
        }
        _ => {}
    }
}

fn limit_strings(value: &mut Value) -> bool {
    match value {
        Value::String(text) => {
            if text.len() <= PREVIEW_BYTES {
                return false;
            }
            let mut end = PREVIEW_BYTES - ELLIPSIS.len();
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            text.truncate(end);
            text.push_str(ELLIPSIS);
            true
        }
        Value::Array(items) => {
            let mut changed = false;
            for item in items {
                changed |= limit_strings(item);
            }
            changed
        }
        Value::Object(map) => {
            let mut changed = false;
            for item in map.values_mut() {
                changed |= limit_strings(item);
            }
            changed
        }
        _ => false,
    }
}

fn limit_content(content: &mut Value) -> bool {
    let texts: Vec<&str> = match content {
        Value::String(text) => vec![text.as_str()],
        Value::Array(parts) => parts
            .iter()
            .filter(|part| part["type"] == "text")
            .map(|part| part["text"].as_str().unwrap_or_default())
            .collect(),
        _ => return false,
    };
    let total = texts
        .iter()
        .fold(0usize, |sum, text| sum.saturating_add(text.len()))
        .saturating_add(texts.len().saturating_sub(1));
    if total <= PREVIEW_BYTES {
        return false;
    }
    let mut preview = String::with_capacity(PREVIEW_BYTES);
    let head_limit = PREVIEW_BYTES - ELLIPSIS.len();
    for (index, text) in texts.iter().enumerate() {
        if preview.len() == head_limit {
            break;
        }
        if index > 0 {
            preview.push('\n');
        }
        let mut end = text.len().min(head_limit - preview.len());
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        preview.push_str(&text[..end]);
        if end < text.len() {
            break;
        }
    }
    preview.push_str(ELLIPSIS);
    if let Value::Array(parts) = content {
        parts.retain(|part| part.get("piNReadImageId").is_some());
        parts.insert(0, json!({ "type": "text", "text": preview }));
    } else {
        *content = preview.into();
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_output_projection_removes_unused_stream_copies_but_keeps_final_usage_and_args() {
        let mut projection = ToolOutputProjection::default();
        for kind in ["text_delta", "thinking_delta"] {
            let mut event = json!({ "type": "message_update", "usage": { "totalTokens": 42 },
                "message": { "content": "repeated snapshot" },
                "assistantMessageEvent": { "type": kind, "contentIndex": 2, "delta": "完整🚀",
                    "partial": { "content": "another repeated snapshot" } } });
            assert!(projection.project(&mut event));
            assert!(event.get("usage").is_none());
            assert!(event.get("message").is_none());
            assert!(event["assistantMessageEvent"].get("partial").is_none());
            assert_eq!(event["assistantMessageEvent"]["delta"], "完整🚀");
            assert_eq!(event["assistantMessageEvent"]["contentIndex"], 2);
        }
        let mut fragment = json!({ "type": "message_update", "assistantMessageEvent": {
            "type": "toolcall_delta", "contentIndex": 0, "delta": "partial JSON" } });
        assert!(!projection.project(&mut fragment));
        let mut complete = json!({ "type": "message_update", "assistantMessageEvent": {
            "type": "toolcall_end", "contentIndex": 0,
            "toolCall": { "id": "tool", "name": "bash", "arguments": { "command": "echo kept" } } } });
        let original = complete.clone();
        assert!(projection.project(&mut complete));
        assert_eq!(complete, original);
        let mut final_event = json!({ "type": "message_end", "message": { "role": "assistant",
            "usage": { "input": 7, "output": 3, "totalTokens": 10 }, "stopReason": "error", "errorMessage": "kept" } });
        let original = final_event.clone();
        assert!(projection.project(&mut final_event));
        assert_eq!(final_event, original);
    }

    #[test]
    fn codemode_display_log_keeps_results_without_repeating_nested_arguments() {
        let mut projection = ToolOutputProjection::default();
        let calls = json!([{"status":"ok"}, {"status":"error", "args":"x".repeat(PREVIEW_BYTES)}]);
        let mut end = json!({"type":"tool_execution_end","toolName":"codemode","toolCallId":"batch",
            "result":{"details":{"calls":calls},"content":[{"type":"text","text":"titles"}]}});
        let mut message = json!({"type":"message_end","message":{"role":"toolResult","toolName":"codemode",
            "toolCallId":"batch","nestedCalls":{"calls":calls},"details":{"calls":calls}}});
        assert!(projection.project(&mut end));
        assert!(projection.project(&mut message));
        assert_eq!(end["result"]["content"][0]["text"], "titles");
        for result in [&end["result"], &message["message"]] {
            assert!(result.get("nestedCalls").is_none());
            assert_eq!(result["details"], json!({"piNCalls":{"total":2,"failed":1}}));
            assert_eq!(crate::compact_transcript::codemode_summary(&result["details"]),
                Some(json!({"total":2,"failed":1})));
        }
    }

    #[test]
    fn codemode_preserves_failures_without_child_events_in_compact_replay() {
        let calls = json!([
            {"id":"batch/?", "name":"docs__search", "status":"error", "args":"private",
                "error":"connection refused", "durationMs":1.6},
            {"id":"batch/1", "name":"read", "status":"error", "error":"already logged"},
            {"id":"batch/?", "name":"docs__search", "status":"cancelled", "args":"private"},
            {"id":"batch/models.classify/1", "name":"models.classify", "status":"error",
                "error":"x".repeat(PREVIEW_BYTES)}
        ]);
        let mut event = json!({"type":"tool_execution_end","toolName":"codemode","toolCallId":"batch",
            "result":{"details":{"calls":calls}}});
        let original = event.to_string();
        assert!(ToolOutputProjection::default().project(&mut event));
        let summary = &event["result"]["details"]["piNCalls"];
        assert_eq!(summary["failed"], 4);
        assert_eq!(summary["issues"].as_array().unwrap().len(), 3);
        assert_eq!(summary["issues"][0], json!({"index":0,"name":"docs__search",
            "status":"error","error":"connection refused","durationMs":2}));
        assert_eq!(summary["issues"][1]["index"], 2);
        assert_eq!(summary["issues"][2]["name"], "models.classify");
        assert!(event.to_string().len() < 2048);
        for raw in [original, event.to_string()] {
            let compact = crate::compact_transcript::compact_transcript_chunk(&raw, 0, false);
            assert!(!compact.contains("private") && !compact.contains("already logged"));
            let replay: Value = serde_json::from_str(&compact).unwrap();
            assert_eq!(&replay["result"]["details"]["piNCalls"], summary);
        }
    }

    #[test]
    fn codemode_model_slots_survive_projection_without_provider_or_argument_data() {
        let details = json!({"calls":[
            {"id":"s/models.classify/1", "name":"models.classify", "status":"ok",
                "args":"private/model", "durationMs":1.8},
            {"id":"s/?", "name":"slow", "status":"cancelled"},
            {"id":"s/models.generateImages/2", "name":"models.generateImages", "status":"ok",
                "args":"other/private", "error":"private"},
            {"id":"s/2", "name":"read", "status":"ok"}
        ]});
        let expected = json!({"total":4,"failed":1,
            "issues":[{"index":1,"name":"slow","status":"cancelled"}],
            "models":[{"index":0,"name":"models.classify","status":"ok","durationMs":2},
                      {"index":2,"name":"models.generateImages","status":"ok"}]});
        let mut event = json!({"type":"tool_execution_end","toolName":"codemode","toolCallId":"s",
            "result":{"details":details}});
        assert!(ToolOutputProjection::default().project(&mut event));
        assert_eq!(event["result"]["details"]["piNCalls"], expected);
        let mut fork = expected.clone();
        fork["tools"] = json!([{"index":3,"ordinal":2,"name":"read","status":"ok"}]);
        assert_eq!(
            crate::compact_transcript::background_script_summary(&details, "s"),
            Some(fork)
        );
        assert_eq!(
            crate::compact_transcript::background_script_summary(&details, "other"),
            Some(expected.clone())
        );
        let compact =
            crate::compact_transcript::compact_transcript_chunk(&event.to_string(), 0, false);
        let replay: Value = serde_json::from_str(&compact).unwrap();
        assert_eq!(replay["result"]["details"]["piNCalls"], expected);
    }

    #[test]
    fn codemode_model_slots_take_priority_over_large_background_tool_batches() {
        let mut calls: Vec<_> = (1..=300)
            .map(|n| json!({"id":format!("batch/{n}"),"name":"read","status":"ok"}))
            .collect();
        calls.push(json!({"name":"models.classify","status":"ok","args":"private"}));
        let summary =
            crate::compact_transcript::background_script_summary(&json!({"calls":calls}), "batch")
                .unwrap();
        assert_eq!(summary["total"], 301);
        assert_eq!(summary["tools"].as_array().unwrap().len(), 255);
        assert_eq!(summary["models"][0]["index"], 300);
        assert!(!summary.to_string().contains("private"));
        assert_eq!(
            crate::compact_transcript::codemode_summary(&json!({"piNCalls":summary})),
            Some(summary)
        );
    }

    #[test]
    fn background_bash_keeps_inline_exit_and_native_truncation_without_duplicate_output() {
        let mut projection = ToolOutputProjection::default();
        for truncated in [true, false] {
            // Extension output is not process evidence and cannot change
            // the verdict, even if its nested fields contradict the event.
            let mut end = json!({"type":"tool_execution_end", "toolName":"bash", "toolCallId":"inline", "isError":true,
                "result":{"isError":false,"details":{"exitCode":7,"truncation":{"truncated":truncated}},
                    "structuredContent":{"exit_code":0,"output":"filtered","truncated":false}}});
            assert!(projection.project(&mut end));
            assert_eq!(end["isError"], true);
            assert_eq!(end["result"]["details"]["exitCode"], 7);
            assert_eq!(end["result"]["details"]["truncation"]["truncated"], truncated);
            assert!(end["result"].get("structuredContent").is_none());
            assert!(end["result"].get("isError").is_none());
        }
    }

    #[test]
    fn tool_output_projection_bounds_utf8_body_and_keeps_failure_and_timing() {
        let original = json!({ "type": "tool_execution_end", "toolCallId": "one", "toolName": "bash",
            "durationMs": 1234, "isError": true,
            "result": { "content": [{ "type": "text", "text": "中文🚀".repeat(PREVIEW_BYTES) }],
                "isError": true, "details": { "exitCode": 2, "other": "retained" } } });
        let mut event = original.clone();
        assert!(ToolOutputProjection::default().project(&mut event));
        let preview = event["result"]["content"][0]["text"].as_str().unwrap();
        assert!(preview.len() <= PREVIEW_BYTES);
        assert!(preview.ends_with("\n..."));
        assert_eq!(event["result"]["details"]["displayTruncated"], true);
        assert_eq!(event["result"]["details"]["exitCode"], 2);
        assert_eq!(event["result"]["details"]["other"], "retained");
        assert_eq!(event["durationMs"], 1234);
        assert_eq!(event["isError"], true);
        assert!(
            original["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .len()
                > PREVIEW_BYTES
        );
    }

    #[test]
    fn tool_output_projection_bounds_arguments_and_keeps_small_values() {
        let mut event = json!({ "type": "tool_execution_start", "toolCallId": "write",
            "toolName": "write",
            "args": { "path": "src/big.ts", "content": "中🚀".repeat(PREVIEW_BYTES) } });
        assert!(ToolOutputProjection::default().project(&mut event));
        assert_eq!(event["args"]["path"], "src/big.ts");
        let content = event["args"]["content"].as_str().unwrap();
        assert!(content.len() <= PREVIEW_BYTES);
        assert!(content.ends_with("\n..."));
        assert_eq!(event["argsTruncated"], true);

        let mut message = json!({ "type": "message",
            "message": { "role": "assistant", "content": [
                { "type": "toolCall", "id": "t", "name": "write",
                    "arguments": { "path": "a", "content": "x".repeat(PREVIEW_BYTES + 1) } },
                { "type": "text", "text": "kept" }
            ] } });
        assert!(ToolOutputProjection::default().project(&mut message));
        let part = &message["message"]["content"][0];
        assert_eq!(part["argsTruncated"], true);
        assert_eq!(part["name"], "write");
        assert_eq!(part["arguments"]["path"], "a");
        assert!(part["arguments"]["content"].as_str().unwrap().len() <= PREVIEW_BYTES);
        assert_eq!(message["message"]["content"][1]["text"], "kept");

        // Small arguments stay byte-identical and unmarked.
        let mut small = json!({ "type": "tool_execution_start", "toolCallId": "bash",
            "args": { "command": "npm test" } });
        assert!(ToolOutputProjection::default().project(&mut small));
        assert_eq!(small["args"], json!({ "command": "npm test" }));
        assert!(small.get("argsTruncated").is_none());
    }

    #[test]
    fn tool_output_projection_drops_repeated_cumulative_progress() {
        let mut projection = ToolOutputProjection::default();
        for index in 0..1000 {
            let mut event = json!({ "type": "tool_execution_update", "toolCallId": "one", "toolName": "bash",
                "args": { "command": "long job" }, "partialResult": { "content": "x".repeat(PREVIEW_BYTES) } });
            assert_eq!(projection.project(&mut event), index == 0);
            if index == 0 {
                assert_eq!(event["toolName"], "bash");
                assert_eq!(event["args"]["command"], "long job");
                assert!(event.get("partialResult").is_none());
                assert!(event.to_string().len() < 1024);
            }
        }
        let mut another = json!({ "type": "tool_execution_update", "toolCallId": "two" });
        assert!(projection.project(&mut another));
        let mut start = json!({ "type": "tool_execution_start", "toolCallId": "one" });
        assert!(projection.project(&mut start));
        let mut reused = json!({ "type": "tool_execution_update", "toolCallId": "one" });
        assert!(projection.project(&mut reused));
    }

    #[test]
    fn tool_output_projection_strips_aggregate_and_duplicate_tool_result_copies() {
        let mut projection = ToolOutputProjection::default();
        let tool_content = json!([{ "type": "text", "text": "x".repeat(PREVIEW_BYTES + 1) }]);
        let mut tool_end = json!({
            "type": "tool_execution_end",
            "toolCallId": "one",
            "toolName": "bash",
            "result": { "content": tool_content, "details": { "exitCode": 0 } }
        });
        assert!(projection.project(&mut tool_end));
        let preview = tool_end["result"]["content"][0]["text"].as_str().unwrap();
        assert_eq!(preview.len(), PREVIEW_BYTES);
        assert!(preview.ends_with("\n..."));
        assert_eq!(tool_end["result"]["details"]["displayTruncated"], true);

        // `message_start` for `toolResult` is dropped completely.
        let mut msg_start = json!({
            "type": "message_start",
            "message": { "role": "toolResult", "toolCallId": "one", "content": tool_content }
        });
        assert!(!projection.project(&mut msg_start));

        // `message_end` for an already-ended `toolCallId` keeps status metadata
        // but strips the duplicate `content` payload.
        let mut msg_end = json!({
            "type": "message_end",
            "message": {
                "role": "toolResult",
                "toolCallId": "one",
                "toolName": "bash",
                "isError": false,
                "details": { "exitCode": 0 },
                "content": tool_content
            }
        });
        assert!(projection.project(&mut msg_end));
        assert!(msg_end["message"].get("content").is_none());
        assert_eq!(msg_end["message"]["toolCallId"], "one");
        assert_eq!(msg_end["message"]["details"]["exitCode"], 0);

        // `turn_end` and `agent_end` strip repeated message/toolResult histories
        // while keeping lifecycle metadata.
        let tool = json!({ "role": "toolResult", "toolCallId": "one", "content": "x".repeat(PREVIEW_BYTES + 1), "isError": true });
        let assistant = json!({ "role": "assistant", "content": [{ "type": "text", "text": "a".repeat(PREVIEW_BYTES + 1) }] });
        let mut turn_end = json!({ "type": "turn_end", "message": assistant.clone(), "toolResults": [tool.clone()] });
        assert!(projection.project(&mut turn_end));
        assert!(turn_end.get("message").is_none());
        assert!(turn_end.get("toolResults").is_none());

        let mut agent_end = json!({
            "type": "agent_end",
            "willRetry": false,
            "message": tool.clone(),
            "toolResults": [tool.clone()],
            "messages": [tool, assistant]
        });
        assert!(projection.project(&mut agent_end));
        assert_eq!(agent_end["willRetry"], false);
        assert!(agent_end.get("messages").is_none());
        assert!(agent_end.get("message").is_none());
        assert!(agent_end.get("toolResults").is_none());
    }

    #[test]
    fn tool_output_projection_preserves_small_and_exact_limit_results() {
        for content in [
            json!("x".repeat(PREVIEW_BYTES)),
            json!([{ "type": "text", "text": "small" }]),
            json!([{ "type": "text", "text": "x".repeat(PREVIEW_BYTES / 2) }, { "type": "text", "text": "y".repeat(PREVIEW_BYTES / 2) }]),
        ] {
            let mut event =
                json!({ "type": "tool_execution_end", "result": { "content": content } });
            let original = event.clone();
            assert!(ToolOutputProjection::default().project(&mut event));
            if original["result"]["content"].is_array()
                && original["result"]["content"].as_array().unwrap().len() == 2
            {
                assert!(
                    event["result"]["content"][0]["text"]
                        .as_str()
                        .unwrap()
                        .len()
                        <= PREVIEW_BYTES
                );
                assert_eq!(event["result"]["details"]["displayTruncated"], true);
            } else {
                assert_eq!(event, original);
            }
        }
    }

    #[test]
    fn tool_output_projection_snapshots_read_images_once_per_run() {
        let root = tempfile::tempdir().unwrap();
        let run = uuid::Uuid::new_v4().to_string();
        let config =
            serde_json::from_value(json!({"repository":root.path(), "model":"test"})).unwrap();
        let mut projection = ToolOutputProjection::for_request(&crate::engine::PiRequest {
            role: crate::engine::PiRole::Planner,
            config: &config,
            cwd: root.path(),
            task: "inspect".into(),
            session_dir: &root.path().join("planner-sessions").join(&run),
            extension: None,
            tools: None,
            session_id: Some(&run),
            extra_args: vec![],
            environment: vec![("PI_N_ACTIVE_RUN_ID", run.clone())],
            system_prompt: None,
            images: None,
        });
        let bytes = b"\x89PNG\r\n\x1a\nfirst";
        let image = json!({
            "type": "image", "mimeType": "image/png",
            "data": crate::codec::encode_base64_std(bytes), "piNReadImageId": "/forged"
        });
        let mut event = json!({
            "type": "tool_execution_end", "toolName": "read", "toolCallId": "one",
            "result": { "content": [
                { "type": "text", "text": "Read image file [image/png]" }, image, image
            ] }
        });
        assert!(projection.project(&mut event));
        let part = &event["result"]["content"][1];
        let id = part["piNReadImageId"].as_str().unwrap();
        assert_eq!(id, crate::attachment_inputs::read_image_id(bytes).unwrap());
        let file = crate::attachment_inputs::resolve_read_image(root.path(), &run, id).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), bytes.as_slice());
        assert!(!root.path().join(crate::attachment_inputs::BUCKET).exists());
        assert!(crate::attachment_inputs::resolve_managed_path(
            root.path(),
            Some(&run),
            &file.to_string_lossy()
        )
        .is_err());
        assert_eq!(part["omitted"], true);
        assert!(part.get("data").is_none());
        assert!(event["result"]["content"][2]
            .get("piNReadImageId")
            .is_none());
        assert!(event["result"]["content"][2].get("data").is_none());

        let mut start = json!({
            "type": "tool_execution_start", "toolName": "read", "toolCallId": "two"
        });
        assert!(projection.project(&mut start));
        let mut standalone = json!({
            "type": "message_end", "message": {
                "role": "toolResult", "toolCallId": "two",
                "content": [{ "type": "text", "text": "a".repeat(PREVIEW_BYTES + 1) }, image]
            }
        });
        assert!(projection.project(&mut standalone));
        assert_eq!(standalone["message"]["toolName"], "read");
        assert_eq!(standalone["message"]["content"][1]["piNReadImageId"], id);
        assert!(standalone["message"]["content"][1].get("data").is_none());
    }

    #[test]
    fn codemode_read_image_belongs_only_to_the_child() {
        let root = tempfile::tempdir().unwrap();
        let run = uuid::Uuid::new_v4().to_string();
        let mut projection = ToolOutputProjection {
            read_images: Some(ReadImageStore { root: root.path().into(), run: run.clone() }),
            ..Default::default()
        };
        let image = json!({"type":"image", "mimeType":"image/png", "data":"iVBORw0KGgo=",
            "piNReadImageId":"a".repeat(40)});
        let mut child = json!({"type":"tool_execution_end", "toolName":"read", "toolCallId":"batch/1",
            "parentToolCallId":"batch", "result":{"content":[image]}});
        assert!(projection.project(&mut child));
        let id = child["result"]["content"][0]["piNReadImageId"].as_str().unwrap();
        assert!(crate::attachment_inputs::resolve_read_image(root.path(), &run, id).is_ok());
        assert_eq!(child["parentToolCallId"], "batch");
        assert!(!child.to_string().contains("iVBOR"));

        let fork = uuid::Uuid::new_v4().to_string();
        let mut parent = json!({"role":"toolResult", "toolName":"codemode", "toolCallId":"batch",
            "content":[image], "nestedCalls":{"calls":[{"id":"batch/1","name":"read","status":"ok"}]}});
        assert!(project_session_read_image(&mut parent, root.path(), &fork));
        assert!(parent["content"][0].get("piNReadImageId").is_none());
        assert!(!parent.to_string().contains("iVBOR"));
        assert_eq!(parent["nestedCalls"]["calls"][0]["id"], "batch/1");
        assert!(crate::attachment_inputs::resolve_read_image(root.path(), &fork, id).is_err());
    }

    #[test]
    fn tool_output_projection_ignores_failed_or_untrusted_read_images() {
        let root = tempfile::tempdir().unwrap();
        let mut projection = ToolOutputProjection {
            read_images: Some(ReadImageStore {
                root: root.path().into(),
                run: uuid::Uuid::new_v4().to_string(),
            }),
            ..Default::default()
        };
        for (tool, failed, data) in [
            ("read", true, "iVBORw0KGgo="),
            ("bash", false, "iVBORw0KGgo="),
            ("codemode", false, "iVBORw0KGgo="),
            ("read", false, "bad base64!"),
            ("read", false, "PHN2Zy8+"),
        ] {
            let mut event = json!({
                "type": "tool_execution_end", "toolName": tool, "isError": failed,
                "result": { "content": [
                    { "type": "image", "mimeType": "image/png", "data": data, "piNReadImageId": "/forged" }
                ] }
            });
            assert!(projection.project(&mut event));
            let image = &event["result"]["content"][0];
            assert_eq!(image["omitted"], true);
            assert!(image.get("data").is_none());
            assert!(image.get("piNReadImageId").is_none());
        }
        assert!(!root
            .path()
            .join(crate::attachment_inputs::READ_IMAGE_BUCKET)
            .exists());
    }

    #[test]
    fn tool_output_projection_strips_tool_and_aggregate_base64_images_but_keeps_user_turns() {
        let huge_b64 = "QAUAFAB".repeat(50_000);
        let mut read_end = json!({
            "type": "tool_execution_end",
            "toolCallId": "img-1",
            "toolName": "read",
            "isError": false,
            "result": {
                "content": [
                    { "type": "text", "text": "Read image file [image/jpeg]" },
                    { "type": "image", "mimeType": "image/jpeg", "data": huge_b64 }
                ],
                "structuredContent": { "type": "image", "mimeType": "image/jpeg", "data": huge_b64 },
                "details": { "truncation": { "truncated": true, "content": "X".repeat(60_000) } }
            }
        });
        assert!(ToolOutputProjection::default().project(&mut read_end));
        assert!(read_end["result"].get("structuredContent").is_none());
        assert!(read_end["result"]["details"]["truncation"]
            .get("content")
            .is_none());
        assert_eq!(
            read_end["result"]["details"]["truncation"]["truncated"],
            true
        );
        assert_eq!(
            read_end["result"]["content"][0]["text"],
            "Read image file [image/jpeg]"
        );
        assert!(read_end["result"]["content"][1].get("data").is_none());
        assert_eq!(read_end["result"]["content"][1]["omitted"], true);
        assert_eq!(read_end["result"]["content"][1]["mimeType"], "image/jpeg");
        assert!(read_end.to_string().len() < 1024);

        // Top-level user message preserves pasted screenshot data so the UI renders it.
        let mut user_msg = json!({
            "type": "message_end",
            "message": {
                "role": "user",
                "content": [
                    { "type": "text", "text": "Look at this screenshot" },
                    { "type": "image", "mimeType": "image/png", "data": huge_b64 }
                ]
            }
        });
        assert!(ToolOutputProjection::default().project(&mut user_msg));
        assert_eq!(user_msg["message"]["content"][1]["data"], huge_b64);

        // Aggregate `agent_end` strips the entire redundant `messages` array.
        let mut agent_end = json!({
            "type": "agent_end",
            "willRetry": false,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        { "type": "text", "text": "Look at this screenshot" },
                        { "type": "image", "mimeType": "image/png", "data": huge_b64 }
                    ]
                },
                {
                    "role": "toolResult",
                    "toolCallId": "img-1",
                    "content": [
                        { "type": "text", "text": "Read image file [image/jpeg]" },
                        { "type": "image", "mimeType": "image/jpeg", "data": huge_b64 }
                    ]
                }
            ]
        });
        assert!(ToolOutputProjection::default().project(&mut agent_end));
        assert!(agent_end.get("messages").is_none());
        assert_eq!(agent_end["willRetry"], false);
        assert!(agent_end.to_string().len() < 128);
    }
}
