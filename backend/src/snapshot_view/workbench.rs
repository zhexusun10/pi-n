//! Workbench presentation policy, not a second scheduler. A cue can cover the
//! gap before dispatch; it never reserves a writer or authorizes a command.
//! Keep Planner-only statuses (such as awaiting_integration) out of this view.
use crate::capabilities::RunProjection;
use crate::compiler::DependencyIndex;
use crate::model::{DirectRecovery, DirectRecoveryAction, Execution, NodeState, RunPhase, Snapshot, TurnIntent};
use serde::Serialize;
use std::collections::HashSet;
use ts_rs::TS;

#[derive(Serialize, TS)]
#[serde(rename_all = "snake_case")]
enum GraphOverride {
    Paused,
    Pausing,
    Running,
    Merging,
}

#[derive(Serialize, TS)]
#[serde(rename_all = "snake_case")]
enum PublicationLabel {
    Publishing,
    Merging,
    Failed,
}

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkbenchView {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, inline)]
    direct_recovery: Option<DirectRecovery>,
    // With no override the graph displays the ordinary public Run phase.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, inline)]
    graph_override: Option<GraphOverride>,
    resuming_paused_work: bool,
    has_other_failures: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, inline)]
    publication: Option<PublicationLabel>,
    source_followup: bool,
    blocks_edits: bool,
}

impl WorkbenchView {
    pub(super) fn capture(
        state: &Snapshot, view: &RunProjection<'_>, cues: &NodeCues<'_>, recovery: Option<DirectRecovery>,
    ) -> Self {
        let phase = state.phase;
        let graph_override = if !phase.owns_publication()
            && (state.paused || view.capabilities.resume.allowed)
        {
            Some(if state.paused && view.activity.execution_running {
                GraphOverride::Pausing
            } else {
                GraphOverride::Paused
            })
        } else if phase == RunPhase::NeedsAttention
            && (view.capabilities.active || state.nodes.values().any(|node| node.status == "dirty"))
        {
            Some(
                if state
                    .mergers
                    .iter()
                    .any(|m| m.node == "merger" && m.status == "running")
                {
                    GraphOverride::Merging
                } else {
                    GraphOverride::Running
                },
            )
        } else {
            None
        };
        let resuming_paused_work = state.nodes.iter().any(|(name, node)| {
            let status = cues.status(name, node);
            status == "paused" || (state.paused && matches!(status, "waiting" | "dirty"))
        });
        let has_other_failures = state
            .nodes
            .values()
            .any(|node| matches!(node.visible_status(false), "failed" | "blocked"));
        let status = state.publication.as_ref().map(|p| p.status.as_str());
        let publication = if phase == RunPhase::PublicationFailed || status == Some("failed") {
            Some(PublicationLabel::Failed)
        } else if phase == RunPhase::Merging
            || status == Some("merging")
            || matches!(graph_override, Some(GraphOverride::Merging))
        {
            Some(PublicationLabel::Merging)
        } else if phase == RunPhase::Publishing || status == Some("publishing") {
            Some(PublicationLabel::Publishing)
        } else {
            None
        };
        // Replayed decisions establish logical eligibility only. A read
        // without the Runtime cannot promise a live Home or saved writer.
        let direct_recovery = state.is_direct().then(|| recovery.unwrap_or_else(|| {
            let pending = view.can_resume || view.resumable.contains("task") || state.paused;
            DirectRecovery {
                action: if pending { DirectRecoveryAction::Wait } else { DirectRecoveryAction::None },
                reason: if pending { "verification_pending" } else { "unavailable" }.into(),
                execution_id: state.latest_attempt("task").map(|e| e.id.clone()),
                recovery_sequence: state.event_cursor(),
            }
        }));
        Self {
            direct_recovery,
            graph_override,
            resuming_paused_work,
            has_other_failures,
            publication,
            source_followup: phase == RunPhase::Followup
                && !state
                    .graph
                    .nodes
                    .iter()
                    .any(|n| n.isolated_workspace.is_some()),
            blocks_edits: phase.owns_publication(),
        }
    }
}

