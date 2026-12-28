//! Command ownership while a Pi host has no active turn. Home and resident
//! sessions use the same catalog, invocation fence, dialogs and receipts.
use super::*;
use crate::api_contract::CommandOpening;
use serde_json::json;
use uuid::Uuid;

const EXPIRED: &str = "Pi session ended. Reopen the command menu.";

// Non-mutating probes share the stdout observer with opening delivery. They
// never unpark output, borrow the turn receiver or keep a parking interval alive.
const READ_PREFIX: &str = "pi-n-idle-read:";

#[derive(Default)]
struct Inbox {
    opening: OnceLock<Result<CommandOpening, String>>,
    reads: Mutex<HashMap<String, mpsc::Sender<Value>>>,
}

pub(super) struct ReadReply {
    inbox: std::sync::Weak<Inbox>,
    id: String,
    reply: mpsc::Receiver<Value>,
}

impl ReadReply {
    pub(super) fn wait(self, timeout: Duration) -> Result<Value, String> {
        let reply = self.reply.recv_timeout(timeout).map_err(|_| "Pi session read expired")?;
        if reply["success"] != true { return Err("Pi session read failed".into()); }
        Ok(reply)
    }
}

impl Drop for ReadReply {
    fn drop(&mut self) {
        if let Some(inbox) = self.inbox.upgrade() {
            inbox.reads.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.id);
        }
    }
}

fn decode_opening(instance: &str, event: &Value) -> Result<CommandOpening, String> {
    let goal = event["goal"].as_str().ok_or("Invalid command input")?.trim();
    let images: Option<Vec<crate::model::ImageAttachment>> =
        serde_json::from_value(event["images"].clone()).map_err(|_| "Invalid command images")?;
    if !crate::model::has_message_content(goal, images.as_deref())
        || images.iter().flatten().any(|image| image.original_path.is_some())
    {
        return Err("Invalid command input".into());
    }
    let ticket = Uuid::new_v4().to_string();
    Ok(CommandOpening { instance: instance.to_owned(), ticket, goal: goal.into(), images })
}

// One reader spans Home, live turns and parked intervals. Its weak target
// changes at each ownership handoff and cannot retain a previous opening.
#[derive(Default, Clone)]
pub(super) struct Listener(Arc<Mutex<(String, std::sync::Weak<Inbox>)>>);

impl Listener {
    fn bind(&self, handle: &str, inbox: &Arc<Inbox>) {
        *self.0.lock().unwrap() = (handle.into(), Arc::downgrade(inbox));
    }

    pub(super) fn observe(&self, line: &str) -> bool {
        if !line.contains(crate::execution_contract::HOME_OPENING) && !line.contains(READ_PREFIX) { return false; }
        let Ok(event) = serde_json::from_str::<Value>(line) else { return false };
        if event["type"] == "response" {
            if let Some(id) = event["id"].as_str().filter(|id| id.starts_with(READ_PREFIX)) {
                if let Some(inbox) = self.0.lock().unwrap().1.upgrade() {
                    if let Some(tx) = inbox.reads.lock().unwrap().remove(id) {
                        let _ = tx.send(event);
                    }
                }
                // A late reply must never be interpreted as a turn receipt.
                return true;
            }
        }
        if event["type"] != crate::execution_contract::HOME_OPENING { return false; }
        let (handle, inbox) = &*self.0.lock().unwrap();
        let Some(inbox) = inbox.upgrade() else { return true };
        if inbox.opening.set(decode_opening(handle, &event)).is_ok() && event["late"] == true {
            crate::committed::RuntimeNotice::CommandOpening.publish();
        }
        event["late"] == true
    }
}

#[derive(Default)]
pub(super) struct Commands {
    // Planner and graph hosts need fresh attempt credentials before release.
    attempt: Option<Attempt>,
    commands: Vec<Value>,
    job: Option<Job>,
    instance: String,
    inbox: Arc<Inbox>,
    admitted: Arc<AtomicBool>,
}

struct Attempt {
    role: PiRole,
    directory: PathBuf,
    cwd: PathBuf,
}

struct Job {
    command: String,
    rpc: String,
    status: &'static str,
    delegated: bool,
}

impl Commands {
    /// A parked Pi can receive a timer or external input before the next
    /// catalog read. Bind its inbox before announcing idleness on stdin.
    pub(super) fn resident(channels: &SessionChannels) -> Self {
        let instance = format!("resident:{}", Uuid::new_v4());
        let commands = Self::bound(&instance, &channels.opening);
        if let Some(sender) = &channels.rpc_sender {
            let _ = sender.send(crate::execution_contract::Command::Park {}.command().to_string());
        }
        commands
    }

