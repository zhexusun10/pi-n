//! The selected host leaves its role slot at reservation, not at launch.
//! Before COMMIT it can only go back to that role. After COMMIT there is
//! no registry entry: the admitted Run owns the only launch capability.
use super::*;
use crate::execution_contract::Command;
use crate::model::WorkbenchInput;
use resident::ParkedRpcError;

pub(crate) struct Reservation {
    slot: Arc<Slot>,
    first: Option<FirstTurnBinding>,
    isolated: bool,
}

#[must_use = "the admitted Run must own the selected Pi host"]
pub(crate) struct FirstTurnBinding {
    identity: Arc<Identity>,
    role: PiRole,
    pub(in crate::engine) host: Box<ParkedHost>,
    pub(in crate::engine) checkout: resident::HostCheckout,
    reservation_id: String,
    input: WorkbenchInput,
}

fn changed() -> ApiError {
    ApiError::new(ErrorCode::SessionInputChanged, "The workbench session has a different pending input")
}

pub(crate) fn reserve(
    workbench: &WorkbenchTurn,
    config: &dyn PiConfig,
    mode: &str,
    goal: &str,
    images: Option<&[crate::model::ImageAttachment]>,
) -> ApiResult<Reservation> {
    let started = Instant::now();
    let reference = &workbench.session;
    let slot = Slot::lookup(&reference.workbench_session_id, Path::new(config.repository()))?;
    if slot.identity.repository.as_os_str().is_empty() { return Err(stale()); }
    let key = lingering::SessionKey::new(&slot.identity.repository, &slot.identity.session)?;
    let mut state = slot.lock(&reference.session_binding)?;
    state.ensure_open()?;
    trace_stage(&slot.identity.session, "reservation_wait", started.elapsed());
    let role = state.selected(Some(mode))?;
    let candidate = state.role_mut(role);
    let host = candidate.current()?;
    let input = match (host.commands.opening().map_err(|_| changed())?, &workbench.opening_ticket) {
        (Some(turn), Some(ticket)) if turn.instance == slot.id && turn.ticket == *ticket
            && turn.goal == goal && turn.images.as_deref() == images => WorkbenchInput::Prepared,
        (None, None) if !host.commands.executing() => WorkbenchInput::Prompt,
        _ => return Err(changed()),
    };
    host.commands.cancel_reads();
    let reservation_id = Uuid::new_v4().to_string();
    let request = Command::ReserveInput {
        reservation_id: &reservation_id, opening: input == WorkbenchInput::Prepared,
    };
    let started = Instant::now();
    match host.control(request) {
        Ok(()) if fresh(host) => {}
        Err(ParkedRpcError::Rejected(_)) if fresh(host) => return Err(changed()),
        _ => {
            *candidate = RoleSession::Lost;
            return Err(lost());
        }
    }
    let RoleSession::Ready(host) = std::mem::take(candidate) else { unreachable!() };
    state.phase = Phase::Reserved;
    drop(state);
    trace_stage(&slot.identity.session, "reserve_input", started.elapsed());
    let first = FirstTurnBinding {
        checkout: lingering_pool().begin(key, slot.identity.session.clone()),
        identity: slot.identity.clone(), role, host, reservation_id, input,
    };
    Ok(Reservation { slot, first: Some(first), isolated: false })
}

impl Reservation {
    pub(crate) fn run_id(&self) -> &str { &self.slot.identity.session }
    pub(crate) fn input(&self) -> WorkbenchInput {
        self.first.as_ref().expect("uncommitted reservation").input()
    }

    /// A lost COMMIT acknowledgement is neither permission to reuse the
    /// original Home nor permission to promote its host to a new Run.
    pub(crate) fn isolate(&mut self) {
        self.isolated = true;
        self.slot.close();
    }

    /// Both entry points transfer the host at the same durable boundary.
    pub(crate) fn transfer(self, started: Instant) -> FirstTurnBinding {
        let committed = Instant::now();
        let first = self.commit();
        let transfer = committed.elapsed();
        trace_stage(first.run_id(), "admission_commit", committed.duration_since(started));
        trace_stage(first.run_id(), "binding_transfer", transfer);
        first
    }

