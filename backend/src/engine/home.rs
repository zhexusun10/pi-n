//! A workbench exists before either Pi process. It owns only unadmitted
//! sessions. Direct may load project extensions that Planner cannot trust;
//! the two candidates share an identity, never state or writer authority.
use super::*;
use crate::api_contract::{ApiError, ApiResult, ErrorCode, WorkbenchSessionRef, WorkbenchTurn};
use resident::{send_parked_rpc_until_detached, switch_parked_serial_selection};
use serde_json::json;
use uuid::Uuid;

mod first_turn;
pub(crate) use first_turn::{reserve, FirstTurnBinding, Reservation};

const TIMEOUT: Duration = Duration::from_secs(25);
// Only an allocation with no Pi process can time out (e.g. a page left
// before its open reached Rust). Never infer loss of a live owner from age.
const UNATTACHED: Duration = Duration::from_secs(10 * 60);

type Slots = HashMap<String, Arc<Slot>>;
static SLOTS: OnceLock<Mutex<Slots>> = OnceLock::new();
fn slots() -> &'static Mutex<Slots> {
    SLOTS.get_or_init(Default::default)
}

pub(super) fn session_count() -> usize {
    slots().lock().unwrap_or_else(|e| e.into_inner()).len()
}

// Local diagnostics only. Never log a lease, binding, path, prompt or
// extension payload. The random future Run UUID correlates separate RPCs.
pub(crate) fn trace_stage(run: &str, stage: &'static str, elapsed: Duration) {
    if crate::trace_enabled() && Uuid::parse_str(run).is_ok() {
        eprintln!("[Pi^n] [Workbench] run={run} stage={stage} us={}", elapsed.as_micros());
    }
}

fn missing() -> ApiError {
    ApiError::new(ErrorCode::SessionNotFound, "Workbench session not found")
}

fn stale() -> ApiError {
    ApiError::new(ErrorCode::SessionBindingStale, "Workbench selection has changed")
}

fn busy() -> ApiError {
    ApiError::new(ErrorCode::SessionInUse, "Workbench session is in use")
}

fn lost() -> ApiError {
    ApiError::new(ErrorCode::SessionContinuityLost,
        "The selected Pi session lost its runtime state. Start a new session to continue.")
}

fn role(mode: &str) -> ApiResult<PiRole> {
    match mode {
        "serial" => Ok(PiRole::NodeAgent),
        "graph" => Ok(PiRole::Planner),
        _ => Err(ApiError::invalid("Expected a workbench role")),
    }
}

struct Identity {
    root: PathBuf,
    repository: PathBuf,
    session: String,
    // A Direct transcript belongs to its first execution, even if a new
    // worker has to retry startup before the first message.
    first_execution: String,
}

impl Identity {
    fn same_project(&self, repository: &Path) -> bool {
        if self.repository.as_os_str().is_empty() || repository.as_os_str().is_empty() {
            return self.repository == repository;
        }
        crate::path_identity::same_path(&self.repository, repository)
    }

    fn directory(&self, role: PiRole) -> Result<PathBuf, String> {
        use crate::session_branch::files;
        match role {
            PiRole::NodeAgent => files::node_directory(&self.root, &self.first_execution),
            PiRole::Planner => files::planner_directory(&self.root, &self.session),
            _ => Err("Invalid home session owner".into()),
        }
    }

    // A retry before the first message keeps the transcript directory but
    // gets a new worker. Validate the worker against the driver's live owner.
    fn owns_request(&self, request: &PiRequest<'_>) -> Result<bool, String> {
        let owner = match (request.role, request.binding.execution_id.as_deref()) {
            (PiRole::NodeAgent, Some(id)) if request.binding.agent_kind == Some(AgentKind::Serial) => {
                process_control::execution_owner(&self.session, "task", id)
            }
            (PiRole::Planner, None) => process_control::planning_owner(&self.session),
            _ => return Ok(false),
        };
        Ok(request.session_id == Some(self.session.as_str())
            && self.same_project(Path::new(&request.config.repository))
            && request.binding.run_id.as_deref() == Some(self.session.as_str())
            && process_control::current_owner().as_deref() == Some(owner.as_str())
            && request.session_dir == self.directory(request.role)?
            && crate::path_identity::same_path(&self.repository, request.cwd))
    }
}

