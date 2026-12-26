//! Runtime messaging operations.
use crate::model::RunPhase;
use super::*;

mod edit;

impl Runtime {
    fn node_recovery_events(&self, scope: RecoveryScope) -> Vec<EventKind> {
        let mut roots = if scope == RecoveryScope::InterruptedOnly {
            self.state.interrupted_nodes()
        } else {
            self.state.failed_retry_nodes()
        };
        if scope == RecoveryScope::AllFailed {
            roots.extend(self.state.preparation_failed_nodes());
        }
        self.recovery_events(roots, scope == RecoveryScope::AllFailed, false)
    }

    fn recovery_events(
        &self,
        mut roots: Vec<String>,
        resume_failed: bool,
        targeted: bool,
    ) -> Vec<EventKind> {
        roots.sort();
        roots.dedup();
        if roots.is_empty() {
            return Vec::new();
        }
        // Older Runs may already have failed after a settings save made while
        // the writer was active. Retarget the roots before changing their state.
        let mut events: Vec<_> = self.failed_node_models_event(Some(&roots)).into_iter().collect();
        // Recovery follows the failed execution's input, not the directory
        // it used. Standalone turns do not reopen their old graph branches.
        let source_direct_nodes: Vec<_> = roots
            .iter()
            .filter(|name| {
                let node = &self.state.nodes[*name];
                if node.admission_blocked() {
                    return node.pending_intent() == TurnIntent::Standalone;
                }
                self.state.latest_attempt(name).is_some_and(|execution| {
                    execution.status == "failed" && self.state.is_standalone(execution)
                })
            })
            .cloned()
            .collect();
        let graph_roots = roots
            .iter()
            .filter(|name| !source_direct_nodes.contains(name))
            .map(String::as_str);
        let mut recovery = crate::compiler::DependencyIndex::children(&self.state.graph)
            .reachable(graph_roots);
        recovery.extend(source_direct_nodes.iter().cloned());
        let continuation_nodes = roots;
        // A paused upstream turn can have a previously failed child. Only a
        // retry of all failures may reset that child's own attempt. If the
        // upstream result changes, Finished invalidates its consumers instead.
        let own_blocks = std::cell::OnceCell::new();
        recovery.retain(|name| {
            self.state.nodes.get(name).is_some_and(|node| {
                matches!(node.status.as_str(), "failed" | "blocked")
                    && ((!targeted && resume_failed)
                        || continuation_nodes.contains(name)
                        || (node.status == "blocked"
                            && !node.admission_blocked()
                            && !own_blocks.get_or_init(|| self.state.own_blocked_failures())
                                .contains(name.as_str())))
            })
        });
        if recovery.is_empty() {
            return events;
        }
        events.push(EventKind::RecoveryQueued {
            nodes: recovery.into_iter().collect(),
            continuation_nodes,
            resume_failed,
            source_direct_nodes,
        });
        events
    }

    /// Continue one node without retrying other failed branches or
    /// creating a user message. Global pause remains a run-wide barrier; only
    /// a single-node Run can be unpaused without scheduling unrelated work.
    pub fn resume_node(&mut self, node: &str) -> Result<(), String> {
        let events = self.resume_node_events(node)?;
        self.emit_outputs(events)
    }

    pub(crate) fn resume_node_events(&self, node: &str) -> Result<Vec<EventKind>, String> {
        if !self.state.can_resume_node(node) {
            return Err("This node cannot be continued while it is running, blocked by another node, or the Run is paused".into());
        }
        if self.state.paused_direct_task() {
            // The turn is already queued. Preserve its original input and session.
            return self.scheduling_events(false, None);
        }
        resolve_repository(
            &self.root,
            self.state.config.as_ref().ok_or("Missing config")?,
        )?;
        let mut events = self.recovery_events(vec![node.to_string()], true, true);
        if self.state.paused {
            events.push(EventKind::Paused { paused: false });
        }
        Ok(events)
    }

