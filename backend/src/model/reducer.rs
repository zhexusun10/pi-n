//! Replay ordered run events into the authoritative snapshot.

use super::{
    append_live_output, FailureKind,
    BatchHandoff, Event, EventKind, NodeState, PendingNodeMessage, Publication, ResultExecution,
    NodePhase, RunEntry, RunPhase, SessionMode, Snapshot, Transition, TurnIntent,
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
    // A rejected transition cannot advance the cursor or contaminate derived
    // indexes, even when a caller feeds the live reducer an uncommitted event.
    if super::EntryCheck::from_state(state).observe(&event.kind).is_err() {
        return false;
    }
    let changed = project_event(state, event);
    // Streaming logs must never accumulate a second copy in business history.
    if !matches!(event.kind, EventKind::Output { .. }) {
        state.indexes.observe(&state.events, &state.executions, event);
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
        state.indexes.metric_context_index = None;
    }
    changed
}

/// Opening-turn cuts and unstarted edits both replace the task in the IR.
/// Keep the derived plan (including task-dependent warnings) in sync on replay.
fn apply_task(state: &mut Snapshot, id: &str, task: &str) {
    if let Some(node) = state.mode.compile_mut().graph.nodes.iter_mut().find(|node| node.id == id) {
        task.clone_into(&mut node.task);
        state.refresh_compiled_graph();
    }
}

impl NodeState {
    /// Both manual resolution and a successful Merger repair the input of
    /// one writer. Only Finished can compare its result to baseline_head.
    fn resume_after_resolution(&mut self, standalone: bool) {
        self.status = NodePhase::Dirty;
        self.error = None;
        self.failure_kind = None;
        self.revision += 1;
        self.turn.set_intent(TurnIntent::from_standalone(standalone));
    }
}

