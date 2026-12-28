//! Metadata on the native session, not a second message store. Run association
//! and inheritance are checked before any writable manager can open a file.
use serde_json::{json, Value};
use ts_rs::TS;

pub const VERSION: u16 = 1;
pub(crate) const MAX_INHERITED: u64 = (1 << 53) - 1;
pub(crate) const NATIVE_VERSION: u16 = 3;
pub(crate) const CODEX_AFFINITY: &str = "piNCodexAffinity";
pub(crate) const TURN_ID: &str = "piNTurnId";
// Entry metadata, not plugin-owned content/details or model input.
pub(crate) const CUSTOM_TURN_ID: &str = "piNCustomTurnId";
pub(crate) const FEEDBACK_ID: &str = "piNFeedbackId";
pub(crate) const PLANNER_ID: &str = "piNPlannerSteerId";
pub(crate) const PLANNER_CONTEXT: &str = "piNPlannerContext";

/// Private provenance on one native user entry. The editable content never
/// includes a Rework note. Review entries have no editable user content.
#[derive(serde::Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum PlannerContext {
    Rework { note: String },
    Review {},
}

impl PlannerContext {
    pub(crate) fn from_message(message: &Value) -> Result<Option<Self>, &'static str> {
        message.get(PLANNER_CONTEXT).map(Self::decode).transpose()
    }

    pub(crate) fn decode(value: &Value) -> Result<Self, &'static str> {
        use serde::Deserialize;
        let context = Self::deserialize(value).map_err(|_| "Unsupported Planner message context")?;
        context.validate()?;
        Ok(context)
    }

    pub(crate) fn is_review(&self) -> bool {
        matches!(self, Self::Review {})
    }

    pub(crate) fn validate(&self) -> Result<(), &'static str> {
        if matches!(self, Self::Rework { note } if note.trim().is_empty()) {
            return Err("Empty Planner context");
        }
        Ok(())
    }
}

pub(crate) fn descriptor() -> Value {
    json!({
        "version": VERSION, "nativeVersion": NATIVE_VERSION,
        "format": "piNFormat", "owner": "piNRunId", "inherited": "piNInheritedEntries",
        "codexAffinity": CODEX_AFFINITY,
        "turnId": TURN_ID, "customTurnId": CUSTOM_TURN_ID, "feedbackId": FEEDBACK_ID, "plannerId": PLANNER_ID, "aliases": "piNToolIds",
        "plannerContext": {"field": PLANNER_CONTEXT, "schema": PlannerContext::decl()},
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
    if let Some(value) = header.get(CODEX_AFFINITY) {
        let id = value.as_str().and_then(|s| uuid::Uuid::parse_str(s).ok());
        if !header["parentSession"].is_string()
            || !header["piNRunId"].is_string()
            || id.is_none_or(|id| value != &id.to_string())
        {
            return Err("Invalid Pi session Codex affinity".into());
        }
    }
    Ok(())
}
