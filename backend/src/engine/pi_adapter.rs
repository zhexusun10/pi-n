//! Last boundary at which an SDK event is meaningful. Live RPC and the
//! SDK contract fixture use the same projection. The Run owns admission,
//! evidence sampling and accounting; no adapter method commits Run state.
use super::{
    file_evidence::EvidenceBridge, host::BackgroundJobs, tool_output::ToolOutputProjection,
};
use crate::transcript::{kind, Kind};
use serde_json::Value;

/// Translate a live event *after* RPC controls and provider failure checks.
/// Discard private transport replies, unrecognized SDK traffic, untrusted
/// storage cursors and host-only records. They must not acquire authority
/// merely by matching a key in the display or replay code.
pub(super) fn project(
    event: &mut Value,
    jobs: &mut BackgroundJobs,
    tools: &mut ToolOutputProjection,
    evidence: Option<&mut EvidenceBridge>,
) -> bool {
    if let Some(fields) = event.as_object_mut() {
        for reserved in [
            crate::file_changes::operations::FIELD,
            crate::file_changes::operations::INCOMPLETE,
            "piNByteOffset",
            "piNRawRange",
            "piNTiming",
            "piNReceivedAt",
        ] {
            fields.remove(reserved);
        }
    }
    let terminal = event["type"] == "pi_n_bash_result";
    if !jobs.project(event) {
        return false;
    }
    match kind(event) {
        Kind::Admission => {
            if event["command"] != "prompt"
                || !event["success"].is_boolean()
                || !event["id"].is_string()
            {
                return false;
            }
            // Only a disposition is evidence, never arbitrary RPC data.
            if let Some(fields) = event.as_object_mut() {
                fields.retain(|key, _| {
                    matches!(
                        key.as_str(),
                        "type" | "id" | "command" | "success" | "data" | "error"
                    )
                });
                if let Some(Value::Object(data)) = fields.get_mut("data") {
                    data.retain(|key, _| key == "disposition");
                } else {
                    fields.remove("data");
                }
            }
        }
        Kind::Entry => {
            if event["entry"]["type"] != "usage" {
                return false;
            }
        }
        Kind::MessageStart | Kind::MessageEnd => {
            crate::session_metadata::project_display(event);
            if event["message"]["role"] != "user" {
                if let Some(fields) = event.as_object_mut() {
                    fields.remove("piNRequestId");
                }
            }
        }
        Kind::MessageDelta => {
            if !crate::transcript::is_delta(&event["assistantMessageEvent"]) {
                return false;
            }
        }
        Kind::ToolOutcome => {
            if let Some(bridge) = evidence {
                // Only a validated, matched and previously unconsumed terminal
                // can close a detached observation.
                if terminal && event["toolName"] == "bash" {
                    if let Some(id) = event["toolCallId"].as_str() {
                        bridge.finish_background(id);
                    }
                }
                bridge.insert_result(event);
            }
        }
        Kind::ToolStarted
        | Kind::ToolProgress
        | Kind::AgentStarted
        | Kind::AgentEnded
        | Kind::Settled
        | Kind::TurnStarted
        | Kind::TurnEnded
        | Kind::Compacting
        | Kind::Compacted
        | Kind::RetryStarted
        | Kind::RetryEnded
        | Kind::Model
        | Kind::Reasoning
        | Kind::Context
        | Kind::ExtensionError
        | Kind::Error => {}
        // Branch messages, process markers, commits and completion records
        // have separate writers. A new SDK event is never a new log record.
        _ => return false,
    }
    tools.project(event)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_owned_transcript_records_can_cross_the_pipe() {
        let mut jobs = BackgroundJobs::default();
        let mut tools = ToolOutputProjection::default();
        let mut accept = |event: &mut Value| project(event, &mut jobs, &mut tools, None);
        for mut event in [
            json!({"type":"unknown","secret":"private"}),
            json!({"type":"entry_appended","entry":{"type":"custom","data":"private"}}),
            json!({"type":"response","command":"get_session_stats","success":true,"id":"a"}),
            json!({"type":"message_update","assistantMessageEvent":{"type":"unknown"}}),
            json!({"type":"pi_n_process_exited","success":true}),
            json!({"type":"pi_n_planning_source","planningId":"x"}),
        ] {
            assert!(!accept(&mut event));
        }
        let mut receipt = json!({"type":"response","command":"prompt","id":"i","success":true,
            "data":{"disposition":"queued","secret":"private"}});
        assert!(accept(&mut receipt));
        assert_eq!(receipt["data"], json!({"disposition":"queued"}));
        let mut user = json!({"type":"message_start","piNByteOffset":123,"piNRequestId":"a",
            "message":{"role":"user","piNFeedbackId":"private","content":"literal"}});
        assert!(accept(&mut user));
        assert_eq!(
            user,
            json!({"type":"message_start","piNRequestId":"a",
            "message":{"role":"user","content":"literal"}})
        );
    }
}
