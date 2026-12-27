//! Canonical Code Mode summaries for live events, jobs and inherited messages.
use super::{
    projection::MAX_CALLS, truncate_inline, DISPLAY_TOOL_PREVIEW_BYTES, MAX_COMPACT_ARG_CHARS,
};
use serde_json::{json, Value};

/// A pending MCP namespace can fail before Pi dispatches a tool. Model calls
/// also have no execution events. Preserve bounded diagnostics for those rows,
/// never their arguments, in live and compact display projections.
pub(crate) fn codemode_summary(details: &Value) -> Option<Value> {
    codemode_call_summary(details, None)
}

// Both the wire and saved job carry the same native calls. Only display
// events may be re-compacted from a piNCalls summary.
pub(crate) fn background_script_summary(details: &Value, parent: &str) -> Option<Value> {
    details["calls"].as_array()?;
    codemode_call_summary(details, Some(parent))
}

fn codemode_call_summary(details: &Value, background_parent: Option<&str>) -> Option<Value> {
    let has_child_events = background_parent.is_none();
    let raw = details["calls"].as_array();
    let counts = &details["piNCalls"];
    let (total, failed, records) = if let Some(calls) = raw {
        let failed = calls
            .iter()
            .filter(|call| matches!(call["status"].as_str(), Some("error" | "cancelled")))
            .count();
        (calls.len() as u64, failed as u64, Some(calls))
    } else {
        let total = counts["total"].as_u64()?;
        let failed = counts["failed"].as_u64()?;
        if failed > total {
            return None;
        }
        (total, failed, counts["issues"].as_array())
    };
    let mut summary = json!({ "total": total, "failed": failed });
    let mut issues = Vec::new();
    let mut remaining = DISPLAY_TOOL_PREVIEW_BYTES;
    // A quiet stop skips result middleware. Never publish its child errors.
    let include_errors = has_child_events || details["backgroundStatus"] != "stopped";
    // Keep only an exact direct-child ordinal, never a provider or model ID.
    // Use it for failures as well as successes to join the launch snapshot.
    let child_ordinal = |call: &Value| -> Option<u64> {
        let number = if raw.is_some() {
            let suffix = call["id"]
                .as_str()?
                .strip_prefix(background_parent?)?
                .strip_prefix('/')?;
            if !suffix.bytes().all(|b| b.is_ascii_digit()) || suffix.starts_with('0') {
                return None;
            }
            suffix.parse().ok()?
        } else {
            call["ordinal"].as_u64()?
        };
        (number > 0).then_some(number)
    };
    for (index, call) in records.into_iter().flatten().enumerate() {
        if issues.len() >= MAX_CALLS || issues.len() as u64 >= failed {
            break;
        }
        let (Some(name), Some(status @ ("error" | "cancelled"))) =
            (call["name"].as_str(), call["status"].as_str())
        else {
            continue;
        };
        // Pi assigns a real child ID only after executeTool returns. Multiple
        // connection failures can therefore share the same "<parent>/?" ID.
        if has_child_events
            && call["id"]
                .as_str()
                .is_some_and(|id| !id.ends_with("/?") && !name.starts_with("models."))
        {
            continue;
        }
        let ordinal = call["index"].as_u64().unwrap_or(index as u64);
        if ordinal >= total {
            continue;
        }
        let mut issue = json!({"index": ordinal, "name": truncate_inline(name, MAX_COMPACT_ARG_CHARS).0, "status": status});
        if let Some(number) = child_ordinal(call) {
            issue["ordinal"] = number.into();
        }
        if let Some(error) = call["error"].as_str().filter(|_| include_errors) {
            issue["error"] = truncate_inline(error, 500).0.into();
        }
        if let Some(ms) = call["durationMs"].as_f64().filter(|ms| *ms >= 0.0) {
            issue["durationMs"] = (ms.round() as u64).into();
        }
        let bytes = issue.to_string().len() + 1;
        if bytes > remaining {
            break;
        }
        remaining -= bytes;
        issues.push(issue);
    }
    if !issues.is_empty() {
        summary["issues"] = Value::Array(issues);
    }
    // Prioritize diagnostics, then models (which never emit child events).
    // A fork also lacks the tool executions after the launch snapshot.
    let mut slots = (total - failed).min(MAX_CALLS as u64);
    for field in ["models", "tools"] {
        if slots == 0 || (field == "tools" && raw.is_some() && has_child_events) {
            break;
        }
        let calls = raw.or_else(|| counts[field].as_array());
        let mut rows = Vec::new();
        for (index, call) in calls.into_iter().flatten().enumerate() {
            let Some(name) = call["name"].as_str() else {
                continue;
            };
            let model = matches!(name, "models.classify" | "models.generateImages");
            if model != (field == "models") || call["status"] != "ok" {
                continue;
            }
            let index = call["index"].as_u64().unwrap_or(index as u64);
            if index >= total {
                continue;
            }
            let mut row = json!({"index": index, "status": "ok"});
            if !model {
                let Some(ordinal) = child_ordinal(call) else {
                    continue;
                };
                row["ordinal"] = ordinal.into();
            }
            row["name"] = truncate_inline(name, MAX_COMPACT_ARG_CHARS).0.into();
            if let Some(ms) = call["durationMs"].as_f64().filter(|ms| *ms >= 0.0) {
                row["durationMs"] = (ms.round() as u64).into();
            }
            let bytes = row.to_string().len() + 1;
            if bytes > remaining {
                break;
            }
            remaining -= bytes;
            rows.push(row);
            slots -= 1;
            if slots == 0 {
                break;
            }
        }
        if !rows.is_empty() {
            summary[field] = Value::Array(rows);
        }
    }
    // The script's slots are direct calls only. The Pi recorder's deeper
    // paths must not consume a slot or change the script's verdict.
    let source = if background_parent.is_some() {
        details
    } else {
        counts
    };
    if let Some(rows) = source["descendants"].as_array() {
        let mut descendants = Vec::new();
        for call in rows.iter().take(MAX_CALLS) {
            let (Some(path), Some(name), Some(status @ ("ok" | "error"))) = (
                call["path"].as_str(),
                call["name"].as_str(),
                call["status"].as_str(),
            ) else {
                continue;
            };
            if path.len() > 1024
                || !path.contains('/')
                || !path.split('/').all(|part| {
                    !part.starts_with('0')
                        && part.bytes().all(|c| c.is_ascii_digit())
                        && part.parse::<u32>().is_ok()
                })
            {
                continue;
            }
            let mut row = json!({"path":path, "name":truncate_inline(name, MAX_COMPACT_ARG_CHARS).0, "status":status});
            if let Some(ms) = call["durationMs"].as_u64() {
                row["durationMs"] = ms.into();
            }
            let bytes = row.to_string().len() + 1;
            if bytes > remaining {
                break;
            }
            remaining -= bytes;
            descendants.push(row);
        }
        if !descendants.is_empty() {
            summary["descendants"] = Value::Array(descendants);
        }
    }
    Some(summary)
}
