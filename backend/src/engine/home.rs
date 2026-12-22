//! A draft owns a real Pi RPC process, but no Run, files or inference rights.
//! Its random browser handle is distinct from the server-chosen Pi session ID.
use super::*;
use crate::api_contract::{ApiError, ApiResult};
use resident::{send_parked_rpc, switch_parked_serial_selection};
use serde_json::json;
use uuid::Uuid;

const EXPIRED: &str = "Extension draft not found. Run the extension command again.";
const TIMEOUT: Duration = Duration::from_secs(25);
const MAX_DRAFTS: usize = 8;
const DRAFT_IDLE_TTL: Duration = Duration::from_secs(30 * 60);

type Slots = HashMap<String, Arc<Slot>>;
static SLOTS: OnceLock<Mutex<Slots>> = OnceLock::new();
fn slots() -> &'static Mutex<Slots> {
    SLOTS.get_or_init(Default::default)
}
struct Slot {
    root: PathBuf,
    repository: PathBuf,
    role: PiRole,
    write_tools: bool,
    session: String,
    // A Direct transcript belongs to its first execution. Reserve that ID
    // with the draft, without starting an execution or creating its directory.
    first_execution: Option<String>,
    inner: Mutex<Draft>,
}
impl Slot {
    fn directory(&self) -> Result<PathBuf, String> {
        use crate::session_branch::files;
        match (self.role, &self.first_execution) {
            (PiRole::NodeAgent, Some(id)) => files::node_directory(&self.root, id),
            (PiRole::Planner, None) => files::planner_directory(&self.root, &self.session),
            _ => Err("Invalid home session owner".into()),
        }
    }