struct Slot {
    id: String,
    // Owner capability chosen before the open POST. Unlike a binding, it
    // can only relinquish the Home, including during an interactive select.
    lease: Uuid,
    detached: AtomicBool,
    identity: Arc<Identity>,
    // A startup question can outlive its initial mode. UI reads must
    // never wait for that handshake or replace the other role's view.
    views: Mutex<HomeViews>,
    inner: Mutex<WorkbenchSession>,
}

#[derive(Default)]
struct HomeViews {
    serial: session_ui::View,
    graph: session_ui::View,
}

impl Slot {
    fn new(root: PathBuf, repository: PathBuf, lease: Uuid) -> Self {
        Self {
            id: format!("home:{}", Uuid::new_v4()),
            lease,
            detached: AtomicBool::new(false),
            identity: Arc::new(Identity {
                root, repository, session: Uuid::new_v4().to_string(),
                first_execution: Uuid::new_v4().to_string(),
            }),
            views: Default::default(),
            inner: Mutex::new(WorkbenchSession::new()),
        }
    }

    fn lookup(id: &str, repository: &Path) -> ApiResult<Arc<Self>> {
        let slot = slots().lock()?.get(id).cloned().ok_or_else(missing)?;
        if !slot.identity.same_project(repository) {
            return Err(stale());
        }
        Ok(slot)
    }

    fn lock(&self, binding: &str) -> ApiResult<std::sync::MutexGuard<'_, WorkbenchSession>> {
        let state = self.inner.lock()?;
        if self.detached.load(Ordering::Acquire) { return Err(missing()); }
        if state.binding != binding { return Err(stale()); }
        Ok(state)
    }

    fn reference(&self, state: &WorkbenchSession) -> WorkbenchSessionRef {
        WorkbenchSessionRef {
            workbench_session_id: self.id.clone(),
            session_binding: state.binding.clone(),
        }
    }

    // Registry membership and Pi input ownership are independent. All
    // removal paths fence copied Arcs, without changing a reservation.
    fn close(&self) {
        self.detached.store(true, Ordering::Release);
        slots().lock().unwrap_or_else(|e| e.into_inner()).remove(&self.id);
        // An earlier display reader may still be snapshotting both views.
        // Finish that read before a committed host publishes Run-only UI.
        *self.views.lock().unwrap_or_else(|e| e.into_inner()) = HomeViews::default();
    }
}

enum Phase {
    Open,
    Reserved,
    RollingBack(FirstTurnBinding),
}

struct WorkbenchSession {
    phase: Phase,
    binding: String,
    selected: Option<PiRole>,
    direct: RoleSession,
    compile: RoleSession,
    allocated: Instant,
}

impl WorkbenchSession {
    fn new() -> Self {
        Self {
            phase: Phase::Open, binding: Uuid::new_v4().to_string(), selected: None,
            direct: RoleSession::Cold, compile: RoleSession::Cold, allocated: Instant::now(),
        }
    }

    fn role_mut(&mut self, role: PiRole) -> &mut RoleSession {
        match role {
            PiRole::NodeAgent => &mut self.direct,
            PiRole::Planner => &mut self.compile,
            PiRole::Merger => unreachable!("not a workbench role"),
        }
    }

    fn selected(&mut self, mode: Option<&str>) -> ApiResult<PiRole> {
        let selected = self.selected.ok_or_else(stale)?;
        if let Some(mode) = mode {
            if role(mode)? != selected { return Err(stale()); }
        }
        Ok(selected)
    }

    fn select(&mut self, slot: &Slot, role: PiRole, body: &Value) -> ApiResult<()> {
        let desired = selection(body)?;
        if let Some(current) = self.selected {
            let active = self.role_mut(current);
            // A stale opening from a dead role must not prevent the other
            // role from being selected. Do not discard a live invocation.
            if active.pending() && active.current().is_ok() { return Err(busy()); }
            if let RoleSession::Ready(host) = active { host.commands.cancel_reads(); }
        }
        self.role_mut(role).prepare(slot, role, desired, body["refresh"] == true)?;
        // Publish only after a successful handshake. A -> B -> A must not
        // revive commands or submissions from the first A.
        self.selected = Some(role);
        self.binding = Uuid::new_v4().to_string();
        Ok(())
    }
}