    /// Record intent before terminating processes, including workers not yet spawned.
    /// Scheduling-only pauses (e.g. Planner revision drain) do not call this.
    pub fn request_execution_stop(
        &mut self,
        node: Option<&str>,
    ) -> Result<Vec<(String, String)>, String> {
        self.request_stop_where(|execution| node.is_none_or(|node| execution.node == node))
    }

    fn request_stop_where(
        &mut self,
        selected: impl Fn(&Execution) -> bool,
    ) -> Result<Vec<(String, String)>, String> {
        let executions: Vec<_> = self
            .state
            .executions
            .iter()
            .filter(|execution| execution.status == "running" && selected(execution))
            .map(|execution| (execution.node.clone(), execution.id.clone()))
            .collect();
        if !executions.is_empty() {
            self.emit(EventKind::ExecutionStopRequested {
                execution_ids: executions.iter().map(|(_, id)| id.clone()).collect(),
            })?;
        }
        Ok(executions)
    }

    pub fn pause(&mut self, paused: bool) -> Result<(), String> {
        let events = self.pause_events(paused)?;
        self.emit_outputs(events)
    }

    pub(crate) fn pause_events(&self, paused: bool) -> Result<Vec<EventKind>, String> {
        // Resuming interrupted or queued work must not silently retry an
        // unrelated failure. Once that work settles, Continue remains
        // available for an explicit retry of the failed nodes.
        let paused_work = !self.state.interrupted_nodes().is_empty()
            || (self.state.paused
                && self
                    .state
                    .nodes
                    .values()
                    .any(|node| matches!(node.status.as_str(), "waiting" | "dirty")));
        let scope = if paused_work {
            RecoveryScope::InterruptedOnly
        } else {
            RecoveryScope::AllFailed
        };
        self.scheduling_events(paused, Some(scope))
    }

    /// Undo an internal scheduling-only pause without retrying failed work.
    pub fn resume_scheduling(&mut self) -> Result<(), String> {
        let events = self.scheduling_events(false, None)?;
        self.emit_outputs(events)
    }

    /// A message to one node may unpause the Run, but is not an explicit
    /// request to retry any unrelated failure.
    pub fn resume_after_intervention(&mut self) -> Result<(), String> {
        let events = self.intervention_resume_events()?;
        self.emit_outputs(events)
    }

    pub(crate) fn intervention_resume_events(&self) -> Result<Vec<EventKind>, String> {
        self.scheduling_events(false, Some(RecoveryScope::InterruptedOnly))
    }

    fn scheduling_events(
        &self,
        paused: bool,
        recovery: Option<RecoveryScope>,
    ) -> Result<Vec<EventKind>, String> {
        if let Some(reason) = self.state.pause_blocker(paused) {
            return Err(reason.into());
        }
        let mut events = Vec::new();
        if !paused {
            resolve_repository(
                &self.root,
                self.state.config.as_ref().ok_or("Missing config")?,
            )?;
            if let Some(scope) = recovery {
                events = self.node_recovery_events(scope);
            }
        }
        events.push(EventKind::Paused { paused });
        Ok(events)
    }

    /// Record a turn addressed to a completed node without changing its result
    /// or scheduling another execution. The finished Pi process cannot be steered.
    pub fn message_completed_node(
        &mut self,
        node: &str,
        instruction: &str,
        images: Option<Vec<ImageAttachment>>,
    ) -> Result<(), String> {
        let event = self.completed_node_message(node, instruction, images)?;
        self.emit(event)
    }

    pub(crate) fn completed_node_message(
        &self, node: &str, instruction: &str, images: Option<Vec<ImageAttachment>>,
    ) -> Result<EventKind, String> {
        if !self.state.approved
            || self.state.nodes.get(node).map(|n| n.status.as_str()) != Some("completed")
        {
            return Err("Select a completed node to message".into());
        }
        if !has_message_content(instruction, images.as_deref()) {
            return Err("Enter a message for the node".into());
        }
        Ok(EventKind::NodeMessaged {
            node: node.into(),
            instruction: instruction.trim().into(),
            images,
            queued: false,
            literal_slash: false,
            request_id: None,
        })
    }

