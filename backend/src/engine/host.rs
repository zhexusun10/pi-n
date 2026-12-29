//! One admission boundary for cold, prewarmed, promoted and resident Pi hosts.
use super::*;
use crate::byte_channel;

#[cfg(not(feature = "fixture"))]
mod parked;
#[cfg(not(feature = "fixture"))]
pub(super) use parked::{Forwarding, ParkedHost};

type Frame = (bool, String);
pub(super) type Pipe = byte_channel::Receiver<Frame>;

pub(super) fn pipe() -> (byte_channel::Sender<Frame>, Pipe) {
    byte_channel::channel(256, 4 * 1024 * 1024)
}

#[cfg(not(feature = "fixture"))]
pub(super) fn requires_fresh_binding(request: &PiRequest<'_>) -> bool {
    matches!(request.task, ExecutionInput::Continue | ExecutionInput::Feedback { .. })
        || request.binding.feedback_source
}

/// Once a launch strategy has bound a session there is only one execution and
/// teardown path. ChildReaper owns even a resumed process until settlement.
pub(super) struct AgentHost {
    pub(super) child: ChildReaper,
    pub(super) channels: SessionChannels,
    pub(super) resource_generation: u64,
    #[cfg(not(feature = "fixture"))]
    pub(super) source: Option<resident::SourceTurn>,
    pub(super) managed: bool,
}

pub(super) struct TurnBinding {
    pub(super) guard: Option<NodeRpcGuard>,
    pub(super) initial_id: String,
    pub(super) resuming: bool,
    pub(super) started: Instant,
    pub(super) launch_started: Instant,
    pub(super) stage: &'static str,
    pub(super) timeout: Option<Duration>,
}

impl AgentHost {
    pub(super) fn drive(
        mut self,
        request: &PiRequest<'_>,
        mut turn: TurnBinding,
        output: &mut impl FnMut(String),
        operation: Option<&process_control::OperationControl>,
    ) -> Result<String, ExecutionFailure> {
        if crate::trace_enabled() {
            eprintln!(
                "[Pi^n] [Launch] role={} stage={} agent_launch_ms={}",
                request.role.name(),
                turn.stage,
                turn.launch_started.elapsed().as_millis()
            );
        }
        if let (Some(run), Some(session)) = (&request.binding.run_id, request.session_id) {
            self.channels.display.bind(run, (request.role != PiRole::Planner).then_some(session));
        }
        // Local output/adapter failures must use the same ownership
        // settlement as model failures. Do not unwind through ChildReaper.
        let outcome = run_turn(request, &mut self, &mut turn, output)
            .unwrap_or_else(|error| turn::TurnOutcome {
                agent_error: Some(error.into()), ..Default::default()
            });
        let (child, tree) = self.child.into_parts();
        finish_turn(
            request,
            output,
            turn.timeout,
            turn.started,
            child,
            tree,
            self.channels,
            turn.guard,
            outcome,
            self.managed,
            #[cfg(not(feature = "fixture"))]
            self.source,
            self.resource_generation,
            operation,
        )
    }
}

#[cfg_attr(feature = "fixture", allow(dead_code))]
pub(super) enum InitialInput<'a> {
    Prompt,
    ReservedDirect(&'a str),
    Prepared,
}

