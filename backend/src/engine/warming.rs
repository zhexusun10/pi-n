//! Selection and ownership of warm workers. A claim revalidates the session stamp and source binding.
use super::*;
use crate::model::Config;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct NodeKey {
    pub(super) cwd: PathBuf,
    pub(super) session_dir: PathBuf,
    pub(super) session_id: String,
    pub(super) model: String,
    pub(super) thinking: String,
    pub(super) source_alias: String,
}

pub(super) struct WarmNode {
    pub(super) child: Child,
    pub(super) stdout: BufReader<std::process::ChildStdout>,
    pub(super) stderr: Option<prewarm::StderrForwarder>,
    pub(super) tree: process_control::ProcessTree,
    pub(super) startup_output: Vec<String>,
    pub(super) ready_ms: u128,
}

impl Worker for WarmNode {
    fn alive(&mut self) -> bool {
        let running = matches!(self.child.try_wait(), Ok(None));
        running && !self.tree.is_stopping()
    }
    fn ready_ms(&self) -> u128 {
        self.ready_ms
    }
    fn retire(mut self) {
        self.tree.terminate();
        let _ = self.child.wait();
        self.tree.mark_reaped_if_empty();
    }
}

type WarmKey = (NodeKey, SessionStamp, u64);
pub(super) static WARM_NODE: OnceLock<Pool<WarmKey, WarmNode>> = OnceLock::new();
pub(super) static PREWARM_SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);
static PLANNING_PREWARM_SELECTION: prewarm::Selection = prewarm::Selection::new();
static COMPILE_PREWARM_ENABLED: Mutex<bool> = Mutex::new(true);

pub(crate) fn set_compile_prewarm_enabled(enabled: bool) {
    if !enabled {
        begin_planning_prewarm(); // Cancel staggered startup, including its second stage.
    }
    let mut current = COMPILE_PREWARM_ENABLED
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    *current = enabled;
    if !enabled {
        crate::native::cancel_graph_prewarm();
        process_prewarm::invalidate_project();
    }
}

/// Serialize scheduling (not worker startup) with disabling and retiring spares.
pub(crate) fn with_compile_prewarm(schedule: impl FnOnce()) {
    let enabled = COMPILE_PREWARM_ENABLED
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if *enabled {
        schedule();
    }
}

pub fn begin_planning_prewarm() -> u64 {
    PLANNING_PREWARM_SELECTION.begin()
}

/// Overlap a possible first source node's imports with the Planner's model
/// request. Dispatch still decides the workspace; private jobs cannot claim it.
pub(crate) fn warm_source_graph_node(config: &Config) {
    if config.environment.is_none() {
        process_prewarm::request_project(config, PiRole::NodeAgent, false);
    }
}

/// Direct is independent of the selected project. Only the Planner and Graph
/// runtime need project selection; source Graph spares are prepared on demand.
pub fn warm_planning_engines(config: Config) {
    warm_direct();
    let ticket = begin_planning_prewarm();
    if cfg!(test)
        || PREWARM_SHUTTING_DOWN.load(Ordering::SeqCst)
        || config.repository.trim().is_empty()
    {
        return;
    }
    if crate::workspace::direct_only(Path::new(&config.repository)) {
        return;
    }
    PLANNING_PREWARM_SELECTION.dispatch(ticket, || {
        // Match port-bind ordering: the Planner can serve a Home before
        // the first Graph node needs its private runtime.
        process_prewarm::request_project(&config, PiRole::Planner, false);
        crate::native::warm_graph_runtime(PathBuf::from(&config.repository));
    });
}

fn sleep_unless_prewarm_stopping(duration: Duration) -> bool {
    let deadline = Instant::now() + duration;
    loop {
        if PREWARM_SHUTTING_DOWN.load(Ordering::SeqCst) {
            return false;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return true;
        }
        std::thread::sleep(remaining.min(Duration::from_millis(50)));
    }
}

/// Stagger project-dependent preparation behind the always-on Direct spare.
pub fn warm_planning_engines_staggered(
    config: Config,
    ticket: u64,
    initial_delay: Duration,
    step_delay: Duration,
) {
    if cfg!(test)
        || PREWARM_SHUTTING_DOWN.load(Ordering::SeqCst)
        || config.repository.trim().is_empty()
    {
        return;
    }
    if !sleep_unless_prewarm_stopping(initial_delay)
        || crate::workspace::direct_only(Path::new(&config.repository))
    {
        return;
    }
    if !PLANNING_PREWARM_SELECTION.dispatch(ticket, || {
        process_prewarm::request_project(&config, PiRole::Planner, false);
    }) {
        return;
    }
    if !sleep_unless_prewarm_stopping(step_delay) {
        return;
    }
    PLANNING_PREWARM_SELECTION.dispatch(ticket, || {
        crate::native::warm_graph_runtime(PathBuf::from(&config.repository));
    });
}

