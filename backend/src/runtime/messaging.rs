//! Runtime messaging operations.
use super::*;

impl Runtime {
    fn queue_node_recovery(&mut self, scope: RecoveryScope) -> Result<(), String> {
        let mut roots = if scope == RecoveryScope::InterruptedOnly {
            self.state.interrupted_nodes()
        } else {
            self.state.failed_retry_nodes()
        };
        if scope == RecoveryScope::AllFailed {
            roots.extend(self.state.preparation_failed_nodes());
        }
        self.queue_recovery_roots(roots, scope == RecoveryScope::AllFailed, false)
    }

    fn queue_recovery_roots(
        &mut self,
        mut roots: Vec<String>,
        resume_failed: bool,
        targeted: bool,
    ) -> Result<(), String> {
        roots.sort();
        roots.dedup();
        if roots.is_empty() {
            return Ok(());
        }
        // Older Runs may already have failed after a settings save made while
        // the writer was active. Retarget the roots before changing their state.
        self.sync_failed_node_models(Some(&roots))?;
        // Recovery follows the failed execution's input, not the directory
        // it used. Standalone turns do not reopen their old graph branches.
        let source_direct_nodes: Vec<_> = roots
            .iter()
            .filter(|name| {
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
        recovery.retain(|name| {
            self.state.nodes.get(name).is_some_and(|node| {
                matches!(node.status.as_str(), "failed" | "blocked")
                    && ((!targeted && resume_failed)
                        || continuation_nodes.contains(name)
                        || (node.status == "blocked"
                            && !self.state.node_has_own_blocked_failure(name)))
            })
        });
        if recovery.is_empty() {
            return Ok(());
        }
        self.emit(EventKind::RecoveryQueued {
            nodes: recovery.into_iter().collect(),
            continuation_nodes,
            resume_failed,
            source_direct_nodes,
        })
    }

    /// Continue one node without retrying other failed branches or
    /// creating a user message. Global pause remains a run-wide barrier; only
    /// a single-node Run can be unpaused without scheduling unrelated work.
    pub fn resume_node(&mut self, node: &str) -> Result<(), String> {
        if !self.state.can_resume_node(node) {
            return Err("This node cannot be continued while it is running, blocked by another node, or the Run is paused".into());
        }
        if self.state.paused_direct_task() {
            // The turn is already queued. Preserve its original input and session.
            return self.resume_scheduling();
        }
        resolve_repository(
            &self.root,
            self.state.config.as_ref().ok_or("Missing config")?,
        )?;
        self.queue_recovery_roots(vec![node.to_string()], true, true)?;
        if self.state.paused {
            self.emit(EventKind::Paused { paused: false })?;
        }
        Ok(())
    }

    /// Record intent before terminating processes, including workers not yet spawned.
    /// Scheduling-only pauses (e.g. Planner revision drain) do not call this.
    pub fn request_execution_stop(
        &mut self,
        node: Option<&str>,
    ) -> Result<Vec<(String, String)>, String> {
        let executions: Vec<_> = self
            .state
            .executions
            .iter()
            .filter(|execution| {
                execution.status == "running" && node.is_none_or(|node| execution.node == node)
            })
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
        self.set_paused(paused, Some(scope))
    }

    /// Undo an internal scheduling-only pause without retrying failed work.
    pub fn resume_scheduling(&mut self) -> Result<(), String> {
        self.set_paused(false, None)
    }

    /// A message to one node may unpause the Run, but is not an explicit
    /// request to retry any unrelated failure.
    pub fn resume_after_intervention(&mut self) -> Result<(), String> {
        self.set_paused(false, Some(RecoveryScope::InterruptedOnly))
    }

    fn set_paused(
        &mut self,
        paused: bool,
        recovery: Option<RecoveryScope>,
    ) -> Result<(), String> {
        if matches!(
            self.state.phase.as_str(),
            "publishing" | "merging" | "publication_failed"
        ) {
            return Err("Publication has its own lifecycle; wait for it to finish or retry failed publication".into());
        }
        if self.state.phase == "launching_result"
            || self
                .state
                .result_execution
                .as_ref()
                .is_some_and(|execution| execution.status == "running")
        {
            return Err("Wait for the published result execution to finish".into());
        }
        if !self.state.approved {
            return Err("Approve the graph first".into());
        }
        if !paused {
            if self.state.executions.iter().any(|execution| {
                execution.status == "running"
                    && self.state.execution_stop_requests.contains(&execution.id)
            }) {
                return Err("Wait for paused executions to stop before continuing".into());
            }
            resolve_repository(
                &self.root,
                self.state.config.as_ref().ok_or("Missing config")?,
            )?;
            if let Some(scope) = recovery {
                self.queue_node_recovery(scope)?;
            }
        }
        self.emit(EventKind::Paused { paused })
    }

    /// Record a turn addressed to a completed node without changing its result
    /// or scheduling another execution. The finished Pi process cannot be steered.
    pub fn message_completed_node(
        &mut self,
        node: &str,
        instruction: &str,
        images: Option<Vec<ImageAttachment>>,
    ) -> Result<(), String> {
        if !self.state.approved
            || self.state.nodes.get(node).map(|n| n.status.as_str()) != Some("completed")
        {
            return Err("Select a completed node to message".into());
        }
        if !has_message_content(instruction, images.as_deref()) {
            return Err("Enter a message for the node".into());
        }
        self.emit(EventKind::NodeMessaged {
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

    #[allow(clippy::too_many_arguments)]
    pub fn edit_node_message_at(
        &mut self,
        node: &str,
        execution_id: &str,
        old_text: &str,
        instruction: &str,
        images: Option<Vec<ImageAttachment>>,
        selected_version: Option<usize>,
        user_turn_offset: Option<usize>,
    ) -> Result<(), String> {
        if !has_message_content(instruction, images.as_deref()) {
            return Err("Enter a replacement message".into());
        }
        let standalone = self.validate_node_turn(node, false)? == TurnIntent::Standalone;
        let selected = self
            .state
            .executions
            .iter()
            .find(|execution| {
                execution.id == execution_id
                    && execution.node == node
                    && (execution.completed_at.is_some() || execution.status == "running")
            })
            .ok_or("Select an active node message to edit")?;
        // An opening can be claimed by one attempt and delivered by a retry.
        // Branch at the original claim, but locate the Pi row in the writer's log.
        let task_card = if !self.is_serial()
            && user_turn_offset.is_none()
            && selected_version.is_none()
            && !self.state.superseded_execution_ids.contains(&selected.id)
        {
            self.state
                .graph
                .nodes
                .iter()
                .find(|n| n.id == node && n.task.trim() == old_text.trim())
                .map(|n| n.task.as_str())
        } else {
            None
        };
        let task_opening = task_card.and_then(|task| self.opening_attempts(selected, task));
        let (anchor, delivery, lookup_text) =
            task_opening.unwrap_or((selected, selected, old_text));
        let execution_id = anchor.id.clone();
        let recovered_opening = anchor.id != delivery.id;
        // Batch selection decides whether this edit needs private E/L evidence.
        // Source execution must not load a dormant private environment just to
        // branch a conversation; private admission validates it at dispatch.
        let historical_environment = if standalone || self.batch_workspaces() {
            None
        } else {
            self.environments()?
        };
        if let Some(store) = historical_environment {
            let input = anchor
                .input
                .as_ref()
                .ok_or("Historical environment input is unavailable")?;
            store.validate_result_metadata(input)?;
        }
        let superseded = self.state.superseded_execution_ids.contains(&anchor.id);
        // Resolve the retained prefix from durable events before reading the log,
        // so an abandoned suffix is never materialized.
        let mut retained_end = None;
        let anchor_index = self
            .state
            .executions
            .iter()
            .position(|execution| execution.id == anchor.id)
            .expect("validated edit anchor");
        if superseded && selected_version.is_none() {
            for event in &self.state.events {
                if let EventKind::ConversationEdited {
                    target,
                    from_execution_id,
                    from_output_offset,
                    ..
                } = &event.kind
                {
                    if target != node {
                        continue;
                    }
                    let Some((cut_index, cut)) = self
                        .state
                        .executions
                        .iter()
                        .enumerate()
                        .find(|(_, execution)| execution.id == *from_execution_id)
                    else {
                        continue;
                    };
                    if cut.session_id != anchor.session_id {
                        continue;
                    }
                    if cut_index < anchor_index {
                        retained_end = None;
                    }
                    if cut.id == anchor.id {
                        retained_end = *from_output_offset;
                    }
                }
            }
            let current_session = self.state.executions.iter().rev().find(|execution| {
                execution.node == node
                    && !self.state.superseded_execution_ids.contains(&execution.id)
            });
            if current_session.is_some_and(|execution| execution.session_id != anchor.session_id)
                || retained_end.is_none()
                || (current_session.is_none() && self.state.nodes[node].edit_execution_id.is_none())
            {
                return Err("Select a user turn retained in the active conversation".into());
            }
        }
        // A retained prefix only ever resolves a user row inside itself; a live
        // edit reads the whole log because it must prove the row is unique.
        let logged = self.store.log_bytes(&self.state.run_id, &delivery.id)?;
        let output = if logged > 0 {
            let limit = retained_end.map_or(usize::MAX, |end| end.min(logged));
            self.store
                .execution_log_page(&self.state.run_id, &delivery.id, 0, limit)?
                .content
        } else if delivery.output_bytes == 0 || delivery.output_bytes == delivery.output.len() {
            crate::session_branch::truncate_output(&delivery.output, retained_end)
        } else {
            String::new()
        };
        let start = self
            .state
            .events
            .iter()
            .position(|event| {
                matches!(&event.kind, EventKind::Started { execution, .. } if execution.id == delivery.id)
            })
            .ok_or("Missing execution start")?;
        let claimed_opening_sequence = match &self.state.events[start].kind {
            EventKind::Started {
                message_sequences: Some(seqs),
                ..
            } => seqs.iter().copied().min(),
            _ => None,
        };
        let user_turn_offset = if user_turn_offset.is_none() && selected_version.is_none() {
            crate::session_branch::unique_output_user_turn_offset(&output, lookup_text)
        } else {
            user_turn_offset
        };
        if superseded
            && selected_version.is_none()
            && !user_turn_offset
                .zip(retained_end)
                .is_some_and(|(offset, end)| offset < end)
        {
            return Err("Select a user turn retained in the active conversation".into());
        }
        let opening_event_sequence = self.state.events[..start]
            .iter()
            .rev()
            .find_map(|event| match &event.kind {
                EventKind::Invalidated {
                    target,
                    human: true,
                    ..
                }
                | EventKind::ConversationEdited { target, .. }
                    if target == node =>
                {
                    Some(event.sequence)
                }
                _ => None,
            })
            .unwrap_or(self.state.events[start].sequence);
        // Editing a Steer abandons that turn and later turns, not the other
        // user instructions already consumed inside the same execution.
        let withdrawn = self.state.withdrawn_steer_sequences();
        let steer_sequence = self.state.events[start..]
            .iter()
            .filter(|event| !withdrawn.contains(&event.sequence))
            .find_map(|event| match &event.kind {
                EventKind::Steered {
                    execution_id: owner,
                    instruction,
                    ..
                } if owner == &delivery.id && instruction.trim() == old_text.trim() => {
                    Some(event.sequence)
                }
                _ => None,
            });
        if task_opening.is_some() && steer_sequence.is_some() {
            // A text-only request cannot distinguish the task card from a
            // same-text steer. A transcript cursor still selects the steer.
            return Err("Multiple identical user turns match this Pi conversation".into());
        }
        let first_id = self
            .state
            .executions
            .iter()
            .find(|execution| execution.session_id == anchor.session_id && execution.node == node)
            .ok_or("Missing Pi session origin")?
            .id
            .clone();
        let session_dir = self.root.join("sessions").join(&first_id);
        let suffix = format!("_{}.jsonl", anchor.session_id);
        let persisted = fs::read_dir(&session_dir).ok().is_some_and(|entries| {
            entries
                .filter_map(Result::ok)
                .any(|entry| entry.file_name().to_string_lossy().ends_with(&suffix))
        });
        // A failed attempt that exited before Pi created its conversation has
        // no user turn to branch. The edit then replaces the message and the
        // next attempt starts the first turn in the retained session slot. A
        // completed or running conversation still fails closed if its history
        // disappeared, instead of silently losing the abandoned branch.
        let selector = user_turn_offset
            .map(|offset| crate::session_branch::output_user_turn(&output, offset, lookup_text))
            .transpose()?;
        let session_writer = self
            .state
            .executions
            .iter()
            .rev()
            .find(|execution| {
                execution.node == node
                    && execution.session_id == anchor.session_id
                    && !self.state.superseded_execution_ids.contains(&execution.id)
            })
            .unwrap_or(anchor);
        let pending = if !persisted && delivery.status == "failed" && selector.is_none() {
            None
        } else {
            Some(crate::session_branch::prepare_node_user_branch(
                &session_dir,
                &anchor.session_id,
                Path::new(&session_writer.worktree),
                lookup_text,
                delivery.started_at,
                delivery.completed_at.unwrap_or(u64::MAX),
                selector.as_ref(),
            )?)
        };
        let first_turn = pending
            .as_ref()
            .map_or(anchor.id == first_id, |branch| branch.first_user_turn);
        // Distinguish the execution's opening prompt from later Steers. Editing
        // an opening prompt must replace its pre-Started human event too; a
        // recovery attempt must not claim an older execution's opening event.
        let opening_event = self
            .state
            .events
            .iter()
            .position(|event| event.sequence == opening_event_sequence);
        let bound_directive = opening_event.is_some_and(|index| {
            index < start
                && !self.state.events[index + 1..start].iter().any(|event| {
                    matches!(&event.kind,
                EventKind::Started { execution, .. } if execution.node == node)
                })
        });
        let opening_event_sequence = match (bound_directive, claimed_opening_sequence) {
            (true, Some(claimed)) => opening_event_sequence.min(claimed),
            (false, Some(claimed)) => claimed,
            _ => opening_event_sequence,
        };
        let bound_opening = bound_directive || claimed_opening_sequence.is_some();
        let edits_opening = first_turn
            || (bound_opening && pending.as_ref().is_some_and(|turn| turn.first_in_execution));
        let from_event_sequence = if task_opening.is_some() {
            if !first_turn {
                return Err("The selected turn is not the node's opening task".into());
            }
            self.state.events[start].sequence
        } else if edits_opening {
            opening_event_sequence
        } else if user_turn_offset.is_some() {
            self.state.events[start].sequence
        } else {
            steer_sequence.unwrap_or(opening_event_sequence)
        };
        // Validate the exact turn before interrupting anything. Do not wait
        // on backend setup while holding the Run mutex: a retry can validate
        // again after setup finishes and the writer is registered.
        let session_id = anchor.session_id.clone();
        let access = crate::process_control::session_access(&session_id)?;
        let _gate = access.try_lock().map_err(|_| {
            "Cannot edit while this session is starting; retry after setup finishes".to_string()
        })?;
        let owners = self
            .request_execution_stop(Some(node))?
            .into_iter()
            .map(|(_, id)| crate::process_control::execution_owner(&self.state.run_id, node, &id))
            .collect::<Vec<_>>();
        // A settled or cancelled attempt can still have an idle or dying
        // writer. The stable session scope survives both ownership transfer
        // and a retry after the driver recorded the attempt's failure.
        crate::process_control::stop_owner_and_drain(
            &owners,
            &session_id,
            std::time::Duration::from_secs(2),
        )?;
        self.sync_failed_node_models(Some(&[node.to_string()]))?;
        let branch = pending.map(|branch| branch.commit()).transpose()?;
        if let Err(error) = self.emit(EventKind::ConversationEdited {
            literal_slash: crate::session_branch::literal_slash_for_edit(
                branch.as_ref(), instruction, images.as_ref().is_some_and(|items| !items.is_empty()),
            ),
            nodes: vec![node.into()],
            target: node.into(),
            instruction: instruction.trim().into(),
            images,
            from_execution_id: execution_id,
            from_event_sequence,
            // A delivery cursor cannot address the earlier attempt's log.
            from_output_offset: if recovered_opening {
                None
            } else {
                user_turn_offset
            },
            old_instruction: old_text.into(),
            first_turn,
            selected_version,
            source_direct: standalone,
        }) {
            return Err(match branch {
                Some(branch) => match branch.rollback() {
                    Ok(()) => error,
                    Err(rollback) => format!("{error}; {rollback}"),
                },
                None => error,
            });
        }
        Ok(())
    }

    /// The task card knows only the graph task. Recover the exact Pi user
    /// turn if it also included queued messages or was delivered by a retry.
    fn opening_attempts<'a>(
        &'a self,
        selected: &'a Execution,
        task: &str,
    ) -> Option<(&'a Execution, &'a Execution, &'a str)> {
        let mut attempts = self.state.executions.iter().filter(|e| {
            e.node == selected.node
                && e.session_id == selected.session_id
                && !self.state.superseded_execution_ids.contains(&e.id)
        });
        let first = attempts.next()?;
        let mut binding = self.node_input_binding(&first.id)?;
        if binding.0 != task {
            self.queued_task_opening(first, task, &[])?;
        }
        let mut delivery = first;
        let mut includes_selected = first.id == selected.id;
        for next in attempts {
            if delivery.status != "failed" || self.execution_has_session_activity(delivery) {
                break;
            }
            let Some(next_binding) = self.node_input_binding(&next.id) else {
                break;
            };
            // A retry only claims the newly queued suffix. Never match an
            // arbitrary follow-up just because it starts with the same task.
            if next_binding != binding
                && (next_binding.2 != binding.2
                    || self
                        .queued_task_opening(next, binding.0, binding.1.unwrap_or_default())
                        .is_none())
            {
                break;
            }
            binding = next_binding;
            delivery = next;
            includes_selected |= delivery.id == selected.id;
        }
        (includes_selected && (first.id != delivery.id || binding.0 != task))
            .then_some((first, delivery, binding.0))
    }

    fn queued_task_opening(
        &self,
        attempt: &Execution,
        prefix: &str,
        prior_images: &[ImageAttachment],
    ) -> Option<()> {
        let (bound, images, _) = self.node_input_binding(&attempt.id)?;
        let suffix = bound.strip_prefix(prefix)?.strip_prefix("\n\n")?;
        let extra = images.unwrap_or_default().strip_prefix(prior_images)?;
        let start = self.state.events.iter().rev().find(|event| {
            matches!(&event.kind, EventKind::Started { execution, .. } if execution.id == attempt.id)
        })?;
        let (prompt, attachments) = NodeState {
            pending_messages: self
                .state
                .claimed_task_messages(start.sequence, &attempt.id),
            ..Default::default()
        }
        .pending_prompt_after_images(prior_images.len())?;
        (suffix == prompt && extra == attachments.as_deref().unwrap_or_default()).then_some(())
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
        if self.state.phase == "planning" {
            return Err("Wait for planning to finish".into());
        }
        if matches!(
            self.state.phase.as_str(),
            "publishing" | "merging" | "publication_failed"
        ) && (!allow_disjoint_publication || !self.private_continuation_during_publication(node))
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
        self.emit(EventKind::WorkspaceResolved {
            execution_id: execution.id.clone(),
            head,
            nodes: if self.state.is_standalone(execution) {
                vec![node.to_owned()]
            } else {
                downstream(&self.state.graph, node).into_iter().collect()
            },
        })
    }
}
