//! Replay ordered run events into the authoritative snapshot.

use super::{
    append_live_output, feedback_key, FailureKind,
    BatchHandoff, Event, EventKind, NodeState, PendingNodeMessage, Publication, ResultExecution,
    Snapshot, TurnIntent,
};

pub fn apply(state: &mut Snapshot, event: &Event) {
    if apply_without_metrics(state, event) {
        state.rebuild_run_metrics();
    }
}

/// Apply one event to `state` without recomputing `state.run_metrics`.
/// Returns `true` when `state.run_metrics` may have changed and should be
/// recomputed once at the end of a batch or replay.
pub fn apply_without_metrics(state: &mut Snapshot, event: &Event) -> bool {
    let changed = project_event(state, event);
    if let Some(planning) = event.planning_summary() {
        state.record_planning_turn(planning);
    }
    // Streaming logs must never accumulate a second copy in business history.
    if !matches!(event.kind, EventKind::Output { .. }) {
        state.events.push(event.clone());
    }
    changed
}

/// Apply the state transition only. Read-only projections need neither a copy
/// of each event nor the per-turn accounting map. Full replay retains its own
/// events in order and rebuilds accounting once, including checkpoint history.
pub(crate) fn project_event(state: &mut Snapshot, event: &Event) -> bool {
    let changed = reduce_event(state, event);
    // A log-only append can leave the metrics unchanged. Keep the matching
    // context owners for both live accounting and display in that case.
    if changed {
        state.metric_context_index = None;
    }
    changed
}

