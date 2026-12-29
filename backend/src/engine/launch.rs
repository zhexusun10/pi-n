//! Resolve and bind a fresh or resumed process before handing its channels to AgentHost.
use super::*;

// Blank cleanup needs all matching headers, never a selected winner. Inspect
// the rest on that same private handle without loading a message or image.
fn matching_session_files<'a>(
    session_dir: &Path,
    session_id: &'a str,
) -> impl Iterator<Item = (PathBuf, BufReader<fs::File>)> + 'a {
    crate::session_branch::files::candidates(session_dir)
        .unwrap_or_default()
        .into_iter()
        .filter_map(move |path| {
            let file = crate::session_branch::files::find_private_file(&path).ok()??;
            let mut reader = BufReader::new(file);
            let mut header = String::new();
            (&mut reader).take(65536).read_line(&mut header).ok()?;
            if !header.ends_with('\n') {
                return None;
            }
            let value: Value = serde_json::from_str(&header).ok()?;
            (value["type"] == "session" && value["id"] == session_id).then_some((path, reader))
        })
}

pub(super) fn remove_stray_blank_sessions(
    session_dir: &Path,
    session_id: &str,
    existing: &std::collections::BTreeSet<PathBuf>,
) {
    for (path, reader) in matching_session_files(session_dir, session_id) {
        if !existing.contains(&path)
            && reader
                .bytes()
                .all(|byte| byte.is_ok_and(|b| b.is_ascii_whitespace()))
        {
            let _ = fs::remove_file(path);
        }
    }
}

pub fn run_pi(request: PiRequest<'_>, on_output: impl FnMut(String)) -> Result<String, String> {
    // All roles run until completion or explicit cancellation.
    run_pi_with_timeout(request, on_output, None)
}

/// Both forms are exclusive launch capabilities, never lookup hints.
#[cfg(not(feature = "fixture"))]
pub(crate) enum LaunchBinding {
    Home(home::FirstTurnBinding),
    Saved(idle::SavedLaunch),
}

#[cfg(not(feature = "fixture"))]
impl LaunchBinding {
    /// Called while retaining only live launch pins. A successful reap
    /// consumes the host; the caller must remove this binding immediately.
    pub(crate) fn reap_exited(&mut self) -> bool {
        match self {
            Self::Home(first) => {
                if !first.host.exited() { return false; }
                first.host.release_exited(&first.checkout);
                true
            }
            Self::Saved(call) => call.reap_exited(),
        }
    }
}

/// Binding the attempt does not deliver it. Only the input queue can
/// rule out a fresh retry, even if Pi later fails without a receipt.
pub(crate) struct PlannerLaunch<'a> {
    pub id: &'a str,
    /// The admitted turn kind survives Continue, which carries no prompt.
    pub review: bool,
    pub dispatched: &'a mut bool,
}

pub(crate) fn run_planner_turn(
    request: PiRequest<'_>,
    planner: PlannerLaunch<'_>,
    on_output: impl FnMut(String),
    #[cfg(not(feature = "fixture"))] launch: Option<LaunchBinding>,
) -> Result<String, ExecutionFailure> {
    if request.role != PiRole::Planner
        || planner.id.trim().is_empty()
        || request.binding.run_id.is_none()
    {
        return Err("Expected an admitted Planner turn with a Run and planning ID".into());
    }
    run_pi_inner(request, on_output, None, None, Some(planner),
        #[cfg(not(feature = "fixture"))] launch,
    )
}

mod command;
#[cfg(not(feature = "fixture"))]
pub(super) use command::{bind_session, restored};
pub(crate) use command::bind_session_environment;

pub(super) fn run_pi_with_timeout(
    request: PiRequest<'_>,
    on_output: impl FnMut(String),
    timeout: Option<Duration>,
) -> Result<String, String> {
    run_pi_scoped(request, on_output, timeout, None).map_err(ExecutionFailure::into_message)
}

// Keep launch checks, provider errors and controlled exits distinct until the
// caller records its terminal event. The public run_pi API remains text-only.
pub(crate) fn run_pi_scoped(
    request: PiRequest<'_>,
    on_output: impl FnMut(String),
    timeout: Option<Duration>,
    operation: Option<&process_control::OperationControl>,
) -> Result<String, ExecutionFailure> {
    run_pi_inner(request, on_output, timeout, operation, None,
        #[cfg(not(feature = "fixture"))] None,
    )
}

