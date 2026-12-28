//! Exclusive, role-neutral process ownership between active turns. A Home,
//! a reservation and a resident slot move the same guarded child and pipes.
use super::*;
use crate::execution_contract::Command;
use resident::{parked_exchange, ParkedRpcError};

/// A synchronous exchange or a command spanning multiple polls borrows
/// the turn pipe. Listener reads never borrow it. Releasing the last poll
/// must restore idle draining even on delegation, cancellation or failure.
#[must_use = "retain this guard until the pipe reader relinquishes the exchange"]
pub(in crate::engine) struct Forwarding {
    parked: Arc<AtomicBool>,
    previous: bool,
}

impl SessionChannels {
    pub(in crate::engine) fn forward(&self) -> Forwarding {
        let previous = self.parked.swap(false, Ordering::AcqRel);
        Forwarding { parked: self.parked.clone(), previous }
    }
}

impl Drop for Forwarding {
    fn drop(&mut self) {
        self.parked.store(self.previous, Ordering::Release);
    }
}

pub(in crate::engine) struct ParkedHost {
    pub(in crate::engine) commands: idle::Commands,
    pub(in crate::engine) process: ChildReaper,
    pub(in crate::engine) channels: SessionChannels,
    pub(in crate::engine) selection: (String, Option<String>),
    pub(in crate::engine) resource_generation: u64,
    pub(in crate::engine) allow_lru: bool,
    pub(in crate::engine) run_id: String,
}

impl ParkedHost {
    pub(in crate::engine) fn pid(&self) -> u32 {
        self.process.child.as_ref().expect("owned Pi host").id()
    }

    pub(in crate::engine) fn tree(&self) -> &process_control::ProcessTree {
        &self.process.tree
    }

    // Only observed child exit permits consuming a pending launch without
    // a turn. Neither a failed OS query nor IPC loss is evidence of exit.
    pub(in crate::engine) fn exited(&mut self) -> bool {
        process_control::child_state(self.process.as_mut()) == process_control::ChildState::Exited
    }

    // Caller holds positive exit evidence and the original Run interval.
    pub(in crate::engine) fn release_exited(&mut self, checkout: &lingering::Checkout<'_, Self>) {
        self.process.child.take();
        self.channels.display.clear();
        resident::transfer_descendants(self.tree(), checkout);
    }

    // Only reserve/rollback retry inline. An uncertain promotion must never
    // repeat, and a retirement fence is rechecked only on a later handoff.
    pub(in crate::engine) fn control(&mut self, command: Command<'_>) -> Result<(), ParkedRpcError> {
        let reversible = matches!(command, Command::ReserveInput { .. } | Command::RollbackInput { .. });
        let timeout = match command {
            Command::Park {} | Command::RetireWriter { .. } | Command::DiscardWriter { .. } => Duration::from_secs(2),
            _ if reversible => Duration::from_secs(5),
            _ => Duration::from_secs(25),
        };
        let request = command.command();
        let exchange = |host: &mut Self| {
            let reply = parked_exchange(host, request.clone(), timeout, None)?;
            if crate::transcript::prompt_reply(&reply) == Some(Ok(crate::transcript::Disposition::Handled)) {
                Ok(())
            } else {
                Err(ParkedRpcError::Unconfirmed("Pi did not acknowledge the input control".into()))
            }
        };
        match exchange(self) {
            Err(unknown @ ParkedRpcError::Unconfirmed(_)) if reversible && self.alive() => {
                // A later rejection cannot disprove an earlier successful write.
                exchange(self).map_err(|_| unknown)
            }
            other => other,
        }
    }

    pub(in crate::engine) fn rollback_input(&mut self, reservation_id: &str) -> Result<(), ParkedRpcError> {
        // Stop belongs to the rejected attempt, not the returned host.
        process_control::with_owner("", || self.control(Command::RollbackInput { reservation_id }))
    }
}

impl Worker for ParkedHost {
    fn alive(&mut self) -> bool {
        !self.exited() && !self.tree().is_stopping()
    }

    fn retire(self) {
        self.channels.display.clear();
        // ChildReaper closes the process boundary, also on early errors.
    }
}
