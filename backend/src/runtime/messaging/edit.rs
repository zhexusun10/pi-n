//! A Run cut belongs to the original attempt, but only the current Pi writer
//! can move its leaf. Neither identity selects the workspace for dispatch.
use super::*;
use crate::{
    process_control,
    session_branch::{self, ExecutionUser, UserBranch},
};

const NOT_RETAINED: &str = "Select a user turn retained in the active conversation";
const AMBIGUOUS: &str = "Multiple identical user turns match this Pi conversation";

struct EditRequest<'a> {
    node: &'a str,
    execution_id: &'a str,
    old_text: &'a str,
    instruction: &'a str,
    images: Option<Vec<ImageAttachment>>,
    selected_version: Option<usize>,
    offset: Option<usize>,
}

/// A retry can deliver the opening claimed by an earlier attempt. Its row
/// identifies the Pi entry but its byte cursor cannot address the claim's log.
struct Source<'a> {
    anchor: &'a Execution,
    delivery: &'a Execution,
    lookup_text: &'a str,
    task_only: bool,
}

struct Cut {
    from_execution_id: String,
    from_event_sequence: i64,
    from_output_offset: Option<usize>,
    retained_steer_sequences: Vec<i64>,
    first_turn: bool,
}

pub(crate) struct EditPlan<'a> {
    request: EditRequest<'a>,
    intent: TurnIntent,
    cut: Cut,
    writer_id: String,
    session_id: String,
    forked: bool,
    branch: Option<UserBranch>,
}

