//! Transcript v1 is a Piⁿ projection, not an RPC capture. The owning store
//! pins the version for its execution blocks and Planner files; individual
//! pages/ranges can start in the middle of a UTF-8 JSON record. Never prefix,
//! renumber or re-serialize an already committed range.
use serde_json::{json, Value};

pub const VERSION: u16 = 1;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
pub(crate) const FINAL_RESPONSE_MARKER: &str = "── Final response ──";

pub(crate) fn is_final_response(line: &str) -> bool {
    let line = line.trim();
    line == FINAL_RESPONSE_MARKER
        || (line.starts_with('\u{1b}') && strip_ansi_csi(line).trim() == FINAL_RESPONSE_MARKER)
}

/// One cursor per execution. After the marker even a syntactically valid
/// record is assistant prose. Byte cursors still include the entire suffix.
#[derive(Clone, Default)]
pub(crate) struct RecordBoundary {
    pub(crate) finished: bool,
}

impl RecordBoundary {
    pub(crate) fn accepts(&mut self, line: &str) -> bool {
        self.finished |= is_final_response(line);
        !self.finished
    }
}

pub(crate) fn record_lines(text: &str) -> impl Iterator<Item = &str> {
    text.lines().take_while(|line| !is_final_response(line))
}

fn strip_ansi_csi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\u{1b}' && chars.peek() == Some(&'[') {
            chars.next();
            for c in chars.by_ref() {
                if ('@'..='~').contains(&c) {
                    break;
                }
            }
            continue;
        }
        out.push(ch);
    }
    out
}

pub(crate) mod calls;
pub(crate) mod projection;

pub const DISPLAY_TOOL_PREVIEW_BYTES: usize = 100 * 1024;
pub(crate) const MAX_COMPACT_ARG_CHARS: usize = 200;

pub(crate) fn truncate_inline(value: &str, max_chars: usize) -> (String, bool) {
    let mut out = String::new();
    let mut prev_ws = false;
    let mut count = 0usize;
    for ch in value.trim().chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                if count >= max_chars {
                    out.push('…');
                    return (out, true);
                }
                out.push(' ');
                count += 1;
                prev_ws = true;
            }
            continue;
        }
        prev_ws = false;
        if count >= max_chars {
            out.push('…');
            return (out, true);
        }
        out.push(ch);
        count += 1;
    }
    (out, false)
}

const CHARGED_ENTRIES: &[&str] = &["bash", "codemode", "nested"];

// These envelopes are public. Keep new SDK metadata in the native session.
const MESSAGE_FIELDS: &[&str] = &["role", "id", "timestamp", "content", "durationMs"];
const USER_FIELDS: &[&str] = &[crate::session_metadata::PLANNER_ID, "piNGoal"];
const SYSTEM_FIELDS: &[&str] = &["sections", "toolsAdded", "toolsRemoved"];
const ASSISTANT_FIELDS: &[&str] = &[
    "provider", "model", "responseModel", "thinkingLevel", "stopReason", "errorMessage",
    "usage", "diagnostics", "piNReasoningDrop", "piNCacheReadPerMillion", "piNCacheTtlMs",
];
const RESULT_FIELDS: &[&str] = &[
    "toolCallId", "parentToolCallId", "toolName", "isError", "usage", "nestedCalls",
    "piNResultBody", "details",
];

/// A tool name cannot identify one of several simultaneous calls. This
/// check also applies to a fork's selected history before any file is made.
pub(crate) fn validate_tool_result(call: Option<&str>, failed: Option<bool>) -> Result<(), &'static str> {
    if call.is_none_or(str::is_empty) || failed.is_none() {
        return Err("Invalid Pi tool identity or verdict");
    }
    Ok(())
}