#[derive(Serialize, TS)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ComposerMode {
    Steer,
    Continue,
    ReadOnly,
    Blocked,
}

/// Use collection identity, never the node name: a task can be named "merger".
/// The workbench intentionally makes completed mergers read-only even when
/// another client could open a new conversation in the delivered source.
pub(super) struct ComposerIndex<'a> {
    unavailable: HashSet<&'a str>,
}

impl<'a> ComposerIndex<'a> {
    pub(super) fn new(state: &'a Snapshot) -> Self {
        Self {
            unavailable: state
                .execution_stop_requests
                .iter()
                .chain(&state.superseded_execution_ids)
                .map(String::as_str)
                .collect(),
        }
    }

    pub(super) fn mode(
        &self,
        execution: &Execution,
        status: &str,
        merger: bool,
    ) -> Option<ComposerMode> {
        match status {
            "running"
                if execution.completed_at.is_none()
                    && !self.unavailable.contains(execution.id.as_str()) =>
            {
                Some(ComposerMode::Steer)
            }
            "running" => Some(ComposerMode::Blocked),
            "completed" if merger => Some(ComposerMode::ReadOnly),
            "failed" if merger => Some(ComposerMode::Continue),
            _ if merger => Some(ComposerMode::Blocked),
            _ => None,
        }
    }
}

#[derive(Serialize, TS)]
#[serde(rename_all = "snake_case")]
pub(crate) enum PendingWork {
    Dispatch,
    Initial,
}

#[derive(Serialize, TS)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Intervention {
    Start,
    Passive,
}

pub(super) struct NodeCues<'a> {
    state: &'a Snapshot,
    unready: std::collections::BTreeSet<&'a str>,
    composing: HashSet<&'a str>,
}

impl<'a> NodeCues<'a> {
    pub(super) fn new(state: &'a Snapshot) -> Self {
        let unready = if !state.paused && state.nodes.values().any(|n| n.status == "dirty") {
            state.unready_graph_inputs(&DependencyIndex::children(&state.graph))
        } else {
            Default::default()
        };
        let composing = state
            .mergers
            .iter()
            .filter(|m| m.status == "running")
            .filter_map(|m| m.node.strip_prefix("merge:"))
            .collect();
        Self {
            state,
            unready,
            composing,
        }
    }