impl Runtime {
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
        self.prepare_node_edit(
            node, execution_id, old_text, instruction, images, selected_version, user_turn_offset,
        )?.apply_exclusive(self, Runtime::emit_outputs)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn prepare_node_edit<'a>(
        &mut self,
        node: &'a str,
        execution_id: &'a str,
        old_text: &'a str,
        instruction: &'a str,
        images: Option<Vec<ImageAttachment>>,
        selected_version: Option<usize>,
        user_turn_offset: Option<usize>,
    ) -> Result<EditPlan<'a>, String> {
        let request = EditRequest {
            node,
            execution_id,
            old_text,
            instruction,
            images,
            selected_version,
            offset: user_turn_offset,
        };
        if !has_message_content(request.instruction, request.images.as_deref()) {
            return Err("Enter a replacement message".into());
        }
        self.check_opening_recovery(request.node, true)?;
        let intent = self.validate_node_turn(request.node, NodeUpdate::HistoryEdit)?;
        let saved = self.saved_cut(&request);
        // A version is a prior side of an edit, not a text-only lookup.
        // Falling through here can cut an unrelated, still-retained row.
        if request.selected_version.is_some() && saved.is_none() {
            return Err(NOT_RETAINED.into());
        }
        let source = self.edit_source(&request, saved.as_ref())?;
        let writer = self.state.node_edit_writer(request.node).ok_or(NOT_RETAINED)?;
        self.pending_edit_seal(writer)?;
        // Private batch admission validates its own environment at dispatch.
        // Editing a conversation must not load a dormant private environment.
        if intent != TurnIntent::Standalone && !self.batch_workspaces() {
            if let Some(store) = self.environments()? {
                let input =
                    source.anchor.input.as_ref().ok_or("Historical environment input is unavailable")?;
                store.validate_result_metadata(input)?;
            }
        }

        let (cut, branch) = if let Some(cut) = saved {
            let branch = session_branch::prepare_execution_user_branch(
                &self.root,
                &self.state,
                source.delivery,
                writer,
                source.lookup_text,
                None,
            )?;
            // The saved entry was cut. An active equal-text row would
            // be a different turn, not an alias for this saved version.
            if branch.active || branch.first_user_turn != cut.first_turn {
                return Err(NOT_RETAINED.into());
            }
            (cut, Some(branch))
        } else {
            let evidence = self.edit_evidence(&source)?;
            let row = evidence.select(&source, &request)?;
            let branch = self.prepare_edit_branch(&source, writer, &request, &evidence, row)?;
            let cut = evidence.cut(&self.state, &source, row, branch.as_ref())?;
            (cut, branch)
        };
        if cut.first_turn {
            self.state.graph.validate_task(node, instruction, self.state.plan_type.as_deref())?;
        }
        Ok(EditPlan {
            request,
            intent,
            cut,
            writer_id: writer.id.clone(),
            session_id: writer.session_id.clone(),
            forked: writer.session_id != source.anchor.session_id,
            branch,
        })
    }

    fn edit_source<'a>(
        &'a self,
        request: &EditRequest<'a>,
        saved: Option<&Cut>,
    ) -> Result<Source<'a>, String> {
        let selected = self
            .state
            .executions
            .iter()
            .find(|e| {
                e.id == request.execution_id
                    && e.node == request.node
                    && (e.completed_at.is_some() || e.status == "running")
            })
            .ok_or("Select an active node message to edit")?;
        // Task-only cuts record the delivering Started, including when
        // earlier attempts claimed the queued prefix. The graph task may
        // have changed since then, so use that dispatch's bound prompt.
        if let Some(cut) = saved.filter(|cut| cut.first_turn && !self.is_serial()) {
            let event = self.state.events.iter().find(|e| e.sequence == cut.from_event_sequence);
            if let Some(EventKind::Started { execution, message_sequences, .. }) = event.map(|e| &e.kind) {
                if execution.id != selected.id
                    || message_sequences.as_ref().is_some_and(|ids| !ids.is_empty())
                {
                    let delivery = self
                        .state
                        .executions
                        .iter()
                        .find(|e| {
                            e.id == execution.id
                                && e.node == selected.node
                                && e.session_id == selected.session_id
                        })
                        .ok_or(NOT_RETAINED)?;
                    let lookup_text = self.node_input_binding(&delivery.id).ok_or(NOT_RETAINED)?.text;
                    return Ok(Source { anchor: selected, delivery, lookup_text, task_only: true });
                }
            }
        } else if !self.is_serial() && request.offset.is_none() && request.selected_version.is_none() {
            let opening = self
                .state
                .graph
                .nodes
                .iter()
                .find(|n| n.id == request.node && n.task.trim() == request.old_text.trim())
                .and_then(|n| self.opening_attempts(selected, &n.task));
            if let Some(opening) = opening {
                return Ok(opening);
            }
        }
        // The message still belongs to its first claim. Only its Pi lookup
        // moves to the delivering retry, never a Steer's log cursor.
        let mut delivery = selected;
        if request.offset.is_none() && selected.status == "failed" {
            if let Some(original) = self.node_input_binding(&selected.id)
                .filter(|input| input.text.trim() == request.old_text.trim())
            {
                for (next, input) in self.input_replays(selected) {
                    // A combined request cannot be edited as just one component.
                    if !input.matches(original.text, original.images, original.literal_slash) {
                        return Err(NOT_RETAINED.into());
                    }
                    delivery = next;
                }
            }
        }
        Ok(Source { anchor: selected, delivery, lookup_text: request.old_text, task_only: false })
    }

    /// The task card knows only the graph task. Recover the exact Pi user
    /// turn if it also included queued messages or was delivered by a retry.
    fn opening_attempts<'a>(&'a self, selected: &'a Execution, task: &str) -> Option<Source<'a>> {
        let superseded = &self.state.superseded_execution_ids;
        let mut attempts = self.state.executions.iter().filter(|e| e.node == selected.node);
        let first = attempts.find(|e| {
            e.session_id == selected.session_id && (e.id == selected.id || !superseded.contains(&e.id))
        })?;
        let mut binding = self.node_input_binding(&first.id)?;
        if binding.text != task {
            self.queued_task_opening(first, task, &[])?;
        }
        let mut delivery = first;
        let mut includes_selected = first.id == selected.id;
        for (next, input) in self.input_replays(first) {
            // A replay can also claim a newly queued suffix.
            if !input.matches(binding.text, binding.images, binding.literal_slash) {
                if input.literal_slash != binding.literal_slash {
                    return None;
                }
                self.queued_task_opening(next, binding.text, binding.images.unwrap_or_default())?;
            }
            binding = input;
            delivery = next;
            includes_selected |= delivery.id == selected.id;
        }
        (includes_selected && (first.id != delivery.id || binding.text != task)).then_some(Source {
            anchor: first,
            delivery,
            lookup_text: binding.text,
            task_only: true,
        })
    }

    fn queued_task_opening(
        &self,
        attempt: &Execution,
        prefix: &str,
        prior_images: &[ImageAttachment],
    ) -> Option<()> {
        let input = self.node_input_binding(&attempt.id)?;
        let suffix = input.text.strip_prefix(prefix)?.strip_prefix("\n\n")?;
        let extra = input.images.unwrap_or_default().strip_prefix(prior_images)?;
        let start = self.state.events.iter().rev().find(
            |event| matches!(&event.kind, EventKind::Started { execution, .. } if execution.id == attempt.id),
        )?;
        let (prompt, attachments) = NodeState {
            pending_messages: self.state.claimed_task_messages(start.sequence, &attempt.id),
            ..Default::default()
        }
        .pending_prompt_after_images(prior_images.len())?;
        (suffix == prompt && extra == attachments.as_deref().unwrap_or_default()).then_some(())
    }

    /// A version index is presentation metadata, not permission to scan
    /// abandoned output. A saved input is either the original side of a cut
    /// or its replacement, dispatched by the selected attempt.
    fn saved_cut(&self, request: &EditRequest<'_>) -> Option<Cut> {
        request.selected_version?;
        if request.offset.is_some()
            || !self.state.superseded_execution_ids.iter().any(|id| id == request.execution_id)
        {
            return None;
        }
        let events = &self.state.events;
        // A later cut at this or an earlier attempt retires the old
        // boundary, even when it retained zero bytes. Use execution order,
        // never the writer ID or the execution's wall-clock time.
        let earlier: BTreeSet<_> = self
            .state
            .executions
            .iter()
            .take_while(|e| e.id != request.execution_id)
            .filter(|e| e.node == request.node)
            .map(|e| e.id.as_str())
            .collect();
        let previous = events.iter().rev().find(|event| matches!(&event.kind,
            EventKind::ConversationEdited { target, from_execution_id, .. }
                if target == request.node
                    && (from_execution_id == request.execution_id || earlier.contains(from_execution_id.as_str()))
        ))?;
        let EventKind::ConversationEdited {
            old_instruction,
            from_execution_id,
            from_event_sequence,
            from_output_offset,
            retained_steer_sequences,
            first_turn,
            selected_version,
            ..
        } = &previous.kind
        else {
            return None;
        };
        if from_execution_id == request.execution_id {
            if old_instruction.trim() != request.old_text.trim() {
                return None;
            }
            if !first_turn
                && from_output_offset.is_some_and(|end| end > 0)
                && self.state.execution_branch().retained_end(from_execution_id) != *from_output_offset
            {
                return None;
            }
            return Some(Cut {
                from_execution_id: from_execution_id.clone(),
                from_event_sequence: *from_event_sequence,
                from_output_offset: *from_output_offset,
                retained_steer_sequences: retained_steer_sequences.clone(),
                first_turn: *first_turn,
            });
        }

        // Switching back to the original may have retired its replacement
        // without ever cutting that replacement's own execution.
        let start = events.iter().position(|e| {
            matches!(&e.kind,
                EventKind::Started { execution, .. } if execution.id == request.execution_id
            )
        })?;
        let edit = opening_directive(&events[..start], request.node)?;
        let EventKind::ConversationEdited { instruction, first_turn, from_event_sequence: root, .. } =
            &edit.kind
        else {
            return None;
        };
        if selected_version.is_none()
            || previous.sequence <= events[start].sequence
            || root != from_event_sequence
            || instruction.trim() != request.old_text.trim()
        {
            return None;
        }
        Some(Cut {
            from_execution_id: request.execution_id.into(),
            from_event_sequence: edit.sequence,
            from_output_offset: None,
            retained_steer_sequences: vec![],
            first_turn: *first_turn,
        })
    }

    fn edit_users(&self, delivery: &Execution, end: Option<usize>) -> Result<Vec<ExecutionUser>, String> {
        // Never scan past an earlier cut, even to disambiguate equal turns.
        // The in-memory preview is evidence only when it is the whole log.
        let run = &self.state.run_id;
        let logged = self.store.log_bytes(run, &delivery.id)?;
        let output = if logged > 0 {
            let limit = end.unwrap_or(logged).min(logged);
            self.store.execution_log_page(run, &delivery.id, 0, limit)?.content
        } else if delivery.output_bytes == 0 || delivery.output_bytes == delivery.output.len() {
            session_branch::truncate_output(&delivery.output, end)
        } else {
            String::new()
        };
        session_branch::execution_users(&output)
    }

    fn edit_evidence<'a>(&'a self, source: &Source<'_>) -> Result<TurnEvidence<'a>, String> {
        let delivery = source.delivery;
        let events = &self.state.events;
        let start_of = |id: &str| events.iter().position(|event| {
            matches!(&event.kind, EventKind::Started { execution, .. } if execution.id == id)
        }).ok_or("Missing execution start");
        let start = start_of(&delivery.id)?;
        let claim = if source.anchor.id == delivery.id { start } else { start_of(&source.anchor.id)? };
        let claimed = match &events[claim].kind {
            EventKind::Started { message_sequences: Some(seqs), .. } => seqs.iter().copied().min(),
            _ => None,
        };
        let directive = opening_directive(&events[..claim], &delivery.node);

        let superseded = &self.state.superseded_execution_ids;
        let retained = superseded.contains(&delivery.id);
        let prior = retained.then(|| self.state.execution_branch());
        let end =
            prior.as_ref().map(|branch| branch.retained_end(&delivery.id).ok_or(NOT_RETAINED)).transpose()?;
        let users = self.edit_users(delivery, end)?;
        let mut steers = Steers::collect(events, events[start].sequence, delivery);
        if let Some(branch) = &prior {
            let retired = superseded.iter().map(String::as_str).collect();
            steers.by_id.retain(|_, (seq, _)| branch.steer_active(&retired, &delivery.id, *seq));
        }
        let entry_end = prior.and_then(|branch| branch.retained_entry_end(&delivery.id));
        Ok(TurnEvidence { started: events[start].sequence, claimed, directive, users, steers, retained, entry_end })
    }

    fn prepare_edit_branch(
        &self,
        source: &Source<'_>,
        writer: &Execution,
        request: &EditRequest<'_>,
        evidence: &TurnEvidence<'_>,
        row: Option<&ExecutionUser>,
    ) -> Result<Option<UserBranch>, String> {
        let delivery = source.delivery;
        let selector = row.map(|row| {
            let mut selector = row.selector(&evidence.users);
            selector.node_entry_end = evidence.entry_end;
            selector
        });
        let lookup_text = row.map_or(source.lookup_text, ExecutionUser::session_text);
        // Never locate an unlogged failed follow-up by text in an earlier
        // delivery, even if the two attempts share a millisecond.
        if delivery.status == "failed" && row.is_none() {
            if delivery.id != writer.id {
                return Err("This attempt has no recorded user turn to edit. Send the revised text as a new message.".into());
            }
            if delivery.session_id != writer.session_id
                || request.selected_version.is_some()
                || !evidence.users.is_empty()
                || self.state.stale_node_attempt(writer)
            {
                return Err(NOT_RETAINED.into());
            }
            if let Some(seal) = self.pending_writer_seal(writer).filter(|_| {
                // Workspace conflicts are admissible only through the stricter
                // pre-composition claim and writer checks below.
                !self.state.node_has_own_blocked_failure(&writer.node)
                    && self.node_input_binding(&writer.id).is_some_and(|input| input.prepared)
            }) {
                return self.prepare_pending_input(source, evidence, seal).map(Some);
            }
            if source.anchor.id != writer.id {
                return Err(NOT_RETAINED.into());
            }
            // A planned fork is neither a blank opening nor an in-place
            // resume. Its first attempt is not a from-zero dispatch.
            let origin = self.state.node_session_origin(writer);
            if !self.state.events.iter().any(|e| matches!(&e.kind,
                EventKind::Started { execution, fresh_restart: true, .. } if execution.id == origin.id))
            {
                return Err(NOT_RETAINED.into());
            }
            if self.node_session_has_activity(writer) {
                return self.prepare_blocked_followup(writer, lookup_text, evidence).map(Some);
            }
            if !self.node_session_missing(writer) {
                return Err(NOT_RETAINED.into());
            }
            let bound = self
                .node_input_binding(&delivery.id)
                .is_some_and(|input| input.text.trim() == lookup_text.trim());
            let followup = evidence.directive.is_some_and(|e| {
                matches!(&e.kind,
                EventKind::Invalidated { instruction, .. } | EventKind::ConversationEdited { instruction, .. }
                    if instruction.trim() == lookup_text.trim())
            });
            if !bound && !followup {
                return Err(NOT_RETAINED.into());
            }
            return Ok(None);
        }
        let branch = session_branch::prepare_execution_user_branch(
            &self.root,
            &self.state,
            delivery,
            writer,
            lookup_text,
            selector.as_ref(),
        )?;
        if !branch.active {
            return Err(NOT_RETAINED.into());
        }
        Ok(Some(branch))
    }

    /// Editing a pending input replaces its original claim, not a previous
    /// equal-text Pi entry. A late append revokes this authority, just as it
    /// does for retry. A batch cannot be replaced by one of its components.
    fn prepare_pending_input(
        &self,
        source: &Source<'_>,
        evidence: &TurnEvidence<'_>,
        seal: &[u8; 20],
    ) -> Result<UserBranch, String> {
        let writer = source.delivery;
        let state = &self.state;
        let input = self.node_input_binding(&writer.id).ok_or(NOT_RETAINED)?;
        if input.text.trim() != source.lookup_text.trim()
            || !state.nodes[&writer.node].pending_messages.is_empty()
            || !evidence.steers.by_id.is_empty()
            || !self.turn_pending_at_writer(writer)?
        {
            return Err(NOT_RETAINED.into());
        }
        let first = match evidence.directive.map(|event| (&event.kind, event.sequence)) {
            Some((EventKind::Invalidated { instruction, images, literal_slash, human: true, .. }, seq))
                if evidence.claimed == Some(seq)
                    && input.matches(instruction, images.as_deref(), *literal_slash) => false,
            Some((EventKind::ConversationEdited { instruction, images, literal_slash, first_turn, .. }, _))
                if evidence.claimed.is_none()
                    && input.matches(instruction, images.as_deref(), *literal_slash) => *first_turn,
            None if state.node_session_origin(writer).id == source.anchor.id
                && state.events.iter().any(|event| matches!(&event.kind,
                    EventKind::Started { execution, fresh_restart: true, .. }
                        if execution.id == source.anchor.id)) => true,
            _ => return Err(NOT_RETAINED.into()),
        };
        session_branch::prepare_pending_input_branch(
            &self.node_session_directory(writer)?, &state.run_id, writer, seal, first,
        )
    }

    /// This cut is in the Run only: one standalone directive was claimed
    /// and bound, but composition stopped before the worker could launch.
    /// Keep the existing Pi writer's entire active path, including its reply.
    fn prepare_blocked_followup(
        &self,
        writer: &Execution,
        text: &str,
        evidence: &TurnEvidence<'_>,
    ) -> Result<UserBranch, String> {
        let state = &self.state;
        let directive = evidence.directive.ok_or(NOT_RETAINED)?;
        let EventKind::Invalidated {
            target, instruction, images, literal_slash, human: true, source_direct: true, ..
        } = &directive.kind else {
            return Err(NOT_RETAINED.into());
        };
        let input = self.node_input_binding(&writer.id).ok_or(NOT_RETAINED)?;
        let seal = self.pending_writer_seal(writer).ok_or(NOT_RETAINED)?;
        let (bound, start) = state.turn_admission(&writer.id).ok_or(NOT_RETAINED)?;
        let EventKind::Started { execution, message_sequences: Some(claims), fresh_restart: false } =
            &start.kind else {
            return Err(NOT_RETAINED.into());
        };
        // The block determines edit eligibility, never whether Pi saw the
        // input. Verify the original single claim against its own writer.
        if target != &writer.node
            || text.trim() != instruction
            || !state.is_standalone(writer)
            || !state.owns_composition_block(writer)
            || !state.nodes[target].pending_messages.is_empty()
            || input.prepared || input.replay_of.is_some()
            || !input.matches(instruction, images.as_deref(), *literal_slash)
            || !evidence.steers.by_id.is_empty()
            || bound.sequence <= directive.sequence
            || start.sequence != evidence.started
            || claims != &[directive.sequence]
            || execution.node != writer.node
            || execution.session_id != writer.session_id
            || execution.worktree != writer.worktree
            || execution.attempt != writer.attempt
            || execution.revision != writer.revision
            || !self.turn_pending_at_writer(writer)?
        {
            return Err(NOT_RETAINED.into());
        }

        // Reconcile every earlier delivery in this writer, not an arbitrary
        // equal prompt. An interrupted chain or transferred history needs its
        // own evidence; this proof only covers a settled, in-place resume.
        let origin = state.node_session_origin(writer);
        let mut users = Vec::new();
        let mut attempts = state.executions.iter().filter(|e| e.node == writer.node)
            .skip_while(|e| e.id != origin.id);
        for prior in attempts.by_ref().take_while(|e| e.id != writer.id) {
            if prior.status != "completed"
                || prior.session_id != writer.session_id
                || prior.worktree != writer.worktree
                || state.superseded_execution_ids.contains(&prior.id)
                || self.store.log_bytes(&state.run_id, &prior.id)? != prior.output_bytes
            {
                return Err(NOT_RETAINED.into());
            }
            let delivered = self.edit_users(prior, None)?;
            if delivered.is_empty() {
                return Err(NOT_RETAINED.into());
            }
            users.extend(delivered);
        }
        if users.is_empty() || attempts.next().is_some() {
            return Err(NOT_RETAINED.into());
        }
        session_branch::prepare_followup_branch(
            &self.node_session_directory(writer)?, &state.run_id, writer, &users, seal,
        )
    }

    /// A pending marker can outlive this Runtime. Neither another edit nor
    /// admission may replace that binding with a new file at the same path.
    pub(in crate::runtime) fn pending_edit_seal(&self, writer: &Execution) -> Result<Option<[u8; 20]>, String> {
        let Some(marker) = session_branch::NodeMarker::pending(&self.state, writer)? else {
            return Ok(None);
        };
        marker.admission_seal(&self.node_session_directory(writer)?).map(Some)
    }
}