    // A retry before the first message keeps the transcript directory but
    // gets a new worker. Validate the worker against the driver's live owner.
    fn owns_request(&self, request: &PiRequest<'_>) -> Result<bool, String> {
        let owner = match (request.role, request.binding("PI_N_NODE_EXECUTION_ID")) {
            (PiRole::NodeAgent, Some(id)) if request_agent_kind(request) == Some("serial") => {
                process_control::execution_owner(&self.session, "task", id)
            }
            (PiRole::Planner, None) => process_control::planning_owner(&self.session),
            _ => return Ok(false),
        };
        Ok(request.role == self.role
            && request.binding("PI_N_ACTIVE_RUN_ID") == Some(self.session.as_str())
            && process_control::current_owner().as_deref() == Some(owner.as_str())
            && request.session_dir == self.directory()?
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
struct Draft {
    phase: Phase,
    touched: Instant,
    host: Option<ParkedSerial>,
    commands: Vec<Value>,
    fast_mode: Option<String>,
    job: Option<Job>,
}
struct Job {
    command: String,
    rpc: String,
    status: &'static str,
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
        || (body["operation"] == "catalog"
            && body["home"] == true
            && body["repository"]
                .as_str()
                .is_some_and(|repo| !repo.is_empty()))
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
    body: &Value,
    mut command: std::process::Command,
) -> Result<ParkedSerial, String> {
    let selection = selection(body)?;
    let directory = slot.directory()?;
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
        &slot.session,
        "--no-prompt-templates",
        "--no-themes",
        "--offline",
        "--session-dir",
    ]).arg(crate::native::host_path(&directory));
    if slot.role == PiRole::Planner {
        command
            .env("PI_N_MODE", "planner")
            .args(["--no-approve", "--no-context-files"])
            .args(slot.role.tool_args(slot.write_tools, None));
    } else {
        command.env("PI_N_MODE", "node").arg("--approve");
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
    let (mut child, tree) =
        process_control::with_owner("", || process_control::spawn_tracked(&mut command, None))?;
    let parked = Arc::new(AtomicBool::new(false));
    let receiver = process_output_channels(
        child.stdout.take().unwrap(),
        child.stderr.take().unwrap(),
        parked.clone(),
        true,
        Some(cache_usage::Owner::new(slot.root.clone(), &slot.session, &slot.session)),
    );
    let (sender, input_receiver) = mpsc::channel();
    let (tx, rx) = mpsc::channel::<String>();
    let mut stdin = child.stdin.take().unwrap();
    thread::spawn(move || {
        for line in rx {
            if let Err(error) = writeln!(stdin, "{line}").and_then(|_| stdin.flush()) {
                let _ = sender.send(Err(error));
                break;
            }
        }
    });
    Ok(ParkedSerial {
        child,
        tree,
        selection,
        resource_generation: current_resource_generation(),
        allow_lru: false,
        run_id: slot.session.clone(),
        channels: SessionChannels {
            receiver,
            input_receiver,
            parked,
            rpc_sender: Some(tx),
            rpc_pending: Some(Default::default()),
            rpc_ui: Default::default(),
        },
    })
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
    fn pending(&self) -> bool {
        self.job.as_ref().is_some_and(|job| job.status == "pending")
    }

    fn catalog(&mut self, slot: &Slot, id: &str, body: &Value) -> Result<Value, String> {
        if self.pending() {
            return Err("Another home command is running".into());
        }
        if self.host.is_none() {
            let command = crate::native::command(slot.role, &slot.repository, &slot.repository)?;
            self.host = Some(launch(slot, body, command)?);
        }
        let host = self.host.as_mut().unwrap();
        if !fresh(host) {
            return Err(EXPIRED.into());
        }
        host.channels.parked.store(false, Ordering::Release);
        if body["refresh"] == true && body["draftId"].is_string() {
            send_parked_rpc(
                host,
                mailbox::RpcFrame::Refresh.command(),
                TIMEOUT,
            )?;
        }
        sync_selection(host, &selection(body)?)?;
        let reply = send_parked_rpc(host, json!({"type":"get_commands"}), TIMEOUT)?;
        host.channels.parked.store(true, Ordering::Release);
        self.commands = reply["data"]["commands"]
            .as_array()
            .ok_or("Invalid home command catalog")?
            .iter()
            .filter(|item| {
                item["source"] == "extension"
                    && item["name"].as_str().is_some_and(|name| {
                        !composer::blocked(name)
                            && !matches!(name, "compact" | "stats" | "session" | "copy")
                    })
            })
            .cloned()
            .collect();
        Ok(json!({"instance": id, "draftId": id, "commands": self.commands}))
    }

    fn command(&mut self, body: &Value) -> Result<Value, String> {
        let command = body["commandId"]
            .as_str()
            .ok_or("Missing home command ID")?;
        let operation = body["operation"]
            .as_str()
            .ok_or("Missing home command operation")?;
        let host = self.host.as_mut().ok_or(EXPIRED)?;
        if !fresh(host) {
            return Err(EXPIRED.into());
        }
        let channels = &host.channels;
        let sender = channels.rpc_sender.as_ref().ok_or(EXPIRED)?;
        let mut ui = channels.rpc_ui.lock().map_err(|e| e.to_string())?;
        if operation == "execute" {
            if self.job.as_ref().is_some_and(|job| job.command == command) {
                return Err("Home command already submitted".into());
            }
            let text = body["text"]
                .as_str()
                .filter(|s| s.len() <= 8192)
                .ok_or("Invalid extension command")?;
            let mut request = composer::command_request(text, &json!({"commands":self.commands}))?;
            if request["type"] != "prompt" {
                return Err("Expected an extension command".into());
            }
            let rpc = Uuid::new_v4().to_string();
            ui.begin(command, &rpc, sender)?;
            request["id"] = json!(rpc);
            channels.parked.store(false, Ordering::Release);
            sender.send(request.to_string()).map_err(|_| EXPIRED)?;
            self.job = Some(Job {
                command: command.into(),
                rpc,
                status: "pending",
            });
            return Ok(json!({"status":"pending"}));
        }
        let job = self
            .job
            .as_mut()
            .filter(|j| j.command == command)
            .ok_or("Home command changed")?;
        match operation {
            "respond" => {
                ui.respond(command, body["response"].clone(), sender)?;
                Ok(json!({"accepted":true}))
            }
            "poll" | "cancel" => {
                // A cancelled dialog can keep its session once the handler has
                // actually returned. Never overlap two calls on the same Pi.
                let deadline = if operation == "cancel" {
                    ui.abandon(sender);
                    Instant::now() + Duration::from_secs(1)
                } else {
                    Instant::now()
                };
                // Only return UI events, never raw exceptions, custom entries or stderr.
                for _ in 0..512 {
                    if job.status != "pending" {
                        break;
                    }
                    let wait = deadline.saturating_duration_since(Instant::now());
                    let Ok((stderr, line)) = channels.receiver.recv_timeout(wait) else {
                        break;
                    };
                    if stderr {
                        continue;
                    }
                    let Ok(event) = serde_json::from_str::<Value>(&line) else {
                        continue;
                    };
                    match event["type"].as_str() {
                        Some("extension_ui_request")
                            if event["method"] == "setStatus"
                                && event["statusKey"] == "pi-n:fast" =>
                        {
                            // Display only: the extension owns the actual in-memory selection.
                            self.fast_mode = event["statusText"]
                                .as_str()
                                .filter(|mode| matches!(*mode, "fast" | "ultra" | "off"))
                                .map(str::to_owned);
                        }
                        Some("extension_ui_request") => ui.push(event, sender),
                        Some("extension_error") => ui.push(
                            json!({"method":"notify","message":"An extension operation failed."}),
                            sender,
                        ),
                        Some("response") if event["id"] == job.rpc => {
                            ui.completed(&job.rpc);
                            channels.parked.store(true, Ordering::Release);
                            job.status = if event["success"] == true {
                                "complete"
                            } else {
                                "failed"
                            };
                            break;
                        }
                        _ => {}
                    }
                }
                if operation == "cancel" && job.status == "pending" {
                    job.status = "cancelled";
                }
                Ok(json!({"status":job.status, "events":ui.poll(command),
                    "error":(job.status == "failed").then_some("Extension command failed")}))
            }
            _ => Err("Unknown home command operation".into()),
        }
    }
}

fn remove(id: &str) {
    let removed = slots().lock().unwrap().remove(id);
    drop(removed);
}

pub(crate) fn dispatch(body: &Value) -> Result<Value, String> {
    let catalog = body["operation"] == "catalog";
    let repository = Path::new(body["repository"].as_str().ok_or("Missing home project")?);
    let role = if body["mode"] == "graph" {
        PiRole::Planner
    } else {
        PiRole::NodeAgent
    };
    let write_tools = role == PiRole::Planner && body["plannerWriteTools"] != false;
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
            return Err(EXPIRED.into());
        };
        if !crate::path_identity::same_path(&slot.repository, repository)
            || (catalog && slot.role != role)
        {
            return Err("Home session project or role changed".into());
        }
        if catalog && slot.write_tools != write_tools {
            return Ok(json!({"draftExpired":true}));
        }
        (id.to_owned(), slot)
    } else if catalog {
        reap();
        let id = format!("home:{}", Uuid::new_v4());
        let slot = Arc::new(Slot {
            root: crate::workspace::data_root(),
            repository: crate::path_identity::actual_path(repository)?,
            role,
            write_tools,
            session: Uuid::new_v4().to_string(),
            first_execution: (role == PiRole::NodeAgent).then(|| Uuid::new_v4().to_string()),
            inner: Mutex::new(Draft {
                phase: Phase::Home,
                touched: Instant::now(),
                host: None,
                commands: Vec::new(),
                fast_mode: None,
                job: None,
            }),
        });
        let mut slots = slots().lock().unwrap();
        // A closed tab may never send an explicit release. Prefer a menu-only
        // draft, then the least recently used idle draft. Never evict a Run.
        let evicted = if slots.len() >= MAX_DRAFTS {
            let victim = slots
                .iter()
                .filter_map(|(handle, slot)| {
                    if Arc::strong_count(slot) != 1 {
                        return None;
                    }
                    let draft = slot.inner.try_lock().ok()?;
                    (draft.phase == Phase::Home && !draft.pending()).then_some((
                        draft.job.is_some(),
                        draft.touched,
                        handle.clone(),
                    ))
                })
                .min()
                .ok_or("Too many busy home sessions")?;
            slots.remove(&victim.2)
        } else {
            None
        };
        slots.insert(id.clone(), slot.clone());
        drop(slots);
        drop(evicted);
        (id, slot)
    } else {
        return Err(EXPIRED.into());
    };
    let mut draft = slot.inner.lock().map_err(|e| e.to_string())?;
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
    let result = if catalog {
        draft.catalog(&slot, &id, body)
    } else {
        draft.command(body)
    };
    let discard = (catalog && result.is_err() && !draft.pending())
        || draft.job.as_ref().is_some_and(|j| j.status == "cancelled");
    if discard {
        draft.phase = Phase::Retired;
        remove(&id);
        if catalog && handle.is_string() {
            return Ok(json!({"draftExpired":true}));
        }
    }
    result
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
    id: &str,
    config: &Config,
    mode: Option<&str>,
) -> ApiResult<Reservation> {
    let slot = slots().lock()?.get(id).cloned().ok_or_else(|| ApiError::missing(EXPIRED))?;
    if !crate::path_identity::same_path(&slot.repository, Path::new(&config.repository))
        || (slot.role == PiRole::Planner) != (mode == Some("graph"))
        || (slot.role == PiRole::Planner && slot.write_tools != config.planner_write_tools)
    {
        return Err(ApiError::missing(EXPIRED));
    }
    let mut draft = slot.inner.lock()?;
    if draft.phase == Phase::Retired {
        return Err(ApiError::missing(EXPIRED));
    }
    if draft.phase != Phase::Home || draft.pending() {
        return Err(ApiError::conflict("Home session already in use"));
    }
    if !draft.host.as_mut().is_some_and(fresh) {
        return Err(ApiError::missing(EXPIRED));
    }
    draft.phase = Phase::Reserved;
    drop(draft);
    Ok(Reservation(slot))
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
    if draft.host.as_ref()?.resource_generation != current_resource_generation() {
        return None;
    }
    draft.fast_mode.clone()
}

