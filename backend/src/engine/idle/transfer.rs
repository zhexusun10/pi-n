//! Move a saved writer from its exact parking interval to a single launch.
//! The reservation may still roll back. After COMMIT only enqueue, service
//! retirement or explicit cleanup can consume that launch.
use super::*;
use resident::ParkedRpcError;

/// Admission, not process launch, checks out the original saved writer.
/// A quiet Compile host yields to fresh resources only after Pi fences its
/// input queue. A prepared invocation instead moves into the Run.
#[must_use = "an uncommitted reservation returns the original writer"]
pub(crate) struct SavedReservation {
    input: Option<ReservedInput>,
}

enum ReservedInput {
    Prepared(CheckedWriter),
    Quiet { writer: CheckedWriter, reservation_id: String },
}

// Retain the exact parking interval until transfer. Deletion can revoke
// the return right even after COMMIT, while a worker is preparing.
struct CheckedWriter {
    host: Box<ParkedHost>,
    checkout: resident::HostCheckout,
}

/// A committed input cannot roll back. Until enqueue, every early return
/// must fence its source writer instead of dropping a serving process tree.
pub(crate) struct SavedLaunch(Option<CheckedWriter>);

pub(crate) fn reserve_planner(
    run: &str, repository: &Path, opening: Option<(&str, &str)>,
    goal: &str, images: Option<&[crate::model::ImageAttachment]>,
) -> Result<Option<SavedReservation>, String> {
    let access = process_control::session_access(run)?;
    let _gate = access.try_lock().map_err(|_| "Planner session is being bound")?;
    let key = lingering::SessionKey::new(repository, run)?;
    reserve_saved(run, key, None, Claim::Input { opening, goal, images })
}

/// Caller holds the session setup gate. Pi, not the Rust ticket inbox,
/// knows whether an asynchronous extension hook is preparing an input.
pub(crate) fn reserve_node(
    run: &str, repository: &Path, session: &str, kind: AgentKind,
    opening: Option<(&str, &str)>, goal: &str, images: Option<&[crate::model::ImageAttachment]>,
) -> Result<Option<SavedReservation>, String> {
    let key = lingering::SessionKey::new(repository, session)?;
    reserve_saved(run, key, Some(kind), Claim::Input { opening, goal, images })
}

enum Claim<'a> {
    Input {
        opening: Option<(&'a str, &'a str)>, goal: &'a str,
        images: Option<&'a [crate::model::ImageAttachment]>,
    },
    Replace,
}

/// All saved writer acquisitions use the same retirement barrier. Being
/// alive is not permission to use a writer; a failed preparation can leave
/// a reserved source host waiting for the next borrower to finish fencing it.
/// The caller holds the session gate, not Runtime or the resident pool lock.
fn checkout_writer(
    run: &str, key: &lingering::SessionKey, kind: Option<AgentKind>,
    check: impl FnOnce(&mut ParkedHost) -> Result<(), String>,
) -> Result<Option<CheckedWriter>, String> {
    let mut retire = false;
    let host = lingering_pool().claim_checked(Some(run), key, |host| {
        let expected = match kind {
            None => Some(PiRole::Planner),
            Some(AgentKind::Node) => Some(PiRole::NodeAgent),
            Some(AgentKind::Serial) => None,
        };
        if host.run_id != run || host.commands.attempt.as_ref().map(|a| a.role) != expected {
            return Err("Invalid saved Pi owner".into());
        }
        retire = host.commands.retiring() || host.exited();
        if retire { Ok(()) } else { check(host) }
    })?;
    let Some((host, checkout)) = host else { return Ok(None) };
    if retire {
        resident::retire_checked(host, &checkout)?;
        return Ok(None);
    }
    Ok(Some(CheckedWriter { host: Box::new(host), checkout }))
}

pub(crate) enum CatalogTarget {
    Resident,
    Transcript,
}

/// Only discovery may open a replacement. A command, poll or cancellation
/// addressed to the old instance must never trigger this handoff.
pub(crate) fn prepare_catalog(
    run: &str, repository: &Path, session: &str, kind: Option<AgentKind>,
) -> Result<CatalogTarget, String> {
    let key = lingering::SessionKey::new(repository, session)?;
    let writer = checkout_writer(run, &key, kind, |host| {
        if !host.commands.accepts_commands() { return Err("Pi input is reserved".into()); }
        Ok(())
    })?;
    let Some(writer) = writer else { return Ok(CatalogTarget::Transcript) };
    writer.restore();
    Ok(CatalogTarget::Resident)
}