/// A recovery cannot claim a directive consumed by an earlier start.
fn opening_directive<'a>(before: &'a [Event], node: &str) -> Option<&'a Event> {
    before
        .iter()
        .rev()
        .take_while(|e| {
            !matches!(&e.kind, EventKind::Started { execution, .. }
            if execution.node == node)
        })
        .find(|e| {
            matches!(&e.kind, EventKind::Invalidated { target, human: true, .. }
            | EventKind::ConversationEdited { target, .. } if target == node)
        })
}

/// Evidence is scoped to the delivery, not to whichever attempt owns the
/// writer today. A request identity never falls back to a body comparison.
struct TurnEvidence<'a> {
    started: i64,
    claimed: Option<i64>,
    directive: Option<&'a Event>,
    users: Vec<ExecutionUser>,
    steers: Steers<'a>,
    retained: bool,
    entry_end: Option<usize>,
}

#[derive(Default)]
struct Steers<'a> {
    by_id: BTreeMap<&'a str, (i64, &'a str)>,
}

impl<'a> Steers<'a> {
    fn collect(events: &'a [Event], started: i64, delivery: &Execution) -> Self {
        // Apply receipts and reject duplicate IDs before restricting the edit window.
        let mut history = DeliveryHistory::default();
        history.read_target(events, DeliveryTarget::Execution(&delivery.id));
        let mut steers = Self::default();
        for (event, _) in history.submissions() {
            let EventKind::Steered { node, request_id, instruction, .. } = &event.kind else {
                continue;
            };
            if event.sequence <= started || node != &delivery.node {
                continue;
            }
            steers.by_id.insert(request_id, (event.sequence, instruction));
        }
        steers
    }