    /// Waiting/invalidated nodes already have scheduled work. Add input without
    /// turning it into a continuation of stale files or waking a paused Run.
    pub(crate) fn queue_waiting_node_message(
        &mut self,
        node: &str,
        instruction: &str,
        images: Option<Vec<ImageAttachment>>,
        request_id: Option<String>,
        literal_slash: bool,
    ) -> Result<bool, String> {
        let state = self.state.nodes.get(node).ok_or("Select a node")?;
        if !matches!(state.status.as_str(), "waiting" | "dirty" | "blocked") {
            return Ok(false);
        }
        if !self.state.approved {
            return Err("Approve the graph before updating a node".into());
        }
        if !has_message_content(instruction, images.as_deref()) {
            return Err("Enter an instruction for the node".into());
        }
        self.emit(EventKind::NodeMessaged {
            node: node.into(),
            instruction: instruction.trim().into(),
            images,
            queued: true,
            literal_slash,
            request_id,
        })?;
        Ok(true)
    }

    pub fn intervene(&mut self, node: &str, instruction: &str) -> Result<(), String> {
        self.intervene_with_images(node, instruction, None)
    }

    pub fn intervene_with_images(
        &mut self,
        node: &str,
        instruction: &str,
        images: Option<Vec<ImageAttachment>>,
    ) -> Result<(), String> {
        self.intervene_with_request_id(node, instruction, images, None, false)
    }

    pub(crate) fn intervene_with_request_id(
        &mut self,
        node: &str,
        instruction: &str,
        images: Option<Vec<ImageAttachment>>,
        request_id: Option<String>,
        literal_slash: bool,
    ) -> Result<(), String> {
        if !has_message_content(instruction, images.as_deref()) {
            return Err("Enter an instruction for the node".into());
        }
        if self.queue_waiting_node_message(node, instruction, images.clone(), request_id.clone(), literal_slash)? {
            return Ok(());
        }
        if !self.state.executions.iter().any(|execution| {
            execution.node == node && (execution.after.is_some() || execution.status == "failed")
        }) {
            return Err("No previous node session to continue; revise the plan instead".into());
        }
        let standalone = self.validate_node_turn(node, true)? == TurnIntent::Standalone;
        // Only legacy graphs can transfer a terminal's lineage back to a parent.
        let shared_workspace = !standalone
            && !self.state.planner_workspaces()
            && self.terminal_workspace_for(node).is_some();
        self.sync_failed_node_models(Some(&[node.to_string()]))?;
        self.emit(EventKind::Invalidated {
            nodes: vec![node.into()],
            target: node.into(),
            instruction: instruction.trim().into(),
            human: true,
            literal_slash,
            request_id,
            images,
            workspace: None,
            shared_workspace,
            source_direct: standalone,
        })
    }

    /// Re-edit a settled Pi user turn, keeping the abandoned conversation as
    /// another branch in Pi's session file. Only the edited conversation is rerun.
    pub fn edit_node_message(
        &mut self,
        node: &str,
        execution_id: &str,
        old_text: &str,
        instruction: &str,
        images: Option<Vec<ImageAttachment>>,
    ) -> Result<(), String> {
        self.edit_node_message_with_version(node, execution_id, old_text, instruction, images, None)
    }

    pub fn edit_node_message_with_version(
        &mut self,
        node: &str,
        execution_id: &str,
        old_text: &str,
        instruction: &str,
        images: Option<Vec<ImageAttachment>>,
        selected_version: Option<usize>,
    ) -> Result<(), String> {
        self.edit_node_message_at(
            node,
            execution_id,
            old_text,
            instruction,
            images,
            selected_version,
            None,
        )
    }

    /// Only callers that proved the previous input was unstarted may use this
    /// binding. Started/Prepared by themselves are not consumption receipts.
    pub(super) fn bound_node_input(
        &self,
        previous: &Execution,
    ) -> Option<(String, Option<Vec<ImageAttachment>>, bool)> {
        let (text, images, literal) = self.node_input_binding(&previous.id)?;
        Some((text.to_owned(), images.map(|items| items.to_vec()), literal))
    }

