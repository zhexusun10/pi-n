//! Drive a single admitted turn, classify its terminal evidence and settle process ownership.
use super::*;

// Pi CLI reports its blank-session fallback only on stderr. Decode the
// warning at the pipe, never from a provider message or a formatted failure.
pub(super) fn session_creation_warning(line: &str, session_id: Option<&str>) -> bool {
    let Some(id) = session_id else { return false };
    let line = line.trim();
    let line = line.strip_prefix("\x1b[33m").unwrap_or(line);
    let line = line.strip_suffix("\x1b[39m").unwrap_or(line);
    line.strip_prefix("Warning: No project session found with id '")
        .and_then(|rest| rest.strip_suffix("'; creating a new session with that id."))
        == Some(id)
}

pub(super) fn provider_failure(message: &str) -> ExecutionFailure {
    ExecutionFailure::provider(clean_model_error(message))
}

pub(super) struct TurnOutcome {
    pub(super) final_text: String,
    pub(super) agent_error: Option<ExecutionFailure>,
    pub(super) input_error: Option<std::io::Error>,
    pub(super) timed_out: bool,
    pub(super) settled: bool,
    #[cfg_attr(feature = "fixture", allow(dead_code))]
    pub(super) allow_lru: bool,
    pub(super) stderr_tail: String,
    pub(super) stderr_lines: Vec<String>,
    pub(super) raw_stdout_lines: Vec<String>,
    pub(super) first_output_ms: Option<u128>,
}

fn source_write_tracker(request: &PiRequest<'_>) -> Option<source_write_gate::SourceWriteTracker> {
    if !matches!(request.role, PiRole::NodeAgent | PiRole::Planner)
        || request.config.repository.is_empty()
    {
        return None;
    }
    let repository = Path::new(&request.config.repository);
    if !crate::path_identity::same_path(request.cwd, repository) {
        return None;
    }
    let run_id = request
        .environment
        .iter()
        .find(|(key, _)| *key == "PI_N_ACTIVE_RUN_ID")
        .map(|(_, value)| value.as_str());
    // A source Planner can now overlap its own Run's publication. Treat it
    // as an independent writer rather than excluding it as the publisher.
    let writer = if request.role == PiRole::Planner {
        None
    } else {
        run_id
    };
    Some(source_write_gate::SourceWriteTracker::new(
        repository, writer,
    ))
}

