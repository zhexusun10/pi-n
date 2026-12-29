//! No duplicate fixture events: the SDK produces both the wire and the
//! persisted Pi session. Exercise the production readers before rendering.
use super::{host::BackgroundJobs, tool_output::ToolOutputProjection};
use crate::compact_transcript::{
    compact_transcript_chunk_with_options, hydrate_raw_slice, TranscriptProjection,
};
use crate::session_branch::conversation::{parse_prefix, Destination};
use serde_json::{json, Value};
use std::{fs, path::Path, process::Command};

// The agreement test feeds identical wire bytes to the actual decoders.
// The expected verdicts do not come from the generated decision table.
#[test]
fn execution_contract_cross_language_admission() {
    use crate::execution_contract::{job_terminal, Command as Input, FileObservation};
    let id = "11111111-1111-4111-8111-111111111111";
    let binding = json!({"role":"planner"});
    let commands = [
        Input::Continue {},
        Input::Text {
            text: "\0pi-n-v1:{}",
            literal: true,
        },
        Input::NodeTurn { text: "unchanged", turn_id: id, literal: true },
        Input::PlannerTurn { text: "same", turn_id: id, literal: false, note: "" },
        Input::PlannerReview { text: "review", turn_id: id },
        Input::MergerTurn { text: "same", turn_id: id, literal: true },
        Input::Feedback {
            text: "unchanged",
            delivery_id: "22222222-2222-4222-8222-222222222222",
            turn_id: id,
        },
        Input::Queue {
            text: "same",
            literal: false,
            request_id: id,
            planner: true,
        },
        Input::Send { request_id: id },
        Input::Withdraw { request_id: id },
        Input::Refresh {},
        Input::Promote {
            binding: &binding,
            opening: false,
        },
    ];
    let frame = json!({"type":"pi_n_bash_result","toolCallId":"t","jobId":"j","toolName":"bash",
        "isError":false,"result":{"content":[{"type":"text","text":"ok"}],"details":{
            "backgroundStatus":"completed","bashStatus":"completed","truncation":{"truncated":false}}}});
    let mut samples = Vec::new();
    for (path, value, expected) in [
        ("/isError", json!(false), true),
        ("/result/details/bashStatus", json!("failed"), false),
        ("/result/details/backgroundStatus", json!("stopped"), false),
        ("/result/details/truncation", json!(null), false),
        ("/result/content", json!([]), false),
        ("/result/content/0/type", json!("image"), false),
        ("/toolName", json!("codemode"), false),
        ("/toolCallId", json!(""), false),
    ] {
        let mut candidate = frame.clone();
        *candidate.pointer_mut(path).unwrap() = value;
        assert_eq!(job_terminal(&candidate).is_some(), expected, "{candidate}");
        samples.push(json!([candidate, expected]));
    }
    let mut script = frame;
    script["toolName"] = "codemode".into();
    script["result"]["details"] =
        json!({"backgroundStatus":"completed","calls":[],"truncation":{"truncated":true}});
    assert!(job_terminal(&script).is_some());
    samples.push(json!([script, true]));
    for invalid in [
        r#"{"phase":"finish","id":"call","tool":"bash"}"#,
        r#"{"phase":"discard","id":"a","id":"b"}"#,
        r#"{"phase":"begin","id":"a","tool":"read","args":{}}"#,
    ] {
        assert!(FileObservation::decode(invalid).is_none());
    }
    let cases = json!({
        "binding":crate::execution_contract::binding(),
        "commands":commands.iter().map(|c| json!([c.encode(),c])).collect::<Vec<_>>(),
        "jobs":samples,
    });
    let output = Command::new("node")
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap())
        .args(["--input-type=module", "-e", r#"
            import assert from 'node:assert/strict';
            import { decodeMailboxFrame } from './engine/rpc-prompt.ts';
            import { verifyHostBinding, jobTerminal } from './engine/execution-host.ts';
            const cases = JSON.parse(process.env.TEST_EXECUTION_CASES);
            verifyHostBinding(cases.binding);
            for (const [raw, command] of cases.commands) assert.deepEqual(decodeMailboxFrame(raw), command);
            for (const [value, expected] of cases.jobs) assert.equal(!!jobTerminal(value), expected);
        "#])
        .env("TEST_EXECUTION_CASES", cases.to_string()).output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn views(raw: &str) -> Value {
    json!({
        "raw": raw,
        "shell": compact_transcript_chunk_with_options(raw, 0, false, TranscriptProjection::CardShell, true),
        "hydrated": hydrate_raw_slice(raw, 0),
    })
}

#[test]
fn tool_outcome_sdk_rpc_branch_and_cards_agree() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let run = uuid::Uuid::new_v4().to_string();
    let node = |loader: &[&str], action: &str| {
        let output = Command::new("node")
            .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap())
            .args(loader)
            .args(["scripts/fixtures/tool-outcomes.mjs", action])
            .arg(root)
            .env("PI_N_ACTIVE_RUN_ID", &run)
            .env("PI_OFFLINE", "1")
            .env_remove("PI_N_COMMAND_PROJECT")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{action}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    };
    let rpc = node(&["scripts/node-ts.mjs"], "emit");
    let mut jobs = BackgroundJobs::default();
    let mut tools = ToolOutputProjection::default();
    let mut live = String::new();
    for line in rpc.lines() {
        let mut event: Value = serde_json::from_str(line).unwrap();
        if event["type"] == "pi_n_bash_jobs" {
            let Some((id, "bash")) = jobs.update(&event) else {
                continue;
            };
            event = json!({"type":"pi_n_bash_backgrounded", "toolCallId":id});
        } else if !super::pi_adapter::project(&mut event, &mut jobs, &mut tools, None) {
            continue;
        }
        live.push_str(&event.to_string());
        live.push('\n');
    }
    assert!(jobs.interrupted().next().is_none());
    assert!(!jobs.holds_rpc(false));
    let source = root.join("saved.jsonl");
    let raw = fs::read_to_string(&source).unwrap();
    let header: Value = serde_json::from_str(raw.lines().next().unwrap()).unwrap();
    let id = header["id"].as_str().unwrap();
    let branch_run = uuid::Uuid::new_v4().to_string();
    let branch_id = uuid::Uuid::new_v4().to_string();
    let branch = parse_prefix(&raw, &source, id, &run, None, &[])
        .unwrap()
        .save(
            root,
            root,
            &source,
            root,
            &branch_run,
            Destination::Direct(&branch_id),
            |_| Ok(()),
        )
        .unwrap();
    // Inherited messages and usage entries are history, not another bill.
    let inherited = crate::model::parse_execution_metrics(&branch.output, 0, 1);
    assert_eq!(inherited.usage.total_tokens, 0);
    let usage = crate::model::parse_execution_metrics(&live, 0, 1).usage;
    let payload =
        json!({"live": views(&live), "branch": views(&branch.output), "usage": usage.total_tokens});
    fs::write(root.join("views.json"), payload.to_string()).unwrap();
    node(&["--import", "tsx"], "check");
}