fn reserve_saved(
    run: &str, key: lingering::SessionKey, kind: Option<AgentKind>, claim: Claim<'_>,
) -> Result<Option<SavedReservation>, String> {
    let opening = match &claim { Claim::Input { opening, .. } => *opening, Claim::Replace => None };
    let writer = checkout_writer(run, &key, kind, |host| {
        if opening.is_none() && host.channels.display.waiting_for_user() {
            return Err("Pi is waiting for user input".into());
        }
        match claim {
            Claim::Input { opening, goal, images } => check_input(host, opening, goal, images),
            Claim::Replace if host.commands.direct_reserved() => Err("A queued Direct input owns this session".into()),
            Claim::Replace => check_input(host, None, "", None),
        }
    })?;
    let Some(mut writer) = writer else {
        return if opening.is_some() { Err(EXPIRED.into()) } else { Ok(None) };
    };
    if writer.host.commands.direct_reserved() {
        // Another message can join the same paused Direct batch. Its
        // refusal must not roll back the already committed queue fence.
        writer.restore();
        return if opening.is_none() { Ok(None) } else { Err(EXPIRED.into()) };
    }
    let host = &mut *writer.host;
    if opening.is_some() {
        if host.resource_generation != current_resource_generation() {
            writer.restore();
            return Err(EXPIRED.into());
        }
        host.commands.admit_opening();
        return Ok(Some(SavedReservation { input: Some(ReservedInput::Prepared(writer)) }));
    }
    let reservation_id = Uuid::new_v4().to_string();
    let request = Command::ReserveInput { reservation_id: &reservation_id, opening: false };
    match writer.host.control(request) {
        Ok(()) => Ok(Some(SavedReservation { input: Some(ReservedInput::Quiet { writer, reservation_id }) })),
        Err(ParkedRpcError::Rejected(_)) => {
            writer.restore();
            Err("Pi still owns a pending input".into())
        }
        Err(ParkedRpcError::Unconfirmed(message)) => {
            writer.fence_replacement();
            Err(message)
        }
    }
}

impl SavedReservation {
    pub(crate) fn prepared_session(&self) -> Option<&str> {
        match self.input.as_ref()? {
            ReservedInput::Prepared(writer) => Some(&writer.checkout.key.session_id),
            ReservedInput::Quiet { .. } => None,
        }
    }

    pub(crate) fn commit(mut self) -> Option<SavedLaunch> {
        match self.input.take()? {
            ReservedInput::Prepared(writer) => Some(SavedLaunch(Some(writer))),
            ReservedInput::Quiet { mut writer, reservation_id } => {
                if writer.host.commands.attempt.is_none() {
                    // Keep the exact Direct writer and its live services.
                    // No IPC under the Run lock or on the committing thread.
                    writer.host.commands.writer = WriterState::DirectQueue(reservation_id);
                    writer.restore();
                } else {
                    writer.fence_replacement();
                }
                None
            }
        }
    }
}

impl Drop for SavedReservation {
    fn drop(&mut self) {
        let Some(input) = self.input.take() else { return };
        // No RPC, eviction scan or detached owner gap on the refusing thread.
        // The pool publishes the rollback barrier before starting its worker.
        let writer = match input {
            ReservedInput::Prepared(mut writer) => {
                let commands = &mut writer.host.commands;
                commands.writer = WriterState::Available;
                commands.rollback_delegation();
                writer
            }
            ReservedInput::Quiet { mut writer, reservation_id } => {
                writer.host.commands.writer = WriterState::RollingBack(reservation_id);
                writer
            }
        };
        writer.restore();
    }
}

impl ParkedHost {
    // Exactly one borrower holds the host mutex. The failed attempt's stop
    // signal must not cancel rollback on a writer being returned to its Run.
    pub(in crate::engine) fn finish_saved_rollback(&mut self) {
        if !self.commands.rollback_pending() { return; }
        let WriterState::RollingBack(id) = std::mem::replace(&mut self.commands.writer, WriterState::Retiring)
            else { unreachable!() };
        if self.rollback_input(&id).is_ok() {
            self.commands.writer = WriterState::Available;
        } else if self.commands.source_writer() {
            // Never reactivate an ambiguous writer. Source parents may still
            // serve customers; only the normal retirement path may take them.
            self.allow_lru = true;
        } else {
            // A private checkout must drain before another writer can start.
            self.tree().terminate();
            let _ = self.process.as_mut().wait();
            self.channels.display.clear();
            self.tree().mark_reaped_if_empty();
        }
    }
}

impl CheckedWriter {
    fn restore(self) { self.checkout.restore(*self.host); }

    fn retire(self) -> Result<(), String> {
        resident::retire_checked(*self.host, &self.checkout)
    }