/// Bind every launch strategy to this turn, never to a previous assignment
/// of the host. A Run or execution key can outlive any one RPC instance.
pub(super) fn start(
    request: &PiRequest<'_>,
    planner: Option<PlannerLaunch<'_>>,
    sender: mpsc::Sender<String>,
    pending: PendingRpcReplies,
    ui: Arc<Mutex<composer::CommandUi>>,
    initial_id: &str,
    initial: InitialInput<'_>,
) -> Result<NodeRpcGuard, String> {
    let (identity, run_id, revision_run_id) = if request.role == PiRole::Planner {
        let run = request.binding.run_id.as_deref();
        let revision = request.binding.planner.as_ref().and_then(|p| p.revision_run_id.as_deref());
        // Unscoped protocol probes may have only a session directory. They
        // must not become addressable by Run or acquire a planning attempt.
        let identity = match run {
            Some(run) => planner_rpc_id(run),
            None => planner_rpc_id(&request.session_dir.to_string_lossy()),
        };
        (identity, run.map(str::to_owned), revision.map(str::to_owned))
    } else {
        let execution = request.binding.execution_id.as_deref()
            .map(str::to_owned)
            .or_else(|| {
                request.session_dir.file_name().map(|name| name.to_string_lossy().into_owned())
            })
            .ok_or("Missing execution identity")?;
        if execution.starts_with("planner:") || planner.is_some() {
            return Err("Invalid execution identity".into());
        }
        (execution, None, None)
    };
    let rpc = NodeRpc {
        sender,
        pending,
        instance: uuid::Uuid::new_v4().to_string(),
        ui,
        run_id,
        execution_run_id: if request.role == PiRole::Planner {
            None
        } else {
            request.binding.run_id.clone()
        },
        planning_id: planner.as_ref().map(|p| p.id.to_owned()),
        revision_run_id,
    };

    // Build large image payloads before locking. Never publish the handle
    // before its opening prompt is in the FIFO.
    use crate::execution_contract::Command;
    let mut prompt = match initial {
        InitialInput::Prompt => serde_json::json!({"type":"prompt","message":mailbox::rpc_prompt(request.task)}),
        InitialInput::ReservedDirect(reservation_id) => {
            let ExecutionInput::NodeTurn { text, literal_slash, turn_id } = request.task else {
                return Err("A reserved Direct input requires a node turn".into());
            };
            if request.binding.agent_kind != Some(AgentKind::Serial) {
                return Err("A Direct reservation cannot be moved to another role".into());
            }
            Command::ReservedNodeTurn { reservation_id, text, literal: literal_slash, turn_id }.command()
        }
        InitialInput::Prepared => {
            let turn_id = match request.task {
                ExecutionInput::NodeTurn { turn_id, .. } | ExecutionInput::PlannerTurn { turn_id, .. } => Some(turn_id),
                _ => return Err("A prepared input requires a bound user turn".into()),
            };
            Command::ResidentOpening { accept: true, turn_id }.command()
        }
    };
    prompt["id"] = initial_id.into();
    if let Some(images) = request.images.filter(|items| !matches!(initial, InitialInput::Prepared) && !items.is_empty()) {
        prompt["images"] = crate::model::ImageAttachment::rpc_payload(images);
    }
    let command = prompt.to_string();
    let mut registry = rpc_registry()?;
    if registry.contains_key(&identity) {
        return Err("Pi session already has an active RPC owner".into());
    }
    rpc.sender
        .send(command)
        .map_err(|_| "Pi RPC input closed before initial prompt")?;
    if let Some(planner) = planner {
        *planner.dispatched = true;
    }
    registry.insert(identity.clone(), Arc::new(rpc));
    Ok(NodeRpcGuard(identity))
}

/// Registration and shutdown share the registry -> pending lock order.
pub(super) fn release_if_idle(
    guard: &mut Option<NodeRpcGuard>,
    channels: &SessionChannels,
) -> bool {
    let mut registry = NODE_RPC
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(pending) = &channels.rpc_pending {
        let mut pending = pending.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        pending.retain(|_, entry| entry.expires_at.is_none_or(|deadline| now < deadline));
        if !pending.is_empty() {
            return false;
        }
    }
    if let Some(guard) = guard.take() {
        registry.remove(&guard.0);
        guard.disarm();
    }
    true
}

struct BackgroundJob {
    job_id: String,
    tool: &'static str,
    done: bool,
}

/// Pi can be idle while a background command still owns the next turn. Keep
/// the same RPC registration and output reader through that idle interval and
/// through preflight of the triggered turn, not just through process exit.
#[derive(Default)]
pub(super) struct BackgroundJobs {
    pub(super) active: bool,
    pub(super) waking: bool,
    // Keep completed IDs too. A slow tool_result hook can emit the launch
    // receipt after the command has already reported its final result.
    reported: std::collections::BTreeMap<String, BackgroundJob>,
    notice: Option<crate::activity::ActivityGuard>,
}