    pub(super) fn status<'n>(&self, name: &str, node: &'n NodeState) -> &'n str {
        node.visible_status(self.composing.contains(name))
    }

    pub(super) fn pending(&self, name: &str, status: &str) -> Option<PendingWork> {
        let state = self.state;
        if state.paused {
            return None;
        }
        let direct = state.is_direct();
        if direct
            && matches!(state.phase, RunPhase::Running | RunPhase::Followup)
            && matches!(status, "waiting" | "dirty")
        {
            return Some(PendingWork::Dispatch);
        }
        let node = &state.nodes[name];
        if status != "dirty"
            || !state.execution_admitted()
            || (node.pending_intent() != TurnIntent::Standalone && self.unready.contains(name))
        {
            return None;
        }
        Some(
            if node.edit_execution_id.is_some() || !node.pending_messages.is_empty() {
                PendingWork::Dispatch
            } else {
                PendingWork::Initial
            },
        )
    }

    pub(super) fn intervention(&self, status: &str) -> Option<Intervention> {
        match status {
            "running" => None,
            "completed" | "failed" if !self.state.paused => Some(Intervention::Start),
            _ => Some(Intervention::Passive),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::RunState;
    use crate::snapshot_view::snapshot_wire;
    use serde_json::json;

    #[test]
    fn working_cues_share_scheduler_inputs_and_preserve_the_public_phase() {
        let mut state = Snapshot {
            run_id: "workbench".into(),
            lifecycle: RunState::fixture("needs_attention", true),
            graph: serde_json::from_value(json!({
                "nodes": [{"id":"a","task":"A"},{"id":"b","task":"B"},{"id":"c","task":"C"}],
                "edges": [{"from":"a","to":"b","feedback":false},{"from":"b","to":"c","feedback":false},
                          {"from":"c","to":"a","feedback":true}]
            })).unwrap(),
            ..Default::default()
        };
        for (id, status) in [("a", "dirty"), ("b", "completed"), ("c", "dirty")] {
            state.nodes.insert(
                id.into(),
                NodeState {
                    status: status.into(),
                    ..Default::default()
                },
            );
        }
        for metadata in [true, false] {
            let view = snapshot_wire(&state, metadata).unwrap();
            assert_eq!(view["phase"], "needs_attention");
            assert_eq!(view["workbench"]["graphOverride"], "running");
            assert_eq!(view["nodes"]["a"]["pendingWork"], "initial");
            assert_eq!(view["nodes"]["b"]["status"], "completed");
            assert!(view["nodes"]["c"].get("pendingWork").is_none());
        }
        let child = state.nodes.get_mut("c").unwrap();
        child.source_direct_recovery = true;
        child.edit_execution_id = Some("prior".into());
        assert_eq!(
            snapshot_wire(&state, true).unwrap()["nodes"]["c"]["pendingWork"],
            "dispatch"
        );
        state.lifecycle = RunState::fixture("paused", true);
        state.paused = true;
        let paused = snapshot_wire(&state, true).unwrap();
        assert!(paused["nodes"]["c"].get("pendingWork").is_none());
        assert_eq!(paused["workbench"]["resumingPausedWork"], true);
    }

    #[test]
    fn direct_dispatch_does_not_depend_on_compile_approval() {
        let mut state = Snapshot {
            run_id: "direct".into(),
            ..Default::default()
        };
        state.nodes.insert("task".into(), NodeState {
            status: "waiting".into(),
            ..Default::default()
        });
        for phase in ["running", "followup", "paused"] {
            state.lifecycle = RunState::direct_fixture(phase);
            let view = snapshot_wire(&state, true).unwrap();
            assert_eq!(view["nodes"]["task"]["pendingWork"].as_str(),
                (phase != "paused").then_some("dispatch"));
            assert_eq!(view["activityFacts"]["executionRunning"], false);
        }
    }

    #[test]
    fn composer_policy_is_role_specific_and_does_not_leak_into_storage() {
        let mut state = Snapshot {
            run_id: "inputs".into(),
            ..Default::default()
        };
        let writer: Execution = serde_json::from_value(json!({
            "id":"task","node":"merger","revision":1,"attempt":1,"sessionId":"s",
            "worktree":"/repo","before":"","after":null,"status":"completed",
            "startedAt":1,"completedAt":2,"output":"","outputBytes":0
        }))
        .unwrap();
        state.executions.push(writer.clone());
        state.mergers.push(Execution {
            id: "merge".into(),
            ..writer
        });
        for (status, mode) in [
            ("completed", "read_only"),
            ("failed", "continue"),
            ("running", "steer"),
        ] {
            state.mergers[0].status = status.into();
            if status == "running" {
                state.mergers[0].completed_at = None;
            }
            for metadata in [true, false] {
                let view = snapshot_wire(&state, metadata).unwrap();
                assert!(view["executions"][0].get("composer").is_none());
                assert_eq!(view["mergers"][0]["composer"], mode);
            }
        }
        state.execution_stop_requests.push("merge".into());
        assert_eq!(
            snapshot_wire(&state, true).unwrap()["mergers"][0]["composer"],
            "blocked"
        );
        let stored = serde_json::to_value(&state).unwrap();
        assert!(stored.get("workbench").is_none());
        assert!(stored["mergers"][0].get("composer").is_none());
    }
}