    fn bound(instance: &str, listener: &Listener) -> Self {
        let commands = Self { instance: instance.into(), ..Default::default() };
        listener.bind(instance, &commands.inbox);
        commands
    }

    pub(super) fn read(&self, channels: &SessionChannels, mut request: Value) -> Result<ReadReply, String> {
        let sender = channels.rpc_sender.as_ref().ok_or(EXPIRED)?;
        let id = format!("{READ_PREFIX}{}", Uuid::new_v4());
        let (tx, reply) = mpsc::channel();
        {
            let mut reads = self.inbox.reads.lock().unwrap();
            if reads.len() >= 8 { return Err("Too many pending Pi session reads".into()); }
            reads.insert(id.clone(), tx);
        }
        request["id"] = json!(id);
        let pending = ReadReply { inbox: Arc::downgrade(&self.inbox), id, reply };
        sender.send(request.to_string()).map_err(|_| EXPIRED)?;
        Ok(pending)
    }

    pub(super) fn cancel_reads(&self) {
        self.inbox.reads.lock().unwrap().clear();
    }

    pub(super) fn opening(&self) -> Result<Option<&CommandOpening>, String> {
        self.inbox.opening.get().map(Result::as_ref).transpose().map_err(Clone::clone)
    }

    pub(super) fn admitted(&self) -> bool {
        self.admitted.load(Ordering::Acquire)
    }
    /// Promotion already owns the Pi-side reservation. Only a prepared
    /// call uses residentOpening instead of the ordinary initial prompt.
    pub(super) fn admit_home_opening(&mut self) {
        self.admitted.store(true, Ordering::Release);
    }

    pub(super) fn rollback_home(&mut self) {
        // A completed delegation can now be rediscovered by the listener.
        // Keep the exact inbox and never invoke the slash handler again.
        if let Some(job) = &mut self.job {
            job.delegated = false;
        }
    }

    pub(super) fn executing(&self) -> bool {
        self.job.as_ref().is_some_and(|job| job.status == "pending" || job.delegated)
    }

    pub(super) fn has_opening(&self) -> bool {
        self.inbox.opening.get().is_some()
    }

    pub(super) fn pending(&self) -> bool {
        self.executing() || self.has_opening()
    }

    // Never race a synchronous command receipt or an already accepted turn.
    pub(super) fn deferred(&self) -> Result<Value, String> {
        if self.executing() || self.admitted() { return Ok(Value::Null); }
        Ok(json!(self.opening()?))
    }

    pub(super) fn cancelled(&self) -> bool {
        self.job.as_ref().is_some_and(|job| job.status == "cancelled")
    }

    // A suspended callback may only become the actual next admitted input,
    // never an unrelated follow-up, a retry or a different transcript.
    pub(super) fn check_resume(&self, request: &PiRequest<'_>) -> Result<(), String> {
        if !self.pending() { return Ok(()); }
        if let (true, Some(Ok(turn)), ExecutionInput::Text { text, .. } | ExecutionInput::NodeTurn { text, .. }
            | ExecutionInput::PlannerRework { text, .. }) =
            (self.admitted(), self.inbox.opening.get(), request.task)
        {
            if turn.goal == text && turn.images.as_deref() == request.images {
                return Ok(());
            }
        }
        Err("The resident Pi session still owns a different command".into())
    }

    pub(super) fn catalog(&mut self, reply: Value) -> Result<Value, String> {
        self.commands = reply["data"]["commands"]
            .as_array()
            .ok_or("Invalid Pi command catalog")?
            .iter()
            .filter_map(composer::catalog_item)
            .filter(|item| !matches!(item["name"].as_str(), Some("compact" | "stats" | "session" | "copy")))
            .collect();
        Ok(self.cached_catalog())
    }

    pub(super) fn cached_catalog(&self) -> Value {
        json!({"instance": self.instance, "commands": self.commands})
    }

