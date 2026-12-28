//! One Home identity per composer, before a Run exists. Direct may load
//! project extensions that Planner cannot trust. Isolate role-specific Pi
//! runtimes and let only the selected one acquire the session writer.
use super::*;
use crate::api_contract::{ApiError, ApiResult};
use resident::{send_parked_rpc, switch_parked_serial_selection};
use serde_json::json;
use uuid::Uuid;

const EXPIRED: &str = "Extension draft not found. Run the extension command again.";
const TIMEOUT: Duration = Duration::from_secs(25);
const ABANDONED_COMMAND: Duration = Duration::from_secs(90);

type Slots = HashMap<String, Arc<Slot>>;
static SLOTS: OnceLock<Mutex<Slots>> = OnceLock::new();
fn slots() -> &'static Mutex<Slots> {
    SLOTS.get_or_init(Default::default)
}
struct Slot {
    root: PathBuf,
    repository: PathBuf,
    session: String,
    // A Direct transcript belongs to its first execution. Reserve that ID
    // with the draft, without starting an execution or creating its directory.
    first_execution: String,
    // A cold role handshake can hold inner across several slow Pi requests.
    // Keep the other role's display readable throughout that switch.
    views: Mutex<HomeViews>,
    inner: Mutex<Home>,
}

#[derive(Default)]
struct HomeViews {
    serial: session_ui::View,
    graph: session_ui::View,
}

impl Slot {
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
        Ok(request.binding.run_id.as_deref() == Some(self.session.as_str())
            && process_control::current_owner().as_deref() == Some(owner.as_str())
            && request.session_dir == self.directory(request.role)?
            && crate::path_identity::same_path(&self.repository, request.cwd))
    }
}

#[derive(PartialEq)]
enum Phase {
    Home,
    Reserved,
    Bound,
    Retired,
}
struct Home {
    phase: Phase,
    touched: Instant,
    adopting_opening: bool,
    active: Draft,
    alternate: Option<Draft>,
}

impl Home {
    fn new(role: PiRole) -> Self {
        Self { phase: Phase::Home, touched: Instant::now(), adopting_opening: false, active: Draft::new(role), alternate: None }
    }

    fn pending(&self) -> bool { self.active.pending() }

    fn catalog(&mut self, slot: &Slot, id: &str, role: PiRole, body: &Value) -> Result<Value, String> {
        if self.pending() { return Err("Another home command is running".into()); }
        if self.active.role == role {
            return self.active.catalog(slot, id, body);
        }
        // Complete the other role's handshake before changing selection.
        let mut next = self.alternate.take().unwrap_or_else(|| Draft::new(role));
        let catalog = next.catalog(slot, id, body)?;
        self.alternate = Some(std::mem::replace(&mut self.active, next));
        Ok(catalog)
    }
}

struct Draft {
    role: PiRole,
    host: Option<ParkedSerial>,
}
impl Drop for Draft {
    fn drop(&mut self) {
        if let Some(host) = self.host.take() {
            host.retire();
        }
    }
}

pub(crate) fn handles(body: &Value) -> bool {
    body["instance"]
        .as_str()
        .is_some_and(|id| id.starts_with("home:"))
        || (body["operation"] == "catalog" && body["home"] == true)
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
        if !matches!(
            level,
            "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
        ) {
            return Err("Invalid thinking level".into());
        }
    }
    Ok((model.into(), thinking.map(str::to_owned)))
}