    fn sequences<'b>(&'b self, users: &'b [ExecutionUser]) -> impl Iterator<Item = i64> + 'b {
        let mut seen = BTreeSet::new();
        users
            .iter()
            .filter_map(|row| row.request_id.as_deref())
            .filter_map(|id| self.by_id.get(id).map(|&(sequence, _)| sequence))
            .filter(move |seq| seen.insert(*seq))
    }
}

impl TurnEvidence<'_> {
    fn select(
        &self,
        source: &Source<'_>,
        request: &EditRequest<'_>,
    ) -> Result<Option<&ExecutionUser>, String> {
        let row = ExecutionUser::select(&self.users, request.offset, source.lookup_text, |id| {
            self.steers.by_id.get(id).is_some_and(|(_, text)| text.trim() == source.lookup_text.trim())
        })?;
        let tagged = row.and_then(|r| r.request_id.as_deref());
        if source.anchor.id != source.delivery.id {
            // The link identifies only the dispatched prompt. Never follow
            // it to a later Steer or an equal turn found by scanning Pi.
            if tagged.is_some() || row.map_or(source.delivery.status != "failed", |r| {
                self.users.first().is_none_or(|first| first.offset != r.offset)
            }) {
                return Err(NOT_RETAINED.into());
            }
        }
        if (self.retained && row.is_none()) || tagged.is_some_and(|id| !self.steers.by_id.contains_key(id)) {
            return Err(NOT_RETAINED.into());
        }
        // A rewritten tagged Steer can share its submitted text with an
        // anonymous row. Without a cursor that is not a unique selection.
        if request.offset.is_none() && (source.task_only || tagged.is_none()) {
            let same_body =
                self.steers.by_id.values().any(|(_, text)| text.trim() == request.old_text.trim());
            if same_body {
                return Err(AMBIGUOUS.into());
            }
        }
        Ok(row)
    }

    fn cut(
        &self,
        state: &Snapshot,
        source: &Source<'_>,
        row: Option<&ExecutionUser>,
        branch: Option<&UserBranch>,
    ) -> Result<Cut, String> {
        let tagged = row.is_some_and(|row| row.request_id.is_some());
        let first_turn = !tagged
            && branch.map_or_else(
                || state.node_session_origin(source.anchor).id == source.anchor.id,
                |turn| turn.first_user_turn,
            );
        let opening = self.directive.map(|e| e.sequence).into_iter().chain(self.claimed).min();
        let edits_opening =
            first_turn || (!tagged && opening.is_some() && branch.is_none_or(|turn| turn.first_in_execution));
        let from_event_sequence = if source.task_only {
            if !first_turn {
                return Err("The selected turn is not the node's opening task".into());
            }
            // Keep all queued constraints claimed through the delivering retry.
            self.started
        } else if edits_opening {
            opening.unwrap_or(self.started)
        } else {
            // Submission order is not delivery order. Invalidate the whole
            // attempt and retain only receipts preceding the selected row.
            self.started
        };
        let from_output_offset = row.filter(|_| source.anchor.id == source.delivery.id).map(|r| r.offset);
        let retained_steer_sequences = from_output_offset.map_or_else(Vec::new, |end| {
            let before = self.users.partition_point(|row| row.offset < end);
            self.steers.sequences(&self.users[..before]).collect()
        });
        Ok(Cut {
            from_execution_id: source.anchor.id.clone(),
            from_event_sequence,
            from_output_offset,
            retained_steer_sequences,
            first_turn,
        })
    }
}

