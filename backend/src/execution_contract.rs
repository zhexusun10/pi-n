//! Piⁿ host contract. Nothing here knows about a Pi class, CLI flag, queue
//! implementation or RPC transport. The adapter chooses how to carry commands.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::OnceLock;
use ts_rs::TS;

pub const VERSION: u16 = 1;
pub(crate) const FILE_EVIDENCE: &str = "pi-n:tool-file-evidence:v1";
pub(crate) const CONTROL_PREFIX: &str = "\0pi-n-v1:";
pub(crate) const RESERVED: &str = "\0pi-n-";
pub(crate) const HOME_OPENING: &str = "pi_n_home_opening";
pub(crate) const BIND_HOME: &str = "pi_n_bind_home";
pub(crate) const HOME_BOOTSTRAP: &str = "pi_n_home_bootstrap";
pub(crate) const STARTUP_DISMISS: &str = "pi_n_startup_dismiss";
pub(crate) const EDITOR_EVENT: &str = "pi_n_editor";
pub(crate) const TUI_EVENT: &str = "pi_n_tui";

/// A continuation is not an empty prompt. Feedback is an identified opening,
/// never a queue receipt. In particular its identity must survive text edits.
#[derive(Clone, Copy)]
pub enum ExecutionInput<'a> {
    Text { text: &'a str, literal_slash: bool },
    /// One logical node turn can outlive multiple worker attempts.
    NodeTurn { text: &'a str, literal_slash: bool, turn_id: &'a str },
    /// User input and model-only guidance have separate provenance.
    PlannerTurn { text: &'a str, literal_slash: bool, note: Option<&'a str>, turn_id: &'a str },
    MergerTurn { text: &'a str, literal_slash: bool, turn_id: &'a str },
    /// Entirely host-authored. Never a user command or an editable turn.
    PlannerReview { text: &'a str, turn_id: &'a str },
    Feedback { text: &'a str, delivery_id: &'a str, turn_id: &'a str },
    Continue,
}

impl<'a> From<&'a str> for ExecutionInput<'a> {
    fn from(text: &'a str) -> Self {
        Self::Text {
            text,
            literal_slash: false,
        }
    }
}

macro_rules! field_type {
    (text, $a:lifetime) => { &$a str };
    (uuid, $a:lifetime) => { &$a str };
    (queueId, $a:lifetime) => { Option<&$a str> };
    (note, $a:lifetime) => { &$a str };
    (flag, $a:lifetime) => { bool };
    (object, $a:lifetime) => { &$a Value };
}

// One declaration supplies the Rust encoder and the closed TypeScript grammar.
macro_rules! commands {
    ($($variant:ident => $name:literal { $($field:ident: $ty:ident => $key:literal),* }),* $(,)?) => {
        #[derive(serde::Serialize)]
        #[serde(tag = "kind")]
        #[allow(dead_code)]
        pub(crate) enum Command<'a> {
            $(#[serde(rename = $name)]
            $variant { $(#[serde(rename = $key)] $field: field_type!($ty, 'a)),* }),*
        }
        fn commands() -> Value {
            json!({ $($name: { $($key: stringify!($ty)),* }),* })
        }
    }
}
commands! {
    Text => "text" { text: text => "text", literal: flag => "literal" },
    NodeTurn => "nodeTurn" { text: text => "text", literal: flag => "literal", turn_id: uuid => "turnId" },
    // One frame seals the Direct resident's queue reservation and supplies
    // the immutable turn. No gate-open interval precedes the real prompt.
    ReservedNodeTurn => "reservedNodeTurn" { reservation_id: uuid => "reservationId", text: text => "text", literal: flag => "literal", turn_id: uuid => "turnId" },
    PlannerTurn => "plannerTurn" { text: text => "text", literal: flag => "literal", note: text => "note", turn_id: uuid => "turnId" },
    PlannerRework => "plannerRework" { text: text => "text", literal: flag => "literal", note: note => "note", request_id: uuid => "requestId" },
    PlannerReview => "plannerReview" { text: note => "text", turn_id: uuid => "turnId" },
    MergerTurn => "mergerTurn" { text: text => "text", literal: flag => "literal", turn_id: uuid => "turnId" },
    Feedback => "feedback" { text: text => "text", delivery_id: uuid => "deliveryId", turn_id: uuid => "turnId" },
    Continue => "continue" {},
    Queue => "queue" { text: text => "text", literal: flag => "literal", request_id: uuid => "requestId", planner: flag => "planner" },
    Withdraw => "withdraw" { request_id: uuid => "requestId" },
    Send => "send" { request_id: uuid => "requestId" },
    Refresh => "refresh" {},
    Park => "park" {},
    CheckEviction => "checkEviction" {},
    // One-way, idempotent writer fence for a serving source parent. Not a turn.
    RetireWriter => "retireWriter" { session_id: text => "sessionId" },
    // Only a consumed, failed launch may discard its own suspended call.
    DiscardWriter => "discardWriter" { session_id: text => "sessionId" },
    // Authorize a retired parent to release its RPC keepalive, not to run.
    ReleaseRetired => "releaseRetired" { session_id: text => "sessionId" },
    Editor => "editor" { id: uuid => "id", request: object => "request" },
    Tui => "tui" { request: object => "request" },
    ResidentCommand => "residentCommand" { text: text => "text" },
    ResidentOpening => "residentOpening" { accept: flag => "accept", turn_id: queueId => "turnId" },
    // Home: one fresh reservation UUID per attempt, pinned to this host.
    // Retry reserve/rollback with the same ID if an acknowledgement is lost.
    // Only a committed Run may promote; never repeat an uncertain promotion.
    // After PromoteInput: send ResidentOpening { accept: true, turn_id } for
    // an opening, or the ordinary initial RPC for a plain reservation.
    ReserveInput => "reserveInput" { reservation_id: uuid => "reservationId", opening: flag => "opening" },
    RollbackInput => "rollbackInput" { reservation_id: uuid => "reservationId" },
    PromoteInput => "promoteInput" { reservation_id: uuid => "reservationId", binding: object => "binding" },
    // An already persisted session uses its resident opening, not Home admission.
    Promote => "promote" { binding: object => "binding", opening: flag => "opening" },
}

/// Sampling requests cross an awaitable adapter channel. Paths and commands
/// are hints for the Rust observer, never authoritative filesystem evidence.
#[derive(serde::Deserialize, TS)]
#[serde(tag = "phase", rename_all = "camelCase")]
pub(crate) enum FileObservation {
    Begin(ObservationStart),
    Finish(ObservationTarget),
    Discard(ObservationTarget),
}

#[derive(serde::Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub(crate) struct ObservationStart {
    pub id: String,
    #[ts(type = "'bash' | 'write' | 'edit'")]
    pub tool: String,
    #[ts(type = "Record<string, unknown>")]
    pub args: Value,
}

#[derive(serde::Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub(crate) struct ObservationTarget {
    pub id: String,
}

impl FileObservation {
    pub(crate) fn decode(message: &str) -> Option<Self> {
        if message.len() > 256 * 1024 {
            return None;
        }
        let request = serde_json::from_str::<Self>(message).ok()?;
        let id = match &request {
            Self::Begin(ObservationStart { id, tool, args }) => {
                if !matches!(tool.as_str(), "bash" | "write" | "edit") || !args.is_object() {
                    return None;
                }
                id
            }
            Self::Finish(target) | Self::Discard(target) => &target.id,
        };
        (!id.is_empty() && id.len() <= 512).then_some(request)
    }
}

// A stopped delivery can follow process exit. A rejected result can follow
// successful execution. Neither the notification nor the exit code decides it.
const TERMINALS: &[(&str, bool, &[&str])] = &[
    ("completed", false, &["completed"]),
    ("failed", true, &["completed", "failed", "timed_out"]),
    (
        "stopped",
        true,
        &["cancelled", "completed", "failed", "timed_out"],
    ),
];

pub(crate) struct JobTerminal<'a> {
    pub call: &'a str,
    pub job: &'a str,
    pub tool: &'a str,
    pub status: &'a str,
    pub error: bool,
    pub text: &'a str,
    pub truncated: bool,
    pub details: &'a Value,
}