    fn node_input_binding(&self, id: &str) -> Option<(&str, Option<&[ImageAttachment]>, bool)> {
        self.state
            .events
            .iter()
            .rev()
            .find_map(|event| match &event.kind {
                EventKind::NodeInputBound {
                    execution_id,
                    instruction,
                    images,
                    literal_slash,
                    ..
                } if execution_id == id => {
                    Some((instruction.as_str(), images.as_deref(), *literal_slash))
                }
                _ => None,
            })
    }

    /// A node's instruction slot outlives the turn that used it. Once dispatched,
    /// it belongs to that attempt, not every later passive message. Dispatch is
    /// not consumption: a proven unstarted retry restores its bound input below.
    /// Return (include instruction, literal slash) from the same durable event.
    pub(super) fn instruction_delivery(
        &self,
        node: &str,
        messages: &[PendingNodeMessage],
        recover: bool,
    ) -> (bool, bool) {
        let repairing = !self.state.nodes[node].feedback_inputs.is_empty();
        let Some(directive) = self
            .state
            .events
            .iter()
            .rev()
            .find(|event| match &event.kind {
                EventKind::Invalidated {
                    target,
                    instruction,
                    images,
                    human,
                    ..
                } => target == node && (!repairing || !human)
                    && has_message_content(instruction, images.as_deref()),
                // Direct's opening images live on Routed, not Invalidated.
                // They belong to that dispatch, not a later empty Continue.
                EventKind::Routed { plan_type, images: Some(_) } => plan_type == "serial" && node == "task",
                EventKind::ConversationEdited { target, .. } => target == node,
                EventKind::FeedbackContinuationQueued { node: target, .. } => target == node,
                _ => false,
            })
        else {
            return (true, false);
        };
        let queued = messages
            .iter()
            .any(|message| message.sequence == directive.sequence);
        let dispatched = self.state.events.iter().any(|event| event.sequence > directive.sequence
            && matches!(&event.kind, EventKind::Started { execution, .. }
                if execution.node == node && !self.state.superseded_execution_ids.contains(&execution.id)));
        let literal = matches!(&directive.kind,
            EventKind::ConversationEdited { literal_slash: true, .. }
            | EventKind::Invalidated { literal_slash: true, .. });
        (!queued && (!dispatched || recover), literal)
    }

    /// All turns respect publication and writer ownership. Only an in-graph
    /// turn can invalidate descendants or require the old source snapshot.
    fn validate_node_turn(
        &self,
        node: &str,
        allow_disjoint_publication: bool,
    ) -> Result<TurnIntent, String> {
        if self
            .state
            .result_execution
            .as_ref()
            .is_some_and(|e| e.status == "running")
        {
            return Err("Wait for the native result writer or recover its interrupted execution before editing nodes".into());
        }
        if self.state.phase == RunPhase::Planning {
            return Err("Wait for planning to finish".into());
        }
        if self.state.phase.owns_publication() && (!allow_disjoint_publication || !self.private_continuation_during_publication(node))
        {
            return Err("This node shares publication inputs or has no retained private workspace; wait for delivery or retry failed publication".into());
        }
        if !self.state.approved {
            return Err("Approve the graph before updating a node".into());
        }
        if !self.state.nodes.contains_key(node) {
            return Err("Select a node".into());
        }
        self.require_current_file_contract()?;
        if self.batch_workspaces() && self.state.message_intent(node) == TurnIntent::Standalone {
            return Ok(TurnIntent::Standalone);
        }
        let affected = downstream(&self.state.graph, node);
        if self.state.executions.iter().any(|execution| {
            execution.status == "running"
                && execution.node != node
                && self.affected_writer(&execution.node, &affected)
        }) {
            return Err("Wait for dependent nodes and feedback repairs to finish before updating this node".into());
        }
        if self.state.mergers.iter().any(|merger| {
            merger.status == "running"
                && merger
                    .node
                    .strip_prefix("merge:")
                    .is_some_and(|target| self.affected_writer(target, &affected))
        }) {
            return Err("Wait for running mergers in this branch before updating this node".into());
        }
        let repository = resolve_repository(
            &self.root,
            self.state.config.as_ref().ok_or("Missing config")?,
        )?;
        let private = if self.state.planner_workspaces() {
            self.state.graph.nodes.iter().find(|n| n.id == node)
                .is_some_and(|n| self.dag_private_workspace(n))
        } else {
            self.batch_workspaces() && !self.shared_source_workspace()
        };
        if private && !workspace::is_standard_git(&repository) {
            // Explicit node updates must not be blocked by live user edits;
            // they only require the recorded source snapshot to still exist.
            workspace::check_shadow_base(&repository, self.latest_source_head())?;
        }
        Ok(TurnIntent::Graph)
    }

