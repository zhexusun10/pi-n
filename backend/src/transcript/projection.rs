//! Field ownership at the native event and session boundary. Work in place:
//! a token should not copy the cumulative message or its tool arguments.
use serde_json::{json, Value};

const DELTA_FRAME: &[&str] = &["type", "messageId", "timestamp", "assistantMessageEvent"];
const CALL: &[&str] = &["type", "id", "name", "arguments"];
const TOOL: &[&str] = &[
    "type",
    "toolCallId",
    "parentToolCallId",
    "toolName",
    "args",
    "timestamp",
];
const TERMINAL: &[&str] = &["isError", "durationMs", "result", "piNFileMutationApplied"];
const BODY: &[&str] = &["content", "details"];
const USAGE_ENTRY: &[&str] = &[
    "type",
    "id",
    "parentId",
    "timestamp",
    "kind",
    "model",
    "provider",
    "note",
    "usage",
];
const TEXT: &[&str] = &["type", "text"];
const THINKING: &[&str] = &["type", "thinking"];
const IMAGE: &[&str] = &["type", "mimeType", "data"];
const NESTED: &[&str] = &[
    "id",
    "name",
    "arguments",
    "argumentsBytes",
    "status",
    "durationMs",
    "error",
];
pub(crate) const MAX_CALLS: usize = 256;
const COMMON_DETAILS: &[&str] = &["exitCode", "truncation"];
const BASH_DETAILS: &[&str] = &["bashStatus", "backgroundStatus", "jobId"];
const SCRIPT_DETAILS: &[&str] = &[
    "backgroundStatus",
    "jobId",
    "piNOutputStart",
    "piNOutputEnd",
    "piNCalls",
];
const WRITE_DETAILS: &[&str] = &["piNCreatedFile"];
pub(crate) const BASH_STATES: &[&str] = &["completed", "failed", "timed_out", "cancelled"];
pub(crate) const JOB_STATES: &[&str] = &["launched", "completed", "failed", "stopped"];
const USAGE: &[&str] = &[
    "input",
    "output",
    "cacheRead",
    "cacheWrite",
    "cacheWrite1h",
    "reasoning",
    "imageOutput",
    "totalTokens",
];

// A single declaration supplies the browser discriminants, reviewed field
// sets and the native update filter. Partial tool JSON never enters replay.
macro_rules! updates {
    ($($name:ident => $tag:literal [$($field:literal),*]),* $(,)?) => {
        fn update_fields(tag: &str) -> Option<&'static [&'static str]> {
            match tag {
                $($tag => Some(&[$($field),*]),)*
                _ => None,
            }
        }
        pub(super) fn delta_schema() -> Value {
            json!({
                "body":"assistantMessageEvent", "content":"delta", "slot":"contentIndex",
                "frame":DELTA_FRAME, "call":CALL,
                "types":{ $(stringify!($name): $tag),* },
                "fields":{ $($tag: [$($field),*]),* },
            })
        }
    }
}

updates! {
    Text => "text_delta" ["delta"],
    ThinkingStart => "thinking_start" [],
    Thinking => "thinking_delta" ["delta"],
    ThinkingEnd => "thinking_end" ["content"],
    CallStart => "toolcall_start" ["id", "toolName"],
    CallEnd => "toolcall_end" ["toolCall"],
}

pub(super) fn payload_schema() -> Value {
    json!({
        "tool":TOOL, "terminal":TERMINAL, "result":BODY, "nested":NESTED, "maxCalls":MAX_CALLS,
        "usage":USAGE, "usageEntry":USAGE_ENTRY,
        "blocks":{"text":TEXT, "thinking":THINKING, "image":IMAGE, "toolCall":CALL},
        "details":{
            "common":COMMON_DETAILS, "bash":BASH_DETAILS, "codemode":SCRIPT_DETAILS,
            "write":WRITE_DETAILS, "bashStates":BASH_STATES, "jobStates":JOB_STATES,
            "displayTruncated":"hostOnly",
        },
        "previewBytes":super::DISPLAY_TOOL_PREVIEW_BYTES,
    })
}

fn retain(value: &mut Value, fields: &[&str]) {
    if let Some(object) = value.as_object_mut() {
        object.retain(|key, _| fields.contains(&key.as_str()));
    }
}

pub(crate) fn delta(event: &mut Value) -> bool {
    let Some(update) = event.get_mut("assistantMessageEvent") else {
        return false;
    };
    let Some(fields) = update["type"].as_str().and_then(update_fields) else {
        return false;
    };
    if update
        .get("contentIndex")
        .is_some_and(|index| index.as_u64().is_none_or(|n| n > super::MAX_SAFE_INTEGER))
        || (fields.contains(&"delta") && !update["delta"].is_string())
    {
        return false;
    }
    if fields.contains(&"toolCall") {
        let Some(call) = update.get_mut("toolCall").filter(|call| call.is_object()) else {
            return false;
        };
        retain(call, CALL);
    }
    if let Some(object) = update.as_object_mut() {
        object.retain(|key, value| match key.as_str() {
            "type" | "contentIndex" => true,
            "toolCall" => fields.contains(&"toolCall"),
            other => fields.contains(&other) && value.is_string(),
        });
    }
    retain(event, DELTA_FRAME);
    true
}