pub(crate) fn job_terminal(frame: &Value) -> Option<JobTerminal<'_>> {
    if frame["type"] != "pi_n_bash_result" {
        return None;
    }
    let call = frame["toolCallId"].as_str().filter(|s| !s.is_empty())?;
    let job = frame["jobId"].as_str().filter(|s| !s.is_empty())?;
    let tool = frame["toolName"].as_str()?;
    let error = frame["isError"].as_bool()?;
    let result = &frame["result"];
    let details = &result["details"];
    let status = details["backgroundStatus"].as_str()?;
    let (_, _, processes) = TERMINALS
        .iter()
        .find(|(s, e, _)| *s == status && *e == error)?;
    match tool {
        "bash" if processes.contains(&details["bashStatus"].as_str()?) => {}
        "codemode" if details["calls"].is_array() => {}
        _ => return None,
    }
    let [block] = result["content"].as_array()?.as_slice() else {
        return None;
    };
    if block["type"] != "text" {
        return None;
    }
    Some(JobTerminal {
        call,
        job,
        tool,
        status,
        error,
        details,
        text: block["text"].as_str()?,
        truncated: details["truncation"]["truncated"].as_bool()?,
    })
}

fn observation_types() -> String {
    [
        ObservationStart::decl(),
        ObservationTarget::decl(),
        FileObservation::decl(),
    ]
    .join("\n")
}