    pub(super) fn commit(mut self) -> FirstTurnBinding {
        let first = self.first.take().expect("single-use workbench reservation");
        let mut state = self.slot.inner.lock().unwrap_or_else(|e| e.into_inner());
        self.slot.close();
        let other = if first.role == PiRole::Planner { &mut state.direct } else { &mut state.compile };
        let unused = std::mem::take(other);
        drop(state);
        let run = &first.identity.session;
        first.host.channels.display.bind(run, (first.role == PiRole::NodeAgent).then_some(run));
        // Do not wait for the unused child under the Run's commit lock.
        if let RoleSession::Ready(host) = unused {
            let _ = thread::Builder::new().name("pi-n-unused-role".into()).spawn(move || drop(host));
        }
        first
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        let Some(first) = self.first.take() else { return };
        if self.isolated {
            let _ = thread::Builder::new().name("pi-n-retire-uncertain-home".into())
                .spawn(move || drop(first));
            return;
        }
        // Drop never waits on IPC. A retry racing the worker completes the
        // same rollback under this slot's lock before accessing the host.
        let slot = self.slot.clone();
        slot.inner.lock().unwrap_or_else(|e| e.into_inner()).phase = Phase::RollingBack(first);
        let _ = thread::Builder::new().name("pi-n-home-rollback".into()).spawn(move || {
            if let Ok(mut state) = slot.inner.lock() { state.finish_rollback(); }
        });
    }
}

impl WorkbenchSession {
    pub(super) fn ensure_open(&mut self) -> ApiResult<()> {
        self.finish_rollback();
        if matches!(self.phase, Phase::Open) { Ok(()) } else { Err(busy()) }
    }

    fn finish_rollback(&mut self) {
        if !matches!(self.phase, Phase::RollingBack(_)) { return; }
        let Phase::RollingBack(mut first) = std::mem::replace(&mut self.phase, Phase::Open)
            else { unreachable!() };
        let host = &mut *first.host;
        let confirmed = host.rollback_input(&first.reservation_id).is_ok();
        *self.role_mut(first.role) = if confirmed && fresh(host) {
            host.commands.rollback_delegation();
            RoleSession::Ready(first.host)
        } else {
            RoleSession::Lost
        };
    }
}

impl FirstTurnBinding {
    pub(crate) fn role(&self) -> PiRole { self.role }
    pub(crate) fn input(&self) -> WorkbenchInput { self.input }
    pub(crate) fn run_id(&self) -> &str { &self.identity.session }
    /// A live reservation must still own the same writer generation and
    /// process tree. This check never promotes, consumes or probes Pi.
    pub(crate) fn owns_launch(&self) -> bool {
        self.checkout.current()
            && self.host.resource_generation == current_resource_generation()
            && !self.host.tree().is_stopping()
    }

    pub(crate) fn first_execution(&self) -> Option<&str> {
        (self.role == PiRole::NodeAgent).then_some(&self.identity.first_execution)
    }

    pub(in crate::engine) fn validate(&self, request: &PiRequest<'_>) -> Result<(), String> {
        if !self.owns_launch() || self.role() != request.role || !self.identity.owns_request(request)?
            || host::requires_fresh_binding(request)
        {
            return Err("Home session does not belong to this execution".into());
        }
        Ok(())
    }

    /// Called once under the Pi session writer gate. Any failure consumes
    /// and retires the original host; it cannot fall through to a cold launch.
    pub(in crate::engine) fn promote(
        mut self, request: &PiRequest<'_>, command: &std::process::Command,
    ) -> Result<Self, String> {
        self.validate(request)?;
        let session = &self.identity.session;
        let host = &mut *self.host;
        if !fresh(host) { return Err(lost().message); }
        // A prepared call must remain the exact selected input through
        // scheduling. A queued follow-up must never replace that call.
        if self.input == WorkbenchInput::Prepared { host.commands.admit_opening(); }
        host.commands.check_resume(request)?;
        process_control::assign_to_current_owner(host.tree())?;
        if request.role == PiRole::NodeAgent {
            process_control::drain_session_prewarm(session, Duration::from_secs(2))?;
            process_control::bind_session_writer(host.tree(), session)?;
        }
        sync_selection(host, &serial_selection(request), None)?;
        let binding = process_prewarm::binding(request.role, command)?;
        if !fresh(host) { return Err(lost().message); }
        let started = Instant::now();
        host.control(Command::PromoteInput {
            reservation_id: &self.reservation_id, binding: &binding,
        }).map_err(|error| match error {
            ParkedRpcError::Rejected(message) | ParkedRpcError::Unconfirmed(message) => message,
        })?;
        if !fresh(host) { return Err(lost().message); }
        trace_stage(session, "promote_input", started.elapsed());
        // After promotion the Fast extension owns the persisted Run mode.
        host.channels.display.clear_home_fast_mode();
        Ok(self)
    }
}

