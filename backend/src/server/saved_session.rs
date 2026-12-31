//! Saved-session admission: the Run selects a writer, the setup gate protects
//! the transfer, and the Run verifies the same writer before accepting it.
//! A Host mutex can be held by a slow RPC and must never be awaited under Run.
use super::*;
use std::sync::MutexGuard;

#[derive(PartialEq)]
enum Writer {
    Planner { planning_id: Option<String> },
    Node { name: String, execution: String, revision: usize, cwd: String, serial: bool },
}

#[derive(Clone, Copy, PartialEq)]
enum Purpose {
    #[cfg(not(feature = "fixture"))]
    Idle,
    Edit,
}

pub(super) struct Access<'a> {
    service: &'a Service,
    run: String,
    repository: String,
    session: String,
    writer: Writer,
    purpose: Purpose,
}

fn changed() -> ApiError {
    ApiError::conflict("The conversation changed while binding its Pi session")
}

impl Writer {
    fn capture(
        service: &Service, runtime: &Runtime, session: &str, node: Option<&str>, purpose: Purpose,
    ) -> ApiResult<Self> {
        let state = &runtime.state;
        if (purpose == Purpose::Edit || node.is_none()) && service.planning.load(Ordering::SeqCst) {
            return Err(changed());
        }
        let Some(name) = node else {
            if runtime.is_serial() || state.run_id != session {
                return Err(changed());
            }
            return Ok(Self::Planner { planning_id: state.mode.compile_view().planning_id.clone() });
        };
        let execution = state.node_edit_writer(name).ok_or_else(changed)?;
        let task = state.nodes.get(name).ok_or_else(changed)?;
        // Editing can explicitly stop this exact attempt. Idle commands
        // cannot borrow it, even briefly, while the attempt is running.
        if execution.session_id != session || (purpose != Purpose::Edit
            && (execution.status == "running" || task.status == crate::model::NodePhase::Running))
        {
            return Err(changed());
        }
        Ok(Self::Node {
            name: name.into(), execution: execution.id.clone(), revision: task.revision,
            cwd: execution.worktree.clone(), serial: runtime.is_serial(),
        })
    }
}

impl<'a> Access<'a> {
    /// Consume the initial guard. Only the session gate spans IPC. It is
    /// always tried, never waited for while holding the Run mutex.
    #[cfg(not(feature = "fixture"))]
    pub(super) fn with<T>(
        service: &'a Service, runtime: MutexGuard<'a, Runtime>, session: &str, node: Option<&str>,
        work: impl FnOnce(&Self) -> ApiResult<T>,
    ) -> ApiResult<T> {
        Self::bind(service, runtime, session, node, Purpose::Idle, |access, guard| {
            drop(guard);
            work(access)
        })
    }

    /// An edit first records stop intent, then drops Runtime for the
    /// handoff. Keep the setup gate until COMMIT and marker publication.
    pub(super) fn edit<T>(
        service: &'a Service, runtime: MutexGuard<'a, Runtime>, session: &str, node: Option<&str>,
        work: impl FnOnce(&Self, MutexGuard<'a, Runtime>) -> ApiResult<T>,
    ) -> ApiResult<T> {
        Self::bind(service, runtime, session, node, Purpose::Edit, work)
    }

    fn bind<T>(
        service: &'a Service, runtime: MutexGuard<'a, Runtime>, session: &str, node: Option<&str>,
        purpose: Purpose, work: impl FnOnce(&Self, MutexGuard<'a, Runtime>) -> ApiResult<T>,
    ) -> ApiResult<T> {
        let owner = Self {
            service, session: session.into(), run: runtime.state.run_id.clone(), purpose,
            repository: runtime.state.repository().ok_or_else(changed)?.to_owned(),
            writer: Writer::capture(service, &runtime, session, node, purpose)?,
        };
        let gate = crate::process_control::session_access(session)?;
        let busy = || ApiError::conflict("Pi session is being bound");
        let (runtime, _guard) = match gate.try_lock() {
            Ok(guard) => (runtime, guard),
            #[cfg(not(feature = "fixture"))]
            Err(std::sync::TryLockError::WouldBlock)
                if purpose == Purpose::Edit && matches!(owner.writer, Writer::Node { serial: true, .. }) =>
            {
                // load_run may still be registering its speculative writer.
                // Join only that spawn, never a foreground operation or RPC.
                let cursor = runtime.state.event_cursor();
                drop(runtime);
                let spawn = crate::process_control::session_prewarm_spawn(session)?;
                let spawning = spawn.lock()?;
                let guard = gate.try_lock().map_err(|_| busy())?;
                drop(spawning);
                let runtime = service.runtime.lock()?;
                owner.check(&runtime)?;
                if runtime.state.event_cursor() != cursor { return Err(changed()); }
                (runtime, guard)
            }
            Err(_) => return Err(busy()),
        };
        work(&owner, runtime)
    }

    // Check this writer's revision, not an unrelated node's output cursor.
    fn check(&self, runtime: &Runtime) -> ApiResult<()> {
        let node = match &self.writer {
            Writer::Node { name, .. } => Some(name.as_str()),
            Writer::Planner { .. } => None,
        };
        if runtime.state.run_id != self.run
            || runtime.state.repository() != Some(self.repository.as_str())
            || Writer::capture(self.service, runtime, &self.session, node, self.purpose)? != self.writer
        {
            return Err(changed());
        }
        Ok(())
    }

    pub(super) fn runtime(&self) -> ApiResult<MutexGuard<'_, Runtime>> {
        let runtime = self.service.runtime.lock()?;
        self.check(&runtime)?;
        Ok(runtime)
    }
}

#[cfg(not(feature = "fixture"))]
impl Access<'_> {
    pub(super) fn command_runtime(&self) -> ApiResult<MutexGuard<'_, Runtime>> {
        let runtime = self.runtime()?;
        if !self.command_available(&runtime) { return Err(changed()); }
        Ok(runtime)
    }

    /// Called with a particular parked interval pinned. Never block in the
    /// reverse direction either. The guard is gone before sending to Pi.
    pub(super) fn permits_command(&self) -> bool {
        self.service.runtime.try_lock().is_ok_and(|runtime| {
            self.check(&runtime).is_ok() && self.command_available(&runtime)
        })
    }

    fn command_available(&self, runtime: &Runtime) -> bool {
        match &self.writer {
            Writer::Node { name, .. } => !runtime.has_pending_launch(name),
            Writer::Planner { .. } => true,
        }
    }
}