    fn replacement(mut self) -> Option<Self> {
        let host = &mut *self.host;
        // Managed and private writers must drain before workspace handoff.
        if !host.commands.source_writer() { return None; }
        host.commands.retire_writer();
        host.allow_lru = true; // only permits a live probe, not eviction
        Some(self)
    }

    fn fence_replacement(self) {
        if let Some(writer) = self.replacement() { writer.restore(); }
    }
}

impl Drop for SavedLaunch {
    fn drop(&mut self) {
        let Some(mut writer) = self.0.take() else { return };
        // Private checkouts, explicit stops and already drained boundaries
        // keep their normal teardown. Never wait for IPC under Runtime.
        if !writer.host.commands.source_writer() || writer.host.tree().is_stopping() { return; }
        if !writer.checkout.current() {
            writer.restore(); // Cleanup won; dispose outside the refusing caller.
            return;
        }
        // A failure can follow attempt binding. Move back out of its
        // cancellation scope before the worker publishes its failure.
        // The writer registration remains until Pi acknowledges the fence.
        let _ = process_control::reassign_owner(writer.host.tree(), &writer.checkout.key.process_owner());
        if writer.host.commands.admitted() {
            writer.host.commands.writer = WriterState::Discarding;
        } else {
            writer.host.commands.retire_writer();
        }
        writer.host.channels.display.clear();
        // Fence synchronously by keeping the checkout occupied. A failed
        // thread creation returns a non-addressable barrier, not a lost host.
        let (tx, rx) = mpsc::channel::<CheckedWriter>();
        let _ = thread::Builder::new().name("pi-n-failed-launch".into()).spawn(move || {
            if let Ok(writer) = rx.recv() {
                if let Err(error) = writer.retire() {
                    eprintln!("[Pi^n] Failed launch writer retained: {error}");
                }
            }
        });
        if let Err(unsent) = tx.send(writer) { unsent.0.restore(); }
    }
}

impl SavedLaunch {
    pub(in crate::engine) fn direct(host: ParkedHost, checkout: resident::HostCheckout) -> Self {
        Self(Some(CheckedWriter { host: Box::new(host), checkout }))
    }

    fn writer(&self) -> &CheckedWriter { self.0.as_ref().expect("owned saved writer") }
    pub(in crate::engine) fn host(&self) -> &ParkedHost { &self.writer().host }
    pub(in crate::engine) fn for_enqueue(&mut self) -> Result<&mut ParkedHost, String> {
        let writer = self.0.as_mut().expect("owned saved writer");
        if !writer.checkout.current() { return Err(EXPIRED.into()); }
        Ok(&mut writer.host)
    }

    pub(in crate::engine) fn reap_exited(&mut self) -> bool {
        let writer = self.0.as_mut().expect("owned saved writer");
        if !writer.host.exited() { return false; }
        writer.host.release_exited(&writer.checkout);
        self.0.take();
        true
    }

    // Only a plain Direct claim may return to its queue before activation.
    // A committed native call can never regain submission authority.
    pub(in crate::engine) fn restore(mut self) {
        if !self.host().commands.admitted() {
            self.0.take().expect("owned saved writer").restore();
        }
    }

    // Only called after the prompt has entered the registered RPC FIFO.
    pub(in crate::engine) fn enqueued(mut self) -> (ParkedHost, resident::HostCheckout) {
        let writer = self.0.take().expect("owned saved writer");
        writer.checkout.mark_enqueued();
        (*writer.host, writer.checkout)
    }

    /// A parked instance can be retired or revoked while the Run is paused.
    pub(crate) fn owns_launch(&self) -> bool {
        self.writer().checkout.current()
            && self.host().resource_generation == current_resource_generation()
            && !self.host().tree().is_stopping()
    }

    pub(crate) fn matches(&self, session: &str, ticket: &str) -> bool {
        self.writer().checkout.key.session_id == session && self.host().commands.opening()
            .is_ok_and(|input| input.is_some_and(|turn| turn.ticket == ticket))
    }

    pub(crate) fn matches_input(
        &self, text: &str, images: Option<&[crate::model::ImageAttachment]>, cwd: &Path,
    ) -> bool {
        let commands = &self.host().commands;
        let expected = commands.attempt.as_ref().map_or(self.writer().checkout.key.repository.as_path(), |a| a.cwd.as_path());
        crate::path_identity::same_path(expected, cwd)
            && commands.opening().is_ok_and(|turn| turn.is_some_and(|turn|
                turn.goal == text && turn.images.as_deref() == images))
    }