pub(super) fn run_pi_inner(
    mut request: PiRequest<'_>,
    mut on_output: impl FnMut(String),
    timeout: Option<Duration>,
    operation: Option<&process_control::OperationControl>,
    planner: Option<PlannerLaunch<'_>>,
    #[cfg(not(feature = "fixture"))] launch: Option<LaunchBinding>,
) -> Result<String, ExecutionFailure> {
    let planning_id = planner.as_ref().map(|p| p.id);
    crate::execution_contract::verify_binding()?;
    request.binding.validate(request.role)
        .map_err(|message| ExecutionFailure::new(FailureKind::Protocol, message))?;
    match request.task {
        ExecutionInput::PlannerTurn { turn_id, .. } | ExecutionInput::PlannerReview { turn_id, .. }
            if request.role != PiRole::Planner || planning_id.is_none() || uuid::Uuid::parse_str(turn_id).is_err()
            => return Err("Invalid Planner turn identity".into()),
        ExecutionInput::MergerTurn { turn_id, .. }
            if request.role != PiRole::Merger || uuid::Uuid::parse_str(turn_id).is_err()
            => return Err("Invalid Merger turn identity".into()),
        ExecutionInput::Text { .. } if planning_id.is_some() =>
            return Err("Admitted Planner input requires a turn identity".into()),
        ExecutionInput::NodeTurn { turn_id, .. } if request.role != PiRole::NodeAgent
            || uuid::Uuid::parse_str(turn_id).is_err() => {
            return Err("Invalid node turn identity".into());
        }
        ExecutionInput::Feedback { delivery_id, turn_id, .. } if request.role != PiRole::NodeAgent
            || uuid::Uuid::parse_str(turn_id).is_err()
            || request.binding.execution_id.as_deref() != Some(delivery_id)
            || uuid::Uuid::parse_str(delivery_id).is_err() => {
            return Err("Feedback identity does not match the execution".into());
        }
        ExecutionInput::Continue if request.role == PiRole::Merger || request.session_id.is_none()
            || request.images.is_some_and(|images| !images.is_empty()) => {
            return Err("Continuation requires a retained session and no new input".into());
        }
        _ => {}
    }
    // Only unscoped protocol probes may run a Planner without admission.
    // Fail before claiming a Home host, launching a process or writing a prompt.
    if request.role == PiRole::Planner
        && planning_id.is_none_or(|id| id.trim().is_empty())
        && (request.binding.run_id.is_some() || request.binding.planner.is_some())
    {
        return Err("Run-scoped Planner requires an admitted planning ID".into());
    }
    let launch_started = Instant::now();
    if matches!(request.role, PiRole::NodeAgent | PiRole::Merger)
        && request.binding.run_id.is_none()
    {
        let database = request
            .session_dir
            .parent()
            .and_then(Path::parent)
            .map(|root| root.join("events.sqlite"));
        if let Some(database) = database.filter(|path| path.is_file()) {
            let id = request.binding.execution_id.as_deref()
                .or(request.session_id)
                .ok_or("Missing execution identity for Pi session")?;
            let run = crate::store::Store::open_reader(&database)?
                .run_for_execution(id)?
                .ok_or("Missing Run ownership for Pi session")?;
            request.binding.run_id = Some(run);
        } else if !cfg!(feature = "fixture") {
            return Err("Missing Run database for Pi session".into());
        }
    }
    #[cfg(not(feature = "fixture"))]
    let config = request.config;
    #[cfg(not(feature = "fixture"))]
    crate::workspace::validate_binding(Path::new(config.repository()))?;
    let writer_session = if request.role == PiRole::NodeAgent {
        request.session_id
    } else {
        None
    };
    let access = request.session_id
        .map(process_control::session_access)
        .transpose()?;
    let gate = access
        .as_ref()
        .map(|gate| gate.lock().map_err(|error| error.to_string()))
        .transpose()?;
    process_control::check_current_owner_stop_typed()?;
    #[cfg(not(feature = "fixture"))]
    if launch.is_none() { idle::retire_quiet_writer(&request)?; }
    if let Some(session) = writer_session {
        process_control::check_session_writer_stop(session)?;
    }
    // Resolve under the writer gate, before creating any directory. The
    // best-effort blank cleanup scan cannot authorize a cold start.
    let existing_sessions = match request.session_id {
        #[cfg(feature = "fixture")]
        Some(id) if planner.is_none() => matching_session_files(request.session_dir, id)
            .map(|(path, _)| path)
            .collect(),
        Some(id) => {
            let mut existing = std::collections::BTreeSet::new();
            if let Some(session) = crate::session_branch::find_session_file(request.session_dir, id)? {
                if request.binding.run_id.as_deref()
                    .is_some_and(|run| session.2["piNRunId"] != run)
                {
                    return Err("Pi session belongs to another Run".into());
                }
                crate::session_branch::validate_session_cwd(&session.2, request.cwd)?;
                existing.insert(session.0.clone());
                // Pi discovers a review by the child's cwd spelling. Only
                // rebind the validated header under the writer gate; the
                // already-bound input cursor counts body bytes alone.
                if planner.as_ref().is_some_and(|p| p.review) {
                    crate::session_branch::rebind_header(session, request.cwd)?;
                }
            }
            existing
        }
        None => Default::default(),
    };
    let resuming_existing_session = !existing_sessions.is_empty();
    if matches!(request.task, ExecutionInput::Continue) && !resuming_existing_session {
        return Err(ExecutionFailure::new(FailureKind::SessionStart,
            "Cannot continue without the retained session"));
    }
    // An admitted workbench input belongs exclusively to this process.
    // A conflicting transcript or failed promotion can never fall through
    // to a resident, prewarm or cold launch.
    #[cfg(not(feature = "fixture"))]
    if let Some(binding) = launch {
        let promoted = match binding {
            LaunchBinding::Home(first) => {
                if resuming_existing_session {
                    return Err("Workbench session already has a transcript".into());
                }
                first.validate(&request)?;
                fs::create_dir_all(request.session_dir).map_err(|error| error.to_string())?;
                let bound = command::BoundCommand::build(&request)?;
                LaunchBinding::Home(first.promote(&request, &bound.command)?)
            }
            LaunchBinding::Saved(opening) => {
                if !resuming_existing_session { return Err("Pending Pi session is missing".into()); }
                let bound = command::BoundCommand::build(&request)?;
                LaunchBinding::Saved(opening.promote(&request, &bound.command)?)
            }
        };
        return run_resumed(gate, promoted, &request, planner, on_output, timeout, launch_started);
    }
    fs::create_dir_all(request.session_dir).map_err(|error| error.to_string())?;
    // Only Direct supports reuse for an ordinary subsequent turn.
    #[cfg(not(feature = "fixture"))]
    if let Some(writer) = claim_matching_serial(&request)? {
        if let Err(error) = writer.host().commands.check_resume(&request) {
            writer.restore();
            return Err(error.into());
        }
        if let Some(session) = writer_session {
            if let Err(error) =
                process_control::drain_session_prewarm(session, Duration::from_secs(2))
            {
                writer.restore();
                return Err(error.into());
            }
        }
        return run_resumed(gate, LaunchBinding::Saved(writer), &request, planner, on_output, timeout, launch_started);
    }
    let command::BoundCommand {
        mut command,
        rpc_agent,
        managed,
    } = command::BoundCommand::build(&request)?;
    let started = Instant::now();
    let launch_resource_generation = current_resource_generation();
    #[cfg(not(feature = "fixture"))]
    let warm_node = (resuming_existing_session
        && request.role == PiRole::NodeAgent
        && !host::requires_fresh_binding(&request)
        && request.extension.is_none()
        && request.tools.is_none()
        && request.system_prompt.is_none()
        && request.session_id.is_some()
        && request.thinking.is_none_or(|level| crate::model::Config::THINKING_LEVELS.contains(&level)))
    .then(|| {
        claim_warm_node(
            config,
            request.cwd,
            request.session_dir,
            request.session_id.unwrap(),
        )
    })
    .flatten();
    #[cfg(not(feature = "fixture"))]
    if let Some(session) = writer_session {
        // A claimed host has already moved to this execution's owner. On a
        // miss, terminate and confirm even a prewarm still inside its probe.
        process_control::drain_session_prewarm(session, Duration::from_secs(2))?;
        invalidate_warm_node();
    }
    #[cfg(not(feature = "fixture"))]
    let source_role = !managed
        && request.role != PiRole::Merger
        && request.cwd.canonicalize().ok().is_some_and(|cwd| {
            Path::new(config.repository())
                .canonicalize()
                .ok()
                .is_some_and(|repository| crate::path_identity::same_path(&cwd, &repository))
        });
    #[cfg(feature = "fixture")]
    let source_role = false;
    #[cfg(not(feature = "fixture"))]
    let prepared = if warm_node.is_none() && source_role {
        process_prewarm::claim(&request)
    } else {
        None
    };
    #[cfg(not(feature = "fixture"))]
    let startup = rpc_agent.then(|| prewarm::imports::SDK.foreground());
    #[cfg(not(feature = "fixture"))]
    if source_role {
        // Queue the refill now. Its imports yield until foreground startup
        // completes, but do not wait for inference or turn settlement.
        process_prewarm::request_for_turn(&request, false);
    }
    let launch_preparation_ms = launch_started.elapsed().as_millis();
    #[cfg(not(feature = "fixture"))]
    let (prepared, task_binding_ms) = if let Some(process) = prepared {
        if let Some(session) = writer_session {
            process.bind_session_writer(session)?;
        }
        match process_prewarm::bind(process, request.role, &command) {
            Ok((process, elapsed)) => (Some(process), Some(elapsed)),
            Err(error) => {
                process_control::check_current_owner_stop_typed()?;
                eprintln!("[Pi^n] Prewarm bind failed, falling back to cold launch: {error}");
                (None, None::<u128>)
            }
        }
    } else {
        (None, None::<u128>)
    };
    #[cfg(not(feature = "fixture"))]
    let prewarm_stage = if warm_node.is_some() {
        "session"
    } else if prepared.is_some() {
        "process"
    } else {
        "cold"
    };
    #[cfg(not(feature = "fixture"))]
    let warm_startup_output = warm_node
        .as_ref()
        .map(|worker| worker.startup_output.clone())
        .or_else(|| {
            prepared
                .as_ref()
                .map(|worker| worker.startup_output.clone())
        })
        .unwrap_or_default();
    #[cfg(not(feature = "fixture"))]
    let prewarm_ready_ms = warm_node
        .as_ref()
        .map(|worker| worker.ready_ms)
        .or_else(|| prepared.as_ref().map(|worker| worker.ready_ms));
    #[cfg(feature = "fixture")]
    let (prewarm_ready_ms, task_binding_ms, prewarm_stage) = (None::<u128>, None::<u128>, "cold");
    #[cfg(not(feature = "fixture"))]
    let prewarmed = warm_node.is_some() || prepared.is_some();
    #[cfg(not(feature = "fixture"))]
    let (child, stdout, prewarmed_stderr, process_tree) = if let Some(worker) = warm_node {
        (worker.child, worker.stdout, worker.stderr, worker.tree)
    } else if let Some(process) = prepared {
        let (child, stdout, stderr, tree, _, _) = process.commit();
        (child, stdout, stderr, tree)
    } else {
        if let Some(session) = writer_session {
            process_control::check_session_writer_stop(session)?;
        }
        let (mut child, tree) = process_control::spawn_tracked_typed(&mut command, writer_session)?;
        let stdout = BufReader::new(child.stdout.take().ok_or("Pi stdout unavailable")?);
        (child, stdout, None, tree)
    };
    #[cfg(feature = "fixture")]
    let (child, stdout, prewarmed_stderr, process_tree) = {
        let (mut child, tree) = process_control::spawn_tracked_typed(&mut command, writer_session)?;
        let stdout = BufReader::new(child.stdout.take().ok_or("Pi stdout unavailable")?);
        (child, stdout, None::<()>, tree)
    };
    let _guard = ProcessGuard(process_tree.clone());
    let mut child = ChildReaper::new(child, process_tree.clone());
    #[cfg(feature = "fixture")]
    let prewarmed = false;
    let usage_owner = cache_usage::Owner::for_request(&request);
    let display = Arc::new(session_ui::Display::default());
    #[cfg(not(feature = "fixture"))]
    { child.startup = startup.filter(|_| !prewarmed); }
    let observer = SessionObserver { display: Arc::downgrade(&display), ..Default::default() };
    let mut stdin = child.as_mut().stdin.take().ok_or("Pi stdin unavailable")?;
    let (input_sender, input_receiver) = mpsc::channel::<Result<(), std::io::Error>>();
    let mut rpc_sender = None;
    let mut rpc_guard = None;
    let mut rpc_pending = None;
    let rpc_ui = Arc::new(Mutex::new(composer::CommandUi::attached(&display)));
    let initial_rpc_id = uuid::Uuid::new_v4().to_string();
    if rpc_agent {
        let (tx, rx) = mpsc::channel::<String>();
        // Bootstrap via stdin before the first RPC. Credentials must never
        // enter the command line, inherited environment or session logs.
        if request.role == PiRole::Planner {
            if let Some(servers) = ACP_COMPILE.get().and_then(|p| p.planner_mcp.as_ref()) {
                tx.send(servers.clone()).map_err(|_| "Planner bootstrap failed")?;
            }
        }
        let pending = PendingRpcReplies::default();
        rpc_guard = Some(host::start(
            &request,
            planner,
            tx.clone(),
            pending.clone(),
            rpc_ui.clone(),
            &initial_rpc_id,
            host::InitialInput::Prompt,
        )?);
        rpc_pending = Some(pending);
        display.attach(tx.clone());
        rpc_sender = Some(tx);
        thread::spawn(move || {
            for command in rx {
                if let Err(error) = writeln!(stdin, "{command}").and_then(|_| stdin.flush()) {
                    let _ = input_sender.send(Err(error));
                    break;
                }
            }
            // Closing stdin asks RPC Pi to shut down cleanly after agent_end.
        });
    } else {
        let task = match request.task {
            ExecutionInput::Text { text, .. } | ExecutionInput::NodeTurn { text, .. }
            | ExecutionInput::MergerTurn { text, .. } | ExecutionInput::PlannerTurn { text, note: None, .. } => text.as_bytes().to_vec(),
            input => mailbox::rpc_prompt(input).into_owned().into_bytes(),
        };
        // Print-mode fixtures hand input to a writer instead of the RPC queue.
        if let Some(planner) = planner {
            *planner.dispatched = true;
        }
        // Large tasks can fill the pipe before an unresponsive child reads stdin.
        thread::spawn(move || {
            let _ = input_sender.send(stdin.write_all(&task));
        });
    }
    // Match resumed turns: no edit may observe a writer before its first
    // prompt is in the FIFO. Never invoke an output callback under the gate.
    #[cfg(not(feature = "fixture"))]
    let source = if source_role { resident::SourceTurn::begin(&request, &process_tree) } else { None };
    drop(gate);
    on_output(format!(
        "{}\n",
        serde_json::json!({"type":"pi_n_process_started", "pid":child.as_mut().id(), "sessionId":request.session_id, "cwd":request.cwd, "prewarmed":prewarmed, "prewarmStage":prewarm_stage, "prewarmReadyMs":prewarm_ready_ms, "taskBindingMs":task_binding_ms, "launchPreparationMs":launch_preparation_ms, "timestamp":crate::model::now()})
    ));
    #[cfg(not(feature = "fixture"))]
    for line in warm_startup_output {
        if !display.observe(&line) && !usage_owner
            .as_ref()
            .is_some_and(|owner| owner.observe(&line))
        {
            on_output(line);
        }
    }
    let parked = Arc::new(AtomicBool::new(false));
    // Even a non-reusable source writer can leave a service with inherited pipes.
    let keep_draining = source_role;
    #[cfg(not(feature = "fixture"))]
    let receiver = if let Some(forwarder) = prewarmed_stderr {
        process_output_channels_with_forwarder(
            stdout,
            forwarder,
            Arc::clone(&parked),
            keep_draining,
            usage_owner,
            observer.clone(),
        )
    } else {
        let stderr = child
            .as_mut()
            .stderr
            .take()
            .ok_or("Pi stderr unavailable")?;
        process_output_channels(
            stdout,
            stderr,
            Arc::clone(&parked),
            keep_draining,
            usage_owner,
            observer.clone(),
        )
    };
    #[cfg(feature = "fixture")]
    let receiver = {
        let _ = prewarmed_stderr;
        let stderr = child
            .as_mut()
            .stderr
            .take()
            .ok_or("Pi stderr unavailable")?;
        process_output_channels(
            stdout,
            stderr,
            Arc::clone(&parked),
            keep_draining,
            usage_owner,
            observer.clone(),
        )
    };
    let host = host::AgentHost {
        child,
        managed,
        #[cfg(not(feature = "fixture"))]
        source,
        resource_generation: launch_resource_generation,
        channels: SessionChannels {
            receiver,
            input_receiver,
            rpc_sender,
            rpc_pending,
            rpc_ui,
            display,
            #[cfg(not(feature = "fixture"))]
            opening: observer.opening,
            parked,
        },
    };
    let binding = host::TurnBinding {
        guard: rpc_guard,
        initial_id: initial_rpc_id,
        resuming: resuming_existing_session,
        timeout,
        started,
        launch_started,
        stage: prewarm_stage,
    };
    let result = host.drive(&request, binding, &mut on_output, operation);
    if let (Some(session_id), Err(error)) = (request.session_id, &result) {
        if resuming_existing_session && error.kind() == FailureKind::SessionStart {
            remove_stray_blank_sessions(request.session_dir, session_id, &existing_sessions);
        }
    }
    result
}