// A process can initialize third-party state before the first RPC or slash
// command. Only Cold proves that no such code has run. Losing a live host
// must never silently turn this role back into a fresh one.
#[derive(Default)]
enum RoleSession {
    #[default]
    Cold,
    // A single initial preparation owns this candidate outside the slot
    // lock. It cannot change the selection or confer submission authority.
    Preparing,
    Ready(Box<ParkedHost>),
    Lost,
}

impl RoleSession {
    fn pending(&mut self) -> bool {
        match self {
            Self::Ready(host) => host.commands.pending(),
            _ => false,
        }
    }

    fn current(&mut self) -> ApiResult<&mut ParkedHost> {
        if let Self::Ready(host) = self {
            if !fresh(host) { *self = Self::Lost; }
        }
        match self {
            Self::Ready(host) => Ok(host),
            Self::Lost => Err(lost()),
            Self::Preparing => Err(busy()),
            Self::Cold => Err(stale()),
        }
    }

    fn prepare(
        &mut self, slot: &Slot, role: PiRole, desired: (String, Option<String>), refresh: bool,
    ) -> ApiResult<()> {
        let cold = matches!(self, Self::Cold);
        if cold {
            // Do not let the replacement spare start alongside the Home
            // which just consumed the previous one. The new host takes
            // over through the first RPC handshake.
            let repository = &slot.identity.repository;
            let command = if repository.as_os_str().is_empty() {
                crate::native::global_home_command()?
            } else {
                crate::native::command(role, repository, repository)?
            };
            let _startup = prewarm::imports::SDK.foreground();
            let started = Instant::now();
            let spare = process_prewarm::take_home(role, repository, &slot.detached);
            if slot.detached.load(Ordering::Acquire) { return Err(missing()); }
            let spare = spare.map_err(|_| busy())?;
            if spare.is_some() { trace_stage(&slot.identity.session, "take_spare", started.elapsed()); }
            launch(self, slot, role, desired.clone(), command, spare)?;
        }
        let host = self.current()?;
        if !cold && host.commands.pending() {
            // An inactive role may have received an autonomous opening. It
            // may be selected again, but not refreshed out from under Pi.
            if refresh || host.selection != desired { return Err(busy()); }
            return Ok(());
        }
        host.channels.parked.store(false, Ordering::Release);
        let result = (|| {
            if !cold && refresh {
                let reply = send_parked_rpc_until_detached(host,
                    crate::execution_contract::Command::Refresh {}.command(), TIMEOUT, Some(&slot.detached))?;
                if crate::transcript::prompt_reply(&reply) != Some(Ok(crate::transcript::Disposition::Handled)) {
                    return Err("Pi did not confirm refresh".into());
                }
            }
            sync_selection(host, &desired, Some(&slot.detached))
        })();
        host.channels.parked.store(true, Ordering::Release);
        if slot.detached.load(Ordering::Acquire) { return Err(missing()); }
        self.current()?;
        result.map_err(ApiError::invalid)
    }
}

fn selection(body: &Value) -> Result<(String, Option<String>), String> {
    let model = body["model"].as_str().unwrap_or_default().trim();
    if !model.is_empty()
        && (model.starts_with('-') || !model.contains('/') || model.contains(['\0', '\r', '\n']))
    {
        return Err("Expected provider/model".into());
    }
    let thinking = body["thinkingLevel"].as_str();
    if let Some(level) = thinking {
        if !Config::THINKING_LEVELS.contains(&level) {
            return Err("Invalid thinking level".into());
        }
    }
    Ok((model.into(), thinking.map(str::to_owned)))
}

