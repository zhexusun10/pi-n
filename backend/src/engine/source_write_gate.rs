//! Cooperative single-sided wait for active source-workspace write tools.
//!
//! Direct (Serial) and other source-native runs stream `tool_execution_start`
//! and `tool_execution_end` events through `engine::run_turn`. Tracking active
//! mutating tools per canonical repository lets Compile's source snapshots and
//! publication deliveries pause briefly until an in-flight write/edit/bash call
//! finishes, without intercepting or altering Serial's native tool execution.
use crate::source_capture::SourceWriter;
use serde_json::Value;
use std::{collections::HashMap, path::Path};

fn is_mutating_source_tool(name: &str) -> bool {
    matches!(
        name.trim().to_ascii_lowercase().as_str(),
        "write"
            | "edit"
            | "bash"
            | "codemode"
            | "powershell"
            | "apply_patch"
            | "multi_edit"
            | "notebook_edit"
            | "delete"
            | "rm"
    )
}

/// One turn can have many overlapping tools. Only its busy/idle transitions
/// cross the source boundary; the engine alone interprets Pi events.
pub(crate) struct SourceWriteTracker {
    writer: SourceWriter,
    // Child calls can span agent_settled and outlive script cancellation.
    // Keep their counts until the matching end event or RPC teardown.
    active_ids: HashMap<String, bool>,
    unnamed_active: usize,
    background: bool,
}

impl SourceWriteTracker {
    pub(crate) fn new(repository: &Path, run_id: Option<&str>) -> Self {
        Self {
            writer: SourceWriter::new(repository, run_id),
            active_ids: HashMap::new(),
            unnamed_active: 0,
            background: false,
        }
    }

    fn update_writer(&mut self) {
        self.writer.set_active(self.background || self.unnamed_active > 0 || !self.active_ids.is_empty());
    }

    // A launch receipt ends the tool call, not the write.
    pub(super) fn background_jobs(&mut self, active: bool) {
        self.background = active;
        self.update_writer();
    }

