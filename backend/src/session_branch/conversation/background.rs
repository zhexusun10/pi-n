//! A fork walks exactly one selected prefix. Match hidden deliveries and
//! stops to earlier receipts without copying private entries to the UI.
use super::*;

// Stops bypass middleware. A fork must never copy unfiltered child data,
// even when the stop was written before its receipt.
pub(super) fn inherited_stop(raw: &str) -> Result<String, String> {
    let mut entry: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    if let Some(details) = entry
        .pointer_mut("/data/piNJobResult/result/details")
        .and_then(Value::as_object_mut)
    {
        details.remove("piNCalls");
        for (key, identity) in [("calls", "id"), ("descendants", "path")] {
            let Some(rows) = details.get_mut(key).and_then(Value::as_array_mut) else {
                continue;
            };
            rows.retain_mut(|row| {
                let Some(fields) = row.as_object_mut() else {
                    return false;
                };
                fields.retain(|key, value| match key.as_str() {
                    "name" | "status" => value.is_string(),
                    field if field == identity => value.is_string(),
                    "durationMs" => value.is_number(),
                    _ => false,
                });
                true
            });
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
    // Until the receipt arrives we only know the job ID. Keep candidates
    // in log order so a mismatched call cannot displace the first valid one.
    early_results: HashMap<String, Vec<&'a str>>,
    settled: std::collections::HashSet<String>,
}

impl<'a> BackgroundCalls<'a> {
    pub(super) fn receipt(&mut self, msg: &Value, display: &str) -> Option<Value> {
        if msg["details"]["backgroundStatus"] != "launched" {
            return None;
        }
        let tool = match msg["toolName"].as_str()? {
            "bash" => "bash",
            "codemode" => "codemode",
            _ => return None,
        };
        let job = msg["details"]["jobId"].as_str()?;
        let call = msg["toolCallId"].as_str()?;
        if msg["isError"] != false || job.is_empty() || call.is_empty()
            || self.settled.contains(job) || self.launched.contains_key(job)
        {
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
        self.early_results.remove(job)?.into_iter().find_map(|raw| self.completion(raw))
    }

    pub(super) fn completion(&mut self, raw: &'a str) -> Option<Value> {
        if !raw.contains("pi-n:background-") {
            return None;
        }
        let entry: Value = serde_json::from_str(raw).ok()?;
        let stopped = match (entry["type"].as_str()?, entry["customType"].as_str()?) {
            ("custom", "pi-n:background-stop") => true,
            ("custom", "pi-n:background-result") => false,
            _ => return None,
        };
        let data = &entry["data"];
        let job = data["jobId"].as_str()?;
        if self.settled.contains(job) {
            return None;
        }
        let Some(Launch { call, tool, .. }) = self.launched.get(job) else {
            // An immediate exit or stop can precede message_end of the receipt.
            self.early_results.entry(job.into()).or_default().push(raw);
            return None;
        };
        let mut end = crate::engine::project_background_end(&data["piNJobResult"])?;
        if end["jobId"] != job
            || end["toolCallId"] != *call
            || end["toolName"] != *tool
            || stopped != (end["result"]["details"]["backgroundStatus"] == "stopped")
        {
            return None;
        }
        end["toolCallId"] = self.launched.remove(job)?.display.into();
        self.settled.insert(job.to_owned());
        Some(end)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[cfg(feature = "fixture")]
    #[test]
    fn job_history_matches_cold_recovery_in_log_order() {
        let receipt = json!({"type":"message","message":{"role":"toolResult","toolName":"bash",
            "toolCallId":"t","isError":false,"timestamp":1,"content":[],
            "details":{"jobId":"j","backgroundStatus":"launched"}}});
        let terminal = |call: &str, status: &str| {
            json!({"type":"custom","customType":"pi-n:background-result","data":{
                "jobId":"j","piNJobResult":{"type":"pi_n_bash_result","jobId":"j",
                    "toolName":"bash","toolCallId":call,"isError":status!="completed",
                    "result":{"content":[{"type":"text","text":status}],"details":{
                        "backgroundStatus":status,"bashStatus":status,"truncation":{"truncated":false}}}}}})
        };
        let failed = terminal("t", "failed");
        let ok = terminal("t", "completed");
        let other = terminal("other", "completed");
        let mut cases = Vec::new();
        for (entries, expected) in [
            (vec![&failed, &ok, &receipt], "failed"),
            (vec![&ok, &failed, &receipt], "completed"),
            (vec![&other, &failed, &other, &receipt], "failed"),
            (vec![&receipt, &other, &failed, &receipt, &ok], "failed"),
            (vec![&failed, &receipt, &ok], "failed"),
        ] {
            let lines: Vec<_> = entries.iter().map(ToString::to_string).collect();
            let mut jobs = BackgroundCalls::default();
            let results: Vec<_> = entries.iter().zip(&lines).filter_map(|(entry, line)| {
                if entry["type"] == "message" {
                    jobs.receipt(&entry["message"], "alias")
                } else {
                    jobs.completion(line)
                }
            }).collect();
            assert_eq!(results.len(), 1);
            assert_eq!(results[0]["result"]["details"]["backgroundStatus"], expected);
            cases.push(json!([entries, expected]));
        }
        let output = std::process::Command::new("node")
            .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap())
            .args(["scripts/node-ts.mjs", "--input-type=module", "-e", r#"
                import assert from 'node:assert/strict';
                import { getHostSessionManager } from './engine/pi-history-compat.ts';
                import { undeliveredJobs } from './engine/job-events.ts';
                const SessionManager = await getHostSessionManager();
                for (const [entries, expected] of JSON.parse(process.env.JOB_HISTORY_CASES)) {
                    const manager = SessionManager.inMemory();
                    for (const e of entries) {
                        if (e.type === 'message') manager.appendMessage(e.message);
                        else manager.appendCustomEntry(e.customType, e.data);
                    }
                    assert.deepEqual(undeliveredJobs(manager).get('j')?.result,
                        {text: expected, isError: expected === 'failed'});
                }
            "#])
            .env("JOB_HISTORY_CASES", serde_json::to_string(&cases).unwrap())
            .output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    }

    #[test]
    fn job_terminal_projection_is_identical_on_wire_and_branch() {
        for tool in ["bash", "codemode"] {
            for (status, bash) in [
                ("completed", "completed"),
                ("failed", "failed"),
                ("failed", "timed_out"),
                ("stopped", "cancelled"),
                ("stopped", "completed"),
                ("stopped", "failed"),
                ("stopped", "timed_out"),
            ] {
                let receipt = json!({"toolName":tool,"toolCallId":"same","isError":false,
                    "details":{"jobId":"job","backgroundStatus":"launched"}});
                let frame = |id: &str| {
                    let mut details =
                        json!({"backgroundStatus":status,"truncation":{"truncated":false}});
                    if tool == "bash" {
                        details["bashStatus"] = bash.into();
                    } else {
                        details["descendants"] = json!([
                            {"path":"1/2/3","name":"leaf","status":"error","args":"private","error":"private"},
                            {"path":"1/private","name":"private","status":"ok"},
                        ]);
                        details["calls"] = json!([
                            {"id":format!("{id}/1"),"name":"read","status":"ok","args":"private"},
                            {"id":format!("{id}/2"),"name":"read","status":"error"},
                        ]);
                    }
                    json!({"type":"pi_n_bash_result","toolCallId":id,"toolName":tool,"jobId":"job",
                        "durationMs":27,"isError":status != "completed","result":{"details":details,"content":[{"type":"text","text":"done"}]}})
                };
                let wire = crate::engine::project_background_end(&frame("alias")).unwrap();
                let stored = json!({"jobId":"job","piNJobResult":frame("same")});
                let stopped = status == "stopped";
                let kind = if stopped {
                    "pi-n:background-stop"
                } else {
                    "pi-n:background-result"
                };
                let entry = json!({"type":"custom","customType":kind,"data":stored}).to_string();
                let mut jobs = BackgroundCalls::default();
                let end = if stopped || status == "completed" {
                    assert!(jobs.completion(&entry).is_none());
                    jobs.receipt(&receipt, "alias")
                } else {
                    assert!(jobs.receipt(&receipt, "alias").is_none());
                    jobs.completion(&entry)
                };
                assert_eq!(end.as_ref(), Some(&wire));
                assert!(!wire.to_string().contains("private"));
                assert!(jobs.completion(&entry).is_none());
            }
        }
    }
}