fn launch(
    slot: &Slot,
    draft: &Draft,
    id: &str,
    body: &Value,
    mut command: std::process::Command,
) -> Result<ParkedSerial, String> {
    let role = draft.role;
    let selection = selection(body)?;
    let directory = slot.directory(role)?;
    if crate::session_branch::files::directory_exists(&directory)? {
        return Err("Expected an unused home session directory".into());
    }
    // Skip CLI history lookup. The home host gives the SDK this directory
    // for its first-message flush and checks it again at Run admission.
    bind_session_environment(&mut command, &[]);
    command.args([
        "--pi-n-home",
        "--mode",
        "rpc",
        "--no-session",
        "--session-id",
        &slot.session,
        "--no-prompt-templates",
        "--no-themes",
        "--offline",
        "--session-dir",
    ]).arg(crate::native::host_path(&directory));
    command.env("PI_N_MODE", if role == PiRole::Planner { "planner" } else { "node" });
    role.bind_project(&mut command, Some(&slot.repository));
    if role == PiRole::Planner || slot.repository.as_os_str().is_empty() {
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
    let host = idle::spawn(command, selection,
        Some(cache_usage::Owner::new(slot.root.clone(), &slot.session, &slot.session)),
        &slot.session, Some(id), "", None)?;
    let mut views = slot.views.lock().unwrap_or_else(|e| e.into_inner());
    let view = Arc::downgrade(&host.channels.display);
    if role == PiRole::Planner { views.graph = view; } else { views.serial = view; }
    crate::committed::RuntimeNotice::SessionUiChanged(None).publish();
    Ok(host)
}

fn fresh(host: &mut ParkedSerial) -> bool {
    host.resource_generation == current_resource_generation() && host.alive()
}

// Extension handlers can call pi.setModel()/setThinkingLevel() without going
// through Rust. A cached launch selection is not proof of the current model.
fn sync_selection(
    host: &mut ParkedSerial,
    desired: &(String, Option<String>),
) -> Result<(), String> {
    let reply = send_parked_rpc(host, json!({"type":"get_state"}), TIMEOUT)?;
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
    switch_parked_serial_selection(host, desired, TIMEOUT)
}

impl Draft {
    fn new(role: PiRole) -> Self {
        Self { role, host: None }
    }

    fn pending(&self) -> bool {
        self.host.as_ref().is_some_and(|host| host.commands.executing())
    }

    fn catalog(&mut self, slot: &Slot, id: &str, body: &Value) -> Result<Value, String> {
        if self.host.is_none() {
            let command = if slot.repository.as_os_str().is_empty() {
                crate::native::global_home_command()?
            } else {
                crate::native::command(self.role, &slot.repository, &slot.repository)?
            };
            self.host = Some(launch(slot, self, id, body, command)?);
        }
        let host = self.host.as_mut().unwrap();
        if !fresh(host) {
            return Err(EXPIRED.into());
        }
        host.channels.parked.store(false, Ordering::Release);
        if body["refresh"] == true && body["draftId"].is_string() {
            send_parked_rpc(
                host,
                crate::execution_contract::Command::Refresh {}.command(),
                TIMEOUT,
            )?;
        }
        sync_selection(host, &selection(body)?)?;
        let reply = send_parked_rpc(host, json!({"type":"get_commands"}), TIMEOUT)?;
        host.channels.parked.store(true, Ordering::Release);
        host.commands.catalog(reply)
    }

    fn command(&mut self, body: &Value) -> Result<Value, String> {
        let host = self.host.as_mut().ok_or(EXPIRED)?;
        if !fresh(host) {
            return Err(EXPIRED.into());
        }
        host.commands.command(&host.channels, body)
    }
}

fn remove(id: &str) {
    let removed = slots().lock().unwrap().remove(id);
    drop(removed);
}

pub(crate) fn dispatch(body: &Value) -> ApiResult<Value> {
    let catalog = body["operation"] == "catalog";
    let listening = body["operation"] == "pending_opening";
    let repository = Path::new(body["repository"].as_str().unwrap_or_default());
    let role = if body["mode"] == "graph" {
        PiRole::Planner
    } else {
        PiRole::NodeAgent
    };
    let handle = if catalog {
        &body["draftId"]
    } else {
        &body["instance"]
    };
    let (id, slot) = if let Some(id) = handle.as_str() {
        let Some(slot) = slots().lock().unwrap().get(id).cloned() else {
            if catalog {
                return Ok(json!({"draftExpired":true}));
            }
            if listening {
                return Err(ApiError::missing(EXPIRED));
            }
            return Err(EXPIRED.into());
        };
        if !slot.same_project(repository) {
            return Err("Home session project changed".into());
        }
        (id.to_owned(), slot)
    } else if catalog {
        reap();
        let id = format!("home:{}", body["openingId"].as_str().map_or_else(|| Uuid::new_v4().to_string(), str::to_owned));
        let slot = Arc::new(Slot {
            root: crate::workspace::data_root(),
            repository: if repository.as_os_str().is_empty() {
                PathBuf::new()
            } else {
                crate::path_identity::actual_path(repository)?
            },
            session: Uuid::new_v4().to_string(),
            first_execution: Uuid::new_v4().to_string(),
            views: Default::default(),
            inner: Mutex::new(Home::new(role)),
        });
        // A quiet Pi session can still own live extension state. Opening
        // another project must never decide the lifetime of this one.
        let mut registry = slots().lock().unwrap();
        if registry.contains_key(&id) { return Err("Home session already exists".into()); }
        registry.insert(id.clone(), slot.clone());
        drop(registry);
        (id, slot)
    } else {
        return Err(EXPIRED.into());
    };
    let mut draft = slot.inner.lock()?;
    if listening {
        // A first send can reserve this Home while its last read is in flight.
        // Never expose its ticket twice or invalidate a reversible reservation.
        if draft.phase != Phase::Home || draft.active.role != role {
            return Ok(Value::Null);
        }
        let host = draft.active.host.as_mut().ok_or_else(|| ApiError::missing(EXPIRED))?;
        if !host.alive() {
            return Err(ApiError::missing(EXPIRED));
        }
        return Ok(host.commands.deferred()?);
    }
    if draft.phase != Phase::Home {
        return Err("Home session already in use".into());
    }
    draft.touched = Instant::now();
    if body["operation"] == "release" {
        if draft.pending() {
            return Err("Home command still running".into());
        }
        // Another request may already hold an Arc and be waiting on this
        // lock. Removing the map entry alone would let it reserve a dead ID.
        draft.phase = Phase::Retired;
        remove(&id);
        return Ok(Value::Null);
    }
    let switching = catalog && draft.active.role != role;
    let result = if catalog {
        draft.catalog(&slot, &id, role, body)
    } else {
        if body["operation"] == "execute" && body.get("mode").is_some() && draft.active.role != role {
            return Err("Home role changed; reopen the command menu".into());
        }
        draft.active.command(body)
    };
    let discard = (catalog && !switching && result.is_err() && !draft.pending())
        || draft.active.host.as_ref().is_some_and(|host| host.commands.cancelled());
    if discard {
        draft.phase = Phase::Retired;
        remove(&id);
        if catalog && handle.is_string() {
            return Ok(json!({"draftExpired":true}));
        }
    }
    result.map_err(ApiError::invalid)
}

/// A failed admission must return the same session to its composer. Once
/// run_started is durable the handle can never submit a second conversation.
pub(crate) struct Reservation(Arc<Slot>);
impl Reservation {
    pub fn run_id(&self) -> &str {
        &self.0.session
    }
    pub fn commit(&self) {
        let mut draft = self.0.inner.lock().unwrap();
        draft.touched = Instant::now();
        draft.phase = Phase::Bound;
        if let Some(host) = &draft.active.host {
            let session = self.run_id();
            host.channels.display.bind(session, (draft.active.role == PiRole::NodeAgent).then_some(session));
        }
        *self.0.views.lock().unwrap_or_else(|e| e.into_inner()) = HomeViews::default();
        let unused = draft.alternate.take();
        drop(draft);
        drop(unused);
    }
}
impl Drop for Reservation {
    fn drop(&mut self) {
        let mut draft = self.0.inner.lock().unwrap();
        if draft.phase == Phase::Reserved {
            draft.phase = Phase::Home;
        }
    }
}

pub(crate) fn reserve(
    ticket: &str,
    config: &Config,
    mode: Option<&str>,
    goal: &str,
    images: Option<&[crate::model::ImageAttachment]>,
) -> ApiResult<Reservation> {
    let id = ticket.split_once('/').map_or(ticket, |(id, _)| id);
    let slot = slots().lock()?.get(id).cloned().ok_or_else(|| ApiError::missing(EXPIRED))?;
    if slot.repository.as_os_str().is_empty() || !slot.same_project(Path::new(&config.repository)) {
        return Err(ApiError::missing(EXPIRED));
    }
    let mut draft = slot.inner.lock()?;
    if draft.phase == Phase::Retired || (draft.active.role == PiRole::Planner) != (mode == Some("graph")) {
        return Err(ApiError::missing(EXPIRED));
    }
    if draft.phase != Phase::Home {
        return Err(ApiError::conflict("Home session already in use"));
    }
    let host = draft.active.host.as_ref().ok_or_else(|| ApiError::missing(EXPIRED))?;
    match host.commands.opening()? {
        Some(opening) if opening.ticket == ticket && opening.goal == goal && opening.images.as_deref() == images => {}
        None if !draft.pending() && id == ticket => {}
        _ => return Err(ApiError::conflict("Home input has changed")),
    }
    if !draft.active.host.as_mut().is_some_and(fresh) {
        return Err(ApiError::missing(EXPIRED));
    }
    draft.phase = Phase::Reserved;
    draft.adopting_opening = id != ticket;
    drop(draft);
    Ok(Reservation(slot))
}

/// Read both roles without switching, preparing an idle host, or renewing the
/// draft lease. An expired or already admitted Home has no display to show.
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
    if !slot.same_project(repository) {
        return Err("Home session project changed".into());
    }
    let views = slot.views.lock().map_err(|e| e.to_string())?;
    Ok(session_ui::home(&views.serial, &views.graph, previous))
}

