//! Providers may reuse a call ID across turns. A fork's display log spans
//! the entire selected branch, including jobs that outlive their original turn.
use super::*;
use std::borrow::Cow;

#[derive(Default)]
pub(super) struct DisplayIds {
    // Dispatch IDs are unique within a reply. The RPC owner has already
    // resolved cross-reply reuse and reserved nested suffixes at dispatch.
    aliases: HashMap<String, String>,
}

impl DisplayIds {
    pub(super) fn assistant(&mut self, line: &mut Cow<'_, str>) -> Result<(), String> {
        self.aliases.clear();
        if !line.contains("\"piNToolIds\"") {
            return Ok(());
        }
        let mut display: Value = serde_json::from_str(line).map_err(|e| e.to_string())?;
        let message = &mut display["message"];
        if let Some(aliases) = message
            .as_object_mut()
            .and_then(|msg| msg.remove("piNToolIds"))
        {
            let pairs: Vec<(String, String)> =
                serde_json::from_value(aliases).map_err(|e| e.to_string())?;
            self.aliases.extend(pairs);
        }
        if let Some(parts) = message["content"].as_array_mut() {
            for part in parts.iter_mut().filter(|part| part["type"] == "toolCall") {
                if let Some(id) = part["id"].as_str().and_then(|raw| self.aliases.get(raw)) {
                    part["id"] = id.clone().into();
                }
            }
        }
        *line = Cow::Owned(display.to_string());
        Ok(())
    }

    pub(super) fn result(&self, raw: &str) -> String {
        self.aliases
            .get(raw)
            .cloned()
            .unwrap_or_else(|| raw.to_owned())
    }
}

pub(super) fn remap_result(msg: &mut Value, raw: &str, display: &str) {
    msg["toolCallId"] = display.into();
    // Pi encodes the whole ancestry in each child ID. Leave tool arguments
    // and output untouched, even when they happen to contain that same ID.
    for field in ["nestedCalls", "details"] {
        if field == "details" && msg["toolName"] != "codemode" {
            continue;
        }
        let Some(calls) = msg
            .get_mut(field)
            .and_then(|record| record.get_mut("calls"))
            .and_then(Value::as_array_mut)
        else {
            continue;
        };
        for call in calls {
            if let Some(suffix) = call["id"]
                .as_str()
                .and_then(|s| s.strip_prefix(raw))
                .filter(|s| s.starts_with('/'))
            {
                call["id"] = format!("{display}{suffix}").into();
            }
        }
    }
}