pub(super) fn run_turn(
    request: &PiRequest<'_>,
    host: &mut host::AgentHost,
    binding: &mut host::TurnBinding,
    on_output: &mut impl FnMut(String),
) -> Result<TurnOutcome, String> {
    let trace = crate::trace_enabled();
    let mut timing = trace.then(|| timing::Timing::new(request, binding));
    let channels = &mut host.channels;
    let process_tree = &host.tree;
    let child = host.child.as_mut();
    let rpc_guard = &mut binding.guard;
    let rpc_agent = rpc_guard.is_some();
    let report_context = rpc_agent && !cfg!(feature = "fixture");
    let initial_rpc_id = binding.initial_id.as_str();
    let resuming_existing_session = binding.resuming;
    let (started, timeout) = (binding.started, binding.timeout);
    let mut source_write_tracker = source_write_tracker(request);
    let mut input_error = None;
    let mut final_text = String::new();
    let mut agent_error = None;
    let mut stderr_tail = String::new();
    let mut stderr_lines = Vec::<String>::new();
    let mut raw_stdout_lines = Vec::<String>::new();
    let mut exited_at = None;
    let mut timed_out = false;
    let mut turn = host::TurnState::default();
    let allow_background =
        rpc_agent && (request.role == PiRole::Planner || request.role == PiRole::NodeAgent);
    let mut background = host::BackgroundJobs::default();
    // A model retry can recover its own error but cannot restore another
    // job's lost delivery. Keep that failure for the entire RPC turn.
    let mut delivery_failed = false;
    let mut storage_failed = false;
    let mut allow_lru = false;
    let mut first_delta = None;
    let mut first_output_ms = None;
    let mut file_evidence = (rpc_agent && is_source_native_agent(request))
        .then(|| file_evidence::EvidenceBridge::new(request.cwd.to_owned()));
    let mut tool_output = tool_output::ToolOutputProjection::for_request(request);
    let mut output_buffer = output_buffer::OutputBuffer::default();
    let mut context_stats = context_stats::ContextStats::new(report_context);
    context_stats.changed(channels.rpc_sender.as_ref());
    let mut last_ui_expire = Instant::now();
    loop {
        if let Some(sender) = &channels.rpc_sender {
            if last_ui_expire.elapsed() >= Duration::from_millis(100) {
                last_ui_expire = Instant::now();
                if let Ok(mut ui) = channels.rpc_ui.lock() {
                    ui.expire(sender);
                }
            }
        }
        output_buffer.flush_due(&mut *on_output)?;
        let failed = delivery_failed || agent_error.is_some();
        background.show_wait(request, turn.settled() && !failed);
        if rpc_agent
            && !background.holds_rpc(failed)
            && turn.can_release(context_stats.waiting())
            && host::release_if_idle(rpc_guard, channels)
        {
            break;
        }
        // Check even while output is arriving: a noisy child can also hang.
        if timeout.is_some_and(|limit| started.elapsed() >= limit) {
            timed_out = true;
            process_tree.terminate();
            let _ = child.kill();
            break;
        }
        if let Ok(Err(error)) = channels.input_receiver.try_recv() {
            input_error = Some(error);
        }
        match channels.receiver.recv_timeout(output_buffer.wait_timeout()) {
            Ok((is_error, line)) => {
                if is_error {
                    if session_creation_warning(&line, request.session_id) {
                        if resuming_existing_session {
                            let trimmed = line.trim();
                            if !trimmed.is_empty() {
                                stderr_lines.push(trimmed.to_string());
                            }
                            stderr_tail = line.clone();
                            output_buffer.flush(&mut *on_output)?;
                            on_output(format!("[stderr] {line}\n"));
                            agent_error = Some(ExecutionFailure::new(
                                FailureKind::SessionStart,
                                "Pi failed to resume the existing session and attempted to create a new session without prior context",
                            ));
                            process_tree.terminate();
                            let _ = child.kill();
                            break;
                        }
                        continue;
                    }
                    let trimmed = line.trim();
                    if !trimmed.is_empty() {
                        remember_diagnostic(&mut stderr_lines, trimmed);
                    }
                    stderr_tail = diagnostic_suffix(&line).into();
                    output_buffer.flush(&mut *on_output)?;
                    on_output(format!("[stderr] {line}\n"));
                    continue;
                }
                first_output_ms.get_or_insert_with(|| started.elapsed().as_millis());
                let mut event = serde_json::from_str::<Value>(&line).ok();
                if event.is_none() {
                    let trimmed = line.trim();
                    if !trimmed.is_empty() {
                        remember_diagnostic(&mut raw_stdout_lines, trimmed);
                    }
                }
                if let Some(current) = event.as_ref() {
                    if current["type"] == "pi_n_bash_jobs" {
                        // A worker must never acquire a background lease, even
                        // if an older session or extension emits a stale frame.
                        if allow_background {
                            if let Some((id, tool)) = background.update(current) {
                                if let Some(bridge) = file_evidence.as_mut() {
                                    bridge.promote_background(id);
                                }
                                // Code Mode has a visible launch receipt. Only Bash needs a
                                // separate event to keep its original sampling window open.
                                if tool == "bash" {
                                    output_buffer.push(
                                        serde_json::json!({
                                            "type":"pi_n_bash_backgrounded", "toolCallId":id,
                                            "piNReceivedAt":crate::model::now(),
                                        }),
                                        &mut *on_output,
                                    )?;
                                }
                            }
                            delivery_failed |= current["failed"] == true;
                            storage_failed |= current["storageFailed"] == true;
                            if let Some(tracker) = source_write_tracker.as_mut() {
                                tracker.background_jobs(background.active);
                            }
                            if turn.settled() {
                                // Restart the handoff window, including for /bg stop.
                                turn.settle();
                            }
                        }
                        continue;
                    }
                    if current["type"] == "pi_n_trace" {
                        if let (Some(clock), Some(phase)) = (&mut timing, current["phase"].as_str())
                        {
                            clock.provider(phase);
                        }
                        continue;
                    }
                    if file_evidence::handle_request(
                        file_evidence.as_mut(),
                        &background,
                        current,
                        channels.rpc_sender.as_ref(),
                    ) {
                        continue;
                    }
                    if let Some(response) =
                        context_stats.response(current, channels.rpc_sender.as_ref())
                    {
                        // Do not persist Pi's entire session stats/cost payload.
                        let Some(response) = response else { continue };
                        event = Some(response);
                    } else {
                        context_stats.observe(current, channels.rpc_sender.as_ref());
                    }
                }
                if let Some(event) = event.as_mut() {
                    if let Some(tracker) = source_write_tracker.as_mut() {
                        tracker.observe_event(event);
                    }
                    match event["type"].as_str().unwrap_or_default() {
                        "agent_start" if rpc_agent => {
                            if background.waking {
                                // A crash during the new turn must not succeed
                                // with the answer that preceded the wake-up.
                                final_text.clear();
                            }
                            turn = host::TurnState::Running;
                        }
                        "turn_start" if rpc_agent => turn = host::TurnState::Running,
                        "agent_settled" if rpc_agent => {
                            // The last settled turn can veto eviction for an in-process service.
                            // A missing hint is not permission to drop the agent.
                            allow_lru = event
                                .as_object_mut()
                                .and_then(|fields| fields.remove("piNAllowLru"))
                                == Some(Value::Bool(true));
                            turn.settle();
                        }
                        "message_update" if trace && first_delta.is_none() => {
                            if output_buffer::delta(event).is_some_and(|s| !s.trim().is_empty()) {
                                first_delta = Some(binding.launch_started.elapsed().as_millis());
                            }
                        }
                        "extension_ui_request" | "extension_error" if rpc_agent => {
                            if let Some(sender) = &channels.rpc_sender {
                                if let Ok(mut ui) = channels.rpc_ui.lock() {
                                    ui.push(event.clone(), sender);
                                }
                            }
                            // Dialog inputs and command-handler errors can echo
                            // secrets. Keep those ephemeral; ordinary lifecycle
                            // hook errors must reach live/replayed transcripts
                            // even when no composer command is polling.
                            if event["type"] == "extension_ui_request"
                                || event["event"] == "command"
                            {
                                continue;
                            }
                        }
                        "response" if rpc_agent => {
                            if let Some(id) = event["id"].as_str() {
                                if let Ok(mut ui) = channels.rpc_ui.lock() {
                                    ui.completed(id);
                                }
                            }
                            if event["id"].as_str() == Some(initial_rpc_id)
                                && event["success"] == false
                            {
                                agent_error = Some(provider_failure(
                                    event["error"]
                                        .as_str()
                                        .unwrap_or("Pi rejected the initial prompt"),
                                ));
                                turn.settle();
                            }
                            if let (Some(id), Some(pending)) =
                                (event["id"].as_str(), &channels.rpc_pending)
                            {
                                if let Ok(mut pending) = pending.lock() {
                                    if let Some(reply) = pending.remove(id) {
                                        let result = if event["success"] == true {
                                            Ok(event["data"].clone())
                                        } else {
                                            Err(event["error"]
                                                .as_str()
                                                .unwrap_or("Pi rejected steer")
                                                .to_string())
                                        };
                                        // Acceptance can precede the next turn_start. Do not
                                        // exit on an earlier agent_settled and drop this turn.
                                        if result.is_ok()
                                            && (event["command"] == "prompt"
                                                || event["command"].is_null())
                                            && event["data"]["disposition"] != "handled"
                                        {
                                            turn = host::TurnState::Running;
                                        } else if turn.settled() {
                                            // Command-only extensions (notably /mcp) may emit
                                            // only a notification. Give the browser a fresh
                                            // handoff window to drain it before unregistering RPC.
                                            turn.settle();
                                        }
                                        if let Some(tx) = reply.tx {
                                            let _ = tx.send(result);
                                        }
                                    }
                                }
                            }
                        }
                        "message_end" if event["message"]["role"] == "assistant" => {
                            let message = &event["message"];
                            final_text = message["content"]
                                .as_array()
                                .map(|items| {
                                    items
                                        .iter()
                                        .filter(|item| item["type"] == "text")
                                        .filter_map(|item| item["text"].as_str())
                                        .collect::<Vec<_>>()
                                        .join("\n")
                                })
                                .unwrap_or_default();
                            if matches!(message["stopReason"].as_str(), Some("error" | "aborted")) {
                                agent_error = Some(provider_failure(
                                    message["errorMessage"]
                                        .as_str()
                                        .unwrap_or("Pi assistant failed"),
                                ));
                            } else {
                                // Pi can emit a transient error before its own successful retry.
                                // Keep the stream, but judge the final assistant response.
                                agent_error = None;
                            }
                        }
                        "turn_end" => {
                            if agent_error.is_none()
                                && matches!(
                                    event["message"]["stopReason"].as_str(),
                                    Some("error" | "aborted") | None
                                )
                            {
                                if let Some(err) = event["message"]["errorMessage"]
                                    .as_str()
                                    .filter(|s| !s.trim().is_empty())
                                {
                                    agent_error = Some(provider_failure(err));
                                }
                            }
                        }
                        "agent_end" => {
                            // Only judge the final assistant message: earlier
                            // messages may carry transient 429/5xx errors that
                            // Pi already retried and recovered from.
                            if agent_error.is_none() {
                                if let Some(last_assistant) =
                                    event["messages"].as_array().and_then(|messages| {
                                        messages.iter().rev().find(|msg| msg["role"] == "assistant")
                                    })
                                {
                                    let is_err_stop = matches!(
                                        last_assistant["stopReason"].as_str(),
                                        Some("error" | "aborted")
                                    );
                                    let err_msg = last_assistant["errorMessage"]
                                        .as_str()
                                        .filter(|s| !s.trim().is_empty());
                                    if is_err_stop {
                                        agent_error = Some(provider_failure(
                                            err_msg.unwrap_or("Pi assistant failed"),
                                        ));
                                    } else if last_assistant["stopReason"].is_null() {
                                        if let Some(err) = err_msg {
                                            agent_error = Some(provider_failure(err));
                                        }
                                    }
                                }
                            }
                        }
                        "error" => {
                            let msg = event["error"]["message"]
                                .as_str()
                                .or_else(|| event["error"].as_str())
                                .or_else(|| event["message"].as_str())
                                .unwrap_or("Pi encountered an error");
                            agent_error = Some(provider_failure(msg));
                        }
                        _ => {}
                    }
                }
                // Runtime decisions above see the original Pi event. Only the
                // outbound display log is projected; Pi's session/tool context
                // is untouched and old persisted byte ranges are not rewritten.
                if let Some(event) = event.as_mut() {
                    if let Some(object) = event.as_object_mut() {
                        object.remove(crate::file_changes::operations::FIELD);
                        object.remove(crate::file_changes::operations::INCOMPLETE);
                    }
                    // Pi's model still gets its launch receipt and steering message.
                    // The display and file history settle only once, after the job
                    // has closed its pipes (including an intentional /bg stop).
                    let terminal = event["type"] == "pi_n_bash_result";
                    if (terminal || allow_background) && !background.project(event) {
                        continue;
                    }
                    if terminal && event["toolName"] == "bash" {
                        if let (Some(bridge), Some(id)) =
                            (file_evidence.as_mut(), event["toolCallId"].as_str())
                        {
                            bridge.finish_background(id);
                        }
                    }
                    if let Some(bridge) = file_evidence.as_mut() {
                        bridge.insert_result(event);
                    }
                    feedback_input::project_event(event);
                    if !tool_output.project(event) {
                        continue;
                    }
                    if let Some(clock) = &mut timing {
                        clock.observe(event);
                    }
                }
                if let Some(object) = event.as_mut().and_then(Value::as_object_mut) {
                    object.insert("piNReceivedAt".into(), crate::model::now().into());
                }
                if let Some(event) = event {
                    output_buffer.push(event, &mut *on_output)?;
                } else {
                    output_buffer.flush(&mut *on_output)?;
                    on_output(format!("{line}\n"));
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                if child
                    .try_wait()
                    .map_err(|error| error.to_string())?
                    .is_some()
                {
                    break;
                }
                // A child may close its pipes and keep running. Keep the deadline
                // active instead of blocking indefinitely in wait().
                thread::sleep(Duration::from_millis(10));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if exited_at.is_none()
                    && child
                        .try_wait()
                        .map_err(|error| error.to_string())?
                        .is_some()
                {
                    exited_at = Some(Instant::now());
                }
                if exited_at.is_some_and(|time| time.elapsed() > Duration::from_secs(2)) {
                    break;
                }
            }
        }
    }
    // On a lost RPC owner, preserve changes already visible on disk. There
    // is no acknowledgement that the command finished, so this is partial
    // evidence and cannot establish an exit code or a successful execution.
    let mut lost_jobs = false;
    for (id, tool) in background.interrupted() {
        lost_jobs = true;
        let mut end = serde_json::json!({
            "type":"tool_execution_end", "toolName":tool, "toolCallId":id,
            "isError":true, "piNReceivedAt":crate::model::now(),
            "result":{"details":{"backgroundStatus":"stopped"},
                "content":[{"type":"text","text":"Background job interrupted before reporting its result."}]}
        });
        if let Some(bridge) = file_evidence.as_mut().filter(|_| tool == "bash") {
            bridge.finish_background(id);
            bridge.insert_result(&mut end);
        }
        // A lost script can have outstanding file writes in nested tools.
        end[crate::file_changes::operations::INCOMPLETE] = true.into();
        output_buffer.push(end, &mut *on_output)?;
    }
    // Includes timeout/EOF paths without a final message: never lose the last
    // buffered thinking/text suffix, even if the child did not settle.
    output_buffer.flush(&mut *on_output)?;
    if let Some(clock) = timing {
        let first_text_delta = clock.first_text_ms;
        eprintln!("[Pi^n] [Turn] role={} first_model_delta_ms={first_delta:?} first_text_delta_ms={first_text_delta:?} pipe_peak_bytes={} pid={} stage={}", request.role.name(), channels.receiver.peak_bytes(), child.id(), binding.stage);
    }
    if storage_failed {
        agent_error = Some(ExecutionFailure::new(
            FailureKind::Persistence,
            "Pi could not save the background job result",
        ));
    } else if delivery_failed {
        agent_error = Some("Pi could not deliver the background job result".into());
    } else if !timed_out && agent_error.is_none() && (lost_jobs || background.holds_rpc(false)) {
        // An earlier successful answer must not mask a lost job or wake-up.
        agent_error = Some("Pi exited before background jobs finished".into());
    }
    Ok(TurnOutcome {
        final_text,
        agent_error,
        input_error,
        timed_out,
        settled: turn.settled(),
        allow_lru,
        stderr_tail,
        stderr_lines,
        raw_stdout_lines,
        first_output_ms,
    })
}

pub(super) const PROCESS_FAILURE_TAIL_BYTES: usize = 8 * 1024;
pub(super) const PROCESS_FAILURE_TAIL_LINES: usize = 64;

fn diagnostic_suffix(line: &str) -> &str {
    &line[line.ceil_char_boundary(line.len().saturating_sub(PROCESS_FAILURE_TAIL_BYTES))..]
}

fn remember_diagnostic(lines: &mut Vec<String>, line: &str) {
    if lines.len() >= 2 * PROCESS_FAILURE_TAIL_LINES {
        lines.drain(..PROCESS_FAILURE_TAIL_LINES);
    }
    lines.push(diagnostic_suffix(line).to_owned());
}

/// Runtime/version trailers are not the failure cause. Keep a bounded context
/// block instead of reporting just the final line of an uncaught exception.
pub(super) fn process_failure_tail(lines: &[String]) -> String {
    let mut tail = Vec::new();
    let mut bytes = 0;
    for line in lines
        .iter()
        .rev()
        .map(|line| line.trim())
        .filter(|line| !line.is_empty())
        .take(PROCESS_FAILURE_TAIL_LINES)
    {
        let separator = usize::from(!tail.is_empty());
        let available = PROCESS_FAILURE_TAIL_BYTES.saturating_sub(bytes + separator);
        if available == 0 {
            break;
        }
        let mut start = line.len().saturating_sub(available);
        while !line.is_char_boundary(start) {
            start += 1;
        }
        if start < line.len() {
            tail.push(&line[start..]);
            bytes += separator + line.len() - start;
        }
        if start > 0 {
            break;
        }
    }
    tail.reverse();
    tail.join("\n")
}

/// Commit a finished turn: park a warm Serial shell, retain source Planner
/// services after its worker exits, or reclaim the process boundary.
#[allow(clippy::too_many_arguments)]
pub(super) fn finish_turn(
    request: &PiRequest<'_>,
    on_output: &mut impl FnMut(String),
    timeout: Option<Duration>,
    started: Instant,
    mut child: std::process::Child,
    process_tree: process_control::ProcessTree,
    mut channels: SessionChannels,
    rpc_guard: Option<NodeRpcGuard>,
    outcome: TurnOutcome,
    managed: bool,
    source_role: bool,
    resource_generation: u64,
    operation: Option<&process_control::OperationControl>,
) -> Result<String, ExecutionFailure> {
    let phase = request.role.name();
    let config = request.config;
    let _ = config;
    let _ = resource_generation;
    drop(rpc_guard);
    let settled_response =
        outcome.settled && outcome.agent_error.is_none() && !outcome.final_text.trim().is_empty();
    // A Serial (source-native) conversation stays resident: park the whole shell
    // instead of terminating it, so the next turn reuses it and any service it
    // started survives. Graph node agents are reclaimed below as before.
    #[cfg(not(feature = "fixture"))]
    if source_role
        && request.role == PiRole::NodeAgent
        && request.session_id.is_some()
        && settled_response
        && process_control::check_current_owner_stop().is_ok()
        && matches!(child.try_wait(), Ok(None))
    {
        let stale_resources = resource_generation != current_resource_generation()
            || host::requires_fresh_binding(request);
        if let Some(key) = serial_linger_key(request).filter(|key| {
            if stale_resources {
                return true;
            }
            let linger_owner = format!("linger:{}:{}", config.repository, key.session_id);
            process_control::reassign_owner(&process_tree, &linger_owner).is_ok()
        }) {
            let owner = process_control::current_owner().unwrap_or_default();
            let run_id = owner.split(":node:").next().unwrap_or(&owner).to_string();
            // If extensions or auth changed while this turn was running, do not
            // park the stale agent shell: close only the agent while preserving
            // any background services it started.
            if stale_resources {
                on_output(format!(
                    "{}\n",
                    serde_json::json!({"type":"pi_n_process_exited", "pid":child.id(), "code":null, "success":true, "timedOut":false, "parked":false, "phase":phase, "elapsedMs":started.elapsed().as_millis(), "firstOutputMs":outcome.first_output_ms, "timestamp":crate::model::now()})
                ));
                process_prewarm::warm_direct();
                reclaim_agent_preserving_services(child, process_tree, channels, &run_id);
                return Ok(outcome.final_text);
            }
            // Drain stdout/stderr directly into the void while parked so long-
            // lived background dev servers cannot grow the channel unboundedly.
            channels.parked.store(true, Ordering::Release);
            while channels.receiver.try_recv().is_ok() {}
            on_output(format!(
                "{}\n",
                serde_json::json!({"type":"pi_n_process_exited", "pid":child.id(), "code":null, "success":true, "timedOut":false, "parked":true, "phase":phase, "elapsedMs":started.elapsed().as_millis(), "firstOutputMs":outcome.first_output_ms, "timestamp":crate::model::now()})
            ));
            on_output(format!(
                "{}\n",
                serde_json::json!({"type":"pi_n_session_parked", "pid":child.id(), "sessionId":request.session_id, "cwd":request.cwd, "runId":run_id, "timestamp":crate::model::now()})
            ));
            // Keep the unbound prewarm slot warm for the next *different* session.
            process_prewarm::warm_direct();
            lingering_pool().park(
                key,
                run_id.clone(),
                ParkedSerial {
                    child,
                    tree: process_tree.clone(),
                    channels,
                    selection: serial_selection(request),
                    resource_generation,
                    allow_lru: outcome.allow_lru,
                    run_id,
                },
            );
            return Ok(outcome.final_text);
        }
    }
    // A source Planner has a per-turn RPC binding. A settled Direct agent can
    // also exit on its own before parking. Neither should take a server with it.
    let retain_services = source_role
        && !managed
        && settled_response
        && request.session_id.is_some()
        && (request.role == PiRole::Planner
            || (request.role == PiRole::NodeAgent
                && request_agent_kind(request) == Some("serial")));
    // Close input and bound the wait for an extension/MCP ignoring stdin EOF.
    let _ = source_role;
    // No more events can be consumed. Unblock a saturated pipe reader before
    // waiting for EOF, including a retained Planner service's inherited pipe.
    channels.parked.store(true, Ordering::Release);
    drop(channels.receiver);
    drop(channels.rpc_sender.take());
    let wait_deadline = Instant::now() + Duration::from_secs(5);
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
            break status;
        }
        if Instant::now() >= wait_deadline {
            // If EOF stalls, avoid killing the services handed off below.
            if !retain_services {
                process_tree.terminate();
            }
            let _ = child.kill();
            break child.wait().map_err(|error| error.to_string())?;
        }
        thread::sleep(Duration::from_millis(10));
    };
    let interruption = process_tree.interruption_kind(operation, status);
    let mut input_error = outcome.input_error;
    while let Ok(Err(error)) = channels.input_receiver.try_recv() {
        if input_error.is_none() {
            input_error = Some(error);
        }
    }
    #[cfg(not(feature = "fixture"))]
    if source_role {
        process_prewarm::request_for_turn(request, true);
    }
    let input_broken_pipe_on_success = input_error.as_ref().is_some_and(|error| {
        error.kind() == std::io::ErrorKind::BrokenPipe
            && (status.success() || settled_response)
            && !outcome.final_text.trim().is_empty()
    });
    let drain_grace = if outcome.timed_out
        || outcome.agent_error.is_some()
        || (!status.success() && !settled_response)
    {
        Duration::ZERO
    } else {
        process_control::HANDOFF_DRAIN_GRACE
    };
    if managed {
        process_tree.drain_for_handoff(drain_grace)?;
    }
    process_tree.mark_reaped_if_empty();
    on_output(format!(
        "{}\n",
        serde_json::json!({"type":"pi_n_process_exited", "pid":child.id(), "code":status.code(), "success":status.success() && !outcome.timed_out && (input_error.is_none() || input_broken_pipe_on_success), "timedOut":outcome.timed_out, "phase":phase, "elapsedMs":started.elapsed().as_millis(), "firstOutputMs":outcome.first_output_ms, "timestamp":crate::model::now()})
    ));
    if outcome.timed_out {
        return Err(format!(
            "{phase} timed out after {} seconds",
            timeout.expect("timed out with a deadline").as_secs_f64()
        )
        .into());
    }
    if let Some(error) = outcome.agent_error {
        return Err(error);
    }
    if !status.success() && !settled_response {
        let mut stderr_summary = process_failure_tail(&outcome.stderr_lines);
        if stderr_summary.is_empty() {
            stderr_summary = process_failure_tail(std::slice::from_ref(&outcome.stderr_tail));
        }
        let tail = if !stderr_summary.is_empty() {
            stderr_summary
        } else {
            process_failure_tail(&outcome.raw_stdout_lines)
        };
        let message = if tail.is_empty() {
            format!("Pi exited with {status}")
        } else {
            format!("Pi exited with {status}: {tail}")
        };
        return Err(match interruption {
            Some(kind) => ExecutionFailure::new(kind, message),
            None => ExecutionFailure::provider(message),
        });
    }
    if !status.success() {
        on_output(format!(
            "[stderr] {phase} exited with {status} after the turn settled; keeping the completed response.\n"
        ));
    }
    if let Some(error) = input_error {
        if !input_broken_pipe_on_success {
            return Err(format!("Cannot send task to {phase}: {error}").into());
        }
    }
    if outcome.final_text.trim().is_empty() {
        return Err(
            "Pi returned no final assistant text; check model authentication and CLI compatibility"
                .into(),
        );
    }
    #[cfg(not(feature = "fixture"))]
    if retain_services && retain_source_services(request, &process_tree) {
        eprintln!("[Pi^n] Retaining source {phase} background processes");
    }
    Ok(outcome.final_text)
}