pub fn stop_prewarm() {
    PREWARM_SHUTTING_DOWN.store(true, Ordering::SeqCst);
    process_prewarm::shutdown();
    if let Some(pool) = WARM_NODE.get() {
        pool.shutdown();
        if !pool.wait_idle(Duration::from_secs(5)) {
            eprintln!("[Pi^n] Node prewarm shutdown timed out");
        }
    }
}

pub fn invalidate_prepared_processes() {
    begin_planning_prewarm();
    process_prewarm::invalidate();
}

pub(super) fn startup_session_hash(
    key: &NodeKey,
    before: SessionStamp,
) -> Result<SessionStamp, String> {
    let (after, appended) =
        session_stamp(&key.session_dir, &key.session_id, &key.cwd, Some(before))?;
    let (model, thinking) = (key.model.as_str(), key.thinking.as_str());
    let changes: Vec<Value> = appended
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
        .map(|line| serde_json::from_slice(line).map_err(|e| e.to_string()))
        .collect::<Result<_, _>>()?;
    // On first resume, pi-simple-timeout may append one background preference
    // after model selection. Keep it in the hash used to claim the worker.
    let mut changes = changes.as_slice();
    if changes.last().is_some_and(|event| {
        event["type"] == "custom"
            && event["customType"] == "pi-timeout:background"
            && event["data"].is_boolean()
    }) {
        changes = &changes[..changes.len() - 1];
    }
    if changes.len() > 2
        || changes
            .iter()
            .enumerate()
            .any(|(index, event)| match index {
                0 => {
                    // Provider ids may contain "/" (for example URL-derived
                    // llama.cpp providers), so compare the event's complete
                    // provider/model key instead of splitting the configured
                    // model at its first slash.
                    let provider = event["provider"].as_str().unwrap_or_default();
                    let model_id = event["modelId"].as_str().unwrap_or_default();
                    event["type"] != "model_change"
                        || provider.is_empty()
                        || model_id.is_empty()
                        || format!("{provider}/{model_id}") != model
                }
                1 => event["type"] != "thinking_level_change" || event["thinkingLevel"] != thinking,
                _ => true,
            })
    {
        return Err("Node session had unexpected changes during prewarm".into());
    }
    Ok(after)
}

pub(super) fn node_key(
    config: &dyn PiConfig,
    cwd: &Path,
    session_dir: &Path,
    session_id: &str,
) -> Result<(NodeKey, SessionStamp), String> {
    if config.environment().is_some() {
        return Err("Managed views require a fresh, exact environment binding".into());
    }
    let repo = crate::path_identity::actual_path(Path::new(config.repository()))
        .map_err(|e| e.to_string())?;
    let cwd = crate::path_identity::actual_path(cwd).map_err(|e| e.to_string())?;
    if !crate::path_identity::same_path(&cwd, &repo) {
        return Err("Only source-checkout nodes can be prewarmed".into());
    }
    let (stamp, _) = session_stamp(session_dir, session_id, &cwd, None)?;
    let model = PiModelConfig::resolve(PiRole::NodeAgent, config);
    Ok((
        NodeKey {
            cwd,
            session_dir: session_dir.to_owned(),
            session_id: session_id.into(),
            model: model.model,
            thinking: model.thinking.unwrap_or_default(),
            source_alias: config.repository().to_owned(),
        },
        stamp,
    ))
}

/// Keep one idle RPC node for the next turn of a completed serial conversation.
pub fn warm_node(config: ExecutionConfig, cwd: PathBuf, session_dir: PathBuf, session_id: String) {
    if PREWARM_SHUTTING_DOWN.load(Ordering::SeqCst) {
        return;
    }
    // A Serial conversation that just settled already has its live shell parked
    // in LINGER_POOL. Spawning a second Node.js process for the same session
    // would never be consumed and wastes memory/CPU.
    if resident::has_live_lingering(Path::new(config.repository()), &session_id) {
        return;
    }
    match node_key(&config, &cwd, &session_dir, &session_id) {
        Ok((key, hash)) => {
            let generation = current_resource_generation();
            WARM_NODE
                .get_or_init(|| Pool::new("Node"))
                .request((key.clone(), hash, generation), move |ticket| {
                    let ((key, hash), worker) = prepare_warm_node(&config, key, hash, &ticket)?;
                    Ok(((key, hash, generation), worker))
                });
        }
        Err(error) => eprintln!("[Pi^n] Node prewarm unavailable: {error}"),
    }
}