fn launch(
    candidate: &mut RoleSession,
    slot: &Slot,
    role: PiRole,
    selection: (String, Option<String>),
    mut command: std::process::Command,
    spare: Option<process_prewarm::HomeSpare>,
) -> Result<(), String> {
    if !matches!(candidate, RoleSession::Cold) { return Err(lost().message); }
    let identity = &slot.identity;
    let directory = identity.directory(role)?;
    if crate::session_branch::files::directory_exists(&directory)? {
        return Err("Expected an unused home session directory".into());
    }
    // Skip CLI history lookup. The home host gives the SDK this directory
    // for its first-message flush and checks it again at Run admission.
    command.args([
        "--pi-n-home",
        "--mode",
        "rpc",
        "--no-session",
        "--session-id",
        &identity.session,
        "--no-prompt-templates",
        "--no-themes",
        "--offline",
        "--session-dir",
    ]).arg(crate::native::host_path(&directory));
    launch::bind_session(&mut command, role, Some(&identity.repository), &[]);
    command.env("PI_N_MODE", if role == PiRole::Planner { "planner" } else { "node" });
    if role == PiRole::Planner || identity.repository.as_os_str().is_empty() {
        command.arg("--no-context-files");
    }
    if !selection.0.is_empty() {
        command.args(["--model", &selection.0]);
    }
    if let Some(level) = &selection.1 {
        command.args(["--thinking", level]);
    }
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    process_control::configure_command(&mut command);
    // A tracking failure can follow successful OS spawn, including
    // execution of third-party code on Unix. Once we cross that boundary
    // an error is not proof that this role is still safe to initialize.
    *candidate = RoleSession::Lost;
    let spawn = Instant::now();
    let stage = spare.as_ref().map_or("spawn", |spare| spare.stage);
    let source = match spare {
        Some(spare) => {
            let (process, generation) = process_prewarm::bind_home(spare, &command, &identity.repository)?;
            idle::Source::Prepared(process, generation)
        }
        None => idle::Source::Cold(command),
    };
    let host = Box::new(idle::spawn(source, selection,
        Some(cache_usage::Owner::new(identity.root.clone(), &identity.session, &identity.session)),
        &identity.session, Some(&slot.id), "", None)?);
    trace_stage(&identity.session, stage, spawn.elapsed());
    let view = Arc::downgrade(&host.channels.display);
    *candidate = RoleSession::Ready(host);
    let mut views = slot.views.lock().unwrap_or_else(|e| e.into_inner());
    if role == PiRole::Planner { views.graph = view; } else { views.serial = view; }
    drop(views);
    crate::committed::RuntimeNotice::SessionUiChanged(None).publish();
    Ok(())
}

fn fresh(host: &mut ParkedHost) -> bool {
    host.resource_generation == current_resource_generation() && host.alive()
}

// Extension handlers can call pi.setModel()/setThinkingLevel() without going
// through Rust. A cached launch selection is not proof of the current model.
fn sync_selection(
    host: &mut ParkedHost,
    desired: &(String, Option<String>),
    detached: Option<&AtomicBool>,
) -> Result<(), String> {
    let started = Instant::now();
    let reply = send_parked_rpc_until_detached(host, json!({"type":"get_state"}), TIMEOUT, detached)?;
    let selecting = detached.is_some();
    trace_stage(&host.run_id, if selecting { "selection_state" } else { "promotion_state" }, started.elapsed());
    let started = Instant::now();
    let state = &reply["data"];
    if state["sessionId"] != host.run_id {
        return Err("Home session identity changed".into());
    }
    let model = &state["model"];
    host.selection.0 = match (model["provider"].as_str(), model["id"].as_str()) {
        (Some(provider), Some(id)) if !desired.0.is_empty() => format!("{provider}/{id}"),
        _ => String::new(),
    };
    host.selection.1 = desired
        .1
        .as_ref()
        .and_then(|_| state["thinkingLevel"].as_str().map(str::to_owned));
    switch_parked_serial_selection(host, desired, TIMEOUT)?;
    trace_stage(&host.run_id, if selecting { "selection_model" } else { "promotion_model" }, started.elapsed());
    Ok(())
}

