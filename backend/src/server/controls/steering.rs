//! Passive intervention and live task/Merger input.
use super::*;
use crate::engine::ExecutionRegistration;

fn changed() -> ApiError {
    ApiError::conflict("Node execution is no longer running; send a new instruction instead")
}

/// Under the Run lock, bind the current writer in its own attempt history.
/// A task named "merger" (or "merge:...") is unrelated to the Merger.
pub(in crate::server) fn live_execution(
    state: &Snapshot,
    node: &str,
    id: &str,
) -> ApiResult<ExecutionRegistration> {
    current_writer(state, node, id)?;
    crate::engine::execution_in_run(&state.run_id, id)
        .map_err(ApiError::internal)?
        .ok_or_else(changed)
}

/// Stop also covers the preparation window before mailbox registration.
/// Return the role from history, not from the spelling of the node.
pub(super) fn current_writer(state: &Snapshot, node: &str, id: &str) -> ApiResult<bool> {
    let mut owners = state.executions.iter()
        .map(|e| (e, false))
        .chain(state.mergers.iter().map(|e| (e, true)))
        .filter(|(e, _)| e.id == id);
    let (writer, merger) = owners.next().ok_or_else(changed)?;
    let history = if merger { &state.mergers } else { &state.executions };
    let mut attempts = history.iter().rev().filter(|e| e.node == node);
    if owners.next().is_some()
        || writer.status != "running"
        || state.execution_stop_requests.contains(&writer.id)
        || attempts.next().is_none_or(|e| e.id != id)
        || attempts.any(|e| e.status == "running" && !state.superseded_execution_ids.contains(&e.id))
    {
        return Err(changed());
    }
    let stale = if merger {
        state.superseded_execution_ids.contains(&writer.id)
            || node.strip_prefix("merge:").is_some_and(|target| {
                state.nodes.get(target).is_none_or(|n| n.revision != writer.revision)
            })
    } else {
        state.nodes.get(node).is_none_or(|n| n.status != "running") || state.stale_node_attempt(writer)
    };
    if stale { Err(changed()) } else { Ok(merger) }
}