fn reduce_event(state: &mut Snapshot, event: &Event) -> bool {
    if state.is_direct() && event.kind.compile_only() {
        return false;
    }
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
        EventKind::DirectOpened { goal, config, origin, images, .. } => {
            if state.entry != RunEntry::Empty || !state.events.is_empty()
                || event.kind.validate_current_format().is_err()
            {
                return false;
            }
            state.lifecycle.advance(Transition::OpenDirect(*origin));
            state.original_goal.clone_from(goal);
            state.mode = super::RunData::Direct(super::DirectState { config: config.clone() });
            state.nodes = [("task".into(), NodeState {
                instruction_images: images.clone(),
                ..Default::default()
            })].into();
        }
        EventKind::PlanningStarted {
            goal,
            config,
            planning,
            ..
        } => {
            state.original_goal = goal.clone();
            state.mode.compile_mut().config = Some(config.clone());
            state.mode.compile_mut().planning_id = Some(planning.planning_id.clone());
            state.mode.compile_mut().planning = Some(planning.clone());
            state.lifecycle.advance(Transition::Plan);
            state.mode.compile_mut().preview_plan.take();
            state.mode.compile_mut().preview_graph = None;
        }
        EventKind::PlannerWorkspaceSelected { planning }
        | EventKind::PlannerTurnProgress { planning } => {
            state.mode.compile_mut().planning_id = Some(planning.planning_id.clone());
            state.mode.compile_mut().planning = Some(planning.clone());
        }
        EventKind::PlannerReworkNoteInjected
        | EventKind::PlannerSteerSubmitted { .. }
        | EventKind::NodeSteerStatus { .. }
        | EventKind::PlannerSteerStatus { .. } => {}
        EventKind::PlannerReviewStarted { planning } => {
            state.mode.compile_mut().planning_id = Some(planning.planning_id.clone());
            state.mode.compile_mut().planning = Some(planning.clone());
            state.mode.compile_mut().preview_plan.take();
            state.mode.compile_mut().review_graph = Some(state.mode.compile_view().graph.clone());
            state.mode.compile_mut().preview_graph = None;
            state.lifecycle.advance(Transition::Review);
        }
        EventKind::PlannerReviewProgress { graph } => {
            if state.mode.compile_view().review_graph.is_some() {
                state.mode.compile_mut().preview_plan.take();
                state.mode.compile_mut().review_graph = Some(graph.clone());
            }
        }
        EventKind::PlannerPreviewProgress { graph } => {
            state.mode.compile_mut().preview_plan.take();
            state.mode.compile_mut().preview_graph = Some(graph.clone());
        }
        EventKind::PlannerReviewFinished {
            planning,
            approval_required,
        } => {
            state.mode.compile_mut().planning = Some(planning.clone());
            state.mode.compile_mut().preview_plan.take();
            state.mode.compile_mut().review_graph = None;
            state.lifecycle.advance(Transition::Reviewed {
                approval_required: *approval_required,
                complete: state.all_nodes_completed(),
            });
        }
        // History marker only: an aborted revision keeps the compiled graph
        // and phase, but the latest planning summary remains visible so the UI
        // can show the failed turn's workspace and status.
        EventKind::PlannerTurnAborted { planning } => {
            state.mode.compile_mut().planning_id = Some(planning.planning_id.clone());
            state.mode.compile_mut().planning = Some(planning.clone());
            // A preview that never commits must not outlive its turn.
            state.mode.compile_mut().preview_plan.take();
            state.mode.compile_mut().preview_graph = None;
        }
        EventKind::PlanningFailed { planning } => {
            state.mode.compile_mut().planning = Some(planning.clone());
            state.lifecycle.advance(Transition::PlanFailed);
            state.mode.compile_mut().preview_plan.take();
            state.mode.compile_mut().preview_graph = None;
        }
        EventKind::Created {
            goal,
            graph,
            config,
            planning_id,
            planning,
        } => {
            // A Planner retry supersedes the previous attempt's Stop.
            state.lifecycle.advance(Transition::ClearStop);
            state.original_goal.clone_from(goal);
            state.mode.compile_mut().graph = graph.clone();
            state.mode.compile_mut().config = Some(config.clone());
            state.mode.compile_mut().planning_id = planning_id.clone();
            state.mode.compile_mut().planning = planning.clone();
            // The committed topology replaces the provisional draft.
            state.mode.compile_mut().preview_plan.take();
            state.mode.compile_mut().preview_graph = None;
            state.refresh_compiled_graph();
            state.nodes = graph
                .nodes
                .iter()
                .map(|node| (node.id.clone(), NodeState::default()))
                .collect();
            state.lifecycle.advance(Transition::Draft { empty: graph.nodes.is_empty() });
        }
        // The Planner's route is display evidence only. Entry owns the mode.
        EventKind::Routed { .. } => {}
        EventKind::WorkspaceIsolationSelected { isolated } => {
            state.mode.compile_mut().isolated_workspaces = Some(*isolated);
        }
        EventKind::ExecutionBatchStarted { nodes, isolated, .. } => {
            let followup = !nodes.is_empty()
                && nodes.iter().all(|name| {
                    state
                        .nodes
                        .get(name)
                        .is_some_and(|node| node.pending_intent() == TurnIntent::Standalone)
                });
            // A private follow-up still owes a write-back, but it does not
            // reopen the graph. Do not hide fresh work added by a revision.
            let standalone = followup && state.is_compile() && state.only_standalone_work();
            state.mode.compile_mut().isolated_workspaces = Some(*isolated);
            if *isolated
                || !followup
                || state
                    .mode.compile_view().publication
                    .as_ref()
                    .is_none_or(|p| p.status != "completed")
            {
                state.mode.compile_mut().publication = None;
            }
            state.lifecycle.advance(Transition::Schedule { standalone });
        }
        EventKind::BatchHandoffRequested {
            recovery_execution_ids,
            consumers,
        } => {
            state.mode.compile_mut().batch_handoff = Some(BatchHandoff {
                recovery_execution_ids: recovery_execution_ids.clone(),
                consumers: consumers.clone(),
            });
        }
        EventKind::Approved { base } => {
            if !state.awaiting_approval() {
                return false;
            }
            state.lifecycle.advance(Transition::Approve);
            state.mode.compile_mut().base = base.clone();
            if !base.is_empty() {
                state.mode.compile_mut().latest_source_base = base.clone();
            }
        }
        EventKind::GraphRevised {
            graph,
            planning_id,
            planning,
            invalidated,
            source_head,
        } => {
            state.lifecycle.advance(Transition::ClearStop);
            state.mode.compile_mut().planning_id = Some(planning_id.clone());
            state.mode.compile_mut().planning = Some(planning.clone());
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
            apply_task(state, node, task);
        }
        EventKind::DraftEdited { graph, config, invalidated } => {
            // Store admission requires an explicit list, even when empty.
            let Some(invalidated) = invalidated else { return false };
            state.mode.compile_mut().config = Some(config.clone());
            state.apply_graph_revision(Some(graph), invalidated, None);
        }
        EventKind::ConversationBranched { lineage, base_title, .. } => {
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
            state.lifecycle.advance(Transition::Stop);
        }
        EventKind::ExecutionStopRequested { execution_ids } => {
            for id in execution_ids {
                if !state.execution_stop_requests.contains(id) {
                    state.execution_stop_requests.push(id.clone());
                }
            }
        }
        EventKind::WorkspaceDiskPaused { .. } | EventKind::DispatchPaused { .. } => {
            state.lifecycle.advance(Transition::Pause);
        }
        EventKind::Paused { paused } => {
            state.lifecycle.advance(if *paused { Transition::Pause } else { Transition::Resume });
        }
        EventKind::NodeModelOverrideUpdated { node, settings } => {
            if let Some(node) = state.nodes.get_mut(node) {
                node.model_config = Some(settings.clone());
                node.model_override = true;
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
                        node.status == NodePhase::Failed || (node.status == NodePhase::Blocked && !never_executed);
                    if !node.model_override
                        && (retry
                            || (never_executed
                                && node.status.pending()))
                    {
                        node.model_config = Some(node_settings.clone());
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
            for name in nodes {
                let pending_followup = state.node_has_pending_followup(name);
                let standalone = source_direct_nodes.contains(name);
                let Some(node) = state.nodes.get_mut(name) else {
                    continue;
                };
                if !node.status.failed_or_blocked() {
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
                    && node.turn.human_instruction()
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
                node.status = if has_previous_result { NodePhase::Dirty } else { NodePhase::Waiting };
                node.error = None;
                node.failure_kind = None;
                // Admission did not claim a turn. Preserve its original input,
                // session mode and intent rather than resuming an older attempt.
                if !admission {
                    node.turn.retry(
                        TurnIntent::from_standalone(standalone),
                        if continuation { SessionMode::Continue } else { SessionMode::Prompt },
                    );
                }
            }
            // Recovery owns a scheduling pass as soon as it is queued. A
            // private preflight (or restart) can precede Started by minutes.
            // Never take the phase away from a concurrent write-back.
            if state.phase == RunPhase::NeedsAttention && !state.paused {
                let standalone = state.is_compile() && state.only_standalone_work();
                state.lifecycle.advance(Transition::Recover { standalone });
            }
        }
        EventKind::Rejected => {
            state.lifecycle.advance(Transition::Reject);
        }
        EventKind::Started {
            execution,
            message_sequences,
            fresh_restart,
        } => {
            let dag = state.is_compile();
            let node = state.nodes.get_mut(&execution.node).unwrap();
            let standalone = node.claim_turn(message_sequences.as_deref(), dag) == TurnIntent::Standalone;
            if dag && standalone {
                state.mode.compile_mut().standalone_execution_ids.insert(execution.id.clone());
            }
            if standalone && !dag {
                state.lifecycle.advance(Transition::Schedule { standalone: true });
            }
            // Refilling a private batch does not end the active Planner draft.
            // The committed graph remains authoritative for dispatch.
            if dag && state.mode.compile_view().planning.as_ref().and_then(|turn| turn.status.as_deref()) != Some("running") {
                state.mode.compile_mut().preview_plan.take();
                state.mode.compile_mut().preview_graph = None;
            }
            node.failure_kind = None;
            node.status = NodePhase::Running;
            node.error = None;
            // A real repair can leave writes even if it fails. In contrast,
            // an ordinary follow-up invalidates its consumers at Finished.
            let replaces_input = dag && !standalone && !node.retains_graph_result();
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
            state.lifecycle.advance(Transition::Recover { standalone: false });
            // A revision may have added consumers while a standalone turn
            // was failed. Release scheduler blocks, never a descendant's own
            // failure or workspace conflict, when that turn restarts.
            for name in state.affected_nodes(&execution.node) {
                if name == execution.node {
                    continue;
                }
                if let Some(node) = state.nodes.get_mut(&name) {
                    if replaces_input {
                        node.turn.set_completed_anchor(false);
                    }
                    if node.dependency_blocked() {
                        node.status = NodePhase::Waiting;
                        node.error = None;
                        node.failure_kind = None;
                    }
                }
            }
        }
        EventKind::SourceBranchBound { branch } => {
            state.mode.compile_mut().source_branch.get_or_insert_with(|| branch.clone());
        }
        EventKind::SourceSnapshotted { head } => {
            if !head.is_empty() {
                state.mode.compile_mut().latest_source_base = head.clone();
            }
        }
        EventKind::SharedWorkspaceReviewRequested { .. }
        | EventKind::NodeInputBound { .. }
        | EventKind::NodeInputRetried { .. }
        | EventKind::NodeInputObserved { .. }
        | EventKind::NodeInputDeferred { .. }
        | EventKind::SteersWithdrawn { .. }
        | EventKind::MergerInputBound { .. }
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
            state.lifecycle.advance(Transition::Recover { standalone: false });
        }
        EventKind::EnvironmentPolicyRequested => {
            if !state.approved()
                && state.mode.compile_view().environment_policy.is_none()
                && state
                    .mode.compile_view().config
                    .as_ref()
                    .is_some_and(|config| config.environment.is_none())
            {
                state.mode.compile_mut().environment_policy = Some("automatic-pending".into());
            }
        }
        EventKind::EnvironmentPolicyResolved { environment, .. } => {
            if (state.mode.compile_view().environment_policy.as_deref() == Some("automatic-pending") && !state.approved())
                || (state.mode.compile_view().isolated_workspaces.is_some()
                    && !state
                        .executions
                        .iter()
                        .any(|execution| execution.status == "running"))
            {
                if let Some(config) = state.mode.compile_mut().config.as_mut() {
                    config.environment = environment.clone();
                    state.mode.compile_mut().environment_policy = Some(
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
            state.mode.compile_mut().environment_baseline = Some(result.clone())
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
            state.mode.compile_mut().published.result = Some(descriptor.clone())
        }
        EventKind::ResultExecutionStarted { input, args } => {
            if !state
                .mode.compile_view().published.execution
                .as_ref()
                .is_some_and(|e| e.status == "running")
            {
                state.mode.compile_mut().published.execution = Some(ResultExecution {
                    input: input.clone(),
                    args: args.clone(),
                    result: None,
                    status: "running".into(),
                    error: None,
                });
                state.lifecycle.advance(Transition::LaunchResult);
            }
        }
        EventKind::ResultExecutionPrepared { input } => {
            if let Some(execution) = state
                .mode.compile_mut().published.execution
                .as_mut()
                .filter(|e| e.status == "running" && e.input.generation == input.generation)
            {
                execution.input = input.clone();
            }
        }
        EventKind::ResultExecutionFailed { generation, error } => {
            if let Some(execution) = state
                .mode.compile_mut().published.execution
                .as_mut()
                .filter(|e| e.input.generation == *generation && e.status == "running")
            {
                execution.status = "failed".into();
                execution.error = Some(error.clone());
                state.lifecycle.advance(Transition::ResultFailed);
            }
        }
        EventKind::ResultExecutionFinished { descriptor } => {
            if state.mode.compile_view().published.execution.as_ref().is_some_and(|e| {
                e.input.generation == descriptor.result.generation && e.status == "running"
            }) {
                if let Some(execution) = &mut state.mode.compile_mut().published.execution {
                    execution.status = "completed".into();
                    execution.result = Some(descriptor.result.clone());
                }
                for node in state.nodes.values_mut().filter(|node| {
                    node.status == NodePhase::Completed
                        && node
                            .result
                            .as_ref()
                            .is_some_and(|r| r.layout.as_deref() == Some(&descriptor.workspace))
                }) {
                    node.head = Some(descriptor.result.code_ref.clone());
                    node.result = Some(descriptor.result.clone());
                }
                state.mode.compile_mut().published.result = Some(descriptor.clone());
                state.mode.compile_mut().publication = None;
                state.lifecycle.advance(Transition::ResultFinished);
            }
        }
        EventKind::Output { execution_id, text } => {
            return state
                .executions
                .iter_mut()
                .chain(state.mode.mergers_mut())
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
                .chain(state.mode.mergers_mut())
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
                    let dependents = state.changed_dependents(&node_name, head);
                    let changed = dependents.is_some();
                    state.record_feedback_dependencies(&node_name, head);
                    if let Some(node) = state.nodes.get_mut(&node_name) {
                        node.status = NodePhase::Completed;
                        node.head = Some(head.clone());
                        node.result = result.clone();
                        node.instruction_images = None;
                        node.baseline_head = None;
                        node.feedback_workspace = None;
                        node.clear_feedback_inputs();
                        node.turn.clear_feedback();
                    }
                    // A downstream execution on the inherited workspace advances
                    // the live result for every node represented by that workspace.
                    // This is metadata-only: their conversations and task results
                    // remain intact, and no dependent node needs to run again.
                    for inherited in lineage.into_iter().filter(|name| name != &node_name) {
                        if let Some(node) = state.nodes.get_mut(&inherited) {
                            if node.status == NodePhase::Completed {
                                node.head = Some(head.clone());
                                node.result = result.clone();
                            }
                        }
                    }
                    // A follow-up that changed the result makes every descendant
                    // recompute from it. Unrelated branches stay valid.
                    for name in dependents.into_iter().flatten() {
                        let never_executed = !state
                            .executions
                            .iter()
                            .any(|execution| execution.node == name);
                        if let Some(node) = state.nodes.get_mut(&name) {
                            let unstarted = node.status == NodePhase::Waiting
                                || (node.status == NodePhase::Blocked && never_executed);
                            node.status = if unstarted { NodePhase::Waiting } else { NodePhase::Dirty };
                            node.error = None;
                            node.head = None;
                            node.result = None;
                            node.baseline_head = None;
                            node.invalidate_turn(&name, &state.executions, &mut state.mode.compile_mut().feedback.counts);
                            if !unstarted {
                                node.revision += 1;
                            }
                        }
                    }
                    // An independent private follow-up may finish while a
                    // source handoff is running or awaiting explicit retry.
                    if changed && state.mode.compile_view().batch_handoff.is_none() {
                        state.mode.compile_mut().publication = None;
                    }
                    // A request accepted while this writer was still active is
                    // for the next execution, never part of the finished one.
                    let node = state.nodes.get_mut(&node_name).unwrap();
                    if let Some(message) = node.pending_messages.first() {
                        node.status = NodePhase::Dirty;
                        node.baseline_head = (!message.source_direct).then(|| head.clone());
                        node.turn.followup();
                        node.instruction = message.instruction.clone();
                        node.instruction_images = message.images.clone();
                        if message.source_direct && state.mode.compile_view().isolated_workspaces == Some(false) {
                            state.lifecycle.advance(Transition::Schedule { standalone: true });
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
                node.status = NodePhase::Failed;
                node.failure_kind = Some(error.kind());
                node.error = Some(error.as_str().into());
            }
            if let Some(execution) = state
                .executions
                .iter_mut()
                .chain(state.mode.mergers_mut())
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
        }
        EventKind::Blocked { node, error } => {
            // Only the admission path can grant an admission retry. A nearby
            // batch receipt does not identify the cause of a blocked node.
            let node = state.nodes.get_mut(node).unwrap();
            node.status = NodePhase::Blocked;
            node.failure_kind = Some(error.kind());
            node.error = Some(error.as_str().into());
        }
        EventKind::WorkspaceResolved { execution_id, head, .. } => {
            let execution = state
                .executions
                .iter_mut()
                .find(|item| item.id == *execution_id)
                .unwrap();
            execution.status = "resolved".into();
            execution.completed_at = Some(event.timestamp);
            let node = state.nodes.get_mut(&execution.node).unwrap();
            node.resume_after_resolution(state.mode.compile_view().standalone_execution_ids.contains(execution_id));
            node.head = Some(head.clone());
            if let Some(input) = &mut node.feedback_workspace {
                // A batch is composed in a separate target slot. Its
                // sender commits remain immutable recovery evidence.
                if input.additional_sources.is_empty() {
                    input.head = head.clone();
                }
            } else if !node.turn.human_instruction() {
                node.instruction.clear();
                node.instruction_images = None;
            }
            // Resolving this private preparation does not settle or replace
            // a different branch's failed handoff. Retry owns its exact heads.
            if !state.phase.owns_publication() {
                state.mode.compile_mut().publication = None;
                state.lifecycle.advance(Transition::Schedule { standalone: false });
            }
        }
        EventKind::NodeInputDelivered { execution_id } => {
            // The delivery event precedes its successor's Started. A retired
            // attempt cannot release the new dispatch's feedback claims.
            if let Some(execution) = state.executions.iter().rev().find(|e| e.id == *execution_id) {
                if state.latest_attempt(&execution.node).is_some_and(|e| e.id == *execution_id) {
                    if let Some(node) = state.nodes.get_mut(&execution.node) {
                        node.feedback_claims.clear();
                    }
                }
            }
        }
        EventKind::FeedbackContinuationQueued { node, continuation } => {
            let node = state
                .nodes
                .get_mut(node)
                .expect("validated feedback descendant");
            node.turn.feedback(continuation.clone());
            node.instruction = continuation.instruction.clone().unwrap_or_default();
            node.instruction_images = None;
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
            source_direct,
            replaces_sequence,
            ..
        } => {
            if let Some(sequence) = replaces_sequence {
                // The original intervention already scheduled this turn. Do
                // not invalidate its workspace, clear a pause or enqueue twice.
                let Some(node) = state.nodes.get_mut(target) else { return false };
                let [pending] = node.pending_messages.as_mut_slice() else { return false };
                if pending.sequence != *sequence { return false; }
                pending.sequence = event.sequence;
                pending.literal_slash = *literal_slash;
                pending.instruction.clone_from(instruction);
                pending.images.clone_from(images);
                node.instruction.clone_from(instruction);
                node.instruction_images.clone_from(images);
                node.revision += 1;
                return true;
            }
            state.lifecycle.advance(Transition::ClearStop);
            let human_message = *human && super::has_message_content(instruction, images.as_deref());
            if human_message {
                let node = state.nodes.get_mut(target).unwrap();
                node.pending_messages.push(PendingNodeMessage {
                    sequence: event.sequence,
                    literal_slash: *literal_slash,
                    instruction: instruction.clone(),
                    images: images.clone(),
                    source_direct: *source_direct,
                });
                // A new turn cannot overwrite a queued turn or reconfigure a
                // live writer. The scheduler claims the immutable FIFO batch.
                if node.status == NodePhase::Running
                    || (node.pending_messages.len() > 1
                        && node.status.pending())
                {
                    if node.status != NodePhase::Running {
                        node.revision += 1;
                    }
                    return true;
                }
            }
            let publishing = state.phase.owns_publication();
            if *source_direct {
                // This is a standalone turn even when it will run privately.
                // Do not replace the phase of an independent write-back.
                let node = state.nodes.get_mut(target).unwrap();
                node.status = NodePhase::Dirty;
                node.error = None;
                if *human {
                    node.revision += 1;
                }
                // No dependency comparison or downstream invalidation.
                node.baseline_head = None;
                node.instruction = instruction.clone();
                node.instruction_images = images.clone();
                node.turn.followup();
                node.feedback_workspace = None;
                node.clear_feedback_inputs();
                if !publishing {
                    let standalone = !state.is_compile() || state.only_standalone_work();
                    state.lifecycle.advance(Transition::Schedule { standalone });
                }
                return true;
            }
            if !publishing && state.is_compile() {
                state.mode.compile_mut().publication = None;
            }
            let dag = state.is_compile();
            for name in nodes {
                let never_executed = !state
                    .executions
                    .iter()
                    .any(|execution| execution.node == *name);
                let node = state.nodes.get_mut(name).unwrap();
                // Overlapping reviews can invalidate a join more than once
                // before either repair starts. Preserve its original evidence.
                let completed = node.status == NodePhase::Completed
                    || (node.status == NodePhase::Dirty && node.turn.has_completed_anchor());
                let unstarted =
                    node.status == NodePhase::Waiting || (node.status == NodePhase::Blocked && never_executed);
                node.status = if unstarted { NodePhase::Waiting } else { NodePhase::Dirty };
                node.error = None;
                // Descendants take fresh parent files; feedback queues its own anchors.
                if name != target {
                    node.head = None;
                    node.baseline_head = None;
                    node.result = None;
                    node.invalidate_turn(name, &state.executions, &mut state.mode.compile_mut().feedback.counts);
                    node.turn.set_completed_anchor(dag && !*human && workspace.is_some() && completed);
                }
                if *human && !unstarted {
                    node.revision += 1;
                }
            }
            let target_node = state.nodes.get_mut(target).unwrap();
            if workspace.is_some() || !*human {
                target_node.turn.clear_feedback();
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
                target_node.turn.followup();
            } else if human_message {
                // A user follow-up continues from the target's current result.
                target_node.baseline_head = target_node.head.clone();
                target_node.instruction = instruction.clone();
                target_node.instruction_images = images.clone();
                target_node.turn.followup();
            } else if !instruction.is_empty() {
                // Feedback retains the target's conversation, but a pinned
                // workspace input can transfer the sender's completed tree.
                target_node.baseline_head = None;
                target_node.instruction = instruction.clone();
                target_node.instruction_images = None;
                target_node.turn.followup();
            } else {
                target_node.baseline_head = None;
            }
            if !publishing {
                state.lifecycle.advance(Transition::Schedule { standalone: false });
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
            let Some((anchor, retired)) = state.edit_branch(target, from_execution_id, nodes) else {
                return false;
            };
            // Only a fork records a separate writer. Otherwise the cut
            // attempt owns the session, and a second edit cannot switch
            // sessions while dispatch is pending.
            let Some(target_node) = state.nodes.get(target) else {
                return false;
            };
            let pending = target_node.turn.edit_execution_id().is_some();
            let source_direct = if pending {
                target_node.turn.intent() == TurnIntent::Standalone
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
            state.lifecycle.advance(Transition::ClearStop);
            // A task-only edit cuts at Started, leaving the earlier queued
            // constraints intact. A whole-turn edit cuts at the first claim.
            let mut retained = if *first_turn && state.plan_type() == Some("graph") {
                state.claimed_task_messages(*from_event_sequence, from_execution_id)
            } else {
                Vec::new()
            };
            state.superseded_execution_ids.extend(retired);
            if !source_direct && state.is_compile() {
                state.mode.compile_mut().publication = None;
            }
            if *first_turn {
                if state.is_direct() {
                    state.original_goal = instruction.clone();
                } else {
                    apply_task(state, target, instruction);
                }
            }
            for name in nodes {
                let node = state.nodes.get_mut(name).expect("validated edit scope");
                node.status = NodePhase::Dirty;
                node.error = None;
                node.revision += 1;
                if let super::RunData::Compile(graph) = &mut state.mode {
                    node.invalidate_turn(name, &state.executions, &mut graph.feedback.counts);
                } else {
                    node.clear_turn_directive();
                }
                node.pending_messages.clear();
                if name == target {
                    node.pending_messages = std::mem::take(&mut retained);
                    if !pending {
                        node.baseline_head = (!source_direct).then(|| node.head.clone()).flatten();
                    }
                    node.head = edit_head.take();
                    node.instruction = instruction.clone();
                    node.instruction_images = images.clone();
                    // None would authorize the latest surviving attempt. A
                    // malformed binding must remain pending but unresolvable.
                    node.turn.edit(
                        resume_id.take().unwrap_or_default(),
                        TurnIntent::from_standalone(source_direct),
                    );
                } else {
                    node.head = None;
                    node.baseline_head = None;
                }
            }
            // Editing a reviewer's own conversation retires its verdict
            // just like a Planner edit. Its repair target is upstream and
            // therefore outside the edited node's invalidation scope.
            if state.is_compile() {
                state.reconcile_feedback_inputs();
            }
            let standalone = source_direct && (!state.is_compile() || state.only_standalone_work());
            state.lifecycle.advance(Transition::Schedule { standalone });
        }
        EventKind::PlannerConversationEdited {
            instruction,
            first_turn,
            ..
        } => {
            state.lifecycle.advance(Transition::ClearStop);
            if *first_turn {
                state.original_goal = instruction.clone();
            }
        }
        EventKind::FeedbackQueued { feedback } => state.mode.compile_mut().feedback.queue(feedback),
        EventKind::FeedbackResolved { execution_id, .. } => state.mode.compile_mut().feedback.resolve(execution_id),
        EventKind::Feedback { from, to, accepted } => state.mode.compile_mut().feedback.verdict(from, to, *accepted),
        // Exhaustion is a warning, not acceptance, failure, or invalidation.
        EventKind::FeedbackExhausted { .. } => {}
        EventKind::PublicationStarted { repository, heads } => {
            state.mode.compile_mut().publication = Some(Publication {
                repository: repository.clone(),
                heads: heads.clone(),
                status: "publishing".into(),
                head: None,
                error: None,
                started_at: event.timestamp,
                completed_at: None,
            });
            state.lifecycle.advance(Transition::Publish);
        }
        EventKind::PublicationCompleted { head } => {
            let graph = state.mode.compile_mut();
            graph.published.complete(head, graph.publication.as_mut(), event.timestamp);
            // Publication owns its phase and cannot be paused in place. A Run
            // Stop during write-back must still hold the next dispatch/review.
            let handoff = state.mode.compile_mut().batch_handoff.take().is_some();
            if handoff && !state.results_covered_by(&[]) {
                state.mode.compile_mut().publication = None;
            }
            state.lifecycle.advance(Transition::Published { handoff });
        }
        EventKind::PublicationFailed { error } => {
            if let Some(publication) = &mut state.mode.compile_mut().publication {
                publication.status = "failed".into();
                publication.error = Some(error.clone());
            }
            state.lifecycle.advance(Transition::PublicationFailed);
        }
        EventKind::MergerStarted { execution } => {
            state.mode.compile_mut().mergers.push(execution.clone());
            // Only the attempt owned by an active publication drives its state.
            // A continued publication-Merger conversation in the source
            // workspace stays standalone and must not re-enter that lifecycle.
            if execution.is_publication_merger()
                && state
                    .mode.compile_view().publication
                    .as_ref()
                    .is_some_and(|publication| publication.status == "publishing")
            {
                state.lifecycle.advance(Transition::Merge);
                if let Some(publication) = &mut state.mode.compile_mut().publication {
                    publication.status = "merging".into();
                }
            } else {
                state.lifecycle.advance(Transition::Recover { standalone: false });
            }
        }
        EventKind::MergerFinished {
            execution_id,
            head,
            output_bytes,
            metrics,
        } => {
            let repaired_node = state
                .mode.compile_view().mergers
                .iter()
                .find(|execution| execution.id == *execution_id && execution.status == "running")
                .and_then(|execution| {
                    execution.merger_node()
                        .map(|name| (name.to_string(), execution.revision))
                });
            if let Some(execution) = state.mode.mergers_mut().find(|e| e.id == *execution_id) {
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
                .mode.compile_view().mergers
                .iter()
                .any(|e| e.id == *execution_id && e.is_publication_merger());
            if publication_attempt
                && state
                    .mode.compile_view().publication
                    .as_ref()
                    .is_some_and(|publication| publication.status == "merging")
            {
                state.lifecycle.advance(Transition::Publish);
                if let Some(publication) = &mut state.mode.compile_mut().publication {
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
                        && node.status.failed_or_blocked()
                    {
                        node.resume_after_resolution(standalone);
                        state.lifecycle.advance(Transition::Recover { standalone: false });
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
                .mode.compile_view().mergers
                .iter()
                .find(|e| e.id == *execution_id && e.status == "running")
                .and_then(|e| {
                    e.merger_node()
                        .map(|s| (s.to_string(), e.revision))
                });
            if let Some(execution) = state.mode.mergers_mut().find(|e| e.id == *execution_id) {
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
                    if node.revision == revision && node.status != NodePhase::Completed {
                        // On restart the node fails before its in-flight Merger.
                        // Keep the interruption so Continue retries the original input.
                        if !node.is_user_paused() {
                            node.failure_kind = Some(FailureKind::WorkspaceConflict);
                        }
                        node.status = NodePhase::Blocked;
                        node.error = Some(format!(
                            "Workspace composition blocked: Merger failed: {error}"
                        ));
                    }
                }
            }
        }
        EventKind::Settled => {
            state.lifecycle.advance(Transition::Settle {
                complete: state.all_nodes_completed(),
            });
        }
    }
    true
}