pub(crate) fn dispatch(body: &Value) -> ApiResult<Value> {
    let operation = body["operation"].as_str().ok_or("Missing workbench operation")?;
    let repository = Path::new(body["repository"].as_str().unwrap_or_default());
    if operation == "abandon" {
        let leases: std::collections::HashSet<Uuid> = serde_json::from_value(body["leaseIds"].clone())
            .map_err(|_| ApiError::invalid("Expected workbench leases"))?;
        detach(|slot| leases.contains(&slot.lease));
        return Ok(Value::Null);
    }
    if operation == "open" {
        let started = Instant::now();
        let lease = body["leaseId"].as_str().and_then(|id| Uuid::parse_str(id).ok())
            .ok_or_else(|| ApiError::invalid("Expected a workbench lease"))?;
        let repository = if repository.as_os_str().is_empty() {
            PathBuf::new()
        } else {
            crate::path_identity::actual_path(repository)?
        };
        let slot = Arc::new(Slot::new(crate::workspace::data_root(), repository, lease));
        let reference = slot.reference(&*slot.inner.lock()?);
        let mut sessions = slots().lock()?;
        if sessions.values().any(|current| current.lease == lease) { return Err(busy()); }
        sessions.insert(slot.id.clone(), slot.clone());
        drop(sessions);
        trace_stage(&slot.identity.session, "open", started.elapsed());
        return Ok(json!(reference));
    }
    let handle = match operation {
        "prepare" | "select" | "release" | "catalog" | "pending_opening" => "workbenchSessionId",
        "execute" | "poll" | "respond" | "cancel" => "instance",
        _ => return Err(ApiError::invalid("Unexpected workbench operation")),
    };
    let started = Instant::now();
    let id = body[handle].as_str().ok_or_else(missing)?;
    let slot = Slot::lookup(id, repository)?;
    let binding = body["sessionBinding"].as_str().ok_or_else(stale)?;
    let mut state = slot.lock(binding)?;
    if operation == "pending_opening" && matches!(state.phase, Phase::Reserved) {
        return Ok(Value::Null);
    }
    state.ensure_open()?;
    match operation {
        "release" => {
            slot.close();
            Ok(Value::Null)
        }
        "prepare" => {
            // Only before the first selection. The other role may win the
            // binding, reserve input or even commit while Pi is starting.
            let role = role(body["mode"].as_str().unwrap_or_default())?;
            let desired = selection(body)?;
            if state.selected.is_some() { return Err(stale()); }
            match state.role_mut(role) {
                RoleSession::Cold => {}
                RoleSession::Preparing => return Err(busy()),
                RoleSession::Ready(_) => return Ok(Value::Null),
                RoleSession::Lost => return Err(lost()),
            }
            *state.role_mut(role) = RoleSession::Preparing;
            drop(state);

            let mut candidate = RoleSession::Cold;
            let result = candidate.prepare(&slot, role, desired, false);
            let mut state = slot.inner.lock()?;
            if slot.detached.load(Ordering::Acquire) { return Err(missing()); }
            // Return even a failed or superseded candidate to its exact
            // role. Never reset a process that crossed the spawn boundary.
            let target = state.role_mut(role);
            debug_assert!(matches!(target, RoleSession::Preparing));
            *target = candidate;
            drop(state);
            trace_stage(&slot.identity.session, "prepare_role", started.elapsed());
            result.map(|()| Value::Null)
        }
        "select" => {
            let role = role(body["mode"].as_str().unwrap_or_default())?;
            let cold = matches!(state.role_mut(role), RoleSession::Cold);
            state.select(&slot, role, body)?;
            let reference = slot.reference(&state);
            drop(state);
            trace_stage(&slot.identity.session, if cold { "select_cold" } else { "select_ready" }, started.elapsed());
            Ok(json!(reference))
        }
        _ => {
            let mode = match operation {
                "execute" | "catalog" | "pending_opening" => Some(body["mode"].as_str().ok_or_else(stale)?),
                _ => None,
            };
            let role = state.selected(mode)?;
            let candidate = state.role_mut(role);
            let host = candidate.current()?;
            if operation == "catalog" {
                if host.commands.pending() { return Ok(host.commands.cached_catalog()); }
                let read = host.commands.read(&host.channels, json!({"type":"get_commands"}))?;
                drop(state);
                drop(slot); // A stalled read must not pin a released host.
                let reply = read.wait(TIMEOUT);
                let slot = Slot::lookup(id, repository)?;
                let mut state = slot.lock(binding)?;
                if !matches!(state.phase, Phase::Open) { return Err(busy()); }
                let host = state.role_mut(role).current()?;
                return host.commands.catalog(reply?).map_err(ApiError::invalid);
            }
            if operation == "pending_opening" {
                return host.commands.deferred().map_err(ApiError::invalid);
            }
            let reply = host.commands.command(&host.channels, body);
            if host.commands.cancelled() { *candidate = RoleSession::Lost; }
            reply.map_err(ApiError::invalid)
        }
    }
}