fn descriptor() -> Value {
    json!({
        "version": VERSION, "commands": commands(), "reserved": RESERVED, "prefix": CONTROL_PREFIX,
        "fileEvidence": FILE_EVIDENCE, "observation": observation_types(), "editor": EDITOR_EVENT,
        "startupDismiss": STARTUP_DISMISS,
        "tui": TUI_EVENT,
        "roles": ["node", "planner", "merger"],
        "opening": {"feedback":"nodeExecution", "continue":["node", "planner"], "singleUse":true,
            "home": HOME_OPENING, "bindHome": BIND_HOME, "bootstrap": HOME_BOOTSTRAP},
        "tool": {"execution":["completed","failed","timed_out"],
            "processing":["unchanged","cleared","rejected","failed"], "verdict":["completed","failed"]},
        "job": {"event":"pi_n_bash_result", "identity":["toolCallId","jobId","toolName"],
            "terminals":TERMINALS, "body":"singleText", "truncation":"required",
            "settlement":"firstMatchingTerminal",
            "codemode":"calls", "bash":"bashStatus"},
        "admission":crate::transcript::DISPOSITIONS, "consumption":"identifiedUserStart",
        "deliveryScope":["run","role","attempt","requestId"],
    })
}

pub(crate) fn fingerprint(value: &Value) -> String {
    format!("{:x}", Sha256::digest(serde_json::to_vec(value).unwrap()))
}

/// Pin all three independently reviewed identities for each managed host.
pub fn binding() -> &'static str {
    static ID: OnceLock<String> = OnceLock::new();
    ID.get_or_init(|| {
        format!(
            "execution.v{VERSION}.{}:transcript.v{}.{}:session.v{}.{}",
            fingerprint(&descriptor()),
            crate::transcript::VERSION,
            fingerprint(&crate::transcript::descriptor()),
            crate::session_metadata::VERSION,
            fingerprint(&crate::session_metadata::descriptor())
        )
    })
}

pub fn verify_binding() -> Result<(), String> {
    let actual = binding();
    if include_str!("../../execution-contract.lock").trim() != actual {
        return Err(format!("Unreviewed Piⁿ execution contract: {actual}"));
    }
    Ok(())
}

pub fn typescript() -> String {
    format!(
        "// Generated by npm run api:generate. Do not edit.\n\
        export const HOST_BINDING = {:?};\n\
        export const EXECUTION = {} as const;\n\
        export const TRANSCRIPT = {} as const;\n\
        export const SESSION = {} as const;\n\
        export {}\n\
        {}\n",
        binding(),
        descriptor(),
        crate::transcript::descriptor(),
        crate::session_metadata::descriptor(),
        crate::session_metadata::PlannerContext::decl(),
        observation_types()
            .lines()
            .map(|declaration| format!("export {declaration}"))
            .collect::<Vec<_>>()
            .join("\n")
    )
}
