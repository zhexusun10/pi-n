//! Delivery evidence for both user and feedback turns. Reading a writer,
//! committing the terminal decision and reconciling a late receipt must use
//! the same session identity, cursor and channel rules.
use super::*;
use crate::session_branch;

/// Reconcile one turn at admission. A late receipt must be persisted with
/// the new attempt, even if that attempt itself fails before dispatch.
#[derive(Clone, Copy)]
pub(in crate::runtime) enum Reconciliation<'a> {
    None,
    Replay { owner: &'a Execution, seal: [u8; 20] },
    Received { seal: [u8; 20], late_receipt: Option<&'a Execution> },
}

impl Runtime {
    /// The directory is always the original writer's, not the latest attempt's.
    pub(in crate::runtime) fn node_session_directory(&self, previous: &Execution) -> Result<PathBuf, String> {
        let origin = self.state.node_session_origin(previous);
        crate::session_branch::files::node_directory(&self.root, &origin.id)
    }

    pub(in crate::runtime) fn node_session_missing(&self, previous: &Execution) -> bool {
        // Errors (including a redirected or ambiguous file) are not proof
        // of pre-session failure. The strict resume/fork path reports them.
        matches!(
            self.node_session_directory(previous)
                .and_then(|dir| crate::session_branch::find_session_path(&dir, &previous.session_id)),
            Ok(None)
        )
    }

    /// A missing file can only prove failed preflight if *no* attempt in
    /// this session reached Pi, including superseded delivery attempts.
    pub(in crate::runtime) fn node_session_has_activity(&self, previous: &Execution) -> bool {
        self.state.indexes.node_turns.session_used(&previous.session_id)
    }

    fn input_session(&self, execution: &Execution) -> Result<Option<session_branch::Session>, String> {
        let directory = self.node_session_directory(execution)?;
        let session = session_branch::find_session_file(&directory, &execution.session_id)?;
        if let Some((_, _, header)) = &session {
            session_branch::validate_node_binding(header, &self.state.run_id, execution)?;
        }
        Ok(session)
    }

    pub(super) fn session_body_bytes(&self, execution: &Execution) -> Result<Option<u64>, String> {
        let Some((_, mut reader, _)) = self.input_session(execution)? else {
            // The in-process fixture actuator has no Pi writer at all.
            #[cfg(feature = "fixture")]
            if self.state.execution_config().is_some_and(|c| c.engine == crate::fixture::ENGINE) {
                return Ok(None);
            }
            return Err("Cannot admit a node turn without its retained Pi writer".into());
        };
        session_branch::body_bytes(&mut reader).map(Some)
    }

    /// The sole delivery proof for both channels. A user entry can be
    /// durable before the first output flush. Only a proven empty suffix
    /// permits replay, never a missing binding or a conflicting receipt.
    pub(in crate::runtime) fn turn_pending_at_writer(&self, execution: &Execution) -> Result<bool, String> {
        let input = self.node_input_binding(&execution.id).ok_or("Missing durable node input binding")?;
        let delivered = match input.channel {
            NodeChannel::User => self.input_delivered_at_cursor(execution, input),
            NodeChannel::Feedback => feedback_continuation::feedback_receipt(self, execution),
        }.map_err(|error| format!("Cannot verify Pi input delivery for {}: {error}", execution.node))?;
        // A lost append can leave exactly the old byte count. Worker
        // activity may veto a replay, but can never prove delivery.
        if !delivered && self.state.indexes.node_turns.observed(&execution.id) {
            return Err("Pi execution has activity without a matching turn receipt; refusing to resend".into());
        }
        Ok(!delivered)
    }

    pub(in crate::runtime) fn input_delivered_at_cursor(&self, execution: &Execution, input: DispatchInput<'_>) -> Result<bool, String> {
        let Some((_, reader, _)) = self.input_session(execution)? else {
            // A fork can stop before its file exists, but a lost writer with
            // prior activity must never become a new conversation.
            if self.state.node_session_origin(execution).id == execution.id
                || !self.node_session_has_activity(execution)
            {
                return Ok(false);
            }
            return Err("Missing Pi session with previous activity".into());
        };
        let id = input.turn_id.to_string();
        let turn = match input.channel {
            NodeChannel::User if input.native => session_branch::TurnReceipt::NativeNode(&id),
            NodeChannel::User => session_branch::TurnReceipt::Node(&id),
            NodeChannel::Feedback => session_branch::TurnReceipt::Feedback(&id),
        };
        // A writer that did not exist at admission cannot establish which
        // entries predate this claim. Never reconstruct the cursor from logs.
        let cursor = input.session_bytes.ok_or("No recorded boundary for this Pi writer")?;
        session_branch::input_delivered(reader, cursor, Some(turn))
    }

    /// Use the same commit boundary for live failures, batched terminals
    /// and crash recovery. A receipt must never trail its Failed event.
    pub(in crate::runtime) fn with_input_decisions(&self, mut events: Vec<EventKind>) -> Result<Vec<EventKind>, String> {
        let mut observed = BTreeSet::new();
        let mut checked = BTreeSet::new();
        let mut decisions = Vec::new();
        for (index, event) in events.iter().enumerate() {
            match event {
                EventKind::Output { execution_id, text }
                    if self.state.indexes.node_turns.awaiting_progress(execution_id)
                        && !observed.contains(execution_id.as_str())
                        && engine::mailbox::turn_progress(text) =>
                {
                    observed.insert(execution_id.as_str());
                    decisions.push((index, EventKind::NodeInputObserved { execution_id: execution_id.clone() }));
                }
                EventKind::Failed { node, execution_id: Some(id), .. } => {
                    if let Some(decision) = self.settle_node_input(node, id, observed.contains(id.as_str())) {
                        decisions.push((index, decision));
                    }
                }
                _ if !self.state.is_direct() => {
                    // A late Pi append must win before an invalidation can
                    // restore the same user message into a different batch.
                    for writer in self.state.restoring_claims(event) {
                        if checked.insert(&writer.id) {
                            if let Some(receipt) = self.late_claim_receipt(writer)? {
                                decisions.push((index, receipt));
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        for (index, decision) in decisions.into_iter().rev() {
            events.insert(index, decision);
        }
        Ok(events)
    }

    fn late_claim_receipt(&self, writer: &Execution) -> Result<Option<EventKind>, String> {
        if self.input_deferred(writer) && !self.turn_pending_at_writer(writer)? {
            return Ok(Some(EventKind::NodeInputDelivered { execution_id: writer.id.clone() }));
        }
        Ok(None)
    }

    /// A successful parent follow-up can itself restore child claims. Check
    /// them before choosing the worker terminal so an unreadable receipt
    /// cannot leave a finished worker recorded as running.
    pub(in crate::runtime) fn followup_receipts(&self, node: &str, head: &str) -> Result<Vec<EventKind>, String> {
        let mut receipts = Vec::new();
        for writer in self.state.followup_claims(node, head) {
            let receipt = self.late_claim_receipt(writer).map_err(|error| {
                format!("Cannot invalidate downstream node '{}': {error}", writer.node)
            })?;
            if let Some(receipt) = receipt {
                receipts.push(receipt);
            }
        }
        Ok(receipts)
    }

    /// Bindings are pending until Pi consumes the opening. The workspace
    /// gate determines whether dispatch was possible, not whether it ran.
    /// If the writer is unavailable, defer without granting edit authority.
    fn settle_node_input(&self, node: &str, id: &str, observed: bool) -> Option<EventKind> {
        let execution = self.state.turn_execution(id).filter(|e| e.node == node)?;
        let input = self.node_input_binding(id)?;
        let unread = match self.turn_pending_at_writer(execution) {
            Ok(value) => value,
            Err(_) => return Some(EventKind::NodeInputDeferred {
                execution_id: id.to_owned(), writer_seal: None,
            }),
        };
        if !unread {
            return Some(EventKind::NodeInputDelivered { execution_id: id.to_owned() });
        }
        let writer_seal = if !observed && !self.state.stale_node_attempt(execution)
            && (input.prepared || self.state.is_standalone(execution))
        {
            self.seal_input_writer(execution).ok()
        } else {
            None
        };
        Some(EventKind::NodeInputDeferred { execution_id: id.to_owned(), writer_seal })
    }

    fn seal_input_writer(&self, owner: &Execution) -> Result<[u8; 20], String> {
        session_branch::writer_seal(
            &self.node_session_directory(owner)?, &owner.session_id, Path::new(&owner.worktree),
        ).map_err(|error| format!("Cannot verify Pi input delivery for {}: {error}", owner.node))
    }

    pub(in crate::runtime) fn pending_writer_seal(&self, execution: &Execution) -> Option<&[u8; 20]> {
        self.state.deferred_seal(&execution.id).ok().flatten()
    }

    pub(in crate::runtime) fn input_deferred(&self, execution: &Execution) -> bool {
        matches!(self.state.indexes.node_turns.delivery(&execution.id), Some(InputDelivery::Deferred { .. }))
    }

    /// The projected owner survives empty continuations. Only the original
    /// writer may corroborate a receipt or authorize another dispatch.
    pub(in crate::runtime) fn reconcile_turn(&self, previous: &Execution) -> Result<Reconciliation<'_>, String> {
        let Some(owner) = self.state.active_input(previous)? else {
            return Ok(Reconciliation::None);
        };
        let delivery = self.state.indexes.node_turns.delivery(&owner.id)
            .ok_or("Missing active turn delivery state")?;
        let seal = match delivery {
            InputDelivery::Completed => return Ok(Reconciliation::None),
            InputDelivery::Delivered => None,
            InputDelivery::Deferred { .. } => self.state.deferred_seal(&owner.id)?.copied(),
            InputDelivery::Pending | InputDelivery::Observed => {
                return Err("Failed turn is missing its delivery decision".into());
            }
        };
        if self.node_input_binding(&owner.id).is_none() {
            return Err("Missing durable node input binding; cannot recover this attempt".into());
        }
        let current = self.seal_input_writer(owner)?;
        if self.turn_pending_at_writer(owner)? {
            if matches!(delivery, InputDelivery::Delivered) {
                return Err("Pi session lost a confirmed turn receipt; cannot safely continue".into());
            }
            Ok(Reconciliation::Replay { owner, seal: seal.unwrap_or(current) })
        } else {
            Ok(Reconciliation::Received {
                seal: current,
                late_receipt: matches!(delivery, InputDelivery::Deferred { .. }).then_some(owner),
            })
        }
    }

    /// For a selected Direct retry whose original launch is no longer
    /// required, the writer must still agree with its durable turn. Use the
    /// same evidence as dispatch. A fresh launch failure can predate the file.
    pub(crate) fn check_direct_delivery(&self) -> Result<bool, String> {
        if !self.state.is_direct() || self.state.opening_claim("task").is_some() {
            return Ok(false);
        }
        let Some(writer) = self.state.latest_attempt("task")
            .filter(|writer| writer.status == "failed" && !self.state.stale_node_attempt(writer))
        else { return Ok(false) };
        let Some(owner) = self.state.active_input(writer)? else { return Ok(false) };
        if self.node_session_missing(owner) && !self.node_session_has_activity(owner)
            && self.input_deferred(owner)
        {
            return self.turn_pending_at_writer(owner).map(|pending| !pending);
        }
        self.reconcile_turn(writer).map(|turn| matches!(turn, Reconciliation::Received { .. }))
    }

    /// A prepared call cannot absorb a previous unread payload. Use the
    /// same writer evidence as dispatch, before committing the new claim.
    /// A late delivery belongs in the *same* transaction as that claim.
    #[cfg(any(test, not(feature = "fixture")))]
    pub(in crate::runtime) fn before_prepared_call(&self, writer: &Execution) -> Result<Option<EventKind>, String> {
        match self.reconcile_turn(writer)? {
            Reconciliation::None => Ok(None),
            Reconciliation::Received { late_receipt, .. } => Ok(late_receipt.map(|owner| {
                EventKind::NodeInputDelivered { execution_id: owner.id.clone() }
            })),
            Reconciliation::Replay { .. } => Err(
                "Resume the undelivered node input before submitting a prepared Pi call".into()
            ),
        }
    }

    pub(in crate::runtime) fn empty_opening_session(&self, execution: &Execution) -> bool {
        self.input_deferred(execution)
            && self.input_session(execution).is_ok_and(|session| {
                session.is_some_and(|(_, reader, _)| session_branch::input_delivered(reader, 0, None) == Ok(false))
            })
    }
}
