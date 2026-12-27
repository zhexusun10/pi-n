//! Transcript v1 is a Piⁿ projection, not an RPC capture. The owning store
//! pins the version for its execution blocks and Planner files; individual
//! pages/ranges can start in the middle of a UTF-8 JSON record. Never prefix,
//! renumber or re-serialize an already committed range.
use serde_json::{json, Value};

pub const VERSION: u16 = 1;
const DELTAS: &[&str] = &[
    "text_delta",
    "thinking_start",
    "thinking_delta",
    "thinking_end",
    "toolcall_start",
    "toolcall_end",
];
pub(crate) fn is_delta(update: &Value) -> bool {
    update["type"]
        .as_str()
        .is_some_and(|tag| DELTAS.contains(&tag))
}

const CHARGED_ENTRIES: &[&str] = &["bash", "codemode", "nested"];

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
        "chargedEntries":CHARGED_ENTRIES, "inheritedUsage":"historyOnly",
        "delta":{"body":"assistantMessageEvent","content":"delta","slot":"contentIndex",
            "types":DELTAS},
        "delivery":{"request":"piNRequestId","planner":crate::session_metadata::PLANNER_ID,"consumed":"MessageStart"},
        "tool":{"call":"toolCallId","parent":"parentToolCallId","name":"toolName","error":"isError",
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
            failed: record["isError"] == true,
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