pub(crate) fn project_message(event: &mut Value, inherited: bool) -> bool {
    let Some(fields) = event.as_object_mut() else { return false };
    let Some(message) = fields.get_mut("message").filter(|m| m.is_object()) else { return false };
    let user = message["role"] == "user";
    // Review prompts are private even when projected later from a fork.
    // A user quoting the same words still owns a normal transcript row.
    if user {
        let Ok(context) = crate::session_metadata::PlannerContext::from_message(message) else { return false };
        if context.is_some_and(|context| context.is_review()) { return false; }
    }
    let extra = match message["role"].as_str() {
        Some("user") => USER_FIELDS,
        Some("system") => SYSTEM_FIELDS,
        Some("assistant") => ASSISTANT_FIELDS,
        Some("toolResult") => RESULT_FIELDS,
        _ => return false,
    };
    projection::content(message);
    projection::usage(message);
    projection::nested(message);
    projection::discard_summary(message);
    message.as_object_mut().unwrap().retain(|key, _|
        MESSAGE_FIELDS.contains(&key.as_str()) || extra.contains(&key.as_str()));
    fields.retain(|key, _| matches!(key.as_str(), "type" | "message" | "timestamp" | "messageId")
        || (inherited && matches!(key.as_str(), "id" | "parentId"))
        || (!inherited && user && key == "piNRequestId"));
    true
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Disposition {
    Queued,
    Started,
    Handled,
}

pub(crate) const DISPOSITIONS: [Disposition; 3] =
    [Disposition::Queued, Disposition::Started, Disposition::Handled];

/// Live RPC and durable replay must agree on what constitutes an acknowledgement.
/// Missing or ill-typed data is never proof that a prompt started.
pub(crate) fn prompt_reply(frame: &Value) -> Option<Result<Disposition, Option<&str>>> {
    if kind(frame) != Kind::Admission || frame["command"] != "prompt"
        || frame["id"].as_str().is_none_or(str::is_empty)
    {
        return None;
    }
    if !frame["success"].as_bool()? {
        return Some(Err(frame["error"].as_str()));
    }
    let disposition = &frame["data"]["disposition"];
    disposition.as_str()?;
    Some(Ok(serde::Deserialize::deserialize(disposition).ok()?))
}

macro_rules! records {
    ($($kind:ident => $tag:literal),* $(,)?) => {
        #[derive(Clone, Copy, Eq, PartialEq, Debug)]
        pub(crate) enum Kind { $($kind,)* Unknown }

        pub(crate) fn kind(record: &Value) -> Kind {
            match record.get("type").and_then(Value::as_str) {
                $(Some($tag) => Kind::$kind,)*
                _ => Kind::Unknown,
            }
        }

        impl Kind {
            pub(crate) fn tag(self) -> Option<&'static str> {
                match self {
                    $(Kind::$kind => Some($tag),)*
                    Kind::Unknown => None,
                }
            }
        }

        fn vocabulary() -> Value {
            Value::Object([$( (stringify!($kind).to_owned(), Value::from($tag)) ),*].into_iter().collect())
        }
    }
}

// The spelling of the selected fields is part of *our* data format. An
// upstream rename is handled at ingestion, not by changing stored readers.
records! {
    MessageStart => "message_start", MessageDelta => "message_update", MessageEnd => "message_end",
    InheritedMessage => "message", BranchSummary => "branch_summary", InheritedUsage => "usage",
    ToolStarted => "tool_execution_start", ToolProgress => "tool_execution_update",
    ToolOutcome => "tool_execution_end", JobDetached => "pi_n_bash_backgrounded",
    Admission => "response", Entry => "entry_appended", Context => "pi_n_context_usage",
    Model => "model_change", Reasoning => "thinking_level_change",
    AgentStarted => "agent_start", AgentEnded => "agent_end", Settled => "agent_settled",
    TurnStarted => "turn_start", TurnEnded => "turn_end",
    Compacting => "compaction_start", Compacted => "compaction_end", Compaction => "compaction",
    RetryStarted => "auto_retry_start", RetryEnded => "auto_retry_end",
    ExtensionError => "extension_error", Error => "error",
    ProcessStarted => "pi_n_process_started", ProcessExited => "pi_n_process_exited",
    Resumed => "pi_n_session_resumed", Parked => "pi_n_session_parked",
    Source => "pi_n_planning_source", Commit => "pi_n_git_commit", Completion => "pi_n_completion_phase",
}

pub(crate) fn descriptor() -> Value {
    json!({
        "version":VERSION, "records":vocabulary(), "cursor":"utf8Bytes", "framing":"jsonl+diagnosticLines",
        "finalResponseMarker":FINAL_RESPONSE_MARKER,
        "message":{"common":MESSAGE_FIELDS, "user":USER_FIELDS, "system":SYSTEM_FIELDS, "assistant":ASSISTANT_FIELDS,
            "toolResult":RESULT_FIELDS},
        "chargedEntries":CHARGED_ENTRIES, "inheritedUsage":"historyOnly",
        "delta":projection::delta_schema(),
        "payload":projection::payload_schema(),
        "delivery":{"request":"piNRequestId","planner":crate::session_metadata::PLANNER_ID,"consumed":"MessageStart",
            "dispositions":DISPOSITIONS},
        "tool":{"call":"toolCallId","parent":"parentToolCallId","name":"toolName","error":"isError",
            "verdict":"requiredBoolean",
            "body":"result.content","replacement":"piNResultBody","phase":"backgroundStatus",
            "outputRange":["piNOutputStart","piNOutputEnd"],"rangeUnit":"utf16","summary":"piNCalls"},
        "views":["summary","cards","hydrated"],
    })
}