impl<'a> EditPlan<'a> {
    fn check_writer(&self, runtime: &Runtime) -> Result<(), String> {
        // A stop can settle as Failed. Compare the authorization, not status.
        let writer = runtime
            .state
            .node_edit_writer(self.request.node)
            .filter(|e| e.id == self.writer_id && e.session_id == self.session_id)
            .ok_or("The Pi session writer changed; reload the conversation")?;
        if self.branch.is_none() && !runtime.node_session_missing(writer) {
            return Err("Pi session appeared after edit validation; retry the edit".into());
        }
        Ok(())
    }

    pub(crate) fn session(&self) -> &str { &self.session_id }

    // Standalone runtimes have no shared Run guard. The server takes
    // the same session gate through Access and unlocks Runtime for drain.
    pub(crate) fn apply_exclusive<E: From<String>>(
        self, runtime: &mut Runtime, commit: impl FnOnce(&mut Runtime, Vec<EventKind>) -> Result<(), E>,
    ) -> Result<(), E> {
        let access = process_control::session_access(self.session())?;
        let _gate = access.try_lock().map_err(|_| {
            "Cannot edit while this session is starting; retry after setup finishes".to_string()
        })?;
        let drain = self.request_stop(runtime)?;
        drain()?.commit(runtime, commit)
    }