impl BackgroundJobs {
    pub(super) fn holds_rpc(&self, failed: bool) -> bool {
        // Failed turns shut down remaining commands, but never detach in the
        // middle of an already requested wake, even if the prior turn failed.
        self.waking || (self.active && !failed)
    }

    // Project each registration once, even if Pi repeats the absolute job count.
    pub(super) fn update<'a>(&mut self, event: &'a Value) -> Option<(&'a str, &'static str)> {
        self.active = event["pending"].as_u64()? != 0;
        self.waking = event["waking"] == true;
        let id = event["toolCallId"].as_str()?;
        if !self.active || id.is_empty() || self.owns(id) {
            return None;
        }
        let tool = match event["toolName"].as_str()? {
            "bash" => "bash",
            "codemode" => "codemode",
            _ => return None,
        };
        let job_id = event["jobId"]
            .as_str()
            .filter(|id| !id.is_empty())?
            .to_owned();
        self.reported.insert(
            id.to_owned(),
            BackgroundJob {
                tool,
                job_id,
                done: false,
            },
        );
        Some((id, tool))
    }

    pub(super) fn owns(&self, id: &str) -> bool {
        self.reported.contains_key(id)
    }

    pub(super) fn finish(&mut self, id: &str, job_id: &str, tool: &str) -> bool {
        let Some(job) = self.reported.get_mut(id) else {
            return false;
        };
        // Validate all three identities before consuming the terminal slot.
        job_id == job.job_id && tool == job.tool && !std::mem::replace(&mut job.done, true)
    }

    pub(super) fn interrupted(&self) -> impl Iterator<Item = (&str, &str)> {
        self.reported.iter().filter_map(|(id, job)| (!job.done).then_some((id.as_str(), job.tool)))
    }

    // Only an accepted terminal frame may close a file observation. Validate
    // the envelope and all identities before consuming its single delivery.
    pub(super) fn project(&mut self, event: &mut Value) -> bool {
        if event["type"] == "pi_n_bash_result" {
            let Some(end) = super::project_background_end(event) else {
                return false;
            };
            let (Some(id), Some(job), Some(tool)) = (
                end["toolCallId"].as_str(),
                end["jobId"].as_str(),
                end["toolName"].as_str(),
            ) else {
                return false;
            };
            if !self.finish(id, job, tool) {
                return false;
            }
            *event = end;
            return true;
        }
        // A hidden launch receipt still owns any nested usage snapshotted
        // at handoff. Publish just that charge, never another completion.
        if !self.is_intermediate(event) {
            return true;
        }
        let msg = &event["message"];
        if event["type"] == "message_end"
            && msg["role"] == "toolResult"
            && msg["toolName"] == "codemode"
            && msg["usage"].is_object()
        {
            *event = serde_json::json!({
                "type": "entry_appended",
                "entry": { "type": "usage", "kind": "codemode", "usage": msg["usage"] }
            });
            return true;
        }
        false
    }

    pub(super) fn is_intermediate(&mut self, event: &Value) -> bool {
        if event["type"] == "tool_execution_start" {
            if let Some(id) = event["toolCallId"].as_str() {
                if self.reported.get(id).is_some_and(|job| job.done) {
                    self.reported.remove(id);
                }
            }
            return false;
        }
        let receipt = |value: &Value| {
            self.reported.get(value["toolCallId"].as_str()?)
                .filter(|job| value["toolName"] == job.tool)
        };
        match event["type"].as_str() {
            // A script's launch keeps its nested calls alive across turns.
            // Never replace a terminal card with a late launch receipt.
            Some("tool_execution_end") => receipt(event).is_some_and(|job| {
                job.done || job.tool != "codemode" || event["result"]["details"]["backgroundStatus"] != "launched"
            }),
            Some("entry_appended") => matches!(
                event["entry"]["customType"].as_str(),
                Some("pi-n:background-stop" | "pi-n:background-result")
            ),
            Some("message_start" | "message_end" | "message") => {
                let msg = &event["message"];
                (msg["role"] == "toolResult" && receipt(msg).is_some())
                    || (msg["role"] == "custom"
                        && matches!(msg["customType"].as_str(), Some("bash-background-result" | "codemode-background-result"))
                        && msg["display"] == false)
            }
            _ => false,
        }
    }

    pub(super) fn show_wait(&mut self, request: &PiRequest<'_>, settled: bool) {
        // Keep the wait visible through wake preflight or quiet stop handoff.
        // Only a new turn (or teardown) ends an existing idle interval.
        if !settled {
            self.notice = None;
        } else if self.active && self.notice.is_none() {
            let Some(run) = request.binding.run_id.as_deref() else {
                return;
            };
            // Use the current attempt, not the original resident's session ID.
            let (kind, target) = if request.role == PiRole::Planner {
                ("planner_bash_wait", "")
            } else {
                let execution = request.binding.execution_id.as_deref().or(request.session_id);
                ("bash_wait", execution.unwrap_or_default())
            };
            self.notice = Some(crate::activity::ActivityGuard::begin(
                run,
                &format!("{kind}:{target}"),
                kind,
                target,
            ));
        }
    }
}

