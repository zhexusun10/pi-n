//! Metadata on the native session, not a second message store. Run association
//! and inheritance are checked before any writable manager can open a file.
use serde_json::{json, Value};

pub const VERSION: u16 = 1;
pub(crate) const MAX_INHERITED: u64 = (1 << 53) - 1;
pub(crate) const NATIVE_VERSION: u16 = 3;
pub(crate) const FEEDBACK_ID: &str = "piNFeedbackId";
pub(crate) const PLANNER_ID: &str = "piNPlannerSteerId";

pub(crate) fn descriptor() -> Value {
    json!({
        "version": VERSION, "nativeVersion": NATIVE_VERSION,
        "format": "piNFormat", "owner": "piNRunId", "inherited": "piNInheritedEntries",
        "feedbackId": FEEDBACK_ID, "plannerId": PLANNER_ID, "aliases": "piNToolIds",
        "job": "piNJobResult", "acpId": "piNAcpMessageId",
        "terminal": "pi-n:background-result", "stop": "pi-n:background-stop",
    })
}

pub(crate) fn validate(header: &Value) -> Result<(), String> {
    if header["type"] != "session"
        || header["version"] != NATIVE_VERSION
        || header["piNFormat"] != VERSION
    {
        return Err("Unsupported Pi^n Pi session format or identity".into());
    }
    if header
        .get("piNInheritedEntries")
        .is_some_and(|v| v.as_u64().is_none_or(|n| n > MAX_INHERITED))
        || header.get("parentSession").is_some_and(|parent| {
            parent.as_str().is_none_or(str::is_empty) || header.get("piNInheritedEntries").is_none()
        })
    {
        return Err("Invalid Pi session inheritance boundary".into());
    }
    Ok(())
}

// The durable receipt is not provider input, a display key or an RPC receipt.
pub(crate) fn project_display(event: &mut Value) {
    fn strip(message: &mut Value) {
        if let Some(fields) = message.as_object_mut() {
            fields.remove(FEEDBACK_ID);
        }
    }
    if let Some(message) = event.get_mut("message") {
        strip(message);
    }
    if let Some(message) = event.get_mut("entry").and_then(|e| e.get_mut("message")) {
        strip(message);
    }
    if let Some(messages) = event.get_mut("messages").and_then(Value::as_array_mut) {
        for msg in messages {
            strip(msg);
        }
    }
}