pub(crate) fn bound_execution(run: &str) -> Option<String> {
    let slot = slots().lock().unwrap().values().find(|slot| slot.session == run).cloned()?;
    let draft = slot.inner.lock().unwrap();
    if draft.phase != Phase::Bound {
        return None;
    }
    slot.first_execution.clone()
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
    if draft.phase != Phase::Bound || !slot.owns_request(request)? {
        return Err("Home session does not belong to this execution".into());
    }
    let mut host = draft.host.take().ok_or(EXPIRED)?;
    drop(draft);
    remove(&id);
    let mut promote = || -> Result<(), String> {
        if !fresh(&mut host) {
            return Err(EXPIRED.into());
        }
        process_control::assign_to_current_owner(&host.tree)?;
        if slot.role == PiRole::NodeAgent {
            process_control::drain_session_prewarm(session, Duration::from_secs(2))?;
            process_control::bind_session_writer(&host.tree, session)?;
        }
        host.channels.parked.store(false, Ordering::Release);
        sync_selection(&mut host, &serial_selection(request))?;
        let binding = process_prewarm::binding(slot.role, command)?;
        let reply = send_parked_rpc(
            &mut host,
            mailbox::RpcFrame::Promote { binding: &binding }.command(),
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
        let ttl = if draft.pending() {
            Duration::from_secs(90)
        } else {
            DRAFT_IDLE_TTL
        };
        if draft.touched.elapsed() >= ttl
            || (draft.phase == Phase::Home && draft.host.as_mut().is_some_and(|host| !fresh(host)))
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