enum Submission<'a> {
    Live(&'a str),
    Passive,
    Continuation(&'a str),
}

impl Input {
    pub(super) fn node_recorded(
        &self,
        state: &Snapshot,
        node: &str,
        execution: Option<&str>,
    ) -> ApiResult<bool> {
        let mut records = state.events.iter().filter_map(|event| match &event.kind {
            EventKind::MergerContinued {
                request_id, previous_execution_id, node, instruction, images, ..
            } if request_id == &self.request_id => Some((
                event.sequence, Submission::Continuation(previous_execution_id), node, instruction, images,
            )),
            EventKind::Steered {
                request_id: id, execution_id, node, instruction, images,
            } if id == &self.request_id => Some((event.sequence, Submission::Live(execution_id), node, instruction, images)),
            EventKind::NodeMessaged {
                request_id: Some(id), node, instruction, images, queued: true, ..
            }
            | EventKind::Invalidated {
                request_id: Some(id), target: node, instruction, images, human: true, ..
            } if id == &self.request_id => Some((event.sequence, Submission::Passive, node, instruction, images)),
            _ => None,
        });
        let Some((sequence, bound, target, text, images)) = records.next() else {
            return Ok(false);
        };
        // A passive retry can become a steer. Only Started assigns that
        // submission to an attempt; the latest execution is not evidence.
        let same_owner = match bound {
            Submission::Continuation(previous) =>
                self.action == ControlAction::ContinueMerger && execution == Some(previous),
            _ if self.action == ControlAction::ContinueMerger => false,
            Submission::Live(owner) => execution.is_none_or(|id| id == owner)
                && !(self.action == ControlAction::Intervene
                    && state.mergers.iter().any(|e| e.id == owner)),
            Submission::Passive => execution.is_none_or(|id| state.events.iter().any(|event| {
                event.sequence > sequence && matches!(&event.kind,
                    EventKind::Started { execution, message_sequences: Some(ids), .. }
                    if execution.id == id && execution.node == node && ids.contains(&sequence))
            })),
        };
        if records.next().is_some()
            || !same_owner
            || node != target
            || !self.matches(text, images.as_deref())
        {
            return Err(ApiError::conflict("Steer request ID was already used for another message"));
        }
        if let Submission::Live(owner) = bound {
            let key = DeliveryTarget::Execution(owner).request(&self.request_id);
            if let Some(error) = key.failure(state) {
                return Err(ApiError::conflict(error));
            }
        }
        Ok(true)
    }

    pub(super) fn send_node(
        self,
        service: &Arc<Service>,
        node: String,
        execution: Option<String>,
    ) -> ApiResult<CapturedSnapshot> {
        let mut runtime = self.runtime(service)?;
        let state = &runtime.state;
        if self.node_recorded(state, &node, execution.as_deref())? {
            return Ok(runtime.capture_snapshot());
        }

        // A suspended command may resume only its own parked host. Never
        // reinterpret a late opening as a steer into a newer execution.
        if self.command_instance.is_some() && (self.action != ControlAction::Intervene ||
            execution.is_some() || cfg!(feature = "fixture") ||
            state.executions.iter().any(|e| e.node == node && e.status == "running")) {
            return Err(changed());
        }

        // An unbound intervention can meet a task that started since the
        // browser poll. Never rewrite an explicit fence or select a Merger.
        let id = if self.action == ControlAction::Intervene {
            let running = state.executions.iter().rfind(|e| e.node == node && e.status == "running");
            match (execution.as_deref(), running) {
                (None, None) if state.nodes.get(&node).is_none_or(|n| n.status != "running") => {
                    return self.passive(service, runtime, &node);
                }
                (None, Some(task)) => &task.id,
                (Some(id), Some(task)) if id == task.id => id,
                _ => return Err(changed()),
            }
        } else {
            execution.as_deref().ok_or("Missing execution identity")?
        };
        let bound = live_execution(state, &node, id)?;
        let claim = || InputSlot::execution(&bound, &self.request_id)
            .map_err(ApiError::conflict)?.ok_or_else(changed);
        let slot = if self.interrupt() {
            // Transfer the handoff lease to the business slot before the
            // reader can release an idle Pi. Never wait for abort under Run.
            drop(runtime);
            let result = bound.interrupt_then(|| Ok(claim()));
            runtime = self.runtime(service)?;
            if self.node_recorded(&runtime.state, &node, Some(&bound.id))? {
                return Ok(runtime.capture_snapshot());
            }
            if live_execution(&runtime.state, &node, &bound.id)? != bound {
                return Err(changed());
            }
            result
        } else {
            Ok(claim())
        };
        let reservation = match slot {
            Ok(slot) => Ok(self.queued(slot?, &self.instruction, None)),
            Err(error) => Err(error),
        };
        let event = EventKind::Steered {
            execution_id: bound.id,
            node,
            instruction: self.instruction,
            request_id: self.request_id,
            images: self.images,
        };
        receipts::submit(service, &mut runtime, vec![event], reservation)
    }

    fn passive<'a>(
        self,
        service: &'a Arc<Service>,
        mut runtime: MutexGuard<'a, Runtime>,
        node: &str,
    ) -> ApiResult<CapturedSnapshot> {
        // Reject an occupied input slot as a conflict before touching Pi.
        // Runtime checks again at commit after any unlocked handshake.
        runtime.check_opening_recovery(node, true).map_err(ApiError::conflict)?;
        #[cfg(not(feature = "fixture"))]
        if let Some(writer) = runtime.state.node_edit_writer(node) {
            use crate::engine::{idle, AgentKind};
            let session = writer.session_id.clone();
            let repository = PathBuf::from(&runtime.state.config.as_ref().ok_or("Missing configuration")?.repository);
            let kind = if runtime.is_serial() { AgentKind::Serial } else { AgentKind::Node };
            return saved_session::Access::with(service, runtime, &session, Some(node), |access| {
                // Reserve directly. A separate presence probe would race the
                // writer, and could wait for a parked RPC under the Run lock.
                let opening = self.command_instance.as_deref().map(|id| (id, self.request_id.as_str()));
                let held = idle::reserve_node(&self.run_id, &repository, &session, kind, opening,
                    &self.instruction, self.images.as_deref()).map_err(ApiError::conflict)?;
                let mut current = access.runtime()?;
                current.check_opening_recovery(node, true).map_err(ApiError::conflict)?;
                self.commit_passive(service, current, node, held)
            });
        }
        if self.command_instance.is_some() { return Err(changed()); }
        self.commit_passive(service, runtime, node, #[cfg(not(feature = "fixture"))] None)
    }

    fn commit_passive(
        self,
        service: &Arc<Service>,
        mut runtime: MutexGuard<'_, Runtime>,
        node: &str,
        #[cfg(not(feature = "fixture"))] mut reservation: Option<crate::engine::idle::SavedReservation>,
    ) -> ApiResult<CapturedSnapshot> {
        let accepted = (|| -> ApiResult<bool> {
            #[cfg(not(feature = "fixture"))]
            if self.command_instance.is_some() {
                if service.planning.load(Ordering::SeqCst) {
                    return Err(ApiError::conflict("Wait for planning to finish"));
                }
                runtime.admit_prepared_call(node, &self.instruction, self.images,
                    self.request_id, self.literal_slash, &mut reservation).map_err(ApiError::conflict)?;
                return Ok(true);
            }
            if runtime.queue_waiting_node_message(
                node, &self.instruction, self.images.clone(),
                Some(self.request_id.clone()), self.literal_slash,
            )? {
                // Append to the next normal dispatch. Never unpause a Run.
                return Ok(false);
            }
            if service.planning.load(Ordering::SeqCst) {
                return Err(ApiError::conflict("Wait for planning to finish"));
            }
            runtime.intervene_with_request_id(
                node, &self.instruction, self.images, Some(self.request_id), self.literal_slash,
            )?;
            Ok(true)
        })();
        let drive = match accepted {
            Ok(drive) => drive,
            Err(error) => {
                drop(runtime);
                return Err(error);
            }
        };
        let snapshot = runtime.capture_snapshot();
        if drive { drive_locked(service, runtime); } else { drop(runtime); }
        // Prepared calls were already moved by the message transaction.
        #[cfg(not(feature = "fixture"))]
        if let Some(quiet) = reservation { drop(quiet.commit()); }
        Ok(snapshot)
    }
}