fn prepare_warm_node(
    config: &ExecutionConfig,
    key: NodeKey,
    initial_hash: SessionStamp,
    ticket: &Ticket,
) -> Result<((NodeKey, SessionStamp), WarmNode), String> {
    if PREWARM_SHUTTING_DOWN.load(Ordering::SeqCst) || ticket.cancelled() {
        return Err("Backend prewarm stopped".into());
    }
    crate::workspace::validate_binding(Path::new(config.repository()))?;
    let mut command = crate::native::command(PiRole::NodeAgent, &key.cwd, &key.cwd)?;
    command.args([
        "--mode",
        "rpc",
        "--no-prompt-templates",
        "--no-themes",
        "--session-id",
        &key.session_id,
        "--session-dir",
        key.session_dir
            .to_str()
            .ok_or("Invalid node session path")?,
    ]);
    if !key.model.is_empty() {
        command.args(["--model", &key.model]);
    }
    if !key.thinking.is_empty() {
        command.args(["--thinking", &key.thinking]);
    }
    // A warmed Direct session uses the saved header for its Run identity.
    launch::bind_session(&mut command, PiRole::NodeAgent, Some(&key.cwd), &[]);
    command
        .env("PI_N_MODE", "node")
        .env("PI_N_AGENT_KIND", "serial")
        .env("PI_N_EXECUTION_KIND", "source")
        .env("PI_N_SOURCE_ALIAS", &key.source_alias)
        .env("PI_N_WORKSPACE_ROOT", &key.cwd)
        .env("PI_N_ORIGINAL_ROOT", &key.cwd)
        .env(
            "PI_N_SOURCE_CASE_INSENSITIVE",
            if crate::path_identity::case_insensitive_volume(&key.cwd) {
                "1"
            } else {
                "0"
            },
        );
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let session = key.session_id.as_str();
    let access = process_control::session_access(session)?;
    let process = ReadyProcess::start_with_spawn(
        ticket,
        super::prewarm::READINESS,
        serde_json::json!({"type":"get_state"}),
        None,
        || {
            let gate = access.lock().map_err(|error| error.to_string())?;
            process_control::check_session_prewarm_start(session)?;
            if ticket.cancelled()
                || session_stamp(&key.session_dir, &key.session_id, &key.cwd, None)?.0 != initial_hash
            {
                return Err("Node session changed before prewarm".into());
            }
            process_control::configure_command(&mut command);
            let spawned =
                process_control::with_owner(process_control::SESSION_PREWARM_OWNER, || {
                    process_control::spawn_tracked(&mut command, Some(session))
                });
            drop(gate);
            spawned
        },
    )?;
    let hash = startup_session_hash(&key, initial_hash)?;
    if PREWARM_SHUTTING_DOWN.load(Ordering::SeqCst) || ticket.cancelled() {
        return Err("Backend prewarm stopped".into());
    }
    let (child, stdout, stderr, tree, startup_output, ready_ms) = process.commit();
    Ok((
        (key, hash),
        WarmNode {
            child,
            stdout,
            stderr,
            tree,
            startup_output,
            ready_ms,
        },
    ))
}

pub fn invalidate_warm_node() {
    if let Some(pool) = WARM_NODE.get() {
        pool.invalidate();
    }
}

pub(super) fn claim_warm_node(
    config: &dyn PiConfig,
    cwd: &Path,
    session_dir: &Path,
    session_id: &str,
) -> Option<WarmNode> {
    // An empty/different slot cannot match. Don't read and hash a multi-MiB
    // history just to discover a miss. A candidate still needs full validation.
    let pool = WARM_NODE.get()?;
    if !pool.has_candidate(|(key, _, _)| key.session_id == session_id) {
        return None;
    }
    let (key, hash) = node_key(config, cwd, session_dir, session_id).ok()?;
    pool.take_if(&(key, hash, current_resource_generation()), |worker| {
        process_control::assign_to_current_owner(&worker.tree).is_ok()
    })
}