#[cfg(test)]
impl FirstTurnBinding {
    pub(crate) fn test_pending(run: &str, exit: &Path) -> Self {
        let mut command = std::process::Command::new(crate::native::trusted_node().unwrap());
        command.args(["-e", "setInterval(() => { if (require('fs').existsSync(process.env.EXIT)) process.exit(0) }, 15)"])
            .env("EXIT", exit).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        process_control::configure_command(&mut command);
        Self {
            identity: Arc::new(Identity {
                root: PathBuf::new(), repository: PathBuf::new(), session: run.into(),
                first_execution: Uuid::new_v4().to_string(),
            }),
            role: PiRole::NodeAgent,
            checkout: lingering_pool().begin(lingering::SessionKey {
                repository: PathBuf::new(), session_id: run.into(),
            }, run.into()),
            host: Box::new(idle::spawn(command, Default::default(), None, run, Some("home:pending"), "", None).unwrap()),
            reservation_id: Uuid::new_v4().to_string(),
            input: WorkbenchInput::Prepared,
        }
    }
}

#[cfg(test)]
#[test]
fn control_retries_only_reversible_unconfirmed_frames_on_the_same_pipe() {
    // A correlated success without "handled" is not an input receipt. Use
    // the real parked stdout reader, not a mock that bypasses its filter.
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("controls.jsonl");
    let mut child = std::process::Command::new(crate::native::trusted_node().unwrap());
    child.args(["-e", r#"
        let index = 0;
        require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
            const {id, message} = JSON.parse(line);
            require("node:fs").appendFileSync(process.env.RECEIVED_CONTROLS, JSON.stringify({id, message}) + "\n");
            const disposition = ["queued", "handled", "started", "handled", "reject", "queued"][index++];
            console.log(JSON.stringify({ type: "response", command: "prompt", id, success: disposition !== "reject", data: {disposition} }));
        });
    "#]).env("RECEIVED_CONTROLS", &path)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    process_control::configure_command(&mut child);
    let mut host = idle::spawn(child, Default::default(), None, "run",
        Some("home:test"), "", None).unwrap();
    host.channels.parked.store(true, Ordering::Release);
    let reservation = Uuid::new_v4().to_string();
    let id = reservation.as_str();
    let reserve = || Command::ReserveInput { reservation_id: id, opening: true };
    assert!(host.control(reserve()).is_ok());
    assert!(host.rollback_input(id).is_ok());
    assert!(matches!(host.control(reserve()), Err(ParkedRpcError::Rejected(_))));
    assert!(matches!(host.control(Command::PromoteInput {
        reservation_id: id, binding: &json!({}),
    }), Err(ParkedRpcError::Unconfirmed(_))));
    assert!(host.channels.parked.load(Ordering::Acquire));
    let frames: Vec<Value> = fs::read_to_string(path).unwrap().lines()
        .map(|line| serde_json::from_str(line).unwrap()).collect();
    assert_eq!(frames.len(), 6, "never retry rejection or promotion");
    for n in [0, 2] {
        assert_eq!(frames[n]["message"], frames[n + 1]["message"]);
        assert_ne!(frames[n]["id"], frames[n + 1]["id"]);
    }
    assert_eq!(frames[0]["message"], reserve().encode());
    assert_eq!(frames[2]["message"], Command::RollbackInput { reservation_id: id }.encode());
}
