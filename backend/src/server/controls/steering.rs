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
    state.current_delivery_writer(node, id).ok_or_else(changed)
}

impl Input {
    pub(super) fn send_node<'a>(
        self,
        mut command: RunCommand<'a>,
        mut runtime: MutexGuard<'a, Runtime>,
        node: String,
    ) -> ApiResult<CapturedSnapshot> {
        let service = command.service;
        let state = &runtime.state;
        let execution = self.identity.execution_id.as_deref();
        // A suspended command may resume only its own parked host. Never
        // reinterpret a late opening as a steer into a newer execution.
        if self.identity.command_instance.is_some() && (self.action != ControlAction::Intervene ||
            execution.is_some() || cfg!(feature = "fixture") ||
            state.executions.iter().any(|e| e.node == node && e.status == "running")) {
            return Err(changed());
        }

        // An unbound intervention can meet a task that started since the
        // browser poll. Never rewrite an explicit fence or select a Merger.
        let id = if self.action == ControlAction::Intervene {
            let running = state.executions.iter().rfind(|e| e.node == node && e.status == "running");
            match (execution, running) {
                (None, None) if state.nodes.get(&node).is_some_and(|n| n.status != crate::model::NodePhase::Running) => {
                    return self.passive(command, runtime, &node);
                }
                (None, Some(task)) => &task.id,
                (Some(id), Some(task)) if id == task.id => id,
                _ => return Err(changed()),
            }
        } else {
            execution.ok_or("Missing execution identity")?
        };
        let bound = live_execution(state, &node, id)?;
        command.intent(&runtime, ExternalEffect::DeliverInput)?;
        let claim = || InputSlot::execution(&bound, &self.request_id)
            .map_err(ApiError::conflict)?.ok_or_else(changed);
        let slot = if self.interrupt() {
            // Transfer the handoff lease to the business slot before the
            // reader can release an idle Pi. Never wait for abort under Run.
            drop(runtime);
            let result = bound.interrupt_then(|| Ok(claim()));
            runtime = self.runtime(service)?;
            if self.recorded(&runtime.state, &node)? {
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
            identity: self.identity,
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
        mut command: RunCommand<'a>,
        mut runtime: MutexGuard<'a, Runtime>,
        node: &str,
    ) -> ApiResult<CapturedSnapshot> {
        // Reject an occupied input slot as a conflict before touching Pi.
        // Runtime checks again at commit after any unlocked handshake.
        runtime.check_opening_recovery(node, true).map_err(ApiError::conflict)?;
        let service = command.service;
        command.intent(&runtime, ExternalEffect::DeliverInput)?;
        #[cfg(not(feature = "fixture"))]
        if let Some(writer) = runtime.state.node_edit_writer(node) {
            use crate::engine::{idle, AgentKind};
            let session = writer.session_id.clone();
            let repository = PathBuf::from(runtime.state.repository().ok_or("Missing configuration")?);
            let kind = if runtime.is_serial() { AgentKind::Serial } else { AgentKind::Node };
            return saved_session::Access::with(service, runtime, &session, Some(node), |access| {
                // Reserve directly. A separate presence probe would race the
                // writer, and could wait for a parked RPC under the Run lock.
                let opening = self.identity.command_instance.as_deref().map(|id| (id, self.request_id.as_str()));
                let held = idle::reserve_node(&self.run_id, &repository, &session, kind, opening,
                    &self.instruction, self.images.as_deref()).map_err(ApiError::conflict)?;
                let mut current = access.runtime()?;
                if self.recorded(&current.state, node)? {
                    return Ok(current.capture_snapshot());
                }
                self.check_branch(&current.state, node)?;
                current.check_opening_recovery(node, true).map_err(ApiError::conflict)?;
                self.commit_passive(service, current, node, held)
            });
        }
        if self.identity.command_instance.is_some() { return Err(changed()); }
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
            if self.identity.command_instance.is_some() {
                if service.planning.load(Ordering::SeqCst) {
                    return Err(ApiError::conflict("Wait for planning to finish"));
                }
                runtime.admit_prepared_call(node, &self.instruction, self.images,
                    self.request_id, self.identity, &mut reservation).map_err(ApiError::conflict)?;
                return Ok(true);
            }
            if runtime.queue_waiting_node_message(
                node, &self.instruction, self.images.clone(),
                Some((self.request_id.clone(), self.identity.clone())),
            )? {
                // Append to the next normal dispatch. Never unpause a Run.
                return Ok(false);
            }
            if service.planning.load(Ordering::SeqCst) {
                return Err(ApiError::conflict("Wait for planning to finish"));
            }
            runtime.intervene_with_request_id(
                node, &self.instruction, self.images, Some((self.request_id, self.identity)),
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
