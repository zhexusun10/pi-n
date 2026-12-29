//! Command ownership while a Pi host has no active turn. Home and resident
//! sessions use the same catalog, invocation fence, dialogs and receipts.
use super::*;
use crate::api_contract::CommandOpening;
use crate::execution_contract::Command;
use serde_json::json;
use uuid::Uuid;

mod transfer;
pub(crate) use transfer::{
    prepare_catalog, reserve_node, reserve_planner, retire_for_replacement, CatalogTarget, SavedLaunch, SavedReservation,
};
pub(super) use transfer::retire_quiet_writer;

#[cfg(test)]
pub(crate) mod tests;

const EXPIRED: &str = "Pi session ended. Reopen the command menu.";

// Non-mutating probes share the stdout observer with opening delivery. They
// never unpark output, borrow the turn receiver or keep a parking interval alive.
const READ_PREFIX: &str = "pi-n-idle-read:";

#[derive(Default)]
struct Inbox {
    opening: OnceLock<Result<CommandOpening, String>>,
    // A retired parent's one outstanding probe has no synchronous waiter.
    reads: Mutex<HashMap<String, Option<mpsc::Sender<Value>>>>,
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

impl CommandOpening {
    // Pi input hooks can emit [] where admission and dispatch omit images.
    // Compare the ordered payload, not the optional list's representation.
    pub(super) fn matches_input(&self, text: &str, images: Option<&[crate::model::ImageAttachment]>) -> bool {
        self.goal == text && self.images.as_deref().unwrap_or_default() == images.unwrap_or_default()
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
                    if let Some(Some(tx)) = inbox.reads.lock().unwrap().remove(id) {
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

// Once the writer is fenced there is no command or delivery endpoint.
// The only remaining request asks Pi to unref its own stdin if safe.
pub(super) struct RetiredInput {
    session_id: String,
    sender: mpsc::Sender<String>,
    inbox: Arc<Inbox>,
}

impl RetiredInput {
    pub(super) fn take(session_id: String, channels: &mut SessionChannels) -> Self {
        let sender = channels.rpc_sender.take().expect("confirmed RPC owner");
        let inbox = Arc::new(Inbox::default());
        channels.opening.bind("", &inbox);
        Self { session_id, sender, inbox }
    }

    pub(super) fn probe(&self) {
        let mut reads = self.inbox.reads.lock().unwrap_or_else(|e| e.into_inner());
        if !reads.is_empty() { return; }
        let id = format!("{READ_PREFIX}{}", Uuid::new_v4());
        let mut request = Command::ReleaseRetired { session_id: &self.session_id }.command();
        request["id"] = json!(id);
        reads.insert(id, None);
        // Never wait for Pi. A stuck or lost reply simply pins the parent.
        let _ = self.sender.send(request.to_string());
    }
}

#[derive(Default)]
enum WriterState {
    #[default]
    Available,
    Admitted,
    // The durable Direct queue owns the next ordinary prompt on this pipe.
    DirectQueue(String),
    RollingBack(String),
    Retiring,
    // Admission consumed this input, but launch failed before enqueue.
    // Never expose it to a command, rollback, or another attempt.
    Discarding,
}

#[derive(Default)]
pub(super) struct Commands {
    // Planner and graph hosts need fresh attempt credentials before release.
    attempt: Option<Attempt>,
    commands: Vec<Value>,
    job: Option<Job>,
    instance: String,
    inbox: Arc<Inbox>,
    writer: WriterState,
}

struct Attempt {
    role: PiRole,
    directory: PathBuf,
    cwd: PathBuf,
    source: bool,
}

struct Job {
    command: String,
    rpc: String,
    state: JobState,
}

enum JobState {
    Polling { _forwarding: host::Forwarding },
    Delegated,
    Complete,
    Failed,
    Cancelled,
}

impl JobState {
    fn executing(&self) -> bool {
        matches!(self, Self::Polling { .. } | Self::Delegated)
    }

    fn status(&self) -> &'static str {
        match self {
            Self::Polling { .. } => "pending",
            Self::Delegated | Self::Complete => "complete",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }
}

impl Commands {
    /// A parked Pi can receive a timer or external input before the next
    /// catalog read. Bind its inbox before announcing idleness on stdin.
    pub(super) fn resident(channels: &SessionChannels) -> Self {
        let instance = format!("resident:{}", Uuid::new_v4());
        Self::bound(&instance, &channels.opening)
    }

    pub(super) fn bind_attempt(&mut self, request: &PiRequest<'_>) {
        self.attempt = Some(Attempt {
            role: request.role, directory: request.session_dir.to_owned(), cwd: request.cwd.to_owned(),
            source: request.role == PiRole::Planner || is_source_native_agent(request),
        });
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
            reads.insert(id.clone(), Some(tx));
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
        matches!(self.writer, WriterState::Admitted)
    }

    pub(super) fn initial_input(&self) -> Result<host::InitialInput<'_>, String> {
        match &self.writer {
            WriterState::DirectQueue(id) => Ok(host::InitialInput::ReservedDirect(id)),
            WriterState::Admitted => Ok(host::InitialInput::Prepared),
            WriterState::Available => Ok(host::InitialInput::Prompt),
            WriterState::RollingBack(_) | WriterState::Retiring | WriterState::Discarding => Err(EXPIRED.into()),
        }
    }

    fn accepts_commands(&self) -> bool {
        matches!(self.writer, WriterState::Available)
    }

    pub(super) fn direct_reserved(&self) -> bool {
        matches!(self.writer, WriterState::DirectQueue(_))
    }

    fn source_writer(&self) -> bool {
        // Only Direct is reusable across attempts. Other roles record
        // whether they own a source or a private/managed workspace.
        self.attempt.as_ref().is_none_or(|attempt| attempt.source)
    }

    pub(super) fn rollback_pending(&self) -> bool {
        matches!(self.writer, WriterState::RollingBack(_))
    }

    pub(super) fn retiring(&self) -> bool {
        matches!(self.writer, WriterState::Retiring | WriterState::Discarding)
    }

    pub(super) fn discarding(&self) -> bool {
        matches!(self.writer, WriterState::Discarding)
    }

    pub(super) fn retire_writer(&mut self) {
        if !self.discarding() { self.writer = WriterState::Retiring; }
    }

    /// Only a prepared call uses residentOpening instead of a new prompt.
    pub(super) fn admit_opening(&mut self) {
        debug_assert!(matches!(self.writer, WriterState::Available));
        self.writer = WriterState::Admitted;
    }

    pub(super) fn rollback_delegation(&mut self) {
        // A completed delegation can now be rediscovered by the listener.
        // Keep the exact inbox and never invoke the slash handler again.
        if let Some(job) = self.job.as_mut().filter(|job| matches!(job.state, JobState::Delegated)) {
            job.state = JobState::Complete;
        }
    }

    pub(super) fn executing(&self) -> bool {
        self.job.as_ref().is_some_and(|job| job.state.executing())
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
        self.job.as_ref().is_some_and(|job| matches!(job.state, JobState::Cancelled))
    }

    // A suspended callback may only become the actual next admitted input,
    // never an unrelated follow-up, a retry or a different transcript.
    pub(super) fn check_resume(&self, request: &PiRequest<'_>) -> Result<(), String> {
        if !self.pending() { return Ok(()); }
        if let (true, Some(Ok(turn)), ExecutionInput::Text { text, .. } | ExecutionInput::NodeTurn { text, .. }
            | ExecutionInput::PlannerTurn { text, .. }) =
            (self.admitted(), self.inbox.opening.get(), request.task)
        {
            if turn.matches_input(text, request.images) {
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
            let state = JobState::Polling { _forwarding: channels.forward() };
            if sender.send(request.to_string()).is_err() {
                ui.completed(&rpc);
                return Err(EXPIRED.into());
            }
            self.job = Some(Job { command: command.into(), rpc, state });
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
                    if !matches!(job.state, JobState::Polling { .. }) {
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
                            job.state = JobState::Delegated;
                            break;
                        }
                        Some("extension_ui_request") => ui.push(event, sender),
                        Some("extension_error") => ui.push(
                            json!({"method":"notify","message":"An extension operation failed."}),
                            sender,
                        ),
                        Some("response") if event["id"] == job.rpc => {
                            ui.completed(&job.rpc);
                            job.state = if event["success"] == true { JobState::Complete } else { JobState::Failed };
                            break;
                        }
                        _ => {}
                    }
                }
                if operation == "cancel" && job.state.executing() {
                    job.state = JobState::Cancelled;
                }
                let mut result = json!({"status":job.state.status(), "events":ui.take_for_receipt(command),
                    "error":matches!(job.state, JobState::Failed).then_some("Extension command failed")});
                if matches!(job.state, JobState::Delegated) {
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
    dispatch_checked(body, || true)
}

/// For an execution, validate the Run's writer after pinning the exact
/// parking interval. The authorization callback must never wait for a lock.
pub(crate) fn dispatch_checked(body: &Value, authorize: impl FnOnce() -> bool) -> Result<Option<Value>, String> {
    let catalog = body["operation"] == "catalog";
    let instance = body["instance"].as_str().unwrap_or_default();
    let resident = instance.starts_with("resident:");
    let listening = body["operation"] == "pending_opening";
    if !resident && (!(catalog || listening) || body.get("sessionRunId").is_none()) { return Ok(None); }
    let run = body["sessionRunId"].as_str().ok_or(EXPIRED)?;
    let session = body["sessionId"].as_str().unwrap_or(run);
    let repository = Path::new(body["repository"].as_str().ok_or(EXPIRED)?);
    let key = lingering::SessionKey::new(repository, session)?;
    let dispatch = |host: &mut ParkedHost| {
        if !host.commands.accepts_commands() {
            return if listening { Ok(Value::Null) } else { Err(EXPIRED.into()) };
        }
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
            let reply = resident::send_parked_rpc(host, json!({"type":"get_commands"}), Duration::from_secs(10))?;
            return host.commands.catalog(reply);
        }
        if body["operation"] == "cancel" && !host.commands.admitted() &&
            host.commands.inbox.opening.get().is_some_and(|result| result.as_ref().is_ok_and(|turn| body["commandId"] == turn.ticket))
        {
            resident::send_parked_rpc(host,
                crate::execution_contract::Command::ResidentOpening { accept: false, turn_id: None }.command(), Duration::from_secs(5))?;
            host.commands.inbox = Default::default();
            host.channels.opening.bind(&host.commands.instance, &host.commands.inbox);
            host.commands.job = None;
            return Ok(json!({"status":"cancelled"}));
        }
        host.commands.command(&host.channels, body)
    };
    match lingering_pool().with_parked(run, &key, |host| authorize().then(|| dispatch(host))) {
        Some(Some(reply)) => reply.map(Some),
        Some(None) => Ok(None),
        None if listening => Ok(Some(Value::Null)),
        None if catalog => Ok(None),
        None => Err(EXPIRED.into()),
    }
}

/// Caller holds the same setup gate as a normal launch. All path and writer
/// selection comes from the backend's current Run, never from a client path.
pub(crate) fn restore(request: &PiRequest<'_>, file: &Path) -> Result<impl FnOnce(), String> {
    request.binding.validate(request.role)?;
    let run = request.binding.run_id.as_deref().ok_or(EXPIRED)?;
    let session = request.session_id.ok_or(EXPIRED)?;
    let key = lingering::SessionKey::new(Path::new(request.config.repository()), session)?;
    let pool = lingering_pool();
    pool.prune_exited(&key);
    if pool.has_live(&key) { return Err("Another writer owns this Pi session".into()); }
    let direct = serial_linger_key(request).is_some();
    let writer = (request.role == PiRole::NodeAgent).then_some(session);
    if let Some(writer) = writer {
        process_control::check_session_writer_stop(writer)?;
        process_control::drain_session_prewarm(writer, Duration::from_secs(2))?;
    }
    let command = launch::restored(request, file, !direct)?;
    let owner = key.process_owner();
    let checkout = pool.begin(key, run.to_owned());
    let mut host = spawn(command, serial_selection(request), cache_usage::Owner::for_request(request),
        run, None, &owner, writer)?;
    if !direct {
        host.commands.bind_attempt(request);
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
    // Startup can outlive a Run. The caller must revalidate before making
    // this process discoverable. Dropping an unused publication retires it.
    Ok(move || {
        let waiting = host.commands.pending();
        checkout.restore(host);
        if waiting { crate::committed::RuntimeNotice::CommandOpening.publish(); }
    })
}

pub(super) enum Source {
    Cold(std::process::Command),
    Prepared(ReadyProcess, u64),
}

impl From<std::process::Command> for Source {
    fn from(command: std::process::Command) -> Self { Self::Cold(command) }
}

// Attach the same one reader and one UI owner in both cases. A prepared
// process retains the BufReader that consumed its bootstrap acknowledgement.
pub(super) fn spawn(
    source: impl Into<Source>,
    selection: (String, Option<String>),
    usage: Option<cache_usage::Owner>,
    run: &str,
    home: Option<&str>,
    owner: &str,
    writer: Option<&str>,
) -> Result<ParkedHost, String> {
    let startup = prewarm::imports::SDK.foreground();
    let (mut child, tree, stdout, stderr, resource_generation) = match source.into() {
        Source::Cold(mut command) => {
            let generation = current_resource_generation();
            let (mut child, tree) =
                process_control::with_owner(owner, || process_control::spawn_tracked(&mut command, writer))?;
            let stdout = BufReader::new(child.stdout.take().unwrap());
            (child, tree, stdout, None, generation)
        }
        Source::Prepared(process, generation) => {
            if home.is_none() || writer.is_some() || !owner.is_empty() {
                return Err("A prepared Home cannot resume a saved writer".into());
            }
            let (child, stdout, stderr, tree, _, _) = process.commit();
            (child, tree, stdout, stderr, generation)
        }
    };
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
    let observer = SessionObserver { display: view, opening: opening.clone() };
    let receiver = if let Some(forwarder) = stderr {
        process_output_channels_with_forwarder(stdout, forwarder, parked.clone(), true, usage, observer)
    } else {
        process_output_channels(stdout, child.stderr.take().unwrap(), parked.clone(), true, usage, observer)
    };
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
    let mut process = ChildReaper::new(child, tree);
    process.startup = Some(startup);
    Ok(ParkedHost {
        commands,
        process,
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
