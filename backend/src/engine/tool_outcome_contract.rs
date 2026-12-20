//! No duplicate fixture events: the SDK produces both the wire and the
//! persisted Pi session. Exercise the production readers before rendering.
use super::{host::BackgroundJobs, tool_output::ToolOutputProjection};
use crate::compact_transcript::{
    compact_transcript_chunk_with_options, hydrate_raw_slice, TranscriptProjection,
};
use crate::session_branch::conversation::{parse_prefix, Destination};
use serde_json::{json, Value};
use std::{fs, path::Path, process::Command};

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
        } else if !jobs.project(&mut event) {
            continue;
        }
        if tools.project(&mut event) {
            live.push_str(&event.to_string());
            live.push('\n');
        }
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