    /// Only the durable decision needs Runtime. The returned work owns
    /// the pinned edit, never the Run guard, and runs under the setup gate.
    pub(crate) fn request_stop(
        self, runtime: &mut Runtime,
    ) -> Result<impl FnOnce() -> Result<DrainedEdit<'a>, String> + 'a, String> {
        self.check_writer(runtime)?;
        let node = self.request.node;
        let run = runtime.state.run_id.clone();
        #[cfg(not(feature = "fixture"))]
        let (repository, kind) = (
            PathBuf::from(&runtime.state.config.as_ref().ok_or("Missing config")?.repository),
            if runtime.is_serial() { engine::AgentKind::Serial } else { engine::AgentKind::Node },
        );
        let owners = runtime
            .request_stop_where(|e| e.node == node && e.session_id == self.session_id)?
            .into_iter()
            .map(|(_, id)| process_control::execution_owner(&run, node, &id))
            .collect();
        let writers = process_control::WriterDrain::request(owners)?;
        Ok(move || {
            #[cfg(not(feature = "fixture"))]
            {
                writers.wait_for_source(&self.session_id, std::time::Duration::from_secs(5))?;
                engine::idle::retire_for_replacement(&run, &repository, &self.session_id, Some(kind))?;
            }
            writers.drain(&self.session_id, std::time::Duration::from_secs(2))?;
            Ok(DrainedEdit(self))
        })
    }
}