    pub(in crate::engine) fn promote(
        mut self, request: &PiRequest<'_>, command: &std::process::Command,
    ) -> Result<Self, String> {
        let writer = self.0.as_mut().expect("owned saved writer");
        let host = &mut *writer.host;
        let key = &writer.checkout.key;
        if !writer.checkout.current() || request.session_id != Some(key.session_id.as_str())
            || request.binding.run_id.as_deref() != Some(&host.run_id)
            || !crate::path_identity::same_path(&key.repository, Path::new(request.config.repository()))
            || host.resource_generation != current_resource_generation() || !host.alive()
        {
            return Err(EXPIRED.into());
        }
        host.commands.check_resume(request)?;
        if request.binding.agent_kind == Some(AgentKind::Serial) {
            if host.commands.attempt.is_some() || serial_linger_key(request).as_ref() != Some(key)
                || host::requires_fresh_binding(request)
            {
                return Err(EXPIRED.into());
            }
            process_control::drain_session_prewarm(&key.session_id, Duration::from_secs(2))?;
            resident::switch_parked_serial_selection(host, &serial_selection(request), Duration::from_secs(5))?;
        } else {
            let attempt = host.commands.attempt.as_ref().ok_or(EXPIRED)?;
            if request.role != attempt.role
                || !crate::path_identity::same_path(request.session_dir, &attempt.directory)
                || !crate::path_identity::same_path(request.cwd, &attempt.cwd)
            {
                return Err("The pending Pi turn belongs to a different session or workspace".into());
            }
            let binding = match request.role {
                PiRole::Planner => process_prewarm::binding(request.role, command)?,
                PiRole::NodeAgent if request.binding.agent_kind == Some(AgentKind::Node) => json!({
                    "run": host.run_id, "session": request.session_id, "execution": request.binding.execution_id,
                    "cwd": crate::native::host_path(request.cwd), "feedbackSource": request.binding.feedback_source,
                }),
                _ => return Err(EXPIRED.into()),
            };
            // A saved source host is not a disposable prewarm. A failed
            // rebind must leave its tree available to the retirement guard.
            let owner = process_control::current_owner().ok_or("Missing saved launch owner")?;
            process_control::reassign_owner(host.tree(), &owner)?;
            host.control(Command::Promote { binding: &binding, opening: true }).map_err(|error| match error {
                ParkedRpcError::Rejected(message) | ParkedRpcError::Unconfirmed(message) => message,
            })?;
        }
        if !writer.checkout.current() || host.resource_generation != current_resource_generation() { return Err(EXPIRED.into()); }
        Ok(self)
    }
}

/// Scheduler-driven attempts (e.g. feedback) also need a quiet writer.
/// Never discover an admitted input here: only LaunchBinding can supply it.
pub(in crate::engine) fn retire_quiet_writer(request: &PiRequest<'_>) -> Result<(), String> {
    if request.role != PiRole::Planner && request.binding.agent_kind != Some(AgentKind::Node) {
        return Ok(());
    }
    let (Some(run), Some(session)) = (&request.binding.run_id, request.session_id) else { return Ok(()) };
    if request.config.repository().is_empty() { return Ok(()); }
    retire_for_replacement(run, Path::new(request.config.repository()), session, request.binding.agent_kind)
}

/// Caller holds the session setup gate, never the Run lock. Edits and
/// scheduler launches need the same proof that Pi has no competing input.
/// A source process may give up writing without giving up its services.
pub(crate) fn retire_for_replacement(
    run: &str, repository: &Path, session: &str, kind: Option<AgentKind>,
) -> Result<(), String> {
    let key = lingering::SessionKey::new(repository, session)?;
    if let Some(mut held) = reserve_saved(run, key, kind, Claim::Replace)? {
        let Some(ReservedInput::Quiet { writer, .. }) = held.input.take() else { unreachable!() };
        if let Some(writer) = writer.replacement() {
            writer.retire()?;
        }
    }
    Ok(())
}

// The caller holds the parked worker lock through validation and handoff.
fn check_input(
    host: &mut ParkedHost, opening: Option<(&str, &str)>,
    text: &str, images: Option<&[crate::model::ImageAttachment]>,
) -> Result<(), String> {
    if !host.commands.pending() {
        return if opening.is_some() { Err(EXPIRED.into()) } else { Ok(()) };
    }
    if !host.alive() { return Err(EXPIRED.into()); }
    let commands = &host.commands;
    let turn = commands.opening()?.ok_or("Another Pi command is running")?;
    let (instance, request_id) = opening.ok_or("A prepared Pi input is waiting for admission")?;
    if instance != commands.instance { return Err(EXPIRED.into()); }
    if turn.ticket != request_id || turn.goal != text || turn.images.as_deref() != images {
        return Err("The resident Pi session has a different pending input".into());
    }
    if commands.admitted() { return Err("Pi command input was already admitted".into()); }
    Ok(())
}