    pub(crate) fn observe_event(&mut self, event: &Value) {
        let Some(kind) = event.get("type").and_then(Value::as_str) else {
            return;
        };
        match kind {
            "tool_execution_start" => {
                let Some(tool_name) = event.get("toolName").and_then(Value::as_str) else {
                    return;
                };
                if !is_mutating_source_tool(tool_name) {
                    return;
                }
                if let Some(id) = event
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    let nested = event["parentToolCallId"].as_str().is_some_and(|id| !id.is_empty());
                    self.active_ids.insert(id.to_string(), nested);
                } else {
                    self.unnamed_active = self.unnamed_active.saturating_add(1);
                }
            }
            "tool_execution_end" => {
                if let Some(id) = event
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    self.active_ids.remove(id);
                } else if self.unnamed_active > 0
                    && event
                        .get("toolName")
                        .and_then(Value::as_str)
                        .is_none_or(is_mutating_source_tool)
                {
                    self.unnamed_active -= 1;
                }
            }
            "agent_end" | "agent_settled" => {
                self.active_ids.retain(|_, nested| *nested);
                self.unnamed_active = 0;
            }
            _ => return,
        }
        self.update_writer();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source_capture::{wait_for_source_writers_idle, wait_for_source_writers_with_budget};
    use serde_json::json;
    use std::time::{Duration, Instant};

    #[test]
    fn background_jobs_hold_writer_across_settlement_and_releases_on_exit_or_drop() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path();
        let idle = || wait_for_source_writers_idle(repo, Duration::from_millis(5)).unwrap();
        let mut tracker = SourceWriteTracker::new(repo, Some("direct-run"));
        tracker.observe_event(&json!({"type":"tool_execution_start","toolName":"codemode","toolCallId":"script"}));
        assert!(!idle());
        tracker.background_jobs(true);
        tracker.observe_event(&json!({"type":"tool_execution_end","toolName":"codemode","toolCallId":"script"}));
        tracker.background_jobs(true);
        tracker.observe_event(&json!({"type":"agent_settled"}));
        assert!(!idle());
        tracker.background_jobs(false);
        assert!(idle());
        tracker.background_jobs(true);
        drop(tracker);
        assert!(idle());
    }

    #[test]
    fn background_codemode_waits_for_nested_writes_even_after_script_cancellation() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path();
        let idle = || wait_for_source_writers_idle(repo, Duration::from_millis(5)).unwrap();
        for interrupted in [false, true] {
            let mut tracker = SourceWriteTracker::new(repo, None);
            // The child can start before the background receipt is published.
            tracker.observe_event(&json!({"type":"tool_execution_start","toolName":"bash",
                "toolCallId":"script/1","parentToolCallId":"script"}));
            tracker.background_jobs(true);
            tracker.observe_event(&json!({"type":"agent_end"}));
            tracker.observe_event(&json!({"type":"agent_settled"}));
            tracker.background_jobs(false);
            assert!(!idle());
            if !interrupted {
                tracker.observe_event(&json!({"type":"tool_execution_end","toolName":"bash",
                    "toolCallId":"script/1","parentToolCallId":"script","isError":true}));
                assert!(idle());
            }
            drop(tracker);
            assert!(idle());
        }
    }

    #[test]
    fn waits_for_other_runs_mutating_tool_and_wakes_on_end() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path();
        let mut tracker = SourceWriteTracker::new(repo, Some("direct-run"));
        tracker.observe_event(&json!({
            "type": "tool_execution_start",
            "toolCallId": "call-1",
            "toolName": "write"
        }));

        let repo_wait = repo.to_path_buf();
        let started = Instant::now();
        let waiter = std::thread::spawn(move || {
            crate::process_control::with_owner("compile-run", || {
                wait_for_source_writers_idle(&repo_wait, Duration::from_secs(2))
            })
        });
        std::thread::sleep(Duration::from_millis(60));
        tracker.observe_event(&json!({
            "type": "tool_execution_end",
            "toolCallId": "call-1"
        }));
        assert_eq!(waiter.join().unwrap().unwrap(), true);
        assert!(started.elapsed() >= Duration::from_millis(50));
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn ignores_read_only_tools_and_same_run_owner() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path();
        let mut tracker = SourceWriteTracker::new(repo, Some("same-run"));
        tracker.observe_event(&json!({
            "type": "tool_execution_start",
            "toolCallId": "r1",
            "toolName": "read"
        }));
        assert_eq!(
            crate::process_control::with_owner("other-run", || {
                wait_for_source_writers_idle(repo, Duration::from_millis(200))
            })
            .unwrap(),
            true
        );

        tracker.observe_event(&json!({
            "type": "tool_execution_start",
            "toolCallId": "b1",
            "toolName": "bash"
        }));
        // Same run (including scoped execution owners) never waits on itself.
        assert_eq!(
            crate::process_control::with_owner("same-run:node:a:execution:1", || {
                wait_for_source_writers_idle(repo, Duration::from_millis(200))
            })
            .unwrap(),
            true
        );
        // Another run times out cleanly when the tool stays active past max_wait.
        assert_eq!(
            crate::process_control::with_owner("other-run", || {
                wait_for_source_writers_idle(repo, Duration::from_millis(60))
            })
            .unwrap(),
            false
        );
    }

    #[test]
    fn drop_releases_unclosed_tool_calls() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path();
        {
            let mut tracker = SourceWriteTracker::new(repo, Some("crashed-direct"));
            tracker.observe_event(&json!({
                "type": "tool_execution_start",
                "toolCallId": "c1",
                "toolName": "edit"
            }));
            tracker.observe_event(&json!({
                "type": "tool_execution_start",
                "toolName": "bash"
            }));
        }
        assert_eq!(
            crate::process_control::with_owner("compile-run", || {
                wait_for_source_writers_idle(repo, Duration::from_millis(100))
            })
            .unwrap(),
            true
        );
    }

    #[test]
    fn wait_aborts_promptly_when_current_owner_is_stopped() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path();
        let mut tracker = SourceWriteTracker::new(repo, Some("direct-run"));
        tracker.observe_event(&json!({
            "type": "tool_execution_start",
            "toolCallId": "slow-bash",
            "toolName": "bash"
        }));
        let owner = format!("stop-compile-{}", uuid::Uuid::new_v4());
        let owner_to_stop = owner.clone();
        let repo_wait = repo.to_path_buf();
        let started = Instant::now();
        let waiter = std::thread::spawn(move || {
            crate::process_control::with_owner(&owner, || {
                wait_for_source_writers_idle(&repo_wait, Duration::from_secs(5))
            })
        });
        std::thread::sleep(Duration::from_millis(60));
        crate::process_control::stop_owner(&owner_to_stop).unwrap();
        let result = waiter.join().unwrap();
        crate::process_control::clear_owner_stop(&owner_to_stop);
        assert!(result.is_err());
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn collect_source_snapshot_waits_for_active_direct_write_tool() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("source");
        std::fs::create_dir(&repo).unwrap();
        crate::workspace::git(&repo, &["init", "-q"]).unwrap();
        std::fs::write(repo.join("base.txt"), "base\n").unwrap();
        crate::workspace::git(&repo, &["add", "-A"]).unwrap();
        crate::workspace::git(&repo, &["commit", "-qm", "base"]).unwrap();

        let mut tracker = SourceWriteTracker::new(&repo, Some("direct-run"));
        tracker.observe_event(&json!({
            "type": "tool_execution_start",
            "toolCallId": "write-1",
            "toolName": "write"
        }));

        let repo_snap = repo.clone();
        let snapshotter = std::thread::spawn(move || {
            crate::process_control::with_owner("compile-run", || {
                crate::workspace::collect_source_snapshot(&repo_snap, &[], true)
            })
        });
        std::thread::sleep(Duration::from_millis(80));
        std::fs::write(repo.join("direct.txt"), "written before tool end\n").unwrap();
        tracker.observe_event(&json!({
            "type": "tool_execution_end",
            "toolCallId": "write-1"
        }));

        let head = snapshotter.join().unwrap().unwrap();
        assert_eq!(
            crate::workspace::repository_git(&repo, &["show", &format!("{head}:direct.txt")])
                .unwrap(),
            "written before tool end"
        );
    }

    #[test]
    fn unnamed_read_end_does_not_release_active_unnamed_mutating_tool_and_budget_caps_wait() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path();
        let mut tracker = SourceWriteTracker::new(repo, Some("direct-run"));
        tracker.observe_event(&json!({
            "type": "tool_execution_start",
            "toolName": "bash"
        }));
        tracker.observe_event(&json!({
            "type": "tool_execution_start",
            "toolName": "read"
        }));
        // Ending the unnamed read tool must NOT prematurely clear the active bash tool.
        tracker.observe_event(&json!({
            "type": "tool_execution_end",
            "toolName": "read"
        }));
        let mut budget = Duration::from_millis(80);
        assert_eq!(
            crate::process_control::with_owner("compile-run", || {
                wait_for_source_writers_with_budget(repo, &mut budget)
            })
            .unwrap(),
            false
        );
        // Budget is now exhausted; a subsequent call returns immediately without waiting.
        let started = Instant::now();
        assert_eq!(
            crate::process_control::with_owner("compile-run", || {
                wait_for_source_writers_with_budget(repo, &mut budget)
            })
            .unwrap(),
            false
        );
        assert!(started.elapsed() < Duration::from_millis(40));

        // agent_settled clears any remaining active count.
        tracker.observe_event(&json!({ "type": "agent_settled" }));
        assert_eq!(
            crate::process_control::with_owner("compile-run", || {
                wait_for_source_writers_idle(repo, Duration::from_millis(100))
            })
            .unwrap(),
            true
        );
    }
}