    pub(super) fn command(&mut self, channels: &SessionChannels, body: &Value) -> Result<Value, String> {
        let command = body["commandId"]
            .as_str()
            .ok_or("Missing Pi command ID")?;
        let operation = body["operation"]
            .as_str()
            .ok_or("Missing Pi command operation")?;
        if operation == "execute" && self.pending() {
            return Err("Another Pi command is running".into());
        }
        let sender = channels.rpc_sender.as_ref().ok_or(EXPIRED)?;
        let mut ui = channels.rpc_ui.lock().map_err(|e| e.to_string())?;
        if operation == "execute" {
            if self.job.as_ref().is_some_and(|job| job.command == command) {
                return Err("Pi command already submitted".into());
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
            if self.instance.starts_with("resident:") {
                let text = request["message"].as_str().ok_or("Invalid command")?;
                request = crate::execution_contract::Command::ResidentCommand { text }.command();
            }
            ui.begin(command, &rpc, sender)?;
            request["id"] = json!(rpc);
            channels.parked.store(false, Ordering::Release);
            sender.send(request.to_string()).map_err(|_| EXPIRED)?;
            self.job = Some(Job {
                command: command.into(),
                rpc,
                status: "pending",
                delegated: false,
            });
            return Ok(json!({"status":"pending"}));
        }
        let job = self
            .job
            .as_mut()
            .filter(|j| j.command == command)
            .ok_or("Pi command changed")?;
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
                        Some(crate::execution_contract::HOME_OPENING) => {
                            // The command has delegated to Pi. Don't wait for its
                            // return: the new turn itself may be what it awaits.
                            ui.completed(&job.rpc);
                            job.delegated = true;
                            job.status = "complete";
                            break;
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
                if operation == "cancel" && (job.status == "pending" || job.delegated) {
                    job.status = "cancelled";
                    job.delegated = false;
                }
                let mut result = json!({"status":job.status, "events":ui.take_for_receipt(command),
                    "error":(job.status == "failed").then_some("Extension command failed")});
                if job.delegated {
                    result["opening"] = json!(self.opening()?.ok_or(EXPIRED)?);
                }
                Ok(result)
            }
            _ => Err("Unknown Pi command operation".into()),
        }
    }
}

// A catalog can discover that this conversation has no resident Pi. Once
// a command targets a particular parking interval, only that instance may
// receive its invocations, polls, cancellation or dialog responses.
pub(crate) fn dispatch(body: &Value) -> Result<Option<Value>, String> {
    let catalog = body["operation"] == "catalog";
    let instance = body["instance"].as_str().unwrap_or_default();
    let resident = instance.starts_with("resident:");
    let listening = body["operation"] == "pending_opening";
    if !resident && (!(catalog || listening) || body.get("sessionRunId").is_none()) { return Ok(None); }
    let run = body["sessionRunId"].as_str().ok_or(EXPIRED)?;
    let session = body["sessionId"].as_str().unwrap_or(run);
    let repository = Path::new(body["repository"].as_str().ok_or(EXPIRED)?);
    let key = lingering::SessionKey {
        repository: crate::path_identity::actual_path(repository)?,
        session_id: session.into(),
    };
    let result = lingering_pool().with_parked(run, &key, |host| {
        if listening {
            if host.run_id != run || !host.alive()
                || (body["mode"] == "graph") != host.commands.attempt.is_some()
            {
                return Ok(Value::Null);
            }
            return host.commands.deferred();
        }
        if host.run_id != run || !host.alive() || (!catalog && host.commands.instance != instance) {
            return Err(EXPIRED.to_string());
        }
        if catalog {
            if host.commands.pending() {
                // Returning to this composer can rediscover its pending turn.
                return Ok(host.commands.cached_catalog());
            }
            host.channels.parked.store(false, Ordering::Release);
            let reply = resident::send_parked_rpc(host, json!({"type":"get_commands"}), Duration::from_secs(10));
            host.channels.parked.store(true, Ordering::Release);
            return host.commands.catalog(reply?);
        }
        if body["operation"] == "cancel" && !host.commands.admitted() &&
            host.commands.inbox.opening.get().is_some_and(|result| result.as_ref().is_ok_and(|turn| body["commandId"] == turn.ticket))
        {
            host.channels.parked.store(false, Ordering::Release);
            let result = resident::send_parked_rpc(host,
                crate::execution_contract::Command::ResidentOpening { accept: false, turn_id: None }.command(), Duration::from_secs(5));
            host.channels.parked.store(true, Ordering::Release);
            result?;
            host.commands.inbox = Default::default();
            host.channels.opening.bind(&host.commands.instance, &host.commands.inbox);
            host.commands.job = None;
            return Ok(json!({"status":"cancelled"}));
        }
        host.commands.command(&host.channels, body)
    });
    match result {
        Some(reply) => reply.map(Some),
        None if listening => Ok(Some(Value::Null)),
        None if catalog => Ok(None),
        None => Err(EXPIRED.into()),
    }
}

pub(crate) fn has_owner(run: &str, repository: &Path, session: &str) -> Result<bool, String> {
    let key = lingering::SessionKey {
        repository: crate::path_identity::actual_path(repository)?,
        session_id: session.to_owned(),
    };
    Ok(lingering_pool().with_parked(run, &key, |host| host.alive()) == Some(true))
}