#[cfg(not(feature = "fixture"))]
fn begin_resumed_turn(
    host: &mut ParkedHost,
    request: &PiRequest<'_>,
    planner: Option<PlannerLaunch<'_>>,
) -> Result<(NodeRpcGuard, String), String> {
    if request.role == PiRole::Planner
        && request.binding.run_id.as_deref() != Some(host.run_id.as_str())
    {
        return Err("Resumed Planner does not belong to this Run".into());
    }
    *host.channels.rpc_ui.lock().map_err(|e| e.to_string())? = composer::CommandUi::attached(&host.channels.display);
    let pending = host
        .channels
        .rpc_pending
        .clone()
        .ok_or("Resumed session has no RPC pending map")?;
    let sender = host
        .channels
        .rpc_sender
        .clone()
        .ok_or("Resumed session has no RPC input")?;
    let initial_rpc_id = uuid::Uuid::new_v4().to_string();
    let rpc_guard = host::start(
        request,
        planner,
        sender,
        pending,
        host.channels.rpc_ui.clone(),
        &initial_rpc_id,
        host.commands.initial_input()?,
    )?;
    Ok((rpc_guard, initial_rpc_id))
}

// A never-run Home may be disposed on failure. A historical source
// writer must keep its revocable checkout until the first RPC is queued.
#[cfg(not(feature = "fixture"))]
fn run_resumed(
    gate: Option<std::sync::MutexGuard<'_, ()>>,
    mut resume: LaunchBinding,
    request: &PiRequest<'_>,
    planner: Option<PlannerLaunch<'_>>,
    mut on_output: impl FnMut(String),
    timeout: Option<Duration>,
    launch_started: Instant,
) -> Result<String, ExecutionFailure> {
    let host = match &mut resume {
        LaunchBinding::Home(first) => &mut *first.host,
        LaunchBinding::Saved(writer) => writer.for_enqueue()?,
    };
    if request.role == PiRole::NodeAgent {
        invalidate_warm_node();
    }
    let owner = process_control::current_owner().ok_or("A resumed session requires an owning execution")?;
    process_control::check_current_owner_stop_typed()?;
    process_control::reassign_owner(host.tree(), &owner)?;
    // Drop anything the settled turn left buffered and resume forwarding before
    // sending the new prompt.
    while host.channels.receiver.try_recv().is_ok() {}
    while host.channels.input_receiver.try_recv().is_ok() {}
    host.channels.parked.store(false, Ordering::Release);
    let enqueue = Instant::now();
    let (rpc_guard, initial_rpc_id) = begin_resumed_turn(host, request, planner)?;
    let from_home = matches!(resume, LaunchBinding::Home(_));
    let (host, checkout) = match resume {
        LaunchBinding::Home(first) => (*first.host, first.checkout),
        LaunchBinding::Saved(writer) => writer.enqueued(),
    };
    let managed = request.role == PiRole::NodeAgent && request.config.environment().is_some();
    let source = if !managed && crate::path_identity::same_path(request.cwd, Path::new(request.config.repository())) {
        Some(resident::SourceTurn::resume(host.tree(), checkout))
    } else { None };
    // Neither the old checkout nor the active interrupt can be missing
    // when an edit acquires the session gate.
    drop(gate);
    let mut event = serde_json::json!({
        "type": if from_home { "pi_n_process_started" } else { "pi_n_session_resumed" },
        "pid": host.pid(), "sessionId":request.session_id, "cwd":request.cwd,
        "launchPreparationMs":launch_started.elapsed().as_millis(), "timestamp":crate::model::now()
    });
    if from_home {
        home::trace_stage(&host.run_id, "enqueue_input", enqueue.elapsed());
        event["prewarmed"] = true.into();
        event["prewarmStage"] = "home".into();
    }
    on_output(format!("{event}\n"));
    let binding = host::TurnBinding {
        guard: Some(rpc_guard),
        initial_id: initial_rpc_id,
        resuming: !from_home,
        timeout,
        started: Instant::now(),
        launch_started,
        stage: if from_home { "home" } else { "resident" },
    };
    host::AgentHost {
        child: host.process,
        channels: host.channels,
        managed,
        source,
        resource_generation: host.resource_generation,
    }
    .drive(request, binding, &mut on_output, None)
}