/// A child subtotal has exactly one owner. Inherited entries, prompt cache
/// warming and execution events are not charges against the current turn.
pub(crate) fn tool_usage(record: &Value) -> Option<&Value> {
    let usage = match kind(record) {
        Kind::MessageEnd if record["message"]["role"] == "toolResult" => {
            &record["message"]["usage"]
        }
        Kind::Entry
            if record["entry"]["type"] == "usage"
                && CHARGED_ENTRIES.contains(&record["entry"]["kind"].as_str()?) =>
        {
            &record["entry"]["usage"]
        }
        _ => return None,
    };
    usage.is_object().then_some(usage)
}

/// Both Planner and execution accounting fold this same borrowed projection.
/// It intentionally has no variant for inherited messages or nested previews.
pub(crate) enum Metric<'a> {
    Started(&'a str),
    Exited(Option<f64>),
    Assistant {
        model: Option<String>,
        thinking: Option<&'a str>,
        completed: bool,
        stop: Option<&'a str>,
        usage: Option<&'a Value>,
    },
    Charge(&'a Value),
    Context,
    Model(String),
    Reasoning(&'a str),
    ToolStarted {
        id: &'a str,
        name: &'a str,
    },
    ToolEnded {
        id: Option<&'a str>,
        failed: bool,
    },
    Commit {
        head: &'a str,
        subject: &'a str,
    },
}

pub(crate) fn metric(record: &Value) -> Option<Metric<'_>> {
    fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
        value[key].as_str().filter(|s| !s.is_empty())
    }
    fn model(value: &Value, key: &str) -> Option<String> {
        let name = text(value, key)?;
        Some(match text(value, "provider") {
            Some(provider) => format!("{provider}/{name}"),
            None => name.into(),
        })
    }
    let tag = kind(record);
    let message = &record["message"];
    Some(match tag {
        Kind::ProcessStarted => Metric::Started(text(record, "sessionId")?),
        Kind::ProcessExited => Metric::Exited(record["elapsedMs"].as_f64()),
        Kind::MessageStart | Kind::MessageEnd if message["role"] == "assistant" => {
            Metric::Assistant {
                completed: tag == Kind::MessageEnd,
                model: model(message, "model"),
                thinking: text(message, "thinkingLevel"),
                stop: text(message, "stopReason"),
                usage: message
                    .get("usage")
                    .filter(|u| u.is_object() && tag == Kind::MessageEnd),
            }
        }
        Kind::MessageEnd | Kind::Entry => Metric::Charge(tool_usage(record)?),
        Kind::Context => Metric::Context,
        Kind::Model => Metric::Model(model(record, "modelId")?),
        Kind::Reasoning => Metric::Reasoning(text(record, "thinkingLevel")?),
        Kind::ToolStarted => {
            let name = text(record, "toolName")?;
            Metric::ToolStarted {
                id: text(record, "toolCallId").unwrap_or(name),
                name,
            }
        }
        Kind::ToolOutcome => Metric::ToolEnded {
            id: text(record, "toolCallId").or_else(|| text(record, "toolName")),
            failed: record["isError"].as_bool()?,
        },
        Kind::Commit => Metric::Commit {
            head: text(record, "head")?,
            subject: record["subject"].as_str()?,
        },
        _ => return None,
    })
}

/// Record types the live metrics projection folds in. A line carrying none of
/// them cannot move usage, model/thinking or tool counters, so it can skip JSON
/// parsing even when it is a large tool payload.
const LIVE_METRIC_MARKERS: [&str; 9] = [
    "\"pi_n_process_exited\"",
    "\"pi_n_git_commit\"",
    "\"pi_n_context_usage\"",
    "\"message_start\"",
    "\"message_end\"",
    "\"model_change\"",
    "\"thinking_level_change\"",
    "\"tool_execution_start\"",
    "\"tool_execution_end\"",
];

pub(crate) fn live_metric_event(line: &str) -> Option<serde_json::Value> {
    let line = line.trim();
    if line.is_empty() || line.starts_with("[stderr]") {
        return None;
    }
    // Most appended entries are not charges. Avoid parsing large store writes
    // and never create empty metrics just because a stored value matched.
    let charge = line.contains("\"entry_appended\"")
        && line.contains("\"usage\"")
        && (line.contains("\"codemode\"")
            || line.contains("\"bash\"")
            || line.contains("\"nested\""));
    if !charge
        && !LIVE_METRIC_MARKERS
            .iter()
            .any(|marker| line.contains(marker))
    {
        return None;
    }
    let event: serde_json::Value = serde_json::from_str(line).ok()?;
    if kind(&event) == Kind::Entry && tool_usage(&event).is_none() {
        return None;
    }
    Some(event)
}