/// Caller holds the same setup gate as a normal launch. All path and writer
/// selection comes from the backend's current Run, never from a client path.
pub(crate) fn restore(request: &PiRequest<'_>, file: &Path) -> Result<(), String> {
    request.binding.validate(request.role)?;
    let run = request.binding.run_id.as_deref().ok_or(EXPIRED)?;
    let session = request.session_id.ok_or(EXPIRED)?;
    let key = lingering::SessionKey {
        repository: crate::path_identity::actual_path(Path::new(&request.config.repository))?,
        session_id: session.to_owned(),
    };
    let pool = lingering_pool();
    if pool.with_parked(run, &key, |host| host.alive()) == Some(true) { return Ok(()); }
    if pool.has_live(&key) { return Err("Another Run owns this Pi session".into()); }
    let direct = serial_linger_key(request).is_some();
    let writer = (request.role == PiRole::NodeAgent).then_some(session);
    if let Some(writer) = writer {
        process_control::check_session_writer_stop(writer)?;
        process_control::drain_session_prewarm(writer, Duration::from_secs(2))?;
    }
    let command = launch::restored(request, file, !direct)?;
    let owner = format!("linger:{}:{session}", request.config.repository);
    let mut host = spawn(command, serial_selection(request), cache_usage::Owner::for_request(request),
        run, None, &owner, writer)?;
    if !direct {
        host.commands.attempt = Some(Attempt {
            role: request.role, directory: request.session_dir.to_owned(), cwd: request.cwd.to_owned(),
        });
    }
    host.channels.display.bind(run, writer);
    let check = resident::send_parked_rpc(&mut host, json!({"type":"get_state"}), Duration::from_secs(25));
    host.channels.parked.store(true, Ordering::Release);
    if !check.as_ref().is_ok_and(|state| {
        state["data"]["sessionId"] == session && state["data"]["sessionFile"].as_str()
            .is_some_and(|path| crate::path_identity::same_path(Path::new(path), file))
    }) {
        host.retire();
        return Err(check.err().unwrap_or_else(|| "Pi did not open the selected session".into()));
    }
    let waiting = host.commands.pending();
    pool.park(key, run.to_owned(), host);
    if waiting { crate::committed::RuntimeNotice::CommandOpening.publish(); }
    Ok(())
}

/// Under the same setup gate as cold launch, keep the writer only when
/// the scheduler is admitting its own suspended Pi input. Ordinary attempts
/// still get fresh resources, and a stale ticket may never become plain text.
pub(super) fn prepare_turn(request: &PiRequest<'_>) -> Result<Option<lingering::SessionKey>, String> {
    let (Some(run), Some(session)) = (&request.binding.run_id, request.session_id) else { return Ok(None) };
    if request.role == PiRole::Merger || request.config.repository.is_empty() { return Ok(None); }
    let key = lingering::SessionKey {
        repository: crate::path_identity::actual_path(Path::new(&request.config.repository))?,
        session_id: session.to_owned(),
    };
    let pool = lingering_pool();
    match pool.with_parked(run, &key, |host| host.commands.attempt.as_ref().map(|_| host.commands.admitted())).flatten() {
        Some(true) => Ok(Some(key)),
        Some(false) => {
            if let Some(host) = pool.claim(&key) { host.retire(); }
            Ok(None)
        }
        None => Ok(None),
    }
}

pub(super) fn claim_attempt(
    request: &PiRequest<'_>, key: lingering::SessionKey, command: &std::process::Command,
) -> Result<ParkedSerial, String> {
    let mut host = lingering_pool().claim(&key).ok_or(EXPIRED)?;
    let mut promote = || -> Result<(), String> {
        let attempt = host.commands.attempt.as_ref().ok_or(EXPIRED)?;
        if request.role != attempt.role || !host.commands.admitted() ||
            request.binding.run_id.as_deref() != Some(&host.run_id) ||
            !crate::path_identity::same_path(request.session_dir, &attempt.directory) ||
            !crate::path_identity::same_path(request.cwd, &attempt.cwd) {
            return Err("The pending Pi turn belongs to a different session or workspace".into());
        }
        host.commands.check_resume(request)?;
        let binding = match request.role {
            PiRole::Planner => process_prewarm::binding(request.role, command)?,
            PiRole::NodeAgent if request.binding.agent_kind == Some(AgentKind::Node) => json!({
                "run": host.run_id, "session": key.session_id, "execution": request.binding.execution_id,
                "cwd": crate::native::host_path(request.cwd), "feedbackSource": request.binding.feedback_source,
            }),
            _ => return Err(EXPIRED.into()),
        };
        process_control::assign_to_current_owner(&host.tree)?;
        host.channels.parked.store(false, Ordering::Release);
        let reply = resident::send_parked_rpc(&mut host,
            crate::execution_contract::Command::Promote { binding: &binding, opening: true }.command(),
            Duration::from_secs(25))?;
        if reply["data"]["disposition"] != "handled" {
            return Err("Saved session did not acknowledge the execution binding".into());
        }
        Ok(())
    };
    if let Err(error) = promote() {
        host.retire();
        return Err(error);
    }
    Ok(host)
}

