//! Read projections for the browser. They never mutate the event-sourced state
//! or redefine the persisted Snapshot/Execution schema.
use crate::model::{DirectRecovery, Event, EventKind, Execution, Snapshot};
use serde::Serialize;
use serde_json::{json, Value};
use ts_rs::TS;

#[cfg(test)]
mod metrics;
mod output_cursor;
pub(crate) mod graph;
pub(crate) mod workbench;
use workbench::{ComposerIndex, ComposerMode, Intervention, NodeCues, PendingWork, WorkbenchView};
pub(crate) use output_cursor::{BrowserBase, OutputCursor};

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "Execution")]
pub(crate) struct ExecutionMetadata<'a> {
    id: &'a str,
    node: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    merger_target: Option<&'a crate::model::MergerTarget>,
    #[ts(type = "number")]
    revision: usize,
    #[ts(type = "number")]
    attempt: usize,
    session_id: &'a str,
    worktree: &'a str,
    before: &'a str,
    after: &'a Option<String>,
    workspace_lineage: &'a Vec<String>,
    #[ts(type = "unknown")]
    input: &'a Option<crate::environment::CompositeResult>,
    #[ts(type = "unknown")]
    result: &'a Option<crate::environment::CompositeResult>,
    status: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    composer: Option<ComposerMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, inline)]
    failure_kind: Option<crate::model::FailureKind>,
    #[ts(type = "number")]
    started_at: u64,
    #[ts(type = "number | null")]
    completed_at: Option<u64>,
    output: &'static str,
    #[ts(type = "number")]
    output_bytes: usize,
    #[ts(type = "number | null")]
    pid: Option<u64>,
    #[ts(type = "ExecutionMetrics | null")]
    metrics: &'a Option<crate::model::ExecutionMetrics>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(type = "FileChangeSummary", optional)]
    file_changes: Option<Value>,
}

fn execution_metadata_with_status<'a>(
    execution: &'a Execution,
    status: &'a str,
) -> ExecutionMetadata<'a> {
    ExecutionMetadata {
        id: &execution.id,
        node: &execution.node,
        merger_target: execution.merger_target.as_ref(),
        revision: execution.revision,
        attempt: execution.attempt,
        session_id: &execution.session_id,
        worktree: &execution.worktree,
        before: &execution.before,
        after: &execution.after,
        workspace_lineage: &execution.workspace_lineage,
        input: &execution.input,
        result: &execution.result,
        status,
        composer: None,
        failure_kind: None,
        started_at: execution.started_at,
        completed_at: execution.completed_at,
        output: "",
        output_bytes: if execution.status == "running" {
            execution.output.len().max(execution.output_bytes)
        } else {
            execution.output_bytes
        },
        pid: execution.pid,
        metrics: &execution.metrics,
        file_changes: None,
    }
}

fn execution_metadata<'a>(
    execution: &'a Execution,
    failures: &std::collections::HashMap<&str, crate::model::FailureKind>,
    composers: &ComposerIndex<'_>,
    merger: bool,
) -> ExecutionMetadata<'a> {
    let failure = (execution.status == "failed").then(||
        failures.get(execution.id.as_str()).copied().unwrap_or(crate::model::FailureKind::Unknown));
    let status = if failure.is_some_and(crate::model::FailureKind::interrupted) {
        "paused"
    } else {
        &execution.status
    };
    let mut row = execution_metadata_with_status(execution, status);
    row.failure_kind = failure;
    row.composer = composers.mode(execution, status, merger);
    row
}

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "PlanningSummary")]
pub(crate) struct PlanningSummaryView<'a> {
    planning_id: &'a str,
    #[ts(type = "Record<string, PlanningRoleMetrics>")]
    roles: &'a std::collections::BTreeMap<String, crate::model::PlanningRoleMetrics>,
    total_planning_duration: f64,
    model_duration: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    status: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    error: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(type = "number", optional)]
    created_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    repository: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    worktree: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(type = "PlanRouteType", optional)]
    plan_type: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    goal: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    run_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    continued_from: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    literal_slash: Option<bool>,
}

/// The wire summary excludes delivery bindings and recovery flags owned by
/// the runtime, including on direct Planner reads and streaming failures.
pub(crate) fn planner_summary(summary: &crate::model::PlanningSummary) -> PlanningSummaryView<'_> {
    PlanningSummaryView {
        literal_slash: summary.literal_slash.then_some(true),
        ..planning_summary_view(summary, true)
    }
}

fn planning_summary_view<'a>(
    summary: &'a crate::model::PlanningSummary,
    include_goal: bool,
) -> PlanningSummaryView<'a> {
    PlanningSummaryView {
        planning_id: &summary.planning_id,
        roles: &summary.roles,
        total_planning_duration: summary.total_planning_duration,
        model_duration: summary.model_duration,
        status: summary.status.as_deref(),
        error: summary.error.as_deref(),
        created_at: summary.created_at,
        repository: summary.repository.as_deref(),
        worktree: summary.worktree.as_deref(),
        plan_type: summary.plan_type.as_deref(),
        goal: include_goal.then(|| summary.goal.as_deref()).flatten(),
        run_id: summary.run_id.as_deref(),
        continued_from: summary.continued_from.as_deref(),
        literal_slash: None,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PendingNodeMessageView<'a> {
    sequence: i64,
    instruction: &'a str,
    source_direct: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FeedbackContinuationView<'a> {
    anchor_execution_id: &'a str,
    target: &'a str,
    sender: bool,
    instruction: Option<&'a str>,
    dispatched: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NodeStateView<'a> {
    status: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pending_work: Option<PendingWork>,
    #[serde(skip_serializing_if = "Option::is_none")]
    intervention: Option<Intervention>,
    revision: usize,
    head: Option<&'a str>,
    instruction: &'a str,
    pending_messages: Vec<PendingNodeMessageView<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    edit_execution_id: Option<&'a str>,
    human_instruction: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    model_config: Option<&'a crate::model::RoleModelConfig>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    model_override: bool,
    continuation: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    source_direct_recovery: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    baseline_head: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    feedback_workspace: Option<&'a crate::model::FeedbackWorkspace>,
    #[serde(skip_serializing_if = "Option::is_none")]
    feedback_continuation: Option<FeedbackContinuationView<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<&'a crate::environment::CompositeResult>,
    error: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    failure_kind: Option<crate::model::FailureKind>,
    can_resume: bool,
}

#[derive(Serialize)]
#[serde(untagged)]
enum EventMetadata<'a> {
    Projected(Value),
    Finished {
        #[serde(rename = "type")]
        kind: &'static str,
        execution_id: &'a str,
        head: &'a str,
        sequence: i64,
        timestamp: u64,
    },
}