    pub fn resolved(&mut self, node: &str) -> Result<(), String> {
        let events = self.resolution_events(node)?;
        self.emit_outputs(events)
    }

    pub(crate) fn resolution_events(&self, node: &str) -> Result<Vec<EventKind>, String> {
        self.require_current_file_contract()?;
        let repository = resolve_repository(
            &self.root,
            self.state.config.as_ref().ok_or("Missing config")?,
        )?;
        if self.active()
            || self.state.nodes.get(node).map(|node| node.status.as_str()) != Some("blocked")
        {
            return Err("Pause first and select a blocked node".into());
        }
        let execution = self
            .state
            .executions
            .iter()
            .rev()
            .find(|execution| execution.node == node)
            .filter(|execution| {
                execution.status == "failed" && !self.state.stale_node_attempt(execution)
            })
            .ok_or("No current failed workspace to resolve")?;
        let path = Path::new(&execution.worktree);
        if Self::same_workspace_path(path, &repository) {
            return Err("Source-native nodes have no private Git composition to resolve; retry the node instead".into());
        }
        // Even a recorded preparation head may still be an ancestor in a
        // reused slot. Check ownership before staging any manual edits.
        if self
            .state.workspace_owner(execution)
            .is_none_or(|owner| owner.id != execution.id)
        {
            return Err("Cannot resolve workspace: its private directory was reassigned".into());
        }
        // Lazy source materialization updates the worker's Job before the
        // durable Prepared event. A composition failure can therefore retain an
        // empty `before`; the owned slot's pinned base is its recovery evidence.
        // Never substitute that ref for a nonempty recorded preparation head.
        let base = if execution.before.is_empty() {
            if !workspace::has_private_git(path) {
                return Err("Cannot resolve workspace: its private preparation evidence is missing".into());
            }
            workspace::git(path, &["rev-parse", "--verify", "refs/pi-n/base^{commit}"]).map_err(
                |error| {
                    format!(
                        "Cannot resolve workspace without its recorded preparation base: {error}"
                    )
                },
            )?
        } else {
            execution.before.clone()
        };
        // Reject missing/discarded history before staging or committing a repair.
        workspace::verify_prepared_ancestor(path, &base)?;
        let exclusions = self.exclusions()?;
        if crate::workspace_view::is_bound(path) {
            crate::graph_merge::finish_project_resolution(path, &exclusions)?;
        }
        // Managed environment scopes are untracked by design; ignore them when
        // checking whether the user finished committing the resolution.
        if !workspace::git(path, &["status", "--porcelain", "--untracked-files=no"])?.is_empty()
            || workspace::git(path, &["rev-parse", "-q", "--verify", "MERGE_HEAD"]).is_ok()
        {
            return Err("Resolve all conflicts and commit the merge in this worktree first".into());
        }
        let config = self.state.config.as_ref().ok_or("Missing config")?;
        let repository = resolve_repository(&self.root, config)?;
        workspace::verify_prepared_ancestor(path, &base)?;
        let head = workspace::snapshot_node_scoped(
            path,
            &repository,
            node,
            Some(&self.state.run_id),
            &exclusions,
        )?;
        // This was a preparation failure, not a completed node task. Commit
        // the resolved inputs without emitting a fictitious Finished event.
        Ok(vec![EventKind::WorkspaceResolved {
            execution_id: execution.id.clone(),
            head,
            nodes: if self.state.is_standalone(execution) {
                vec![node.to_owned()]
            } else {
                downstream(&self.state.graph, node).into_iter().collect()
            },
        }])
    }
}
