//! Last boundary at which an SDK event is meaningful. Live RPC and the
//! SDK contract fixture use the same projection. The Run owns admission,
//! evidence sampling and accounting; no adapter method commits Run state.
use super::{
    file_evidence::EvidenceBridge, host::BackgroundJobs, tool_output::ToolOutputProjection,
};
use crate::transcript::{kind, projection, prompt_reply, validate_tool_result, Kind};
use serde_json::{json, Value};

/// Check evidence before RPC waiters, workspace observers or display writers
/// can act on it. An absent verdict cannot authorize a successful mutation.
pub(super) fn validate(event: &Value) -> Result<(), &'static str> {
    match kind(event) {
        Kind::MessageStart | Kind::MessageEnd if event["message"]["role"] == "user" => {
            crate::session_metadata::PlannerContext::from_message(&event["message"])?;
            Ok(())
        }
        Kind::Admission if event["command"] == "prompt" && prompt_reply(event).is_none() =>
            Err("Invalid Pi prompt acknowledgement"),
        Kind::ToolOutcome => validate_tool_result(event["toolCallId"].as_str(), event["isError"].as_bool()),
        Kind::MessageEnd if event["message"]["role"] == "toolResult" => {
            let message = &event["message"];
            validate_tool_result(message["toolCallId"].as_str(), message["isError"].as_bool())
        }
        _ => Ok(()),
    }
}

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
    // The live SDK event and the native session entry use different names.
    if event["type"] == "thinking_level_changed" {
        let Some(level) = event["level"].as_str()
            .filter(|level| crate::model::Config::THINKING_LEVELS.contains(level))
        else { return false };
        *event = json!({"type":Kind::Reasoning.tag(), "thinkingLevel":level});
    }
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
            if prompt_reply(event).is_none() {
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
            projection::usage_entry(&mut event["entry"]);
            event.as_object_mut().unwrap().retain(|key, _| matches!(key.as_str(), "type" | "entry" | "timestamp"));
        }
        Kind::MessageStart | Kind::MessageEnd => {
            if !crate::transcript::project_message(event, false) { return false; }
        }
        Kind::ToolOutcome => {
            if validate(event).is_err() { return false; }
            projection::tool(event, true, terminal);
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
        Kind::ToolStarted | Kind::ToolProgress => projection::tool(event, false, false),
        Kind::MessageDelta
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
    fn malformed_evidence_cannot_acknowledge_or_settle() {
        use crate::model::DeliveryTarget;
        let mut jobs = BackgroundJobs::default();
        let mut tools = ToolOutputProjection::default();
        for data in [Value::Null, json!({}), json!({"disposition":42}),
            json!({"disposition":{"started":null}}), json!({"disposition":"other"})] {
            let mut ack = json!({"type":"response","command":"prompt","success":true,"id":"a","data":data});
            assert!(validate(&ack).is_err());
            assert!(super::super::mailbox::receipt(DeliveryTarget::Execution("e"), &ack, None).is_none());
            assert!(!project(&mut ack, &mut jobs, &mut tools, None));
        }
        let mut result = json!({"type":"tool_execution_end","toolCallId":"t","toolName":"write",
            "result":{"isError":true}});
        assert!(validate(&result).is_err());
        assert!(!project(&mut result, &mut jobs, &mut tools, None));
        assert!(crate::transcript::metric(&result).is_none());
        result["isError"] = false.into();
        assert!(validate(&result).is_ok());
        assert!(project(&mut result, &mut jobs, &mut tools, None));
        assert_eq!(result["isError"], false);
        assert!(result["result"].get("isError").is_none());
    }

    #[test]
    fn translates_sdk_reasoning_and_publishes_only_selected_message_fields() {
        let mut jobs = BackgroundJobs::default();
        let mut tools = ToolOutputProjection::default();
        let mut level = json!({"type":"thinking_level_changed","level":"high","private":true});
        assert!(project(&mut level, &mut jobs, &mut tools, None));
        assert_eq!(level, json!({"type":"thinking_level_change","thinkingLevel":"high"}));
        assert!(matches!(crate::transcript::metric(&level), Some(crate::transcript::Metric::Reasoning("high"))));
        let mut event = json!({"type":"message_end","private":true,"message":{
            "role":"assistant","private":true,"model":"m","content":[],"usage":{"totalTokens":7}}});
        assert!(project(&mut event, &mut jobs, &mut tools, None));
        assert_eq!(event, json!({"type":"message_end","message":{
            "role":"assistant","model":"m","content":[],"usage":{"totalTokens":7}}}));
    }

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

    #[test]
    fn delta_projection_keeps_slots_and_arguments_without_native_snapshots() {
        let mut jobs = BackgroundJobs::default();
        let mut tools = ToolOutputProjection::default();
        let mut accept = |e: &mut Value| project(e, &mut jobs, &mut tools, None);
        for mut update in [
            json!({"type":"text_delta","contentIndex":0,"delta":"中文🚀"}),
            json!({"type":"thinking_start","contentIndex":1}),
            json!({"type":"thinking_delta","contentIndex":1,"delta":"step"}),
            json!({"type":"thinking_end","contentIndex":1,"content":"summary"}),
            json!({"type":"toolcall_start","contentIndex":2,"id":"t","toolName":"read"}),
            json!({"type":"toolcall_end","contentIndex":2,"toolCall":{"type":"toolCall",
                "id":"t","name":"read","arguments":{"path":"file","data":{"private":"literal"}}}}),
        ] {
            let expected = update.clone();
            update["partial"] = json!({"content":"native"});
            update["future"] = true.into();
            if let Some(call) = update.get_mut("toolCall") {
                call["thoughtSignature"] = "native".into();
                call["argsTruncated"] = true.into();
            }
            let mut event = json!({"type":"message_update","messageId":"m","usage":{"input":9},
                "assistantMessageEvent":update,"message":{"role":"assistant"},"unknown":true});
            assert!(accept(&mut event));
            assert_eq!(event, json!({"type":"message_update","messageId":"m","assistantMessageEvent":expected}));
        }
        for invalid in [
            json!({"type":"text_delta","delta":false}),
            json!({"type":"thinking_start","contentIndex":-1}),
            json!({"type":"toolcall_end","contentIndex":0,"toolCall":null}),
        ] {
            assert!(!accept(&mut json!({"type":"message_update","assistantMessageEvent":invalid})));
        }
    }

    #[test]
    fn tool_and_usage_projections_preserve_only_owned_facts() {
        let mut jobs = BackgroundJobs::default();
        let mut tools = ToolOutputProjection::default();
        let mut accept = |e: &mut Value| project(e, &mut jobs, &mut tools, None);
        let mut write = json!({"type":"tool_execution_end","toolCallId":"w","toolName":"write",
            "isError":true,"piNFileMutationApplied":true,"piNFileChanges":["private"],
            "result":{"isError":false,"usage":{"input":100},"private":true,
                "content":[{"type":"text","text":"literal","private":true}],
                "details":{"piNCreatedFile":true,"piNCalls":{"total":42},"jobId":"private",
                    "truncation":{"truncated":false,"content":"private"},"backgroundStatus":"launched"}}});
        assert!(accept(&mut write));
        assert_eq!(write, json!({"type":"tool_execution_end","toolCallId":"w","toolName":"write",
            "isError":true,"piNFileMutationApplied":true,
            "result":{"content":[{"type":"text","text":"literal"}],
            "details":{"piNCreatedFile":true,"truncation":{"truncated":false}}}}));
        let mut charge = json!({"type":"entry_appended","private":true,"entry":{"type":"usage",
            "kind":"nested","private":true,"usage":{"totalTokens":7,"private":true,
            "cost":{"total":0.1,"private":true}}}});
        assert!(accept(&mut charge));
        assert_eq!(charge["entry"]["usage"], json!({"totalTokens":7,"cost":{"total":0.1}}));
        assert!(!charge.to_string().contains("private"));
        let mut script = json!({"type":"tool_execution_end","toolName":"codemode","toolCallId":"s",
            "isError":false,"result":{"details":{"piNCalls":{"total":99,"failed":99}}}});
        assert!(accept(&mut script));
        assert!(script["result"].get("details").is_none());
    }
}