/// Peek without allocating a host or extending the lifetime of a draft.
pub(crate) fn fast_mode(draft_id: Option<&str>, run: Option<&str>) -> Option<String> {
    let slot = {
        let slots = slots().lock().ok()?;
        match run {
            Some(run) => slots.values().find(|slot| slot.session == run),
            None => slots.get(draft_id?),
        }?
        .clone()
    };
    let draft = slot.inner.lock().ok()?;
    if draft.active.host.as_ref()?.resource_generation != current_resource_generation() {
        return None;
    }
    draft.active.host.as_ref()?.channels.display.fast_mode()
}

pub(crate) fn bound_execution(run: &str) -> Option<String> {
    let slot = slots().lock().unwrap().values().find(|slot| slot.session == run).cloned()?;
    let draft = slot.inner.lock().unwrap();
    if draft.phase != Phase::Bound {
        return None;
    }
    (draft.active.role == PiRole::NodeAgent).then(|| slot.first_execution.clone())
}

pub(super) fn claim(
    request: &PiRequest<'_>,
    command: &std::process::Command,
) -> Result<Option<ParkedSerial>, String> {
    let Some(session) = request.session_id else {
        return Ok(None);
    };
    let candidate = slots()
        .lock()
        .unwrap()
        .iter()
        .find(|(_, slot)| slot.session == session)
        .map(|(id, slot)| (id.clone(), slot.clone()));
    let Some((id, slot)) = candidate else {
        return Ok(None);
    };
    let mut draft = slot.inner.lock().map_err(|e| e.to_string())?;
    if draft.phase != Phase::Bound || draft.active.role != request.role || !slot.owns_request(request)? {
        return Err("Home session does not belong to this execution".into());
    }
    let mut host = draft.active.host.take().ok_or(EXPIRED)?;
    let opening = draft.adopting_opening;
    drop(draft);
    remove(&id);
    let mut promote = || -> Result<(), String> {
        if !fresh(&mut host) {
            return Err(EXPIRED.into());
        }
        process_control::assign_to_current_owner(&host.tree)?;
        if request.role == PiRole::NodeAgent {
            process_control::drain_session_prewarm(session, Duration::from_secs(2))?;
            process_control::bind_session_writer(&host.tree, session)?;
        }
        host.channels.parked.store(false, Ordering::Release);
        sync_selection(&mut host, &serial_selection(request))?;
        let binding = process_prewarm::binding(request.role, command)?;
        let reply = send_parked_rpc(
            &mut host,
            crate::execution_contract::Command::Promote { binding: &binding, opening }.command(),
            TIMEOUT,
        )?;
        if reply["data"]["disposition"] != "handled" {
            return Err("Home session did not acknowledge promotion".into());
        }
        Ok(())
    };
    if let Err(error) = promote() {
        host.retire();
        return Err(error);
    }
    Ok(Some(host))
}

pub(super) fn reap() {
    let mut removed = Vec::new();
    slots().lock().unwrap().retain(|_, slot| {
        let Ok(mut draft) = slot.inner.try_lock() else {
            return true;
        };
        if draft.phase == Phase::Reserved || Arc::strong_count(slot) != 1 {
            return true;
        }
        if (draft.phase == Phase::Home && draft.pending() && draft.touched.elapsed() >= ABANDONED_COMMAND)
            || draft.active.host.as_mut().is_some_and(|host| !host.alive())
        {
            removed.push(slot.clone());
            return false;
        }
        true
    });
}

pub(super) fn release_idle() -> usize {
    let mut removed = Vec::new();
    slots().lock().unwrap().retain(|_, slot| {
        if Arc::strong_count(slot) == 1
            && slot
                .inner
                .try_lock()
                .is_ok_and(|draft| draft.phase == Phase::Home && !draft.pending())
        {
            removed.push(slot.clone());
            return false;
        }
        true
    });
    removed.len()
}

pub(super) fn shutdown() {
    let retired = std::mem::take(&mut *slots().lock().unwrap());
    drop(retired);
}

#[cfg(test)]
mod tests;