/// The browser reads the projected `graph`/`executions` fields, never the
/// durable graph, config or environment payloads embedded in a business event.
/// Re-sending them on every metadata poll only inflates the first-screen
/// response, so project heavy variants directly without serializing dropped
/// payloads (such as multi-MB graphs, base64 images, or execution transcripts).
fn metadata_event(event: &Event, include_planning_goal: bool) -> Value {
    let seq = event.sequence;
    let ts = event.timestamp;
    match &event.kind {
        // Keep the replacement payload in the Run. Reconnecting clients
        // claim its sequence, without downloading or re-uploading images.
        EventKind::PlannerConversationEdited {
            literal_slash, old_instruction, instruction, first_turn, selected_version,
            from_message_timestamp, from_occurrence, planner_cut,
        } => {
            let mut cut = json!(planner_cut.cut);
            cut["replacement"] = json!({
                "request_id": planner_cut.replacement.request_id,
                "planning_id": planner_cut.replacement.planning_id,
            });
            let mut value = json!({
                "type": "planner_conversation_edited", "sequence": seq, "timestamp": ts,
                "literal_slash": literal_slash, "first_turn": first_turn,
                "old_instruction": old_instruction, "instruction": instruction,
                "selected_version": selected_version, "from_message_timestamp": from_message_timestamp,
                "from_occurrence": from_occurrence,
                "planner_cut": cut,
            });
            value.as_object_mut().unwrap().retain(|_, v| !v.is_null());
            value
        }
        EventKind::NodeInputDeferred { execution_id, .. } => json!({
            "type": "node_input_deferred", "execution_id": execution_id,
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::NodeInputRetried { execution_id, .. } => json!({
            "type": "node_input_retried", "execution_id": execution_id,
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::MergerInputBound { execution_id, .. } => json!({
            "type": "merger_input_bound", "execution_id": execution_id,
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::NodeInputBound { execution_id, .. } => json!({
            "type": "node_input_bound", "execution_id": execution_id,
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::PlanningStarted {
            planning,
            plan_type,
            ..
        } => json!({
            "type": "planning_started",
            "planning": planning_summary_view(planning, include_planning_goal),
            "plan_type": plan_type,
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::PlanningFailed { planning } => json!({
            "type": "planning_failed",
            "planning": planning_summary_view(planning, include_planning_goal),
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::PlannerWorkspaceSelected { planning } => json!({
            "type": "planner_workspace_selected",
            "planning": planning_summary_view(planning, include_planning_goal),
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::PlannerReviewStarted { planning } => json!({
            "type": "planner_review_started",
            "planning": planning_summary_view(planning, include_planning_goal),
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::PlannerTurnProgress { planning } => json!({
            "type": "planner_turn_progress",
            "planning": planning_summary_view(planning, include_planning_goal),
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::PlannerReviewFinished {
            planning,
            approval_required,
        } => json!({
            "type": "planner_review_finished",
            "planning": planning_summary_view(planning, include_planning_goal),
            "approval_required": approval_required,
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::PlannerTurnAborted { planning } => json!({
            "type": "planner_turn_aborted",
            "planning": planning_summary_view(planning, include_planning_goal),
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::PlannerReviewProgress { .. } => json!({
            "type": "planner_review_progress",
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::PlannerPreviewProgress { .. } => json!({
            "type": "planner_preview_progress",
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::Created {
            planning_id,
            planning,
            ..
        } => {
            let mut obj = serde_json::Map::new();
            obj.insert("type".into(), json!("created"));
            if let Some(id) = planning_id {
                obj.insert("planning_id".into(), json!(id));
            }
            if let Some(summary) = planning {
                obj.insert(
                    "planning".into(),
                    json!(planning_summary_view(summary, include_planning_goal)),
                );
            }
            obj.insert("sequence".into(), json!(seq));
            obj.insert("timestamp".into(), json!(ts));
            Value::Object(obj)
        }
        EventKind::DraftEdited { invalidated, .. } => json!({
            "type": "draft_edited", "invalidated": invalidated,
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::GraphRevised {
            planning_id,
            planning,
            invalidated,
            source_head,
            ..
        } => {
            let mut obj = serde_json::Map::new();
            obj.insert("type".into(), json!("graph_revised"));
            obj.insert("planning_id".into(), json!(planning_id));
            obj.insert(
                "planning".into(),
                json!(planning_summary_view(planning, include_planning_goal)),
            );
            obj.insert("invalidated".into(), json!(invalidated));
            if let Some(head) = source_head {
                obj.insert("source_head".into(), json!(head));
            }
            obj.insert("sequence".into(), json!(seq));
            obj.insert("timestamp".into(), json!(ts));
            Value::Object(obj)
        }
        EventKind::ManualGraphRevised {
            invalidated,
            source_head,
            ..
        } => {
            let mut obj = serde_json::Map::new();
            obj.insert("type".into(), json!("manual_graph_revised"));
            obj.insert("invalidated".into(), json!(invalidated));
            if let Some(head) = source_head {
                obj.insert("source_head".into(), json!(head));
            }
            obj.insert("sequence".into(), json!(seq));
            obj.insert("timestamp".into(), json!(ts));
            Value::Object(obj)
        }
        EventKind::Started {
            execution,
            message_sequences,
            fresh_restart,
        } => {
            let mut obj = serde_json::Map::new();
            obj.insert("type".into(), json!("started"));
            obj.insert(
                "execution".into(),
                json!({ "id": execution.id, "node": execution.node }),
            );
            if let Some(seqs) = message_sequences {
                obj.insert("message_sequences".into(), json!(seqs));
            }
            if *fresh_restart {
                obj.insert("fresh_restart".into(), json!(true));
            }
            obj.insert("sequence".into(), json!(seq));
            obj.insert("timestamp".into(), json!(ts));
            Value::Object(obj)
        }
        EventKind::MergerStarted { execution } => json!({
            "type": "merger_started",
            "execution": { "id": execution.id, "node": execution.node, "mergerTarget": execution.merger_target },
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::QueueWithdrawalRecorded { request_id, node, scope, .. } => {
            let mut receipt = json!({
                "type": "queue_withdrawal_recorded",
                "request_id": request_id, "node": node,
                "sequence": seq, "timestamp": ts,
            });
            // Live withdrawals can share the same node, but cannot prove a
            // stopped draft. Expose its exact attempt, never its payload.
            if let crate::model::WithdrawalScope::RecoverStopped { execution_id } = scope {
                receipt["execution_id"] = json!(execution_id);
            }
            receipt
        }
        EventKind::EnvironmentInitialized { .. } => json!({
            "type": "environment_initialized",
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::ExecutionInputRecorded { execution_id, .. } => json!({
            "type": "execution_input_recorded",
            "execution_id": execution_id,
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::ExecutionResultRecorded { execution_id, .. } => json!({
            "type": "execution_result_recorded",
            "execution_id": execution_id,
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::ResultPublished { .. } => json!({
            "type": "result_published",
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::ResultExecutionStarted { args, .. } => {
            let mut obj = serde_json::Map::new();
            obj.insert("type".into(), json!("result_execution_started"));
            if !args.is_empty() {
                obj.insert("args".into(), json!(args));
            }
            obj.insert("sequence".into(), json!(seq));
            obj.insert("timestamp".into(), json!(ts));
            Value::Object(obj)
        }
        EventKind::ResultExecutionPrepared { .. } => json!({
            "type": "result_execution_prepared",
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::ResultExecutionFinished { .. } => json!({
            "type": "result_execution_finished",
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::NodeModelOverrideUpdated { node, .. } => json!({
            "type": "node_model_override_updated",
            "node": node,
            "sequence": seq, "timestamp": ts,
        }),
        EventKind::ConversationModelsUpdated { nodes, .. } => json!({
            "type": "conversation_models_updated",
            "nodes": nodes,
            "sequence": seq, "timestamp": ts,
        }),
        _ => {
            let Ok(mut value) = serde_json::to_value(event) else {
                return Value::Null;
            };
            let Some(object) = value.as_object_mut() else {
                return value;
            };
            if let Some(cut) = object.get_mut("session_cut").and_then(Value::as_object_mut) {
                cut.remove("marker");
            }
            for key in [
                "identity",
                "graph",
                "config",
                "goal",
                "input",
                "result",
                "descriptor",
                "files",
                "settings",
            ] {
                object.remove(key);
            }
            if !include_planning_goal {
                if let Some(planning) = object.get_mut("planning").and_then(Value::as_object_mut) {
                    planning.remove("goal");
                }
            }
            value
        }
    }
}

pub(crate) const CHECKPOINT_VERSION: u32 = 1;

/// The V1 config slot is shared on the wire. Its value belongs to the
/// opening mode and never pulls defaults from the other mode.
#[derive(Serialize)]
#[serde(untagged)]
enum RunConfigView<'a> {
    Direct(&'a crate::model::DirectConfig),
    Compile(&'a crate::model::Config),
}

fn run_config(state: &Snapshot) -> Option<RunConfigView<'_>> {
    if state.is_direct() {
        state.direct_config().map(RunConfigView::Direct)
    } else {
        state.mode.compile_view().config.as_ref().map(RunConfigView::Compile)
    }
}

/// Borrow the durable projection directly. Only nodes can contain attachment
/// blobs; the store can substitute their encoded representation independently.
pub(crate) struct Checkpoint<'a, N> {
    pub state: &'a Snapshot,
    pub nodes: N,
}

struct Attempts<'a>(&'a [Execution]);

impl Serialize for Attempts<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(self.0.iter().map(|e| execution_metadata_with_status(e, &e.status)))
    }
}

impl<N: Serialize> Serialize for Checkpoint<'_, N> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let state = self.state;
        let mut map = serializer.serialize_map(None)?;
        map.serialize_entry("formatVersion", &CHECKPOINT_VERSION)?;
        map.serialize_entry("standaloneExecutionIds", &state.mode.compile_view().standalone_execution_ids)?;
        let isolation = if state.is_direct() { Some(false) } else { state.mode.compile_view().isolated_workspaces };
        map.serialize_entry("isolatedWorkspaces", &isolation)?;
        map.serialize_entry("batchHandoff", &state.mode.compile_view().batch_handoff)?;
        map.serialize_entry("runId", &state.run_id)?;
        map.serialize_entry("title", &state.title)?;
        map.serialize_entry("entry", &state.entry)?;
        map.serialize_entry("planningId", &state.mode.compile_view().planning_id)?;
        map.serialize_entry("planning", &state.mode.compile_view().planning)?;
        map.serialize_entry("originalGoal", &state.original_goal)?;
        map.serialize_entry("graph", state.projected_graph().as_ref())?;
        map.serialize_entry("config", &run_config(state))?;
        map.serialize_entry("modelConfig", &state.model_config)?;
        map.serialize_entry("plan", state.projected_plan().as_ref())?;
        map.serialize_entry("nodes", &self.nodes)?;
        map.serialize_entry("executions", &Attempts(&state.executions))?;
        map.serialize_entry("mergers", &Attempts(&state.mode.compile_view().mergers))?;
        map.serialize_entry("supersededExecutionIds", &state.superseded_execution_ids)?;
        map.serialize_entry("publication", &state.mode.compile_view().publication)?;
        map.serialize_entry("events", &[] as &[Event])?;
        map.serialize_entry("paused", &state.paused)?;
        map.serialize_entry("stopRequested", &state.stop_requested)?;
        map.serialize_entry("executionStopRequests", &state.execution_stop_requests)?;
        map.serialize_entry("canResume", &state.recovery_hints().0)?;
        map.serialize_entry("phase", &state.phase)?;
        map.serialize_entry("base", &state.mode.compile_view().base)?;
        map.serialize_entry("latestSourceBase", &state.mode.compile_view().latest_source_base)?;
        map.serialize_entry("sourceBranch", &state.mode.compile_view().source_branch)?;
        map.serialize_entry("publishedHead", &state.mode.compile_view().published.head)?;
        map.serialize_entry("publishedHeads", &state.mode.compile_view().published.heads)?;
        map.serialize_entry("feedbackDependencies", &state.mode.compile_view().feedback.dependencies)?;
        map.serialize_entry("feedbackCounts", &state.mode.compile_view().feedback.counts)?;
        map.serialize_entry("pendingFeedback", &state.mode.compile_view().feedback.pending)?;
        map.serialize_entry("reviewGraph", &state.mode.compile_view().review_graph)?;
        map.serialize_entry("previewGraph", &state.mode.compile_view().preview_graph)?;
        map.serialize_entry("environmentPolicy", &state.mode.compile_view().environment_policy)?;
        map.serialize_entry("environmentBaseline", &state.mode.compile_view().environment_baseline)?;
        map.serialize_entry("publishedResult", &state.mode.compile_view().published.result)?;
        map.serialize_entry("resultExecution", &state.mode.compile_view().published.execution)?;
        map.serialize_entry("runMetrics", &state.run_metrics)?;
        map.end()
    }
}

#[cfg(test)]
pub(crate) fn checkpoint_projection(state: &Snapshot) -> Value {
    serde_json::to_value(Checkpoint { state, nodes: &state.nodes }).unwrap()
}

/// The decision cursor is the last event in *this* observation, not the
/// visible suffix, a later database watermark or the opaque poll version.
/// Empty Home uses cursor zero and the model's denied no_run actions.
#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
struct Decisions<'a> {
    #[ts(type = "number")]
    event_cursor: i64,
    activity_facts: crate::model::RunActivityFacts,
    workbench: WorkbenchView,
    capabilities: crate::capabilities::RunCapabilities<'a>,
    turn_outcome: crate::model::TurnOutcome<'a>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(type = "number", optional)]
    approval_sequence: Option<i64>,
    can_resume: bool,
    can_continue_planner: bool,
}

impl<'a> Decisions<'a> {
    fn capture(state: &'a Snapshot, view: crate::capabilities::RunProjection<'a>, cues: &NodeCues<'_>, recovery: Option<DirectRecovery>, graph_view: Option<graph::GraphView>) -> Self {
        Self {
            event_cursor: state.event_cursor(),
            activity_facts: view.activity,
            workbench: WorkbenchView::capture(state, &view, cues, recovery, graph_view),
            turn_outcome: state.turn_outcome(view.activity),
            approval_sequence: view.approval_sequence,
            can_resume: view.can_resume,
            can_continue_planner: view.capabilities.continue_planner.allowed,
            capabilities: view.capabilities,
        }
    }
}

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "Snapshot")]
pub(crate) struct SnapshotProjection<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "Pick<SnapshotPollResponse, 'version' | 'activity'>")]
    observation: Option<Value>,
    run_id: &'a str,
    original_goal: &'a str,
    #[serde(flatten)]
    decisions: Decisions<'a>,
    #[ts(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    isolated_workspaces: Option<bool>,
    #[ts(type = "{ recoveryExecutionIds: string[]; consumers: string[] } | null", optional)]
    batch_handoff: Option<&'a crate::model::BatchHandoff>,
    #[ts(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    planning_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(type = "PlanningSummary | null", optional)]
    planning: Option<PlanningSummaryView<'a>>,
    #[ts(type = "Graph")]
    graph: &'a crate::model::Graph,
    #[ts(type = "Config | DirectConfig | null")]
    config: Option<RunConfigView<'a>>,
    #[ts(type = "ConversationModelConfig | null", optional)]
    model_config: Option<&'a crate::model::RunModelConfig>,
    #[ts(type = "Plan | null")]
    plan: Option<&'a crate::model::Plan>,
    #[ts(type = "Record<string, NodeState>")]
    nodes: std::collections::BTreeMap<&'a str, NodeStateView<'a>>,
    executions: Vec<ExecutionMetadata<'a>>,
    #[ts(optional)]
    mergers: Option<Vec<ExecutionMetadata<'a>>>,
    #[ts(optional)]
    superseded_execution_ids: Option<&'a Vec<String>>,
    #[ts(type = "Publication | null", optional)]
    publication: Option<&'a crate::model::Publication>,
    #[ts(type = "GraphEvent[]")]
    events: Vec<EventMetadata<'a>>,
    #[ts(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    planner_history: Option<crate::model::PlannerHistoryFacts>,
    #[ts(optional)]
    execution_history: Option<crate::model::ExecutionHistoryFacts>,
    #[ts(optional)]
    delivery_facts: Option<crate::model::DeliveryFacts>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    approved: Option<bool>,
    paused: bool,
    phase: crate::model::RunPhase,
    base: &'a str,
    #[ts(type = "Record<string, number>")]
    feedback_counts: &'a std::collections::BTreeMap<String, usize>,
    #[ts(skip)]
    environment_policy: &'a Option<String>,
    #[ts(skip)]
    environment_baseline: &'a Option<crate::environment::CompositeResult>,
    #[ts(skip)]
    published_result: &'a Option<crate::environment::ResultDescriptor>,
    #[ts(type = "{ status: string } | null", optional)]
    result_execution: Option<&'a crate::model::ResultExecution>,
    #[ts(type = "RunMetrics | null", optional)]
    run_metrics: Option<&'a crate::model::RunMetrics>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(type = "'serial' | 'graph'", optional)]
    plan_type: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    file_changes_omitted: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(type = "FileChangeSummary", optional)]
    file_changes: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    stop_requested: Option<bool>,
}

/// Full reads retain the unabridged event payloads, output and workspace
/// evidence used by local tools. Never persist these browser decisions, or
/// derive them by decoding a checkpoint (which has no event prefix).
pub(crate) fn snapshot_wire(state: &Snapshot, metadata: bool) -> Result<Value, String> {
    if metadata { snapshot_metadata(state) } else { full_snapshot(state, None) }
}

/// Full and diagnostic reads share a public mode projection. Only storage
/// can see the durable authority and the command instance used for replay.
pub(crate) fn project_entry(state: &Snapshot, wire: &mut Value) {
    let row = wire.as_object_mut().expect("serialized snapshot");
    row.remove("entry");
    if state.is_direct() {
        row.insert("config".into(), json!(run_config(state)));
        row.insert("graph".into(), json!(state.projected_graph()));
        row.insert("plan".into(), json!(state.projected_plan()));
        row.remove("isolatedWorkspaces");
    }
    if let Some(mode) = state.plan_type() {
        row.insert("planType".into(), json!(mode));
    }
    if let crate::model::RunEntry::Compile { approved } = state.entry {
        row.insert("approved".into(), json!(approved));
    }
    if let Some(events) = row.get_mut("events").and_then(Value::as_array_mut) {
        for event in events.iter_mut().filter_map(Value::as_object_mut) {
            event.remove("identity");
        }
    }
}

pub(crate) fn full_snapshot(state: &Snapshot, recovery: Option<DirectRecovery>) -> Result<Value, String> {
    #[derive(Serialize)]
    struct Full<'a> {
        #[serde(flatten)]
        state: &'a Snapshot,
        #[serde(flatten)]
        decisions: Decisions<'a>,
    }
    let mut view = state.run_projection();
    let resumable = std::mem::take(&mut view.resumable);
    let cues = NodeCues::new(state);
    let mut full = serde_json::to_value(Full {
        state,
        decisions: Decisions::capture(state, view, &cues, recovery,
            graph::GraphView::capture(state, &state.mode.compile_view().graph, state.mode.compile_view().plan.as_ref())),
    }).map_err(|e| e.to_string())?;
    project_entry(state, &mut full);
    let composers = ComposerIndex::new(state);
    for (name, node) in &state.nodes {
        let row = &mut full["nodes"][name];
        let status = cues.status(name, node);
        if let Some(work) = cues.pending(name, status) {
            row["pendingWork"] = json!(work);
        }
        if let Some(mode) = cues.intervention(status) {
            row["intervention"] = json!(mode);
        }
        row["canResume"] = resumable.contains(name).into();
        if let Some(kind) = node.failure() {
            row["failureKind"] = json!(kind);
        }
    }
    let failures = state.events.iter().filter_map(execution_failure).collect();
    for (key, items) in [("executions", &state.executions), ("mergers", &state.mode.compile_view().mergers)] {
        let rows = full[key].as_array_mut().ok_or("Missing execution collection")?;
        for (row, execution) in rows.iter_mut().zip(items) {
            let mut projected = execution_metadata(execution, &failures, &composers, key == "mergers");
            // Full diagnostic reads retain the raw status and inline log.
            // Use the wire serializer for the remaining fields, including
            // absent PID/metrics and historical typed failure evidence.
            projected.status = &execution.status;
            let output = row["output"].take();
            *row = serde_json::to_value(projected).map_err(|e| e.to_string())?;
            row["output"] = output;
        }
    }
    Ok(full)
}

fn execution_failure(event: &Event) -> Option<(&str, crate::model::FailureKind)> {
    match &event.kind {
        EventKind::Failed { execution_id: Some(id), error, .. }
        | EventKind::MergerFailed { execution_id: id, error, .. } => Some((id.as_str(), error.kind())),
        _ => None,
    }
}

pub fn snapshot_metadata(state: &Snapshot) -> Result<Value, String> {
    metadata_with_recovery(state, None)
}

pub(crate) fn metadata_with_recovery(state: &Snapshot, recovery: Option<DirectRecovery>) -> Result<Value, String> {
    // Keep only the latest goal per attempt.
    let mut failures = std::collections::HashMap::new();
    let mut goals = std::collections::HashMap::new();
    for event in &state.events {
        if let Some((id, kind)) = execution_failure(event) {
            failures.insert(id, kind);
        }
        if let Some(plan) = event.planning_summary().filter(|p| p.goal.is_some()) {
            goals.insert(plan.planning_id.as_str(), event.sequence);
        }
    }
    let mut deliveries = crate::model::DeliveryProjection::new(state);
    let mut branch = state.initial_conversation();
    let mut previous_graph: Option<&crate::model::Graph> = None;
    let mut events = Vec::new();
    for event in &state.events {
        if !deliveries.read(event) || matches!(event.kind, EventKind::Output { .. }) {
            continue;
        }
        branch.observe(event);
        events.push(match &event.kind {
            EventKind::SteersWithdrawn { execution_id, message_sequences } => {
                let sequences: Vec<_> = message_sequences.iter().filter(|&&seq|
                    seq < event.sequence && deliveries.withdrawn(execution_id, seq)).collect();
                EventMetadata::Projected(json!({
                    "type": "steers_withdrawn", "execution_id": execution_id,
                    "message_sequences": sequences, "sequence": event.sequence, "timestamp": event.timestamp,
                }))
            }
            EventKind::Finished {
                execution_id, head, ..
            } => EventMetadata::Finished {
                kind: "finished",
                execution_id,
                head,
                sequence: event.sequence,
                timestamp: event.timestamp,
            },
            _ => {
                let goal = event.planning_summary().is_some_and(|plan|
                    goals.get(plan.planning_id.as_str()) == Some(&event.sequence));
                let mut value = metadata_event(event, goal);
                // Invalidation preserves pending input. Removal retires the
                // entire conversation, even if the name is re-used later.
                if let EventKind::Created { graph, .. }
                | EventKind::GraphRevised { graph: Some(graph), .. }
                | EventKind::ManualGraphRevised { graph, .. }
                | EventKind::DraftEdited { graph, .. } = &event.kind {
                    if let Some(old) = previous_graph.replace(graph) {
                        let ids: std::collections::HashSet<_> = graph.nodes.iter().map(|n| &n.id).collect();
                        let removed: Vec<_> = old.nodes.iter().map(|n| &n.id).filter(|id| !ids.contains(id)).collect();
                        if !removed.is_empty() {
                            value["removed_nodes"] = json!(removed);
                        }
                    }
                }
                EventMetadata::Projected(value)
            }
        });
    }
    let view = state.run_projection();
    let cues = NodeCues::new(state);
    let composers = ComposerIndex::new(state);
    let nodes = state
        .nodes
        .iter()
        .map(|(name, node)| {
            let status = cues.status(name, node);
            let view = NodeStateView {
                status: status.as_str(),
                pending_work: cues.pending(name, status),
                intervention: cues.intervention(status),
                revision: node.revision,
                head: node.head.as_deref(),
                instruction: &node.instruction,
                // Browser projections read user images from events; omitting
                // internal recovery/queue image copies avoids serializing large
                // base64 payloads on every snapshot poll.
                pending_messages: node
                    .pending_messages
                    .iter()
                    .map(|msg| PendingNodeMessageView {
                        sequence: msg.sequence,
                        instruction: &msg.instruction,
                        source_direct: msg.source_direct,
                    })
                    .collect(),
                edit_execution_id: node.turn.edit_execution_id(),
                human_instruction: node.turn.human_instruction(),
                model_config: node.model_config.as_ref(),
                model_override: node.model_override,
                continuation: node.turn.continuation(),
                source_direct_recovery: node.turn.standalone(),
                baseline_head: node.baseline_head.as_deref(),
                feedback_workspace: node.feedback_workspace.as_ref(),
                feedback_continuation: node.turn.feedback_continuation().map(|fc| {
                    FeedbackContinuationView {
                        anchor_execution_id: &fc.anchor_execution_id,
                        target: &fc.target,
                        sender: fc.sender,
                        instruction: fc.instruction.as_deref(),
                        dispatched: fc.dispatched,
                    }
                }),
                result: node.result.as_ref(),
                error: node.error.as_deref(),
                failure_kind: node.failure(),
                can_resume: view.resumable.contains(name),
            };
            (name.as_str(), view)
        })
        .collect();
    let executions = state
        .executions
        .iter()
        .map(|execution| execution_metadata(execution, &failures, &composers, false))
        .collect();
    // Compile previews can replace only the displayed topology. Direct's
    // single visible slot comes from its opening, without invoking a compiler.
    let preview = if state.is_direct() {
        None
    } else {
        state.mode.compile_view().review_graph.as_ref().or_else(|| {
            state.mode.compile_view().preview_graph.as_ref().filter(|_| !state.has_live_work())
        })
    };
    let (effective_graph, effective_plan) = match preview {
        Some(graph) => (
            std::borrow::Cow::Borrowed(graph),
            std::borrow::Cow::Borrowed(state.mode.compile_view().preview_plan.get_or_init(|| crate::compiler::compile(graph, false).ok())),
        ),
        None => (state.projected_graph(), state.projected_plan()),
    };
    let planning = state.current_planning().map(planner_summary);
    serde_json::to_value(SnapshotProjection {
        observation: None,
        run_id: &state.run_id,
        original_goal: &state.original_goal,
        decisions: Decisions::capture(state, view, &cues, recovery,
            graph::GraphView::capture(state, effective_graph.as_ref(), effective_plan.as_ref().as_ref())),
        title: state.title.as_deref(),
        isolated_workspaces: state.mode.compile_view().isolated_workspaces.filter(|_| !state.is_direct()),
        batch_handoff: state.mode.compile_view().batch_handoff.as_ref(),
        planning_id: state.current_planning_id(),
        planning,
        graph: effective_graph.as_ref(),
        config: run_config(state),
        model_config: state.model_config.as_ref(),
        plan: effective_plan.as_ref().as_ref(),
        nodes,
        executions,
        mergers: Some(state.mode.compile_view().mergers.iter().map(|e| execution_metadata(e, &failures, &composers, true)).collect()),
        superseded_execution_ids: Some(&state.superseded_execution_ids),
        publication: state.mode.compile_view().publication.as_ref(),
        events,
        planner_history: matches!(state.entry, crate::model::RunEntry::Compile { .. }).then(|| branch.planner.facts(state)),
        execution_history: Some(branch.executions.facts(state)),
        delivery_facts: Some(deliveries.finish(state)),
        approved: match state.entry {
            crate::model::RunEntry::Compile { approved } => Some(approved),
            _ => None,
        },
        paused: state.paused,
        phase: state.phase,
        base: &state.mode.compile_view().base,
        feedback_counts: &state.mode.compile_view().feedback.counts,
        environment_policy: &state.mode.compile_view().environment_policy,
        environment_baseline: &state.mode.compile_view().environment_baseline,
        published_result: &state.mode.compile_view().published.result,
        result_execution: state.mode.compile_view().published.execution.as_ref(),
        run_metrics: state.run_metrics.as_ref(),
        plan_type: state.plan_type(),
        // File changes are read on demand through `get_file_changes`: a
        // build-heavy Run can hold tens of thousands of paths, and the first
        // screen only shows a collapsed trigger. Mark the omission so the
        // browser knows to fetch instead of reading a stale empty summary.
        file_changes_omitted: (!state.run_id.is_empty()).then_some(true),
        file_changes: None,
        stop_requested: state.stop_requested.then_some(true),
    })
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Event, EventKind, ExecutionFailure, FailureKind, Graph, PlanningSummary};

    #[test]
    fn direct_opening_is_visible_without_authority_or_private_submission_data() {
        use crate::model::{apply, DirectOrigin, InputAction, InputIdentity};
        let mut state = Snapshot { run_id: "direct-view".into(), ..Default::default() };
        let images = json!([
            {"type":"image", "mimeType":"image/png", "data":"YWJj"},
            {"type":"image", "mimeType":"image/png", "data":"ZGVm"},
        ]);
        apply(&mut state, &Event {
            sequence: 1,
            timestamp: 1,
            kind: EventKind::DirectOpened {
                goal: String::new(),
                config: serde_json::from_value(json!({"repository":"/project","model":"test/model"})).unwrap(),
                origin: DirectOrigin::HomePrompt,
                images: Some(serde_json::from_value(images.clone()).unwrap()),
                literal_slash: false,
            },
        });
        apply(&mut state, &Event {
            sequence: 2,
            timestamp: 2,
            kind: EventKind::Paused { paused: true },
        });
        apply(&mut state, &Event {
            sequence: 3,
            timestamp: 3,
            kind: EventKind::NodeMessaged {
                node: "task".into(), instruction: "queued".into(), literal_slash: false,
                request_id: Some("receipt".into()), images: None, queued: true,
                identity: Some(InputIdentity {
                    branch_sequence: Some(2),
                    ..InputIdentity::fixture(InputAction::Intervene)
                }),
            },
        });
        assert!(serde_json::to_value(&state.events[2]).unwrap()["identity"].is_object());
        assert!(state.mode.compile_view().config.is_none() && state.mode.compile_view().graph.nodes.is_empty() && state.mode.compile_view().plan.is_none());
        assert_eq!(state.repository(), Some("/project"));
        let checkpoint = checkpoint_projection(&state);
        assert_eq!(checkpoint["graph"], json!({"nodes":[{"id":"task","task":""}],"edges":[]}));
        assert_eq!(checkpoint["plan"]["executionBatches"], json!([["task"]]));
        assert_eq!(checkpoint["config"], json!(state.direct_config()));
        let mut trace = json!(&state);
        project_entry(&state, &mut trace);
        for key in ["graph", "plan", "config"] {
            assert_eq!(trace[key], checkpoint[key], "{key}");
        }
        for metadata in [false, true] {
            let cold = snapshot_wire(&state, metadata).unwrap();
            assert_eq!(cold["planType"], "serial");
            for key in ["graph", "plan", "config"] {
                assert_eq!(cold[key], checkpoint[key], "{key}");
            }
            for key in ["approved", "approvalSequence", "entry", "direct", "planningId", "planning", "plannerHistory"] {
                assert!(cold.get(key).is_none(), "unexpected {key}");
            }
            assert_eq!(cold["events"][0]["type"], "direct_opened");
            for index in 0..2 {
                assert_eq!(cold["events"][0]["images"][index]["data"], images[index]["data"]);
            }
            assert!(cold["events"][2].get("identity").is_none());
            assert_eq!(cold["workbench"]["directRecovery"]["action"], "wait");
            assert_eq!(cold["workbench"]["directRecovery"]["recoverySequence"], 3);
            let hint = Some(DirectRecovery {
                action: crate::model::DirectRecoveryAction::New, reason: "host_lost".into(),
                execution_id: None, recovery_sequence: 3,
            });
            let live = if metadata { metadata_with_recovery(&state, hint) } else { full_snapshot(&state, hint) }.unwrap();
            assert_eq!(live["workbench"]["directRecovery"]["action"], "new");
            assert_eq!(cold["eventCursor"], live["eventCursor"]);
        }
        assert!(checkpoint.get("workbench").is_none());
        assert!(state.mode.compile_view().config.is_none() && state.mode.compile_view().graph.nodes.is_empty() && state.mode.compile_view().plan.is_none());
    }

    #[test]
    fn batched_recovery_matches_individual_checks_for_mixed_nodes_and_mergers() {
        let mut state = Snapshot {
            run_id: "recovery-projection".into(),
            lifecycle: crate::model::RunState::fixture("needs_attention", true),
            ..Default::default()
        };
        for index in 0..64 {
            let name = format!("node-{index}");
            let status = match index % 4 {
                0 => "running",
                1 => "failed",
                2 => "blocked",
                _ => "completed",
            };
            state.mode.compile_mut().graph.nodes.push(crate::model::Node {
                isolated_workspace: None,
                id: name.clone(),
                task: name.clone(),
            });
            state.nodes.insert(
                name.clone(),
                crate::model::NodeState {
                    status: status.into(),
                    ..Default::default()
                },
            );
            state.executions.push(serde_json::from_value(json!({
                "id":format!("exec-{index}"),"node":name,"revision":1,"attempt":1,
                "sessionId":name,"worktree":format!("/work/{index}"),"before":"","after":null,
                "status":if status == "blocked" { "failed" } else { status },
                "startedAt":1,"completedAt":2,"output":"","outputBytes":if status == "blocked" { 0 } else { 1 }
            })).unwrap());
            if status == "blocked" {
                let error = format!("blocked-{index}");
                state.nodes.get_mut(&name).unwrap().error = Some(error.clone());
                if index % 3 == 0 {
                    state.events.push(Event {
                        sequence: state.events.len() as i64 + 1,
                        timestamp: 1,
                        kind: EventKind::Prepared {
                            execution_id: format!("exec-{index}"),
                            head: "head".into(),
                        },
                    });
                }
                state.events.push(Event {
                    sequence: state.events.len() as i64 + 1,
                    timestamp: 2,
                    kind: EventKind::Failed {
                        node: name.clone(),
                        execution_id: Some(format!("exec-{index}")),
                        error: "different preparation error".into(),
                        output_bytes: 0,
                        metrics: None,
                    },
                });
                state.events.push(Event {
                    sequence: state.events.len() as i64 + 1,
                    timestamp: 2,
                    kind: EventKind::Blocked {
                        node: name.clone(),
                        error: error.into(),
                    },
                });
            }
            if index > 0 {
                state.mode.compile_mut().graph.edges.push(
                    serde_json::from_value(
                        json!({"from":format!("node-{}",index-1),"to":name,"feedback":false}),
                    )
                    .unwrap(),
                );
            }
        }
        state.superseded_execution_ids.push("exec-5".into());
        let mut merger = state.executions[1].clone();
        merger.id = "merge".into();
        merger.node = "merge:node-9".into();
        merger.merger_target = Some(crate::model::MergerTarget::Node("node-9".into()));
        merger.status = "running".into();
        state.mode.compile_mut().mergers.push(merger);
        let managed_config: crate::model::Config = serde_json::from_value(json!({
            "repository":"/work", "model":"test/model", "maxParallel":1,
            "environment":{"mode":"native", "platform":"test", "arch":"test", "scopes":[],
                "layout":"fixed", "launch":{"entry":"/bin/bash", "path":[], "shell":"/bin/bash"}, "baseline":[]}
        })).unwrap();
        for managed in [false, true] {
            state.mode.compile_mut().config = managed.then(|| managed_config.clone());
            for phase in [
                "running",
                "needs_attention",
                "completed",
                "publishing",
                "paused",
            ] {
                for isolated in [None, Some(false), Some(true)] {
                    for paused in [false, true] {
                        state.phase = phase.into();
                        state.mode.compile_mut().isolated_workspaces = isolated;
                        state.paused = paused;
                        let (run_hint, batched) = state.recovery_hints();
                        assert_eq!(run_hint, state.can_resume());
                        for name in state.nodes.keys() {
                            assert_eq!(batched.contains(name), state.can_resume_node(name),
                                "{name}: {phase}, isolated={isolated:?}, paused={paused}, managed={managed}");
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn indexed_recovery_preserves_preparation_session_and_merger_failure_evidence() {
        let mut state = Snapshot {
            run_id: "recovery".into(),
            lifecycle: crate::model::RunState::fixture("needs_attention", true),
            ..Default::default()
        };
        state.mode.compile_mut().graph.nodes.push(crate::model::Node {
            isolated_workspace: None,
            id: "task".into(),
            task: "test".into(),
        });
        state.nodes.insert(
            "task".into(),
            crate::model::NodeState {
                status: "blocked".into(),
                error: Some("Workspace composition blocked: Merger failed: conflict".into()),
                ..Default::default()
            },
        );
        let execution: crate::model::Execution = serde_json::from_value(json!({
            "id":"attempt","node":"task","revision":1,"attempt":1,"sessionId":"session",
            "worktree":"/work","before":"","after":null,"status":"failed",
            "startedAt":1,"completedAt":2,"output":"","outputBytes":0
        }))
        .unwrap();
        let mut merger = execution.clone();
        merger.id = "merge-attempt".into();
        merger.node = "merge:task".into();
        merger.merger_target = Some(crate::model::MergerTarget::Node("task".into()));
        state.executions.push(execution);
        state.mode.compile_mut().mergers.push(merger);
        let check = |state: &Snapshot| {
            let (run, nodes) = state.recovery_hints();
            assert_eq!(run, state.can_resume());
            for name in state.nodes.keys() {
                assert_eq!(nodes.contains(name), state.can_resume_node(name));
            }
        };
        // A familiar diagnostic and even a failed merger row cannot substitute
        // for a terminal event. The actual observation works in any language.
        assert!(!state.node_has_own_blocked_failure("task"));
        assert!(state.resumable_nodes().is_empty());
        state.events.push(Event {
            sequence: 1,
            timestamp: 0,
            kind: EventKind::MergerFailed {
                execution_id: "merge-attempt".into(),
                error: "conflict".into(),
                output_bytes: 0,
                metrics: None,
            },
        });
        state.nodes.get_mut("task").unwrap().error = Some("合并未完成".into());
        check(&state);
        assert!(state.node_has_own_blocked_failure("task"));
        assert!(state.resumable_nodes().contains("task"));
        state.mode.compile_mut().mergers[0].revision = 2;
        assert!(!state.node_has_own_blocked_failure("task"));
        state.mode.compile_mut().mergers[0].revision = 1;
        state.events.push(Event {
            sequence: 2,
            timestamp: 1,
            kind: EventKind::Prepared {
                execution_id: "attempt".into(),
                head: "head".into(),
            },
        });
        check(&state);
        assert!(state.resumable_nodes().is_empty());
        // Session-open failures remain preparation-only even after Prepared.
        state.events.push(Event {
            sequence: 3,
            timestamp: 2,
            kind: EventKind::Failed {
                node: "task".into(),
                execution_id: Some("attempt".into()),
                error: ExecutionFailure::new(FailureKind::SessionStart, "会话不存在"),
                output_bytes: 0,
                metrics: None,
            },
        });
        check(&state);
        assert!(state.resumable_nodes().contains("task"));
        // Only the newest failure explains the current preparation state.
        state.events.push(Event {
            sequence: 4,
            timestamp: 3,
            kind: EventKind::Failed {
                node: "task".into(),
                execution_id: Some("attempt".into()),
                error: "ordinary error".into(),
                output_bytes: 0,
                metrics: None,
            },
        });
        check(&state);
        assert!(state.resumable_nodes().is_empty());
        state.superseded_execution_ids.push("attempt".into());
        check(&state);
        assert!(state.resumable_nodes().is_empty());
    }

    #[test]
    fn large_failed_graph_projects_recovery_without_per_card_global_rescans() {
        let count = 2000;
        let mut state = Snapshot {
            run_id: "large-recovery".into(),
            lifecycle: crate::model::RunState::fixture("needs_attention", true),
            ..Default::default()
        };
        for index in 0..count {
            let name = format!("task-{index}");
            state.mode.compile_mut().graph.nodes.push(crate::model::Node {
                isolated_workspace: None,
                id: name.clone(),
                task: name.clone(),
            });
            let blocked = index % 2 == 0;
            state.nodes.insert(
                name.clone(),
                crate::model::NodeState {
                    status: if blocked { "blocked" } else { "failed" }.into(),
                    error: blocked.then(|| "preparation failed".into()),
                    ..Default::default()
                },
            );
            if blocked {
                state.events.push(Event {
                    sequence: state.events.len() as i64 + 1,
                    timestamp: 1,
                    kind: EventKind::Failed {
                        node: name.clone(),
                        execution_id: Some(name.clone()),
                        error: ExecutionFailure::new(FailureKind::WorkspaceConflict, "preparation failed"),
                        output_bytes: 0,
                        metrics: None,
                    },
                });
                state.events.push(Event {
                    sequence: state.events.len() as i64 + 1,
                    timestamp: 1,
                    kind: EventKind::Blocked {
                        node: name.clone(),
                        error: ExecutionFailure::new(FailureKind::WorkspaceConflict, "preparation failed"),
                    },
                });
            }
            state.executions.push(serde_json::from_value(json!({
                "id":name,"node":name,"revision":1,"attempt":1,"sessionId":name,
                "worktree":"/work","before":"","after":null,"status":"failed",
                "startedAt":1,"completedAt":2,"output":"","outputBytes":if blocked { 0 } else { 1 }
            })).unwrap());
        }
        let metadata = snapshot_metadata(&state).unwrap();
        assert_eq!(metadata["nodes"].as_object().unwrap().len(), count);
        assert!(metadata["nodes"]
            .as_object()
            .unwrap()
            .values()
            .all(|node| node["canResume"] == true));
        assert_eq!(metadata["canResume"], true);
        // A run-wide Continue may clear the pause, but node-specific Continue
        // must still respect it even when both hints share the same indexes.
        state.paused = true;
        let paused = snapshot_metadata(&state).unwrap();
        assert_eq!(paused["canResume"], true);
        let paused_nodes = paused["nodes"].as_object().unwrap();
        assert_eq!(paused_nodes.len(), count);
        assert!(paused_nodes.values().all(|node| node["canResume"] == false));
    }

    #[test]
    fn file_change_metadata_exposes_counts_for_the_browser() {
        use crate::model::{Event, EventKind};

        let mut state = Snapshot {
            run_id: "changes-run".into(),
            ..Snapshot::default()
        };
        state.events.push(Event {
            sequence: 1,
            timestamp: 1,
            kind: EventKind::Paused { paused: false },
        });
        state.executions.push(crate::model::Execution {
            merger_target: None,
            id: "exec".into(),
            node: "worker".into(),
            revision: 1,
            attempt: 1,
            session_id: "session".into(),
            worktree: "/repo".into(),
            before: String::new(),
            workspace_lineage: vec![],
            after: None,
            input: None,
            result: None,
            status: "completed".into(),
            output: String::new(),
            output_bytes: 0,
            pid: None,
            started_at: 1,
            completed_at: Some(2),
            metrics: None,
        });
        let jsonl = [
            r#"{"type":"tool_execution_start","toolCallId":"t","toolName":"edit","args":{"path":"src/a.ts","edits":[{"oldText":"old","newText":"new"}]}}"#,
            r#"{"type":"tool_execution_end","toolCallId":"t","toolName":"edit","isError":false}"#,
        ].join("
");
        crate::file_changes::update_from_log_text(
            "changes-run",
            "exec",
            Some(&crate::model::Actor::Task("worker".into())),
            "/repo",
            "/repo",
            &jsonl,
            false,
            true,
        );

        let projected = snapshot_metadata(&state).unwrap();
        assert_eq!(projected["fileChangesOmitted"], true);
        assert!(projected.get("fileChanges").is_none());
        assert!(projected["executions"][0].get("fileChanges").is_none());
        // Counts remain available through the on-demand projection.
        let changes = crate::file_changes::get_cached_run_changes(&state).unwrap();
        let value = serde_json::to_value(crate::file_changes::cap_summary_files(
            changes,
            crate::file_changes::MAX_DISPLAYED_FILE_CHANGES,
        ))
        .unwrap();
        assert_eq!(value["totalFiles"], 1);
        assert_eq!(value["files"][0]["path"], "src/a.ts");
        assert_eq!(value["files"][0]["additions"], 1);
        assert_eq!(value["files"][0]["deletions"], 1);
        assert!(value["files"][0].get("diff").is_none());
        crate::file_changes::invalidate_run("changes-run");
    }

    #[test]
    fn metadata_filters_large_outputs_without_changing_event_schema() {
        let mut state = Snapshot::default();
        state.events.push(Event {
            sequence: 1,
            timestamp: 42,
            kind: EventKind::Finished {
                execution_id: "worker".into(),
                head: "abc".into(),
                output: "large output".repeat(1000),
                output_bytes: 0,
                metrics: None,
            },
        });
        state.events.push(Event {
            sequence: 2,
            timestamp: 43,
            kind: EventKind::Output {
                execution_id: "worker".into(),
                text: "secret".into(),
            },
        });
        state.events.push(Event {
            sequence: 3,
            timestamp: 44,
            kind: EventKind::Paused { paused: true },
        });
        state.executions.push(Execution {
            merger_target: None,
            id: "worker".into(),
            node: "n".into(),
            revision: 1,
            attempt: 1,
            session_id: "s".into(),
            worktree: String::new(),
            before: String::new(),
            workspace_lineage: vec![],
            after: None,
            status: "running".into(),
            started_at: 42,
            input: None,
            result: None,
            completed_at: None,
            metrics: None,
            output_bytes: 0,
            pid: Some(123),
            output: "{\"type\":\"pi_n_process_started\",\"pid\":123,\"cwd\":\"x\"}\nsecret"
                .into(),
        });
        let metadata = snapshot_metadata(&state).unwrap();
        assert_eq!(
            metadata["events"],
            json!([
                {"type":"finished", "execution_id":"worker", "head":"abc", "sequence":1, "timestamp":42},
                {"type":"paused", "paused":true, "sequence":3, "timestamp":44}
            ])
        );
        assert_eq!(metadata["executions"][0]["pid"], 123);
        assert_eq!(metadata["executions"][0]["output"], "");
        assert_eq!(
            metadata["executions"][0]["outputBytes"],
            state.executions[0].output.len()
        );
    }

    #[test]
    fn metadata_events_drop_durable_payloads_but_keep_conversation_fields() {
        let mut state = Snapshot {
            run_id: "trim-run".into(),
            ..Snapshot::default()
        };
        state.events.push(Event {
            sequence: 1,
            timestamp: 1,
            kind: EventKind::Started {
                execution: Execution {
                    merger_target: None,
                    id: "worker".into(),
                    node: "task".into(),
                    revision: 1,
                    attempt: 1,
                    session_id: "s".into(),
                    worktree: "/repo".into(),
                    before: String::new(),
                    workspace_lineage: vec!["/repo".into()],
                    after: None,
                    input: None,
                    result: None,
                    status: "completed".into(),
                    started_at: 1,
                    completed_at: Some(2),
                    metrics: None,
                    output_bytes: 0,
                    pid: None,
                    output: "secret".into(),
                },
                message_sequences: Some(vec![1]),
                fresh_restart: false,
            },
        });
        state.events.push(Event {
            sequence: 2,
            timestamp: 2,
            kind: EventKind::GraphRevised {
                graph: Some(Graph {
                    nodes: vec![],
                    edges: vec![],
                }),
                planning_id: "plan".into(),
                planning: PlanningSummary::default(),
                invalidated: vec![],
                source_head: None,
            },
        });
        let metadata = snapshot_metadata(&state).unwrap();
        let events = metadata["events"].as_array().unwrap();
        // The browser needs the Execution identity, not its worktree/output.
        assert_eq!(
            events[0]["execution"],
            json!({"id": "worker", "node": "task"})
        );
        assert_eq!(events[0]["message_sequences"], json!([1]));
        // The projected `graph`/`config` fields carry these; the event copy is redundant.
        assert!(events[1].get("graph").is_none());
        assert!(events[1].get("config").is_none());
        assert_eq!(events[1]["planning_id"], "plan");
        assert!(events[1]["planning"].is_object());
    }

    #[test]
    fn metadata_omits_recovery_input_without_mutating_durable_events() {
        let event = Event {
            sequence: 1,
            timestamp: 42,
            kind: EventKind::NodeInputBound {
                node: "task".into(),
                turn_id: uuid::Uuid::new_v4(),
                channel: crate::model::NodeChannel::User,
                execution_id: "worker".into(),
                replay_of: None,
                session_bytes: None,
                instruction: "complete recovery input".into(),
                literal_slash: false,
                images: Some(vec![crate::model::ImageAttachment {
                    r#type: "image".into(),
                    mime_type: "image/png".into(),
                    data: "a".repeat(8192),
                    name: None,
                    original_path: None,
                }]),
            },
        };
        let durable = serde_json::to_value(&event).unwrap();
        let state = Snapshot {
            events: vec![event],
            ..Default::default()
        };
        let metadata = snapshot_metadata(&state).unwrap();
        assert_eq!(
            metadata["events"],
            json!([{
                "type": "node_input_bound", "execution_id": "worker", "sequence": 1, "timestamp": 42,
            }])
        );
        assert_eq!(serde_json::to_value(&state.events[0]).unwrap(), durable);
        assert_eq!(durable["instruction"], "complete recovery input");
        assert_eq!(durable["images"][0]["data"].as_str().unwrap().len(), 8192);
    }

    #[test]
    fn metadata_caps_large_change_lists_but_keeps_true_totals() {
        use crate::file_changes::{FileChangeItem, FileChangeSummary};
        let files = (0..120)
            .map(|index| FileChangeItem {
                path: format!("UI/.next/standalone/node_modules/pkg-{index}.js"),
                old_path: None,
                status: if index % 40 == 0 {
                    "added".into()
                } else {
                    "modified".into()
                },
                additions: index,
                deletions: 0,
                is_running: false,
                owners: vec![],
                execution_ids: vec![],
                source: Some("git".into()),
                content_version: None,
            })
            .collect::<Vec<_>>();
        let summary = FileChangeSummary::from_files(files, false, None);
        let capped = crate::file_changes::cap_summary_files(
            summary,
            crate::file_changes::MAX_DISPLAYED_FILE_CHANGES,
        );
        let projected = serde_json::to_value(&capped).unwrap();
        assert_eq!(projected["totalFiles"], 120);
        assert_eq!(
            projected["files"].as_array().unwrap().len(),
            crate::file_changes::MAX_DISPLAYED_FILE_CHANGES
        );
        // Within a tier, retain path order rather than ranking by line count.
        assert_eq!(projected["files"][0]["path"], "UI/.next/standalone/node_modules/pkg-0.js");
    }

    #[test]
    fn planner_preview_graph_is_display_only_and_cleared_by_its_turn() {
        let draft = Graph {
            nodes: vec![crate::model::Node {
                isolated_workspace: None,
                id: "one".into(),
                task: "Do one".into(),
            }],
            edges: vec![],
        };
        let mut state = Snapshot::default();
        crate::model::apply(
            &mut state,
            &Event {
                sequence: 1,
                timestamp: 1,
                kind: EventKind::PlannerPreviewProgress {
                    graph: draft.clone(),
                },
            },
        );
        // Accepted edits preview before the turn commits, and a reload replays
        // them from the checkpoint/event log instead of waiting for the commit.
        assert_eq!(state.mode.compile_view().preview_graph, Some(draft.clone()));
        assert_eq!(
            state.mode.compile_view().graph.nodes.len(),
            0,
            "the committed graph stays unchanged"
        );
        let metadata = snapshot_metadata(&state).unwrap();
        assert_eq!(metadata["graph"], serde_json::to_value(&draft).unwrap());
        assert_eq!(metadata["plan"]["executionBatches"], json!([["one"]]));
        assert_eq!(
            checkpoint_projection(&state)["previewGraph"],
            serde_json::to_value(&draft).unwrap()
        );

        // Live work keeps owning the displayed topology; provisional edits
        // must never pass for a running graph.
        state.nodes.insert(
            "one".into(),
            crate::model::NodeState {
                status: "running".into(),
                ..Default::default()
            },
        );
        assert_eq!(
            snapshot_metadata(&state).unwrap()["graph"],
            json!(state.mode.compile_view().graph)
        );
        state.nodes.get_mut("one").unwrap().status = "waiting".into();
        assert_eq!(
            snapshot_metadata(&state).unwrap()["graph"],
            serde_json::to_value(&draft).unwrap()
        );

        // A failed or aborted turn restores the committed topology.
        crate::model::apply(
            &mut state,
            &Event {
                sequence: 2,
                timestamp: 2,
                kind: EventKind::PlannerTurnAborted {
                    planning: PlanningSummary::default(),
                },
            },
        );
        assert_eq!(state.mode.compile_view().preview_graph, None);
        assert_eq!(
            snapshot_metadata(&state).unwrap()["graph"],
            json!(state.mode.compile_view().graph)
        );
    }

    #[test]
    fn running_node_merger_projects_its_target_node_as_waiting() {
        let mut state = Snapshot::default();
        state.nodes.insert(
            "join".into(),
            crate::model::NodeState {
                status: "running".into(),
                revision: 1,
                ..Default::default()
            },
        );
        state.nodes.insert(
            "blocked_node".into(),
            crate::model::NodeState {
                status: "blocked".into(),
                revision: 1,
                ..Default::default()
            },
        );
        state.mode.compile_mut().mergers.push(Execution {
            merger_target: Some(crate::model::MergerTarget::Node("join".into())),
            id: "merger-running".into(),
            node: "merge:join".into(),
            revision: 1,
            attempt: 1,
            session_id: "merger-running".into(),
            worktree: "/worktrees/join".into(),
            before: "base".into(),
            workspace_lineage: vec![],
            after: None,
            input: None,
            result: None,
            status: "running".into(),
            output: String::new(),
            output_bytes: 0,
            pid: None,
            started_at: 1,
            completed_at: None,
            metrics: None,
        });
        state.mode.compile_mut().mergers.push(Execution {
            merger_target: Some(crate::model::MergerTarget::Node("blocked_node".into())),
            id: "merger-retry".into(),
            node: "merge:blocked_node".into(),
            revision: 1,
            attempt: 2,
            session_id: "merger-retry".into(),
            worktree: "/worktrees/blocked".into(),
            before: "base".into(),
            workspace_lineage: vec![],
            after: None,
            input: None,
            result: None,
            status: "running".into(),
            output: String::new(),
            output_bytes: 0,
            pid: None,
            started_at: 2,
            completed_at: None,
            metrics: None,
        });

        let metadata = snapshot_metadata(&state).unwrap();
        assert_eq!(metadata["nodes"]["join"]["status"], json!("waiting"));
        assert_eq!(
            metadata["nodes"]["blocked_node"]["status"],
            json!("blocked")
        );

        // Once the merger completes, the target node returns to running.
        state.mode.compile_mut().mergers[0].status = "completed".into();
        state.mode.compile_mut().mergers[0].completed_at = Some(3);
        let settled = snapshot_metadata(&state).unwrap();
        assert_eq!(settled["nodes"]["join"]["status"], json!("running"));
    }

    #[test]
    fn browser_planning_summary_preserves_current_fields_without_copying_them_to_history() {
        let mut planning = PlanningSummary {
            run_id: Some("owner".into()),
            planning_id: "turn".into(),
            plan_type: Some("graph".into()),
            status: Some("running".into()),
            goal: Some("/inspect".into()),
            worktree: Some("project".into()),
            continued_from: Some("interrupted".into()),
            ..Default::default()
        };
        for enabled in [false, true] {
            planning.literal_slash = enabled;
            let state = Snapshot {
                mode: crate::model::CompileState {
                    planning_id: Some("turn".into()),
                    planning: Some(planning.clone()),
                    ..Default::default()
                }.into(),
                run_id: "owner".into(),
                ..Default::default()
            };
            let current = snapshot_metadata(&state).unwrap();
            assert_eq!(current["planning"], serde_json::to_value(&planning).unwrap());
            let historical = serde_json::to_value(planning_summary_view(&planning, false)).unwrap();
            for key in ["literalSlash", "goal"] {
                assert!(historical.get(key).is_none(), "redundant {key}");
            }
            assert_eq!(historical["continuedFrom"], "interrupted");
        }
    }

    #[test]
    fn metadata_omits_redundant_event_goal_and_superseded_planning_goal() {
        let large_goal = "massive pasted log ".repeat(5_000);
        let planning = PlanningSummary {
            planning_id: "plan-1".into(),
            goal: Some(large_goal.clone()),
            ..Default::default()
        };
        let config: crate::model::Config = serde_json::from_value(json!({
            "repository": "/repo", "model": "test/model", "maxParallel": 1
        }))
        .unwrap();
        let mut state = Snapshot {
            mode: crate::model::CompileState {
                planning_id: Some("plan-1".into()),
                planning: Some(planning.clone()),
                graph: Graph::default(),
                ..Default::default()
            }.into(),
            run_id: "dedup-goal".into(),
            original_goal: large_goal.clone(),
            ..Default::default()
        };
        state.events.push(Event {
            sequence: 1,
            timestamp: 1,
            kind: EventKind::PlanningStarted {
                goal: large_goal.clone(),
                config: config.clone(),
                planning: planning.clone(),
                plan_type: Some("graph".into()),
            },
        });
        state.events.push(Event {
            sequence: 2,
            timestamp: 2,
            kind: EventKind::Created {
                goal: state.original_goal.clone(),
                graph: state.mode.compile_view().graph.clone(),
                config,
                planning_id: Some("plan-1".into()),
                planning: Some(planning.clone()),
            },
        });
        let metadata = snapshot_metadata(&state).unwrap();
        let events = metadata["events"].as_array().unwrap();
        assert!(events[0].get("goal").is_none());
        assert!(events[0]["planning"].get("goal").is_none());
        assert_eq!(events[0]["planning"]["planningId"], "plan-1");
        assert_eq!(events[1]["planning"]["goal"], large_goal);
        assert_eq!(metadata["originalGoal"], large_goal);
        assert!(metadata["graph"].get("originalGoal").is_none());
    }
}