pub(crate) struct Reservation {
    accepted: Arc<AtomicBool>,
    committed: bool,
}

impl Reservation {
    pub(crate) fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        if !self.committed {
            self.accepted.store(false, Ordering::Release);
        }
    }
}

pub(crate) fn reserve(
    state: &crate::model::Snapshot, node: &str, instance: Option<&str>, request_id: &str,
    text: &str, images: Option<&[crate::model::ImageAttachment]>,
) -> Result<Option<Reservation>, String> {
    let absent = || if instance.is_some() { Err(EXPIRED.to_string()) } else { Ok(None) };
    let Some(execution) = state.node_edit_writer(node) else { return absent() };
    let Some(config) = &state.config else { return absent() };
    reserve_session(&state.run_id, Path::new(&config.repository), &execution.session_id, instance, request_id, text, images)
}

pub(crate) fn reserve_session(
    run: &str, repository: &Path, session: &str, instance: Option<&str>, request_id: &str,
    text: &str, images: Option<&[crate::model::ImageAttachment]>,
) -> Result<Option<Reservation>, String> {
    let absent = || if instance.is_some() { Err(EXPIRED.to_string()) } else { Ok(None) };
    let key = lingering::SessionKey {
        repository: crate::path_identity::actual_path(repository)?,
        session_id: session.to_owned(),
    };
    lingering_pool().with_parked(run, &key, |host| {
        let alive = host.alive();
        let commands = &mut host.commands;
        if !commands.pending() { return absent(); }
        if !alive { return Err(EXPIRED.into()); }
        let Some(Ok(turn)) = commands.inbox.opening.get() else {
            return Err("Another Pi command is running".into());
        };
        if instance != Some(commands.instance.as_str()) { return Err(EXPIRED.into()); }
        if turn.ticket != request_id || turn.goal != text || turn.images.as_deref() != images {
            return Err("The resident Pi session has a different pending input".into());
        }
        if commands.admitted.swap(true, Ordering::AcqRel) {
            return Err("Pi command input was already admitted".into());
        }
        Ok(Some(Reservation { accepted: commands.admitted.clone(), committed: false }))
    }).unwrap_or_else(absent)
}

// All idle hosts keep one stdout reader and one UI owner. Only the session
// selection and launch arguments differ between Home and a saved session.
pub(super) fn spawn(
    mut command: std::process::Command,
    selection: (String, Option<String>),
    usage: Option<cache_usage::Owner>,
    run: &str,
    home: Option<&str>,
    owner: &str,
    writer: Option<&str>,
) -> Result<ParkedSerial, String> {
    let resource_generation = current_resource_generation();
    let (mut child, tree) =
        process_control::with_owner(owner, || process_control::spawn_tracked(&mut command, writer))?;
    let parked = Arc::new(AtomicBool::new(false));
    // Keep one reader for the life of the Pi process. An extension's async
    // callback may run after the command ack, even when the pipe is parked.
    let opening = Listener::default();
    let commands = match home {
        Some(id) => Commands::bound(id, &opening),
        None => Commands::bound(&format!("resident:{}", Uuid::new_v4()), &opening),
    };
    let display = Arc::new(session_ui::Display::default());
    let view = Arc::downgrade(&display);
    let receiver = process_output_channels(
        child.stdout.take().unwrap(),
        child.stderr.take().unwrap(),
        parked.clone(),
        true,
        usage,
        SessionObserver { display: view.clone(), opening: opening.clone() },
    );
    let (sender, input_receiver) = mpsc::channel();
    let (tx, rx) = mpsc::channel::<String>();
    display.attach(tx.clone());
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
        commands,
        child,
        tree,
        selection,
        resource_generation,
        allow_lru: false,
        run_id: run.into(),
        channels: SessionChannels {
            receiver,
            input_receiver,
            parked,
            rpc_sender: Some(tx),
            rpc_pending: Some(Default::default()),
            rpc_ui: Arc::new(Mutex::new(composer::CommandUi::attached(&display))),
            display,
            opening,
        },
    })
}