pub(crate) fn tool(event: &mut Value, terminal: bool, background: bool) {
    if let Some(fields) = event.as_object_mut() {
        fields.retain(|key, _| {
            TOOL.contains(&key.as_str())
                || (terminal && TERMINAL.contains(&key.as_str()))
                || (background && key == "jobId")
                || (!terminal && key == "piNNativeToolCallId")
        });
    }
    if let Some(result) = event.get_mut("result") {
        retain(result, BODY);
        content(result);
        if !background {
            // Only the host can mint a summary from native calls.
            discard_summary(result);
        }
    }
}

pub(super) fn discard_summary(result: &mut Value) {
    if let Some(details) = result.get_mut("details").and_then(Value::as_object_mut) {
        details.remove("piNCalls");
    }
}

pub(crate) fn usage_entry(entry: &mut Value) {
    retain(entry, USAGE_ENTRY);
    usage(entry);
}

pub(super) fn usage(message: &mut Value) {
    let Some(object) = message.as_object_mut() else {
        return;
    };
    let Some(Value::Object(usage)) = object.get_mut("usage") else {
        object.remove("usage");
        return;
    };
    usage.retain(|key, value| {
        if key == "cost" {
            if let Some(cost) = value.as_object_mut() {
                cost.retain(|key, n| {
                    (USAGE.contains(&key.as_str()) || key == "total") && n.is_number()
                });
                return true;
            }
            return false;
        }
        USAGE.contains(&key.as_str()) && value.is_number()
    });
}

pub(super) fn content(message: &mut Value) {
    let Some(parts) = message.get_mut("content").and_then(Value::as_array_mut) else {
        return;
    };
    for part in parts {
        match part["type"].as_str() {
            Some("toolCall") => retain(part, CALL),
            Some("text") => retain(part, TEXT),
            Some("thinking") => retain(part, THINKING),
            Some("image") => retain(part, IMAGE),
            // Keep the slot index used to join streamed blocks to the final.
            _ => *part = json!({"type":"omitted"}),
        }
    }
}

pub(super) fn nested(message: &mut Value) {
    let Some(object) = message.as_object_mut() else {
        return;
    };
    let Some(snapshot) = object.get_mut("nestedCalls") else {
        return;
    };
    retain(snapshot, &["complete", "calls"]);
    let Some(calls) = snapshot.get_mut("calls").and_then(Value::as_array_mut) else {
        object.remove("nestedCalls");
        return;
    };
    let original = calls.len();
    calls.truncate(MAX_CALLS);
    calls.retain_mut(|call| {
        if !call["id"].is_string()
            || !call["name"].is_string()
            || !matches!(call["status"].as_str(), Some("ok" | "error" | "unfinished"))
        {
            return false;
        }
        retain(call, NESTED);
        true
    });
    if calls.len() != original {
        snapshot["complete"] = false.into();
    }
}

/// Result filters can attach arbitrary JSON. Keep only display facts, after
/// Code Mode has summarized the native calls and before preview clipping.
pub(crate) fn details(result: &mut Value, tool: &str) {
    let Some(object) = result.as_object_mut() else {
        return;
    };
    let Some(Value::Object(details)) = object.get_mut("details") else {
        object.remove("details");
        return;
    };
    let extra = match tool {
        "bash" => BASH_DETAILS,
        "codemode" => SCRIPT_DETAILS,
        "write" => WRITE_DETAILS,
        _ => &[],
    };
    details.retain(|key, value| {
        if !COMMON_DETAILS.contains(&key.as_str()) && !extra.contains(&key.as_str()) {
            return false;
        }
        match key.as_str() {
            "exitCode" => value.is_null() || value.as_i64().is_some(),
            "bashStatus" => value.as_str().is_some_and(|s| BASH_STATES.contains(&s)),
            "backgroundStatus" => value.as_str().is_some_and(|s| JOB_STATES.contains(&s)),
            "jobId" => value.is_string(),
            "truncation" => {
                retain(value, &["truncated"]);
                value["truncated"].is_boolean()
            }
            "piNCreatedFile" => value.is_boolean(),
            "piNOutputStart" | "piNOutputEnd" => {
                value.as_u64().is_some_and(|n| n <= super::MAX_SAFE_INTEGER)
            }
            "piNCalls" => value.is_object(),
            _ => false,
        }
    });
    if details.is_empty() {
        object.remove("details");
    }
}