// Only a successful retirement and physical drain can issue this value.
pub(crate) struct DrainedEdit<'a>(EditPlan<'a>);

impl DrainedEdit<'_> {
    pub(crate) fn commit<E: From<String>>(
        self,
        runtime: &mut Runtime,
        commit: impl FnOnce(&mut Runtime, Vec<EventKind>) -> Result<(), E>,
    ) -> Result<(), E> {
        let plan = self.0;
        let node = plan.request.node;
        plan.check_writer(runtime)?;
        runtime.check_opening_recovery(node, true)?;
        if runtime.validate_node_turn(node, NodeUpdate::HistoryEdit)? != plan.intent {
            return Err("The node's workspace changed during the edit".to_string().into());
        }
        let model = runtime.failed_node_models_event(Some(&[node.to_string()]));
        let branch = plan.branch.map(UserBranch::stage).transpose()?;
        let literal_slash = session_branch::literal_slash_for_edit(
            branch.as_ref(),
            plan.request.instruction,
            plan.request.images.as_ref().is_some_and(|items| !items.is_empty()),
        );
        let edit = EventKind::ConversationEdited {
            nodes: vec![node.into()],
            target: node.into(),
            instruction: plan.request.instruction.trim().into(),
            images: plan.request.images,
            literal_slash,
            writer_execution_id: plan.forked.then_some(plan.writer_id),
            session_cut: branch.map(|branch| branch.session_cut),
            from_execution_id: plan.cut.from_execution_id,
            from_event_sequence: plan.cut.from_event_sequence,
            from_output_offset: plan.cut.from_output_offset,
            retained_steer_sequences: plan.cut.retained_steer_sequences,
            old_instruction: plan.request.old_text.into(),
            first_turn: plan.cut.first_turn,
            selected_version: plan.request.selected_version,
            // This field records turn intent, not physical placement.
            source_direct: plan.intent == TurnIntent::Standalone,
        };
        commit(runtime, model.into_iter().chain([edit]).collect())?;
        // The durable cut and receipt now own the edit. A failed publication
        // must not invite another submission. Every consumer verifies and
        // repairs this exact marker before using the new leaf.
        if let Err(error) = session_branch::NodeMarker::publish(
            &runtime.root, &runtime.state, node, &plan.session_id,
        ) {
            eprintln!("Node edit saved; marker pending: {error}");
        }
        Ok(())
    }
}