/// Read both roles without switching, preparing an idle host, or renewing the
/// session lifetime. An expired or already admitted Home has no display to show.
#[cfg(test)]
fn display(id: &str, repository: &Path) -> Result<crate::api_contract::HomeDisplay, String> {
    Ok(display_read(id, repository, None)?.display.unwrap())
}

pub(crate) fn display_read(id: &str, repository: &Path, previous: Option<&str>)
    -> Result<crate::api_contract::DisplayRead<crate::api_contract::HomeDisplay>, String>
{
    let Some(slot) = slots().lock().unwrap().get(id).cloned() else {
        return Ok(session_ui::home(&Default::default(), &Default::default(), previous));
    };
    if !slot.identity.same_project(repository) {
        return Err("Home session project changed".into());
    }
    let views = slot.views.lock().map_err(|e| e.to_string())?;
    if slot.detached.load(Ordering::Acquire) {
        return Ok(session_ui::home(&Default::default(), &Default::default(), previous));
    }
    Ok(session_ui::home(&views.serial, &views.graph, previous))
}

pub(crate) fn fast_mode(id: &str, binding: &str) -> ApiResult<Option<String>> {
    let slot = slots().lock()?.get(id).cloned().ok_or_else(missing)?;
    let mut state = slot.lock(binding)?;
    state.ensure_open()?;
    let role = state.selected(None)?;
    Ok(state.role_mut(role).current()?.channels.display.fast_mode())
}

fn collect(release_idle: bool) -> usize {
    // Never wait on a Pi request or reap a process under the registry lock.
    let sessions: Vec<_> = slots().lock().unwrap().values().cloned().collect();
    let mut retired = Vec::new();
    for slot in sessions {
        let Ok(mut state) = slot.inner.try_lock() else { continue };
        if slot.detached.load(Ordering::Acquire) || !matches!(state.phase, Phase::Open) { continue; }
        for role in [PiRole::NodeAgent, PiRole::Planner] {
            let candidate = state.role_mut(role);
            let RoleSession::Ready(host) = candidate else { continue };
            if !host.alive()
                || (release_idle && !host.commands.pending() && !host.channels.display.waiting_for_user())
            {
                retired.push(std::mem::replace(candidate, RoleSession::Lost));
            }
        }
        // Recheck after pruning: the last dead candidate may have been
        // the only thing keeping an otherwise empty allocation resident.
        if state.allocated.elapsed() >= UNATTACHED
            && matches!(state.direct, RoleSession::Cold | RoleSession::Lost)
            && matches!(state.compile, RoleSession::Cold | RoleSession::Lost)
        {
            slot.close();
        }
    }
    retired.len()
}

pub(super) fn reap() { collect(false); }
pub(super) fn release_idle() -> usize { collect(true) }

// Give up only the registry's Arc, not the process tree. An in-flight
// reservation owns its own Arc until rollback or commit; the admitted
// binding can never be found (or killed) through a page capability.
fn detach(matches: impl Fn(&Slot) -> bool) {
    let retired: Vec<_> = slots().lock().unwrap().extract_if(|_, slot| {
        if !matches(slot) { return false; }
        slot.detached.store(true, Ordering::Release);
        true
    }).collect();
    drop(retired); // Joining children must happen outside the registry lock.
}

pub(super) fn shutdown() { detach(|_| true); }

#[cfg(test)]
mod tests;