/// The handoff window is restarted by command-only extensions and cancelled by
/// a newly accepted turn. Pending requests are fenced separately by NODE_RPC.
#[derive(Default)]
pub(super) enum TurnState {
    #[default]
    Running,
    Settling(Instant),
}

impl TurnState {
    pub(super) fn settle(&mut self) {
        *self = Self::Settling(Instant::now());
    }
    pub(super) fn settled(&self) -> bool {
        matches!(self, Self::Settling(_))
    }
    pub(super) fn can_release(&self, waiting_for_stats: bool) -> bool {
        let Self::Settling(at) = self else {
            return false;
        };
        let handoff_ms = if waiting_for_stats { 1500 } else { 500 };
        at.elapsed() > Duration::from_millis(handoff_ms)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Config;

    fn request<'a>(config: &'a Config, execution: &str) -> PiRequest<'a> {
        PiRequest {
            role: PiRole::NodeAgent,
            config,
            cwd: Path::new("."),
            task: ExecutionInput::Text { text: "/initial", literal_slash: true },
            session_dir: Path::new("."),
            session_id: None,
            tools: None,
            binding: crate::engine::ExecutionBinding { execution_id: Some(execution.into()), ..Default::default() },
            thinking: None,
            extension: None,
            system_prompt: None,
            images: None,
        }
    }

    #[test]
    fn execution_contract_rejects_missing_continuation_before_creating_session() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("absent");
        let config: Config = serde_json::from_value(serde_json::json!({
            "repository":directory.path(), "model":"fake/model"
        })).unwrap();
        let mut input = request(&config, "attempt");
        input.role = PiRole::Planner;
        input.binding = Default::default();
        input.task = ExecutionInput::Continue;
        input.session_id = Some("11111111-1111-4111-8111-111111111111");
        input.session_dir = &path;
        input.cwd = directory.path();
        let error = run_pi(input, |_| panic!("cannot start an agent")).unwrap_err();
        assert!(error.contains("retained session"), "{error}");
        assert!(!path.exists());
    }

    #[test]
    fn planner_dispatch_requires_a_successfully_queued_prompt() {
        let config: Config = serde_json::from_value(serde_json::json!({
            "repository": ".", "model": "fake/model"
        })).unwrap();
        let run = uuid::Uuid::new_v4().to_string();
        let mut request = request(&config, &run);
        request.role = PiRole::Planner;
        request.binding = ExecutionBinding { run_id: Some(run), ..Default::default() };
        for connected in [false, true] {
            let (sender, receiver) = mpsc::channel();
            if !connected {
                drop(receiver);
            }
            let mut dispatched = false;
            let result = start(
                &request, Some(PlannerLaunch { id: "review", review: true, dispatched: &mut dispatched }),
                sender, Default::default(), Default::default(), "opening", InitialInput::Prompt,
            );
            assert_eq!(result.is_ok(), connected);
            assert_eq!(dispatched, connected);
        }
    }

    #[test]
    fn runtime_pipeline_initial_prompt_precedes_mailbox_and_rollback_releases_lease() {
        let config: Config =
            serde_json::from_value(serde_json::json!({"repository":".", "model":"fake/model"}))
                .unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let request = request(&config, &id);
        let (sender, receiver) = mpsc::channel();
        let pending = PendingRpcReplies::default();
        let open = |initial| start(
            &request, None, sender.clone(), pending.clone(), Default::default(), initial, InitialInput::Prompt,
        );
        let guard = open("opening").unwrap();
        assert!(open("duplicate").is_err());
        use crate::api_contract::StreamingBehavior;
        let lease = mailbox::Reservation::node(&id, "unsent", false, None, "one", StreamingBehavior::Steer)
            .unwrap();
        assert_eq!(pending.lock().unwrap().len(), 1);
        drop(lease); // failed SQLite transaction
        assert!(pending.lock().unwrap().is_empty());
        for (request_id, behavior) in [
            ("two", StreamingBehavior::default()),
            ("three", StreamingBehavior::FollowUp),
        ] {
            mailbox::Reservation::node(&id, "sent", false, None, request_id, behavior)
                .unwrap()
                .send()
                .unwrap();
        }
        let opening: Value = serde_json::from_str(&receiver.try_recv().unwrap()).unwrap();
        assert_eq!(opening["id"], "opening");
        let payload = opening["message"].as_str().unwrap().strip_prefix("\0pi-n-v1:").unwrap();
        assert_eq!(serde_json::from_str::<Value>(payload).unwrap(), serde_json::json!({
            "kind": "text", "text": "/initial", "literal": true
        }));
        for (request_id, behavior) in [("two", "steer"), ("three", "followUp")] {
            let frame: Value = serde_json::from_str(&receiver.try_recv().unwrap()).unwrap();
            assert_eq!(frame["id"], request_id);
            assert_eq!(frame["streamingBehavior"], behavior);
            let data = frame["message"].as_str().unwrap().strip_prefix("\0pi-n-v1:").unwrap();
            assert_eq!(serde_json::from_str::<Value>(data).unwrap(), serde_json::json!({
                "kind": "queue", "text": "sent", "literal": false, "requestId": request_id, "planner": false
            }));
        }
        let stale = mailbox::Reservation::node(&id, "stale", false, None, "four", StreamingBehavior::Steer)
            .unwrap();
        drop(guard);
        assert!(stale.send().is_err());
        assert!(receiver.try_recv().is_err());
    }

    #[test]
    fn execution_registration_rejects_planner_namespace_and_unscoped_probes() {
        let config: Config =
            serde_json::from_value(serde_json::json!({"repository":".", "model":"fake/model"}))
                .unwrap();
        let run = uuid::Uuid::new_v4().to_string();
        let id = planner_rpc_id(&run);
        let mut request = request(&config, &id);
        request.role = PiRole::Merger;
        request.session_dir = Path::new(&run);
        let (sender, receiver) = mpsc::channel();
        let open = |req: &PiRequest<'_>| start(
            req, None, sender.clone(), Default::default(), Default::default(), "opening", InitialInput::Prompt,
        );
        assert!(open(&request).is_err());
        assert!(receiver.try_recv().is_err());

        request.role = PiRole::Planner;
        request.binding = Default::default();
        let _guard = open(&request).unwrap();
        receiver.try_recv().unwrap();
        assert!(planner_registration(&run).unwrap().is_none());
        assert!(execution_registration(&id).unwrap().is_none());
        let instance = rpc_registry().unwrap()[&id].instance.clone();
        assert!(composer::start_request(
            &id, &instance, serde_json::json!({"type":"get_state"}),
        ).is_err());
        let forged = ExecutionRegistration { id, instance };
        assert!(mailbox::InputSlot::execution(&forged, "message").unwrap().is_none());
        assert!(receiver.try_recv().is_err());
    }
}
