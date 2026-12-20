//! A fork walks exactly one selected prefix. Match hidden deliveries and
//! stops to earlier receipts without copying private entries to the UI.
use super::*;

// A stop is bookkeeping, not a delivered tool result. Older Pi sessions
// stored whole child records here. Apply the same allowlist as live stops
// to the saved branch itself, including when a stop precedes its receipt.
pub(super) fn inherited_stop(raw: &str) -> Result<String, String> {
    let mut entry: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    if let Some(details) = entry.pointer_mut("/data/piNJobResult/result/details") {
        for path in ["/calls", "/piNCalls/issues", "/piNCalls/models"] {
            if let Some(rows) = details.pointer_mut(path).and_then(Value::as_array_mut) {
                for row in rows {
                    if let Some(fields) = row.as_object_mut() {
                        fields.retain(|key, value| match key.as_str() {
                            "id" | "name" | "status" => value.is_string(),
                            "durationMs" | "index" => value.is_number(),
                            _ => false,
                        });
                    } else {
                        *row = Value::Null;
                    }
                }
            }
        }
    }
    Ok(entry.to_string())
}

struct Launch {
    call: String,
    display: String,
    tool: &'static str,
}

#[derive(Default)]
pub(super) struct BackgroundCalls<'a> {
    launched: HashMap<String, Launch>,
    early_stops: HashMap<String, &'a str>,
}

impl<'a> BackgroundCalls<'a> {
    pub(super) fn receipt(&mut self, msg: &Value, display: &str) -> Option<Value> {
        let tool = match msg["toolName"].as_str() {
            Some("bash") => "bash",
            Some("codemode") if msg["details"]["backgroundStatus"] == "launched" => "codemode",
            _ => return None,
        };
        let job = msg["details"]["jobId"].as_str()?;
        let call = msg["toolCallId"].as_str()?;
        if msg["isError"] == true || job.is_empty() || call.is_empty() {
            return None;
        }
        // Validate hidden frames with Pi's original ID, but settle this
        // receipt's display row even after a later turn reuses the ID.
        self.launched.insert(
            job.into(),
            Launch {
                call: call.into(),
                display: display.into(),
                tool,
            },
        );
        let stop = self.early_stops.remove(job)?;
        self.completion(stop)
    }

    pub(super) fn completion(&mut self, raw: &'a str) -> Option<Value> {
        if !(raw.contains("-background-result") || raw.contains("pi-n:background-stop")) {
            return None;
        }
        let entry: Value = serde_json::from_str(raw).ok()?;
        let stopped = entry["type"] == "custom" && entry["customType"] == "pi-n:background-stop";
        let data = if stopped {
            &entry["data"]
        } else {
            &entry["details"]
        };
        let job = data["jobId"].as_str()?;
        let Some(Launch { call, tool, .. }) = self.launched.get(job) else {
            // A stop appends synchronously, even while the launch receipt
            // is still in a tool_result hook. Show it after that receipt.
            if stopped {
                self.early_stops.insert(job.into(), raw);
            }
            return None;
        };
        if !stopped
            && (entry["type"] != "custom_message"
                || entry["display"] != false
                || entry["customType"] != format!("{tool}-background-result"))
        {
            return None;
        }
        let frame = &data["piNJobResult"];
        let mut end = if frame.is_null() && !stopped && *tool == "bash" {
            legacy_result(&entry, job)?
        } else {
            if frame["type"] != "pi_n_bash_result"
                || (!frame["jobId"].is_null() && frame["jobId"] != job)
                || frame["toolCallId"] != *call
                || frame["toolName"].as_str().unwrap_or("bash") != *tool
            {
                return None;
            }
            display_result(frame, tool, stopped)?
        };
        crate::engine::project_background_end(&mut end, tool);
        end["toolCallId"] = self.launched.remove(job)?.display.into();
        if end["toolName"] == "codemode" {
            let script = if stopped {
                &frame["result"]["details"]
            } else {
                &data["script"]
            };
            if let Some(summary) = crate::compact_transcript::background_script_summary(script) {
                end["result"]["details"]["piNCalls"] = summary;
            }
        }
        Some(end)
    }
}

// Only the fields used by a result card cross a fork. Never copy arbitrary
// extension metadata, command arguments or file evidence from a notification.
fn display_result(frame: &Value, tool: &str, stopped: bool) -> Option<Value> {
    let result = &frame["result"];
    let details = &result["details"];
    let (status, mut projected) = if tool == "codemode" {
        let status = details["backgroundStatus"].as_str()?;
        if !matches!(status, "completed" | "failed" | "stopped") {
            return None;
        }
        (status, json!({"backgroundStatus":status}))
    } else {
        let status = details["bashStatus"].as_str()?;
        if !matches!(status, "completed" | "failed" | "timed_out" | "cancelled") {
            return None;
        }
        (
            status,
            json!({"bashStatus":status, "exitCode":details["exitCode"].as_i64()}),
        )
    };
    if stopped != matches!(status, "stopped" | "cancelled") {
        return None;
    }
    projected["truncation"] = json!({"truncated":details["truncation"]["truncated"].as_bool()?});
    Some(json!({
        "durationMs":frame["durationMs"].as_u64(), "isError":status != "completed",
        "result":{"content":[{"type":"text","text":result["content"][0]["text"].as_str()?}],
            "details":projected}
    }))
}

// Older entries have only the bounded plugin envelope. Read the exit code
// from its header, never from command output, and unescape exactly once.
fn legacy_result(entry: &Value, job: &str) -> Option<Value> {
    let (header, body) = entry["content"]
        .as_str()?
        .strip_prefix(&format!("<background-result id=\"{job}\""))?
        .strip_suffix("\n</background-result>")?
        .split_once(">\n")?;
    let code = if header.is_empty() {
        None
    } else {
        Some(
            header
                .strip_prefix(" exit_code=\"")?
                .strip_suffix('"')?
                .parse::<i64>()
                .ok()?,
        )
    };
    let path = entry["details"]["fullOutputPath"].as_str();
    let body = if path.is_some() && body.starts_with("Command: ") {
        body.split_once('\n')?
            .1
            .strip_prefix("Full output: ")?
            .split_once('\n')?
            .1
    } else {
        body
    };
    let mut text = body
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&");
    if let Some(path) = path {
        text.push_str("\n\nFull output: ");
        text.push_str(path);
    }
    let failed = code != Some(0);
    let mut result = json!({
        "isError":failed, "result":{"content":[{"type":"text", "text":text}],
            "details":{"bashStatus":if failed { "failed" } else { "completed" }, "exitCode":code}},
    });
    if body == "[Job details truncated]" {
        result["result"]["details"]["truncation"] = json!({"truncated":true});
    }
    Some(result)
}