fn reduce_event(state: &mut Snapshot, event: &Event) -> bool {
    // A worker can drain after an ancestor invalidated its inputs. Record
    // the attempt's terminal history, but never update the newer node or
    // select the old result for delivery. Replay must make the same decision.
    if let EventKind::Finished { execution_id, .. }
    | EventKind::Failed {
        execution_id: Some(execution_id),
        ..
    } = &event.kind
    {
        if !state.superseded_execution_ids.contains(execution_id)
            && state
                .executions
                .iter()
                .rev()
                .find(|e| e.id == *execution_id)
                .is_some_and(|execution| state.stale_node_attempt(execution))
        {
            state.superseded_execution_ids.push(execution_id.clone());
        }
    }
    match &event.kind {
        EventKind::PlanningStarted {
            goal,
            config,
            planning,
            plan_type,
        } => {
            state.original_goal = goal.clone();
            state.config = Some(config.clone());
            state.planning_id = Some(planning.planning_id.clone());
            state.planning = Some(planning.clone());
            state.plan_type = plan_type.clone();
            state.phase = "planning".into();
            state.preview_graph = None;
        }
        EventKind::PlannerWorkspaceSelected { planning }
        | EventKind::PlannerTurnProgress { planning } => {
            state.planning_id = Some(planning.planning_id.clone());
            state.planning = Some(planning.clone());
        }
        EventKind::PlannerReworkNoteInjected
        | EventKind::PlannerSteerSubmitted { .. }
        | EventKind::NodeSteerStatus { .. }
        | EventKind::PlannerSteerStatus { .. } => {}
        EventKind::PlannerWorkspaceRedirected { .. } => {}
        EventKind::PlannerWorkspaceSnapshotted {
            execution_id,
            head,
            result,
            invalidated,
            detached,
        } => {
            if let Some(execution) = state.executions.iter_mut().find(|e| e.id == *execution_id) {
                let old_head = execution.after.clone();
                execution.after = Some(head.clone());
                if let Some(result) = result {
                    execution.result = Some(result.clone());
                } else if let Some(result) = &mut execution.result {
                    result.code_ref = head.clone();
                }
                if !*detached {
                    let mut lineage = execution.workspace_lineage.clone();
                    lineage.push(execution.node.clone());
                    for name in lineage {
                        if let Some(node) = state.nodes.get_mut(&name) {
                            if node.status == "completed" && node.head == old_head {
                                node.head = Some(head.clone());
                                if let Some(result) = result {
                                    node.result = Some(result.clone());
                                } else if let Some(result) = &mut node.result {
                                    result.code_ref = head.clone();
                                }
                            }
                        }
                    }
                }
            }
            if !*detached {
                for name in invalidated {
                    let never_executed = !state
                        .executions
                        .iter()
                        .any(|execution| execution.node == *name);
                    if let Some(node) = state.nodes.get_mut(name) {
                        let unstarted = node.status == "waiting"
                            || (node.status == "blocked" && never_executed);
                        node.status = if unstarted { "waiting" } else { "dirty" }.into();
                        if !unstarted {
                            node.revision += 1;
                        }
                        node.head = None;
                        node.result = None;
                        node.error = None;
                        node.baseline_head = None;
                        node.invalidate_turn(name, &state.executions, &mut state.feedback_counts);
                    }
                }
                state.publication = None;
                // A resumed private Planner can produce files after the last
                // batch completed, even without changing the graph. Delivery
                // must run again; keeping `completed` would bypass the barrier.
                if state.isolated_workspaces.is_some()
                    && state.approved
                    && state.phase == "completed"
                    && !state.paused
                {
                    state.phase = "running".into();
                }
            }
        }
        EventKind::PlannerReviewStarted { planning } => {
            state.planning_id = Some(planning.planning_id.clone());
            state.planning = Some(planning.clone());
            state.review_graph = Some(state.graph.clone());
            state.preview_graph = None;
            state.phase = "planning".into();
        }
        EventKind::PlannerReviewProgress { graph } => {
            if state.review_graph.is_some() {
                state.review_graph = Some(graph.clone());
            }
        }
        EventKind::PlannerPreviewProgress { graph } => {
            state.preview_graph = Some(graph.clone());
        }
        EventKind::PlannerReviewFinished {
            planning,
            approval_required,
        } => {
            state.planning = Some(planning.clone());
            state.review_graph = None;
            if *approval_required {
                state.approved = false;
                state.paused = false;
                state.phase = "awaiting_approval".into();
            } else if state.stop_requested || state.paused {
                state.phase = "paused".into();
            } else if state.nodes.values().all(|node| node.status == "completed") {
                state.phase = "completed".into();
            } else {
                state.phase = "running".into();
            }
        }
        // History marker only: an aborted revision keeps the compiled graph
        // and phase, but the latest planning summary remains visible so the UI
        // can show the failed turn's workspace and status.
        EventKind::PlannerTurnAborted { planning } => {
            state.planning_id = Some(planning.planning_id.clone());
            state.planning = Some(planning.clone());
            // A preview that never commits must not outlive its turn.
            state.preview_graph = None;
        }
        EventKind::PlanningFailed { planning } => {
            state.planning = Some(planning.clone());
            state.phase = "planning_failed".into();
            state.preview_graph = None;
        }
        EventKind::Created {
            goal,
            graph,
            config,
            planning_id,
            planning,
        } => {
            // A Planner retry commits with Created and supersedes an earlier
            // Stop. Direct has no such retry: the Stop belongs to this opening.
            if state.plan_type.as_deref() != Some("serial") {
                state.stop_requested = false;
            }
            state.original_goal.clone_from(goal);
            state.dependency_scheduling = graph.planner_workspaces()
                || (graph.nodes.is_empty() && planning_id.is_some());
            state.graph = graph.clone();
            state.config = Some(config.clone());
            state.planning_id = planning_id.clone();
            state.planning = planning.clone();
            // The committed topology replaces the provisional draft.
            state.preview_graph = None;
            state.plan = crate::compiler::compile_for_creation(
                graph, planning.as_ref().and_then(|p| p.plan_type.as_deref()),
            ).ok();
            state.nodes = graph
                .nodes
                .iter()
                .map(|node| (node.id.clone(), NodeState::default()))
                .collect();
            state.phase = if graph.nodes.is_empty() {
                "completed"
            } else {
                "awaiting_approval"
            }
            .into();
        }
        EventKind::Routed { plan_type, images } => {
            state.plan_type = Some(plan_type.clone());
            if plan_type == "serial" {
                if let Some(imgs) = images.as_ref().filter(|imgs| !imgs.is_empty()) {
                    // Imported Direct branches have no Planner summary at Created.
                    if state.plan.is_none() {
                        state.plan = crate::compiler::compile_for_creation(&state.graph, Some(plan_type)).ok();
                    }
                    if let Some(node) = state.nodes.get_mut("task") {
                        node.instruction_images = Some(imgs.clone());
                    }
                }
            }
        }
        EventKind::WorkspaceIsolationSelected { isolated } => {
            state.isolated_workspaces = Some(*isolated);
        }
        EventKind::PrivateBatchSelected { nodes } => {
            // A legacy editor could clear a DAG and refill it without any
            // workspace choices. Respect a batch already bound by that host.
            if !nodes.is_empty() && !state.graph.planner_workspaces() {
                state.dependency_scheduling = false;
            }
            state.private_batch = nodes.clone();
            state.private_pipeline.clear();
        }
        EventKind::PrivateBatchExtended { nodes } => {
            for node in nodes {
                if !state.private_batch.contains(node) {
                    state.private_batch.push(node.clone());
                    state.private_pipeline.insert(node.clone());
                }
            }
        }
        EventKind::ExecutionBatchStarted {
            nodes, isolated, resumed
        } => {
            // Shared DAG passes always reuse the current source. A fresh
            // shared batch on an unmarked graph records the legacy policy.
            if !isolated && !resumed && !state.graph.planner_workspaces() {
                state.dependency_scheduling = false;
            }
            let followup = !nodes.is_empty()
                && nodes.iter().all(|name| {
                    state
                        .nodes
                        .get(name)
                        .is_some_and(|node| node.pending_intent() == TurnIntent::Standalone)
                });
            // A private follow-up still owes a write-back, but it does not
            // reopen the graph. Do not hide fresh work added by a revision.
            let standalone = followup && state.planner_workspaces() && state.only_standalone_work();
            state.isolated_workspaces = Some(*isolated);
            if *isolated
                || !followup
                || state
                    .publication
                    .as_ref()
                    .is_none_or(|p| p.status != "completed")
            {
                state.publication = None;
            }
            state.phase = if standalone { "followup" } else { "running" }.into();
        }
        EventKind::BatchHandoffRequested {
            recovery_execution_ids,
            consumers,
        } => {
            state.batch_handoff = Some(BatchHandoff {
                recovery_execution_ids: recovery_execution_ids.clone(),
                consumers: consumers.clone(),
            });
        }
        EventKind::Approved { base } => {
            state.approved = true;
            state.base = base.clone();
            if !base.is_empty() {
                state.latest_source_base = base.clone();
            }
            // Direct's automatic approval is not consent to undo an early
            // Stop. Persist the task as resumable without a running window.
            if state.plan_type.as_deref() == Some("serial") && state.stop_requested {
                state.paused = true;
                state.phase = "paused".into();
            } else {
                // Explicit approval of a stopped graph authorizes its review too.
                state.stop_requested = false;
                state.phase = "running".into();
            }
        }
        EventKind::GraphRevised {
            graph,
            planning_id,
            planning,
            invalidated,
            source_head,
        } => {
            state.stop_requested = false;
            state.planning_id = Some(planning_id.clone());
            state.planning = Some(planning.clone());
            state.apply_graph_revision(graph.as_ref(), invalidated, source_head.as_deref());
        }
        EventKind::ManualGraphRevised {
            graph,
            invalidated,
            source_head,
        } => {
            state.apply_graph_revision(Some(graph), invalidated, source_head.as_deref());
        }
        EventKind::NodeTaskUpdated { node, task } => {
            if let Some(target) = state.graph.nodes.iter_mut().find(|item| item.id == *node) {
                target.task = task.clone();
            }
            state.plan = crate::compiler::compile(&state.graph, true).ok();
        }
        EventKind::DraftEdited { graph, config, invalidated: Some(invalidated) } => {
            state.config = Some(config.clone());
            state.plan_type = Some("graph".into());
            state.apply_graph_revision(Some(graph), invalidated, None);
        }
        EventKind::DraftEdited { graph, config, invalidated: None } => {
            state.dependency_scheduling |= state.graph.planner_workspaces() || graph.planner_workspaces();
            state.graph = graph.clone();
            state.preview_graph = None;
            state.config = Some(config.clone());
            state.plan_type = Some("graph".into());
            state.plan = crate::compiler::compile(graph, true).ok();
            state.nodes = graph
                .nodes
                .iter()
                .map(|node| (node.id.clone(), NodeState::default()))
                .collect();
            state.phase = if graph.nodes.is_empty() {
                "completed"
            } else {
                "awaiting_approval"
            }
            .into();
            // Planning identity and conversation history stay with this Run.
        }
        EventKind::ConversationBranched { lineage, base_title, planner_history_bytes, .. } => {
            // A transfer creates a new Compile draft before it has either
            // a Planner attempt or a node to carry its workspace choice.
            state.dependency_scheduling |= planner_history_bytes.is_some();
            let prefix: String = lineage.iter().map(|p| format!("({})", p.ordinal)).collect();
            state.title = Some(format!("{prefix} {base_title}"));
        }
        EventKind::ConversationRenamed { title } => {
            let trimmed = title.trim();
            if !trimmed.is_empty() {
                state.title = Some(trimmed.to_string());
            }
        }
        EventKind::StopRequested => {
            state.stop_requested = true;
        }
        EventKind::ExecutionStopRequested { execution_ids } => {
            for id in execution_ids {
                if !state.execution_stop_requests.contains(id) {
                    state.execution_stop_requests.push(id.clone());
                }
            }
        }
        EventKind::WorkspaceDiskPaused { .. } | EventKind::DispatchPaused { .. } => {
            state.paused = true;
            state.phase = "paused".into();
        }
        EventKind::Paused { paused } => {
            state.paused = *paused;
            if !paused {
                state.stop_requested = false;
            }
            state.phase = if *paused { "paused" } else { "running" }.into();
        }
        EventKind::NodeModelOverrideUpdated { node, settings } => {
            if let Some(node) = state.nodes.get_mut(node) {
                node.model_config = Some(settings.clone());
                node.model_override = true;
                node.model_retry = Some(true);
            }
        }
        EventKind::ConversationModelsUpdated { settings, nodes } => {
            state.model_config = Some(settings.clone());
            let node_settings = settings.node_agent_settings();
            for name in nodes {
                let never_executed = !state
                    .executions
                    .iter()
                    .any(|execution| execution.node == *name);
                if let Some(node) = state.nodes.get_mut(name) {
                    // The event's explicit node list is selected by Runtime:
                    // an already-executed blocked node here is its own failed
                    // preparation, not a dependency blocked by another node.
                    let retry =
                        node.status == "failed" || (node.status == "blocked" && !never_executed);
                    if !node.model_override
                        && (retry
                            || (never_executed
                                && matches!(node.status.as_str(), "waiting" | "blocked" | "dirty")))
                    {
                        node.model_config = Some(node_settings.clone());
                        node.model_retry = Some(retry);
                    }
                }
            }
        }
        EventKind::RecoveryQueued {
            nodes,
            continuation_nodes,
            resume_failed,
            source_direct_nodes,
        } => {
            // Legacy batch events recorded only retries physically in source.
            // Recover the original turn when replaying a private retry.
            let legacy = !state.planner_workspaces() && !state.standalone_execution_ids.is_empty();
            for name in nodes {
                let pending_followup = state.node_has_pending_followup(name);
                let standalone = source_direct_nodes.contains(name)
                    || (legacy && continuation_nodes.contains(name)
                        && state.latest_attempt(name).is_some_and(|e| {
                            e.status == "failed" && state.is_standalone(e)
                        }));
                let Some(node) = state.nodes.get_mut(name) else {
                    continue;
                };
                if !matches!(node.status.as_str(), "failed" | "blocked") {
                    continue;
                }
                let admission = node.admission_blocked();
                let mut continuation = !pending_followup
                    && continuation_nodes.contains(name)
                    && (*resume_failed
                        || node.model_config.is_some()
                        || node.failure().is_some_and(FailureKind::resumable));
                // A failed multi-source repair has a queued user continuation
                // that duplicates the node instruction. Claim it so the retry
                // keeps the feedback batch input and cannot re-batch the text.
                if !admission
                    && pending_followup
                    && node.pending_messages.len() == 1
                    && node.human_instruction
                    && node.pending_messages[0].instruction == node.instruction
                    && node
                        .feedback_workspace
                        .as_ref()
                        .is_some_and(|input| !input.additional_sources.is_empty())
                {
                    node.pending_messages.clear();
                    continuation = true;
                }
                let has_previous_result = node.head.is_some()
                    || state.executions.iter().any(|execution| {
                        execution.node == *name
                            && execution.status == "completed"
                            && !state.superseded_execution_ids.contains(&execution.id)
                    });
                node.status = if has_previous_result {
                    "dirty"
                } else {
                    "waiting"
                }
                .into();
                node.error = None;
                node.failure_kind = None;
                // Admission did not claim a turn. Preserve its original input,
                // session mode and intent rather than resuming an older attempt.
                if !admission && node.edit_execution_id.is_none() {
                    node.continuation = continuation;
                    node.source_direct_recovery = standalone;
                }
            }
            // Recovery owns a scheduling pass as soon as it is queued. A
            // private preflight (or restart) can precede Started by minutes.
            // Never take the phase away from a concurrent write-back.
            if state.phase == "needs_attention" && !state.paused {
                state.phase = if state.planner_workspaces() && state.only_standalone_work() {
                    "followup"
                } else {
                    "running"
                }
                .into();
            }
        }
        EventKind::Rejected => {
            state.phase = "rejected".into();
            state.approved = false;
        }
        EventKind::Started {
            execution,
            message_sequences,
            fresh_restart,
        } => {
            let dag = state.planner_workspaces();
            let node = state.nodes.get_mut(&execution.node).unwrap();
            let standalone = node.claim_turn(message_sequences.as_deref(), dag) == TurnIntent::Standalone;
            node.feedback_was_completed = false;
            if standalone {
                state.standalone_execution_ids.insert(execution.id.clone());
            }
            if standalone
                && state.isolated_workspaces == Some(false)
                && !dag
            {
                state.phase = "followup".into();
            }
            // Refilling a private batch does not end the active Planner draft.
            // The committed graph remains authoritative for dispatch.
            if state.planning.as_ref().and_then(|turn| turn.status.as_deref()) != Some("running") {
                state.preview_graph = None;
            }
            node.edit_execution_id = None;
            node.failure_kind = None;
            node.continuation = false;
            if let Some(continuation) = &mut node.feedback_continuation {
                continuation.dispatched = true;
            }
            node.status = "running".into();
            node.error = None;
            if *fresh_restart {
                // A from-zero execution starts a new Pi session in this
                // workspace: the node's prior attempts belong to a dead
                // conversation lineage and no longer render as live history.
                let superseded: Vec<String> = state
                    .executions
                    .iter()
                    .filter(|prior| {
                        prior.node == execution.node
                            && prior.id != execution.id
                            && !state.superseded_execution_ids.contains(&prior.id)
                    })
                    .map(|prior| prior.id.clone())
                    .collect();
                state.superseded_execution_ids.extend(superseded);
            }
            state.executions.push(execution.clone());
            if state.phase == "needs_attention" {
                state.phase = if state.paused { "paused" } else { "running" }.into();
            }
            // A revision may have added consumers while a standalone turn
            // was failed. Release scheduler blocks, never a descendant's own
            // failure or workspace conflict, when that turn restarts.
            let legacy = !standalone && !state.planner_workspaces();
            for name in crate::compiler::downstream(&state.graph, &execution.node) {
                if name == execution.node {
                    continue;
                }
                if let Some(node) = state.nodes.get_mut(&name) {
                    // Even a failed repair can leave writes. Withdrawing a
                    // different ancestor's review cannot restore this input.
                    if dag && !standalone {
                        node.feedback_was_completed = false;
                    }
                    if node.dependency_blocked() || (legacy && node.status == "blocked") {
                        node.status = "waiting".into();
                        node.error = None;
                        node.failure_kind = None;
                    }
                }
            }
        }
        EventKind::SourceBranchBound { branch } => {
            state.source_branch.get_or_insert_with(|| branch.clone());
        }
        EventKind::SourceSnapshotted { head } => {
            if !head.is_empty() {
                state.latest_source_base = head.clone();
            }
        }
        EventKind::WorkspaceIsolationRequested
        | EventKind::SharedWorkspaceReviewRequested { .. }
        | EventKind::PlannerReviewRetryRequested { .. }
        | EventKind::NodeInputBound { .. }
        | EventKind::SteersWithdrawn { .. }
        | EventKind::MergerContinued { .. }
        | EventKind::QueueWithdrawalRecorded { .. } => {}
        EventKind::NodeMessaged { node, .. } => {
            // Passive input must not replace feedback/history directives,
            // bump a revision, revive blocked work, or unpause the Run.
            if let Some(message) = event.queued_node_message(node) {
                let node = state.nodes.get_mut(node).expect("validated message target");
                node.pending_messages.push(message);
            }
        }
        EventKind::Steered { .. } => {
            if state.phase == "needs_attention" {
                state.phase = if state.paused { "paused" } else { "running" }.into();
            }
        }
        EventKind::EnvironmentPolicyRequested => {
            if !state.approved
                && state.environment_policy.is_none()
                && state
                    .config
                    .as_ref()
                    .is_some_and(|config| config.environment.is_none())
            {
                state.environment_policy = Some("automatic-pending".into());
            }
        }
        EventKind::EnvironmentPolicyResolved { environment, .. } => {
            if (state.environment_policy.as_deref() == Some("automatic-pending") && !state.approved)
                || (state.isolated_workspaces.is_some()
                    && !state
                        .executions
                        .iter()
                        .any(|execution| execution.status == "running"))
            {
                if let Some(config) = state.config.as_mut() {
                    config.environment = environment.clone();
                    state.environment_policy = Some(
                        if environment.as_ref().is_some_and(|policy| policy.discovery) {
                            "automatic-lazy"
                        } else if environment.is_some() {
                            "automatic-managed"
                        } else {
                            "automatic-source-native"
                        }
                        .into(),
                    );
                }
            }
        }
        EventKind::EnvironmentInitialized { result } => {
            state.environment_baseline = Some(result.clone())
        }
        EventKind::ExecutionInputRecorded {
            execution_id,
            input,
        } => {
            if let Some(execution) = state.executions.iter_mut().find(|e| e.id == *execution_id) {
                if execution.input.is_none() {
                    execution.input = Some(input.clone());
                }
            }
        }
        EventKind::ExecutionResultRecorded {
            execution_id,
            result,
        } => {
            if let Some(execution) = state.executions.iter_mut().find(|e| e.id == *execution_id) {
                if execution.result.is_none() {
                    execution.result = Some(result.clone());
                }
            }
        }
        EventKind::ResultPublished { descriptor } => {
            state.published_result = Some(descriptor.clone())
        }
        EventKind::ResultExecutionStarted { input, args } => {
            if !state
                .result_execution
                .as_ref()
                .is_some_and(|e| e.status == "running")
            {
                state.result_execution = Some(ResultExecution {
                    input: input.clone(),
                    args: args.clone(),
                    result: None,
                    status: "running".into(),
                    error: None,
                });
                state.phase = "launching_result".into();
            }
        }
        EventKind::ResultExecutionPrepared { input } => {
            if let Some(execution) = state
                .result_execution
                .as_mut()
                .filter(|e| e.status == "running" && e.input.generation == input.generation)
            {
                execution.input = input.clone();
            }
        }
        EventKind::ResultExecutionFailed { generation, error } => {
            if let Some(execution) = state
                .result_execution
                .as_mut()
                .filter(|e| e.input.generation == *generation && e.status == "running")
            {
                execution.status = "failed".into();
                execution.error = Some(error.clone());
                state.phase = "needs_attention".into();
                state.paused = true;
            }
        }
        EventKind::ResultExecutionFinished { descriptor } => {
            if state.result_execution.as_ref().is_some_and(|e| {
                e.input.generation == descriptor.result.generation && e.status == "running"
            }) {
                if let Some(execution) = &mut state.result_execution {
                    execution.status = "completed".into();
                    execution.result = Some(descriptor.result.clone());
                }
                for node in state.nodes.values_mut().filter(|node| {
                    node.status == "completed"
                        && node
                            .result
                            .as_ref()
                            .is_some_and(|r| r.layout.as_deref() == Some(&descriptor.workspace))
                }) {
                    node.head = Some(descriptor.result.code_ref.clone());
                    node.result = Some(descriptor.result.clone());
                }
                state.published_result = Some(descriptor.clone());
                state.publication = None;
                state.phase = "running".into();
                state.paused = false;
            }
        }
        EventKind::Output { execution_id, text } => {
            return state
                .executions
                .iter_mut()
                .chain(state.mergers.iter_mut())
                .find(|item| item.id == *execution_id)
                .is_some_and(|execution| append_live_output(execution, text));
        }
        EventKind::Prepared { execution_id, head } => {
            if let Some(execution) = state
                .executions
                .iter_mut()
                .find(|item| item.id == *execution_id)
            {
                execution.before = head.clone();
            }
        }
        EventKind::Finished {
            execution_id,
            head,
            output,
            output_bytes,
            metrics,
        } => {
            let superseded = state.superseded_execution_ids.contains(execution_id);
            let completed = state
                .executions
                .iter_mut()
                .chain(state.mergers.iter_mut())
                .find(|item| item.id == *execution_id)
                .map(|execution| {
                    let node_name = execution.node.clone();
                    let lineage = execution.workspace_lineage.clone();
                    execution.settle_terminal(
                        "completed",
                        Some(head.clone()),
                        event.timestamp,
                        Some(output),
                        *output_bytes,
                        metrics.clone(),
                    );
                    (node_name, lineage, execution.result.clone())
                });
            if let Some((node_name, lineage, result)) = completed {
                if !superseded {
                    // Shared writers return no commit. Two empty heads cannot
                    // prove that an in-graph edit left downstream inputs intact.
                    // Standalone post-delivery turns have no baseline at all.
                    let changed = state
                        .nodes
                        .get(&node_name)
                        .and_then(|node| node.baseline_head.as_deref())
                        .is_some_and(|baseline| {
                            baseline != head.as_str()
                                || (head.is_empty() && state.planner_workspaces())
                        });
                    let dependents: Vec<String> =
                        if changed && !state.nodes[&node_name].shared_workspace {
                            crate::compiler::downstream(&state.graph, &node_name)
                                .into_iter()
                                .filter(|name| name != &node_name)
                                .collect()
                        } else {
                            Vec::new()
                        };
                    state.record_feedback_dependencies(&node_name, head);
                    if let Some(node) = state.nodes.get_mut(&node_name) {
                        node.status = "completed".into();
                        node.head = Some(head.clone());
                        node.result = result.clone();
                        node.instruction_images = None;
                        node.baseline_head = None;
                        node.shared_workspace = false;
                        node.feedback_workspace = None;
                        node.clear_feedback_inputs();
                        node.feedback_continuation = None;
                    }
                    // A downstream execution on the inherited workspace advances
                    // the live result for every node represented by that workspace.
                    // This is metadata-only: their conversations and task results
                    // remain intact, and no dependent node needs to run again.
                    for inherited in lineage.into_iter().filter(|name| name != &node_name) {
                        if let Some(node) = state.nodes.get_mut(&inherited) {
                            if node.status == "completed" {
                                node.head = Some(head.clone());
                                node.result = result.clone();
                            }
                        }
                    }
                    // A follow-up that changed the result makes every descendant
                    // recompute from it. Unrelated branches stay valid.
                    for name in dependents {
                        let never_executed = !state
                            .executions
                            .iter()
                            .any(|execution| execution.node == name);
                        if let Some(node) = state.nodes.get_mut(&name) {
                            let unstarted = node.status == "waiting"
                                || (node.status == "blocked" && never_executed);
                            node.status = if unstarted { "waiting" } else { "dirty" }.into();
                            node.error = None;
                            node.head = None;
                            node.result = None;
                            node.baseline_head = None;
                            node.invalidate_turn(&name, &state.executions, &mut state.feedback_counts);
                            if !unstarted {
                                node.revision += 1;
                            }
                        }
                    }
                    // An independent private follow-up may finish while a
                    // source handoff is running or awaiting explicit retry.
                    if changed && state.batch_handoff.is_none() {
                        state.publication = None;
                    }
                    // A request accepted while this writer was still active is
                    // for the next execution, never part of the finished one.
                    let node = state.nodes.get_mut(&node_name).unwrap();
                    if let Some(message) = node.pending_messages.first() {
                        node.status = "dirty".into();
                        node.baseline_head = (!message.source_direct).then(|| head.clone());
                        node.human_instruction = true;
                        node.instruction = message.instruction.clone();
                        node.instruction_images = message.images.clone();
                        node.shared_workspace = message.shared_workspace;
                        if message.source_direct && state.isolated_workspaces == Some(false) {
                            state.phase = "followup".into();
                        }
                    }
                }
            }
        }
        EventKind::Failed {
            node,
            execution_id,
            error,
            output_bytes,
            metrics,
        } => {
            let superseded = execution_id
                .as_ref()
                .is_some_and(|id| state.superseded_execution_ids.contains(id));
            if !superseded {
                let node = state.nodes.get_mut(node).unwrap();
                // Keep baseline_head through failure and recovery. Only a
                // successful retry can tell whether descendants must rerun.
                node.status = "failed".into();
                node.failure_kind = Some(error.kind());
                node.error = Some(error.as_str().into());
            }
            if let Some(execution) = state
                .executions
                .iter_mut()
                .chain(state.mergers.iter_mut())
                .find(|item| Some(&item.id) == execution_id.as_ref())
            {
                execution.settle_terminal(
                    "failed",
                    None,
                    event.timestamp,
                    None,
                    *output_bytes,
                    metrics.clone(),
                );
            }
            // A later preparation-only retry must never resurrect messages
            // from an earlier attempt that reached the model.
            if !superseded && !state.nodes[node].feedback_claims.is_empty() {
                // The current Failed event is appended after projection.
                let unstarted = error.input_pending || state.executions.iter().rev()
                    .find(|e| Some(&e.id) == execution_id.as_ref())
                    .is_some_and(|e| {
                        e.pid.is_none() && e.output_bytes == 0
                            && (error.kind() == FailureKind::SessionStart
                                || state.execution_is_preparation_only(e))
                    });
                if !unstarted {
                    state.nodes.get_mut(node).unwrap().feedback_claims.clear();
                }
            }
        }
        EventKind::Blocked { node, error } => {
            // An old environment-selection error carried the underlying
            // cause, not Admission. Require a matching private dispatch that
            // never reached Started. A bare Unknown, a prior attempt or a
            // Merger conflict does not confer permission to continue.
            let current = &state.nodes[node];
            let admission = matches!(error.kind(), FailureKind::Unknown | FailureKind::WorkspaceConflict)
                && matches!(current.status.as_str(), "waiting" | "dirty")
                && current.edit_execution_id.is_none()
                && state.environment_baseline.is_some()
                && state.config.as_ref().is_some_and(|c| c.environment.is_some())
                && state.events.iter().rev().find_map(|event| match &event.kind {
                    EventKind::ExecutionBatchStarted { nodes, isolated, .. } =>
                        Some(*isolated && nodes.contains(node)),
                    EventKind::SourceSnapshotted { .. } | EventKind::SourceBranchBound { .. }
                    | EventKind::NodeInputBound { .. } | EventKind::FeedbackContinuationQueued { .. } => None,
                    EventKind::Started { execution, .. } if &execution.node != node => None,
                    EventKind::Blocked { node: other, .. } if other != node => None,
                    _ => Some(false),
                }) == Some(true);
            let node = state.nodes.get_mut(node).unwrap();
            node.status = "blocked".into();
            node.failure_kind = Some(if admission { FailureKind::Admission } else { error.kind() });
            node.error = Some(error.as_str().into());
        }
        EventKind::WorkspaceResolved {
            execution_id,
            head,
            nodes,
        } => {
            let execution = state
                .executions
                .iter_mut()
                .find(|item| item.id == *execution_id)
                .unwrap();
            execution.status = "resolved".into();
            execution.completed_at = Some(event.timestamp);
            let target = execution.node.clone();
            for name in nodes {
                let never_executed = !state
                    .executions
                    .iter()
                    .any(|execution| execution.node == *name);
                let node = state.nodes.get_mut(name).unwrap();
                let unstarted = name != &target
                    && (node.status == "waiting" || (node.status == "blocked" && never_executed));
                node.status = if unstarted { "waiting" } else { "dirty" }.into();
                node.error = None;
                node.head = if *name == target {
                    Some(head.clone())
                } else {
                    None
                };
                if !unstarted {
                    node.revision += 1;
                }
                if *name == target {
                    node.source_direct_recovery = state.standalone_execution_ids.contains(execution_id);
                    if let Some(input) = &mut node.feedback_workspace {
                        // A batch is composed in a separate target slot. Its
                        // sender commits remain immutable recovery evidence.
                        if input.additional_sources.is_empty() {
                            input.head = head.clone();
                        }
                    } else if !node.human_instruction {
                        node.instruction.clear();
                        node.instruction_images = None;
                        node.edit_execution_id = None;
                    }
                }
            }
            // Resolving this private preparation does not settle or replace
            // a different branch's failed handoff. Retry owns its exact heads.
            if state.phase != "publication_failed" {
                state.publication = None;
                state.phase = if state.paused { "paused" } else { "running" }.into();
            }
        }
        EventKind::NodeInputDelivered { execution_id } => {
            if let Some(execution) = state.executions.iter().rev().find(|e| e.id == *execution_id) {
                if let Some(node) = state.nodes.get_mut(&execution.node) {
                    node.feedback_claims.clear();
                }
            }
        }
        EventKind::FeedbackContinuationQueued { node, continuation } => {
            let node = state
                .nodes
                .get_mut(node)
                .expect("validated feedback descendant");
            node.feedback_continuation = Some(continuation.clone());
            node.instruction = continuation.instruction.clone().unwrap_or_default();
            node.instruction_images = continuation.images.clone();
            node.human_instruction = true;
            node.continuation = false;
            node.source_direct_recovery = false;
            node.result = None;
        }
        EventKind::Invalidated {
            nodes,
            literal_slash,
            target,
            instruction,
            human,
            images,
            workspace,
            shared_workspace,
            source_direct,
            ..
        } => {
            state.stop_requested = false;
            if !*human {
                state.private_batch.clear();
                state.private_pipeline.clear();
            }
            let human_message = *human && super::has_message_content(instruction, images.as_deref());
            if human_message {
                let node = state.nodes.get_mut(target).unwrap();
                node.pending_messages.push(PendingNodeMessage {
                    sequence: event.sequence,
                    literal_slash: *literal_slash,
                    instruction: instruction.clone(),
                    images: images.clone(),
                    source_direct: *source_direct,
                    shared_workspace: *shared_workspace,
                });
                // A new turn cannot overwrite a queued turn or reconfigure a
                // live writer. The scheduler claims the immutable FIFO batch.
                if node.status == "running"
                    || (node.pending_messages.len() > 1
                        && matches!(node.status.as_str(), "dirty" | "waiting" | "blocked"))
                {
                    if node.status != "running" {
                        node.revision += 1;
                    }
                    return true;
                }
            }
            let publishing = matches!(state.phase.as_str(), "publishing" | "merging");
            if *source_direct {
                // This is a standalone turn even when it will run privately.
                // Do not replace the phase of an independent write-back.
                let node = state.nodes.get_mut(target).unwrap();
                node.status = "dirty".into();
                node.error = None;
                if *human {
                    node.revision += 1;
                }
                // No dependency comparison or downstream invalidation.
                node.baseline_head = None;
                node.instruction = instruction.clone();
                node.instruction_images = images.clone();
                node.edit_execution_id = None;
                node.human_instruction = true;
                node.shared_workspace = false;
                node.feedback_workspace = None;
                node.clear_feedback_inputs();
                if !publishing {
                    state.phase = if state.paused {
                        "paused"
                    } else if state.planner_workspaces() && !state.only_standalone_work() {
                        "running"
                    } else {
                        "followup"
                    }.into();
                }
                return true;
            }
            if !publishing {
                state.publication = None;
            }
            let dag = state.planner_workspaces();
            for name in nodes {
                let never_executed = !state
                    .executions
                    .iter()
                    .any(|execution| execution.node == *name);
                let node = state.nodes.get_mut(name).unwrap();
                // Overlapping reviews can invalidate a join more than once
                // before either repair starts. Preserve its original evidence.
                let completed = node.status == "completed"
                    || (node.status == "dirty" && node.feedback_was_completed);
                let unstarted =
                    node.status == "waiting" || (node.status == "blocked" && never_executed);
                node.status = if unstarted { "waiting" } else { "dirty" }.into();
                node.error = None;
                // Descendants always take fresh parent files. New feedback
                // batches queue their own conversation anchors separately;
                // legacy invalidations retain their from-zero semantics.
                if name != target {
                    node.head = None;
                    node.baseline_head = None;
                    node.result = None;
                    node.invalidate_turn(name, &state.executions, &mut state.feedback_counts);
                    node.feedback_was_completed = dag && !*human && workspace.is_some() && completed;
                }
                if *human && !unstarted {
                    node.revision += 1;
                }
            }
            let target_node = state.nodes.get_mut(target).unwrap();
            target_node.shared_workspace = false;
            if workspace.is_some() || !*human {
                target_node.feedback_continuation = None;
                target_node.clear_feedback_inputs();
                target_node.feedback_workspace = None;
                if let Some(input) = workspace {
                    if dag {
                        // Keep the target's own result/session. The feedback
                        // commits are additional inputs, not a live cwd handoff.
                        target_node.bind_feedback_inputs(input);
                    } else {
                        target_node.head = Some(input.head.clone());
                        target_node.feedback_workspace = Some(input.clone());
                    }
                }
            }
            if human_message && !target_node.feedback_inputs.is_empty() {
                // A failed repair still owns its original reviewer text and
                // byte boundaries. The new user turn is already in the FIFO.
                target_node.human_instruction = true;
            } else if human_message {
                // A user follow-up continues from the target's current result.
                // A shared-workspace follow-up already edits the terminal result,
                // so completed descendants remain valid and are not rescheduled.
                target_node.baseline_head = target_node.head.clone();
                target_node.instruction = instruction.clone();
                target_node.instruction_images = images.clone();
                target_node.edit_execution_id = None;
                target_node.human_instruction = true;
                target_node.shared_workspace = *shared_workspace;
            } else if !instruction.is_empty() {
                // Feedback retains the target's conversation, but a pinned
                // workspace input can transfer the sender's completed tree.
                target_node.baseline_head = None;
                target_node.instruction = instruction.clone();
                target_node.instruction_images = None;
                target_node.edit_execution_id = None;
                target_node.human_instruction = true;
            } else {
                target_node.baseline_head = None;
                target_node.shared_workspace = false;
            }
            if !publishing {
                state.phase = if state.paused { "paused" } else { "running" }.into();
            }
        }
        EventKind::ConversationEdited {
            nodes,
            target,
            instruction,
            images,
            writer_execution_id,
            from_execution_id,
            from_event_sequence,
            first_turn,
            source_direct,
            ..
        } => {
            let Some(anchor_index) = state
                .executions
                .iter()
                .position(|execution| execution.id == *from_execution_id && execution.node == *target)
            else {
                return false;
            };
            let anchor = &state.executions[anchor_index];
            // Validate an explicit writer before supersession. A legacy
            // event owns its cut attempt, but even a second edit without a
            // writer ID cannot switch sessions while a dispatch is pending.
            let Some(target_node) = state.nodes.get(target) else {
                return false;
            };
            let pending = target_node.edit_execution_id.is_some();
            let source_direct = if pending {
                target_node.source_direct_recovery
            } else {
                *source_direct
            };
            let resume = match writer_execution_id {
                Some(id) => state.node_edit_writer(target).filter(|writer| {
                    writer.id == *id && writer.session_id != anchor.session_id
                }),
                None if pending => state
                    .node_edit_writer(target)
                    .filter(|writer| writer.session_id == anchor.session_id)
                    .map(|_| anchor),
                None => Some(anchor),
            };
            let mut resume_id = resume.map(|execution| execution.id.clone());
            let mut edit_head = resume.map(|execution| {
                if source_direct {
                    String::new()
                } else if writer_execution_id.is_some() {
                    // Inheriting a turn does not rewind a repaired workspace.
                    execution.after.as_ref().unwrap_or(&execution.before).clone()
                } else {
                    anchor.before.clone()
                }
            });
            state.stop_requested = false;
            // A task-only edit cuts at Started, leaving the earlier queued
            // constraints intact. A whole-turn edit cuts at the first claim.
            let mut retained = if *first_turn && state.plan_type.as_deref() == Some("graph") {
                state.claimed_task_messages(*from_event_sequence, from_execution_id)
            } else {
                Vec::new()
            };
            // A node history branch still belongs to its held private batch.
            // Keep unpublished peers behind the same delivery barrier.
            // Use append order (`executions` index) rather than wall-clock
            // timestamps so same-millisecond executions or clock skew cannot
            // mis-classify executions around the edit anchor.
            for (index, execution) in state.executions.iter().enumerate() {
                if index >= anchor_index
                    && nodes.contains(&execution.node)
                    && !state.superseded_execution_ids.contains(&execution.id)
                {
                    state.superseded_execution_ids.push(execution.id.clone());
                }
            }
            if !source_direct {
                state.publication = None;
            }
            if *first_turn {
                if state.plan_type.as_deref() == Some("serial") {
                    state.original_goal = instruction.clone();
                }
                if let Some(node) = state.graph.nodes.iter_mut().find(|node| node.id == *target) {
                    node.task = instruction.clone();
                }
            }
            for name in nodes {
                let node = state.nodes.get_mut(name).expect("validated edit scope");
                node.status = "dirty".into();
                node.error = None;
                node.revision += 1;
                node.invalidate_turn(name, &state.executions, &mut state.feedback_counts);
                node.source_direct_recovery = source_direct && name == target;
                node.pending_messages.clear();
                if name == target {
                    node.pending_messages = std::mem::take(&mut retained);
                    if !pending {
                        node.baseline_head = (!source_direct).then(|| node.head.clone()).flatten();
                    }
                    node.head = edit_head.take();
                    node.instruction = instruction.clone();
                    node.instruction_images = images.clone();
                    node.human_instruction = true;
                    // None would authorize the latest surviving attempt. A
                    // malformed binding must remain pending but unresolvable.
                    node.edit_execution_id = Some(resume_id.take().unwrap_or_default());
                } else {
                    node.head = None;
                    node.baseline_head = None;
                }
            }
            // Editing a reviewer's own conversation retires its verdict
            // just like a Planner edit. Its repair target is upstream and
            // therefore outside the edited node's invalidation scope.
            state.reconcile_feedback_inputs();
            state.phase = if state.paused {
                "paused"
            } else if source_direct && (!state.planner_workspaces() || state.only_standalone_work()) {
                "followup"
            } else {
                "running"
            }
            .into();
        }
        EventKind::PlannerConversationEdited {
            instruction,
            first_turn,
            ..
        } => {
            state.stop_requested = false;
            if *first_turn {
                state.original_goal = instruction.clone();
            }
        }
        EventKind::FeedbackQueued { feedback } => {
            if !state
                .pending_feedback
                .iter()
                .any(|item| item.execution_id == feedback.execution_id)
            {
                state.pending_feedback.push(feedback.clone());
            }
        }
        EventKind::FeedbackResolved { execution_id, .. } => {
            state
                .pending_feedback
                .retain(|item| item.execution_id != *execution_id);
        }
        EventKind::Feedback { from, to, accepted } => {
            if !accepted {
                *state
                    .feedback_counts
                    .entry(feedback_key(from, to))
                    .or_default() += 1;
            }
        }
        // Exhaustion is a warning, not acceptance, failure, or invalidation.
        EventKind::FeedbackExhausted { .. } => {}
        EventKind::PublicationStarted { repository, heads } => {
            state.publication = Some(Publication {
                repository: repository.clone(),
                heads: heads.clone(),
                status: "publishing".into(),
                head: None,
                error: None,
                started_at: event.timestamp,
                completed_at: None,
            });
            state.paused = false;
            state.phase = "publishing".into();
        }
        EventKind::PublicationCompleted { head } => {
            state.private_batch.clear();
            state.private_pipeline.clear();
            state.published_head = Some(head.clone());
            // Accumulate instead of replacing: a post-review publication must
            // not re-request earlier heads whose objects were reclaimed.
            for delivered in state
                .publication
                .as_ref()
                .map(|publication| publication.heads.clone())
                .unwrap_or_default()
            {
                if !state.published_heads.contains(&delivered) {
                    state.published_heads.push(delivered);
                }
            }
            if let Some(publication) = &mut state.publication {
                publication.status = "completed".into();
                publication.head = Some(head.clone());
                publication.completed_at = Some(event.timestamp);
                publication.error = None;
            }
            // Publication owns its phase and cannot be paused in place. A Run
            // Stop during write-back must still hold the next dispatch/review.
            let handoff = state.batch_handoff.take().is_some();
            state.paused = handoff && state.stop_requested;
            state.phase = if handoff {
                if !state.results_covered_by(&[]) {
                    state.publication = None;
                }
                if state.paused { "paused" } else { "running" }
            } else {
                "completed"
            }
            .into();
        }
        EventKind::PublicationFailed { error } => {
            if let Some(publication) = &mut state.publication {
                publication.status = "failed".into();
                publication.error = Some(error.clone());
            }
            state.phase = "publication_failed".into();
            state.paused = true;
        }
        EventKind::MergerStarted { execution } => {
            state.mergers.push(execution.clone());
            // Only the attempt owned by an active publication drives its state.
            // A continued publication-Merger conversation in the source
            // workspace stays standalone and must not re-enter that lifecycle.
            if execution.node == "merger"
                && state
                    .publication
                    .as_ref()
                    .is_some_and(|publication| publication.status == "publishing")
            {
                state.phase = "merging".into();
                if let Some(publication) = &mut state.publication {
                    publication.status = "merging".into();
                }
            } else if state.phase == "needs_attention" {
                state.phase = if state.paused { "paused" } else { "running" }.into();
            }
        }
        EventKind::MergerFinished {
            execution_id,
            head,
            output_bytes,
            metrics,
        } => {
            let repaired_node = state
                .mergers
                .iter()
                .find(|execution| execution.id == *execution_id && execution.status == "running")
                .and_then(|execution| {
                    execution
                        .node
                        .strip_prefix("merge:")
                        .map(|name| (name.to_string(), execution.revision))
                });
            if let Some(execution) = state.mergers.iter_mut().find(|e| e.id == *execution_id) {
                execution.settle_terminal(
                    "completed",
                    Some(head.clone()),
                    event.timestamp,
                    None,
                    *output_bytes,
                    metrics.clone(),
                );
            }
            let publication_attempt = state
                .mergers
                .iter()
                .any(|e| e.id == *execution_id && e.node == "merger");
            if publication_attempt
                && state
                    .publication
                    .as_ref()
                    .is_some_and(|publication| publication.status == "merging")
            {
                state.phase = "publishing".into();
                if let Some(publication) = &mut state.publication {
                    publication.status = "publishing".into();
                }
            }
            // Commit repair and target recovery in the same durable transition.
            // Initial composition leaves its still-running node alone; stale or
            // duplicate completions cannot revive a newer node generation.
            if let Some((name, revision)) = repaired_node {
                let standalone = state.latest_attempt(&name).is_some_and(|e| {
                    e.status == "failed" && e.revision == revision && state.is_standalone(e)
                });
                if let Some(node) = state.nodes.get_mut(&name) {
                    if node.revision == revision
                        && matches!(node.status.as_str(), "failed" | "blocked")
                    {
                        node.status = "dirty".into();
                        node.error = None;
                        node.revision += 1;
                        node.source_direct_recovery = standalone;
                        if matches!(state.phase.as_str(), "failed" | "needs_attention") {
                            state.phase = if state.paused { "paused" } else { "running" }.into();
                        }
                    }
                }
            }
        }
        EventKind::MergerFailed {
            execution_id,
            error,
            output_bytes,
            metrics,
        } => {
            let failed_target = state
                .mergers
                .iter()
                .find(|e| e.id == *execution_id && e.status == "running")
                .and_then(|e| {
                    e.node
                        .strip_prefix("merge:")
                        .map(|s| (s.to_string(), e.revision))
                });
            if let Some(execution) = state.mergers.iter_mut().find(|e| e.id == *execution_id) {
                // Runtime persists the annotation before this terminal event.
                // Replay restores byte counts from the log table, not text.
                let _ = error;
                execution.settle_terminal(
                    "failed",
                    None,
                    event.timestamp,
                    None,
                    *output_bytes,
                    metrics.clone(),
                );
            }
            if let Some((target_name, revision)) = failed_target {
                if let Some(node) = state.nodes.get_mut(&target_name) {
                    if (revision == 0 || node.revision == revision) && node.status != "completed" {
                        // On restart the node fails before its in-flight Merger.
                        // Keep the interruption so Continue retries the original input.
                        if !node.is_user_paused() {
                            node.failure_kind = Some(FailureKind::WorkspaceConflict);
                        }
                        node.status = "blocked".into();
                        node.error = Some(format!(
                            "Workspace composition blocked: Merger failed: {error}"
                        ));
                    }
                }
            }
        }
        EventKind::Settled => {
            state.phase = if state.nodes.values().all(|node| node.status == "completed") {
                "completed"
            } else {
                "needs_attention"
            }
            .into();
        }
    }
    true
}
