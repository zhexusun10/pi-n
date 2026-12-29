use crate::{
    model::{Execution, ExecutionConfig, ExecutionFailure, FailureKind},
    process_control,
};
use serde_json::Value;
use std::{
    collections::HashMap,
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant},
};

#[cfg(not(feature = "fixture"))]
use std::process::Child;
#[cfg(any(test, not(feature = "fixture")))]
use std::process::Stdio;
#[cfg(not(feature = "fixture"))]
use crate::session_branch::{session_stamp, SessionStamp};

pub mod composer;
pub(crate) mod session_ui;
#[cfg(not(feature = "fixture"))]
pub(crate) mod home;
#[cfg(not(feature = "fixture"))]
pub(crate) mod idle;
mod cache_usage;
pub(crate) use cache_usage::register_cache_usage;
mod context_stats;
mod diagnostics;
mod host;
mod timing;
pub(crate) mod mailbox;
mod file_evidence;
pub use crate::execution_contract::ExecutionInput;
mod output_buffer;
mod source_write_gate;
mod tool_output;
mod pi_adapter;
#[cfg(all(test, feature = "fixture"))]
mod tool_outcome_contract;
pub(crate) use tool_output::{project_background_end, project_inherited_message};

#[cfg(not(feature = "fixture"))]
mod lingering;
#[cfg(not(feature = "fixture"))]
pub(crate) mod prewarm;
#[cfg(not(feature = "fixture"))]
mod process_prewarm;
#[cfg(not(feature = "fixture"))]
pub(crate) use process_prewarm::warm_direct;
mod resident;
#[cfg(not(feature = "fixture"))]
use prewarm::{Pool, ReadyProcess, Ticket, Worker};
pub use resident::{
    current_resource_generation, invalidate_runtime_resources, reap_idle_lingering,
    release_resident_processes, resident_process_status, stop_lingering, stop_lingering_for_run,
    stop_planner_services, stop_planner_services_for_run, BackgroundServiceStatus,
    ParkedAgentStatus, ResidentProcessStatus, ResidentReleaseResult, ResidentReleaseScope,
};
#[cfg(all(test, not(feature = "fixture")))]
pub(crate) use lingering::BEFORE_HOST_LOCK;
#[cfg(all(test, not(feature = "fixture")))]
pub(crate) use resident::{park_test_shell, planner_service_count_for_run};
#[cfg(not(feature = "fixture"))]
use resident::{
    claim_matching_serial, lingering_pool,
    serial_linger_key, serial_selection,
};
#[cfg(not(feature = "fixture"))]
use host::ParkedHost;
mod request;
pub use request::{AgentKind, ExecutionBinding, PiConfig, PiModelConfig, PiRequest, PiRole, PlannerBinding};
mod launch;
pub use launch::run_pi;
pub(crate) use launch::{run_pi_scoped, run_planner_turn};
#[cfg(not(feature = "fixture"))]
pub(crate) use launch::LaunchBinding;
pub(crate) use launch::bind_session_environment;
#[cfg(test)]
use launch::{remove_stray_blank_sessions, run_pi_inner};
#[cfg(all(test, feature = "fixture"))]
use launch::run_pi_with_timeout;
mod turn;
#[cfg(all(test, not(feature = "fixture")))]
use turn::TurnOutcome;
use turn::{finish_turn, run_turn};
#[cfg(test)]
use turn::{provider_failure, session_creation_warning};
#[cfg(not(feature = "fixture"))]
mod warming;
#[cfg(not(feature = "fixture"))]
use warming::{claim_warm_node, PREWARM_SHUTTING_DOWN};
#[cfg(all(test, not(feature = "fixture")))]
use warming::{node_key, startup_session_hash, NodeKey, WARM_NODE};
#[cfg(not(feature = "fixture"))]
pub use warming::{begin_planning_prewarm, invalidate_prepared_processes, invalidate_warm_node, stop_prewarm,
    warm_node, warm_planning_engines, warm_planning_engines_staggered};
#[cfg(not(feature = "fixture"))]
pub(crate) use warming::{set_compile_prewarm_enabled, warm_source_graph_node, with_compile_prewarm};

// A headless process is bound to one conversation and one trust/MCP policy.
// Only the Planner bootstrap consumes the client servers, never a node.
pub(crate) struct AcpCompilePolicy {
    pub trust_project: bool,
    pub planner_mcp: Option<String>,
    pub charges: Mutex<(crate::model::TokenUsage, f64)>,
}

impl AcpCompilePolicy {
    pub fn observe(&self, event: &Value) {
        use crate::transcript::{kind, metric, Kind, Metric};
        if !matches!(kind(event), Kind::MessageEnd | Kind::Entry) { return; }
        let usage = match metric(event) {
            Some(Metric::Assistant { usage: Some(u), .. } | Metric::Charge(u)) => u,
            _ => return,
        };
        if let Ok(mut charges) = self.charges.lock() {
            charges.0.accumulate(&crate::model::TokenUsage::from_message_usage(usage));
            charges.1 += usage["cost"]["total"].as_f64().unwrap_or_default().max(0.0);
        }
    }
}
pub(crate) static ACP_COMPILE: OnceLock<AcpCompilePolicy> = OnceLock::new();

struct PendingRpcReply {
    // A queue mutation needs the matching Pi command as well as its pipe ID.
    queue_command: Option<&'static str>,
    tx: Option<mpsc::Sender<Result<Value, String>>>,
    expires_at: Option<Instant>,
}

type RpcReplies = HashMap<Arc<str>, PendingRpcReply>;
type PendingRpcReplies = Arc<Mutex<RpcReplies>>;

/// A reservation pins idle handoff, not the pipe. Forced shutdown must
/// revoke unsent slots and close stdin even if a caller never returns.
struct RpcLease {
    rpc: std::sync::Weak<NodeRpc>,
    id: Arc<str>,
}

impl RpcLease {
    // A resumed host can reuse both its pending map and a request ID. Text
    // equality routes replies; only the original key owns enqueue and rollback.
    fn reply<'a>(&self, pending: &'a mut RpcReplies) -> Option<&'a mut PendingRpcReply> {
        let (id, _) = pending.get_key_value(&self.id)?;
        if !Arc::ptr_eq(id, &self.id) {
            return None;
        }
        pending.get_mut(&self.id)
    }

    fn rpc(&self) -> Result<Arc<NodeRpc>, String> {
        self.rpc.upgrade().ok_or_else(|| "Pi process ended before delivery".into())
    }

    fn enqueue(&self, command: String) -> Result<(), String> {
        let rpc = self.rpc()?;
        let mut pending = rpc.pending.lock().map_err(|e| e.to_string())?;
        let reply = self.reply(&mut pending).ok_or("Pi process ended before delivery")?;
        rpc.sender.send(command).map_err(|_| {
            if reply.tx.is_some() { "Pi RPC input closed" } else { "Node RPC input closed" }
        })?;
        if reply.tx.is_none() {
            // Only a committed, enqueued prompt starts the asynchronous deadline.
            reply.expires_at = Some(Instant::now() + mailbox::ACK_WINDOW);
        }
        Ok(())
    }
}

impl Drop for RpcLease {
    fn drop(&mut self) {
        let Some(rpc) = self.rpc.upgrade() else { return };
        let Ok(mut pending) = rpc.pending.lock() else { return };
        if self.reply(&mut pending).is_some_and(|reply| reply.expires_at.is_none()) {
            pending.remove(&self.id);
        }
    }
}

struct NodeRpc {
    sender: mpsc::Sender<String>,
    pending: PendingRpcReplies,
    instance: String,
    ui: Arc<Mutex<composer::CommandUi>>,
    planning_id: Option<String>,
    revision_run_id: Option<String>,
    run_id: Option<String>,
    // Execution IDs alone are not Run capabilities. Keep this independent
    // of the Planner-only Run and revision fields used by role checks.
    execution_run_id: Option<String>,
}
type RpcRegistry = HashMap<String, Arc<NodeRpc>>;
static NODE_RPC: OnceLock<Mutex<RpcRegistry>> = OnceLock::new();

fn rpc_registry() -> Result<std::sync::MutexGuard<'static, RpcRegistry>, String> {
    NODE_RPC.get_or_init(Default::default).lock().map_err(|e| e.to_string())
}

impl NodeRpc {
    fn is_execution(&self, id: &str) -> bool {
        !id.starts_with("planner:")
            && self.run_id.is_none()
            && self.planning_id.is_none()
            && self.revision_run_id.is_none()
    }

    fn is_scoped_planner(&self, id: &str) -> bool {
        self.planning_id.as_deref().is_some_and(|plan| !plan.trim().is_empty())
            && self.run_id.as_deref().is_some_and(|run| id.strip_prefix("planner:") == Some(run))
    }
}

// Registrations are snapshots, not leases. The same durable ID can be
// admitted again before the caller controls the process or commits input.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ExecutionRegistration {
    pub(crate) id: String,
    pub(crate) instance: String,
}

impl ExecutionRegistration {
    pub(crate) fn interrupt_then<T>(
        &self,
        work: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        composer::interrupt_bound(RpcTarget::Execution(self), work)
    }
}

// A copied history can name an execution whose pipe belongs to another
// Run. Check its live binding before returning the immutable instance
// used by every subsequent reservation (including abort and catalog).
pub(crate) fn execution_in_run(run: &str, id: &str) -> Result<Option<ExecutionRegistration>, String> {
    find_execution(id, |rpc| rpc.execution_run_id.as_deref() == Some(run))
}

#[cfg(test)]
fn execution_registration(id: &str) -> Result<Option<ExecutionRegistration>, String> {
    find_execution(id, |_| true)
}

fn find_execution(id: &str, accepts: impl FnOnce(&NodeRpc) -> bool) -> Result<Option<ExecutionRegistration>, String> {
    Ok(rpc_registry()?
        .get(id)
        .filter(|rpc| rpc.is_execution(id) && accepts(rpc))
        .map(|rpc| ExecutionRegistration { id: id.into(), instance: rpc.instance.clone() }))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PlannerRegistration {
    pub(crate) id: String,
    pub(crate) instance: String,
    pub(crate) planning_id: Option<String>,
    pub(crate) revision_run_id: Option<String>,
}

impl PlannerRegistration {
    pub(crate) fn interrupt_then<T>(
        &self,
        work: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        composer::interrupt_bound(RpcTarget::Planner(self), work)
    }
}

fn planner_rpc_id(run: &str) -> String {
    format!("planner:{run}")
}

/// An absent registration is a normal race with Planner shutdown, not an RPC failure.
pub(crate) fn planner_registration(run: &str) -> Result<Option<PlannerRegistration>, String> {
    let id = planner_rpc_id(run);
    Ok(rpc_registry()?
        .get(&id)
        .filter(|rpc| rpc.run_id.as_deref() == Some(run))
        .map(|rpc| PlannerRegistration {
            id,
            instance: rpc.instance.clone(),
            planning_id: rpc.planning_id.clone(),
            revision_run_id: rpc.revision_run_id.clone(),
        }))
}

#[derive(Clone, Copy)]
enum RpcTarget<'a> {
    Execution(&'a ExecutionRegistration),
    Planner(&'a PlannerRegistration),
    Session { id: &'a str, instance: &'a str },
    Queue { run: &'a str, id: &'a str, instance: &'a str, command: &'static str },
}

impl RpcTarget<'_> {
    fn lookup(self, registry: &RpcRegistry) -> Result<Option<&Arc<NodeRpc>>, String> {
        let (id, instance) = match self {
            Self::Execution(bound) => (bound.id.as_str(), bound.instance.as_str()),
            Self::Planner(bound) => (bound.id.as_str(), bound.instance.as_str()),
            Self::Session { id, instance } | Self::Queue { id, instance, .. } => (id, instance),
        };
        let Some(rpc) = registry.get(id) else {
            return Ok(None);
        };
        if rpc.instance != instance {
            return match self {
                Self::Session { .. } => Err("Pi session changed; reopen the command menu".into()),
                _ => Ok(None),
            };
        }
        let matches = match self {
            Self::Execution(_) => rpc.is_execution(id),
            Self::Planner(bound) => rpc.is_scoped_planner(id)
                && bound.planning_id == rpc.planning_id
                && bound.revision_run_id == rpc.revision_run_id,
            Self::Queue { run, .. } => {
                (rpc.is_execution(id) && rpc.execution_run_id.as_deref() == Some(run))
                    || (rpc.is_scoped_planner(id) && rpc.run_id.as_deref() == Some(run))
            }
            Self::Session { .. } => rpc.is_execution(id) || rpc.is_scoped_planner(id),
        };
        Ok(matches.then_some(rpc))
    }

    /// Match and reserve under the same registry -> pending locks as idle release.
    fn reserve(
        self,
        id: &str,
        tx: Option<mpsc::Sender<Result<Value, String>>>,
    ) -> Result<Option<RpcLease>, String> {
        let registry = rpc_registry()?;
        let Some(rpc) = self.lookup(&registry)? else {
            return Ok(None);
        };
        let mut pending = rpc.pending.lock().map_err(|e| e.to_string())?;
        let id: Arc<str> = id.into();
        let std::collections::hash_map::Entry::Vacant(entry) = pending.entry(id.clone()) else {
            return Err("Duplicate pending Pi command".into());
        };
        let queue_command = match self {
            Self::Queue { command, .. } => Some(command),
            _ => None,
        };
        entry.insert(PendingRpcReply { queue_command, tx, expires_at: None });
        Ok(Some(RpcLease { rpc: Arc::downgrade(rpc), id }))
    }
}

#[cfg(all(test, feature = "fixture"))]
fn planner_revision_run_id_for_run(run_id: &str) -> Result<Option<String>, String> {
    planner_registration(run_id)?
        .map(|planner| planner.revision_run_id)
        .ok_or_else(|| "Planner is no longer accepting messages".into())
}

// Protocol probes send plain input, not the durable queue envelope.
#[cfg(all(test, feature = "fixture"))]
fn steer_planner_for_run(
    run_id: &str,
    planning_id: &str,
    instruction: &str,
    images: Option<Vec<crate::model::ImageAttachment>>,
) -> Result<(), String> {
    let planner = planner_registration(run_id)?
        .filter(|rpc| rpc.planning_id.as_deref() == Some(planning_id))
        .ok_or("Planner is no longer accepting messages")?;
    send_steer(RpcTarget::Planner(&planner), instruction, images, true)
}

// Plain, instance-free protocol probes are not a live input API.
#[cfg(all(test, feature = "fixture"))]
pub fn steer(
    execution_id: &str,
    instruction: &str,
    images: Option<Vec<crate::model::ImageAttachment>>,
) -> Result<(), String> {
    let bound = execution_registration(execution_id)?
        .ok_or("Node execution is no longer accepting messages")?;
    send_steer(RpcTarget::Execution(&bound), instruction, images, true)
}

#[cfg(all(test, feature = "fixture"))]
pub fn steer_nowait(
    execution_id: &str,
    instruction: &str,
    images: Option<Vec<crate::model::ImageAttachment>>,
) -> Result<(), String> {
    let bound = execution_registration(execution_id)?
        .ok_or("Node execution is no longer accepting messages")?;
    send_steer(RpcTarget::Execution(&bound), instruction, images, false)
}

#[cfg(test)]
pub fn steer_node_with_id(
    execution_id: &str,
    instruction: &str,
    images: Option<Vec<crate::model::ImageAttachment>>,
    request_id: &str,
) -> Result<(), String> {
    mailbox::Reservation::node(
        execution_id, instruction, false, images.as_deref(), request_id, Default::default(),
    )?.send()
}

#[cfg(all(test, feature = "fixture"))]
fn send_steer(
    target: RpcTarget<'_>,
    instruction: &str,
    images: Option<Vec<crate::model::ImageAttachment>>,
    acknowledge: bool,
) -> Result<(), String> {
    let id = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = mpsc::channel();
    let slot = mailbox::InputSlot::claim(target, &id, acknowledge.then_some(tx))?
        .ok_or("Node execution is no longer accepting messages")?;
    let message = mailbox::rpc_prompt(instruction.into());
    let prompt = slot.prompt(&message, images.as_deref(), Default::default());
    if acknowledge {
        prompt.wait(rx)
    } else {
        prompt.send()
    }
}

struct NodeRpcGuard(String);
impl NodeRpcGuard {
    fn disarm(mut self) {
        self.0.clear();
    }
}
impl Drop for NodeRpcGuard {
    fn drop(&mut self) {
        if self.0.is_empty() {
            return;
        }
        let replies = {
            let mut registry = NODE_RPC
                .get_or_init(Default::default)
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let Some(rpc) = registry.remove(&self.0) else { return };
            let mut pending = rpc.pending.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut *pending)
        };
        for reply in replies.into_values() {
            if let Some(tx) = reply.tx {
                let _ = tx.send(Err("Pi process ended before acknowledging the request".into()));
            }
        }
    }
}

/// Ensures a spawned child is terminated and reaped if an early `?` error
/// unwinds `run_pi_with_timeout` before `finish_turn` takes ownership.
struct ChildReaper {
    child: Option<std::process::Child>,
    tree: process_control::ProcessTree,
    // Only a new RPC host holds priority. The first handshake/turn takes
    // this guard. A reader thread cannot pin it via an inherited pipe.
    #[cfg(not(feature = "fixture"))]
    startup: Option<prewarm::imports::Import<'static>>,
}

impl ChildReaper {
    fn new(child: std::process::Child, tree: process_control::ProcessTree) -> Self {
        Self {
            child: Some(child),
            tree,
            #[cfg(not(feature = "fixture"))]
            startup: None,
        }
    }

    fn as_mut(&mut self) -> &mut std::process::Child {
        self.child.as_mut().expect("child still owned")
    }

    fn parts(&mut self) -> (&mut std::process::Child, &process_control::ProcessTree) {
        (self.child.as_mut().expect("child still owned"), &self.tree)
    }

    fn into_parts(mut self) -> (std::process::Child, process_control::ProcessTree) {
        (self.child.take().expect("child still owned"), self.tree.clone())
    }
}

impl Drop for ChildReaper {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            self.tree.terminate();
            let _ = child.wait();
            self.tree.mark_reaped_if_empty();
        }
    }
}

struct ProcessGuard(process_control::ProcessTree);

impl Drop for ProcessGuard {
    fn drop(&mut self) {
        // Terminate only when this guard is the last owner of the boundary. A
        // held service keeps a clone, and its Job/process group must stay open
        // so the service survives the node agent's exit.
        if self.0.strong_count() <= 1 {
            self.0.terminate();
        }
    }
}

pub fn terminate_all() {
    process_control::terminate_all();
}

pub fn terminate_run(run_id: &str) {
    process_control::terminate_owner(run_id);
}

pub fn terminate_node(run_id: &str, node: &str) {
    process_control::terminate_node(run_id, node);
}

/// Cancel only the active Planner turn. A stopped planning owner
/// also rejects a process that reaches registration after the request.
pub fn stop_planning(run_id: &str) -> Result<(), String> {
    process_control::stop_attempt(&process_control::planning_owner(run_id))
}

pub fn clean_model_error(error: &str) -> String {
    let trimmed = error.trim();
    if let Some((code, rest)) = trimmed.split_once(':') {
        let rest = rest.trim();
        let code_clean = code.trim();
        if !code_clean.contains('{') && !code_clean.contains('"') {
            if let Ok(value) = serde_json::from_str::<Value>(rest) {
                let extracted = value.get("message").and_then(|m| m.as_str()).or_else(|| {
                    value.get("error").and_then(|e| {
                        e.get("message")
                            .and_then(|m| m.as_str())
                            .or_else(|| e.as_str())
                    })
                });
                if let Some(msg) = extracted {
                    return format!("{}: {}", code_clean, msg.trim());
                }
            }
        }
    }
    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
        let extracted = value.get("message").and_then(|m| m.as_str()).or_else(|| {
            value.get("error").and_then(|e| {
                e.get("message")
                    .and_then(|m| m.as_str())
                    .or_else(|| e.as_str())
            })
        });
        if let Some(msg) = extracted {
            return msg.trim().to_string();
        }
    }
    trimmed.to_string()
}

// A command may delegate after its RPC acknowledgement. Keep observing
// that one-shot input and the session display while output delivery sleeps.
#[derive(Clone, Default)]
struct SessionObserver {
    display: session_ui::View,
    #[cfg(not(feature = "fixture"))]
    opening: idle::Listener,
}
impl SessionObserver {
    fn observe(&self, text: &str) -> bool {
        #[cfg(not(feature = "fixture"))]
        if self.opening.observe(text) { return true; }
        self.display.upgrade().is_some_and(|ui| ui.observe(text))
    }
}

fn observe_stdout(
    stdout: impl Read + Send + 'static,
    sender: crate::byte_channel::Sender<(bool, String)>,
    parked: Arc<AtomicBool>,
    keep_draining: bool,
    usage_owner: Option<cache_usage::Owner>,
    observer: SessionObserver,
) {
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        for line in reader.by_ref().lines() {
            let text = line.unwrap_or_else(|error| error.to_string());
            if observer.observe(&text)
                || usage_owner.as_ref().is_some_and(|owner| owner.observe(&text))
                || parked.load(Ordering::Acquire)
            {
                continue;
            }
            if sender.send((false, text)).is_err() {
                break;
            }
        }
        if let Some(ui) = observer.display.upgrade() {
            ui.clear();
        }
        // Held Planner services inherit these pipes. Keep consuming after the
        // turn's receiver closes so logging cannot kill them with a broken pipe.
        if keep_draining {
            let _ = std::io::copy(&mut reader, &mut std::io::sink());
        }
    });
}

fn process_output_channels(
    stdout: impl Read + Send + 'static,
    stderr: impl Read + Send + 'static,
    parked: Arc<AtomicBool>,
    keep_draining: bool,
    usage_owner: Option<cache_usage::Owner>,
    observer: SessionObserver,
) -> host::Pipe {
    let (sender, receiver) = host::pipe();
    observe_stdout(stdout, sender.clone(), parked.clone(), keep_draining, usage_owner, observer);
    thread::spawn(move || {
        let mut reader = BufReader::new(stderr);
        for line in reader.by_ref().lines() {
            let text = line.unwrap_or_else(|error| error.to_string());
            if parked.load(Ordering::Acquire) {
                continue;
            }
            if sender.send((true, text)).is_err() {
                break;
            }
        }
        if keep_draining {
            let _ = std::io::copy(&mut reader, &mut std::io::sink());
        }
    });
    receiver
}

#[cfg(not(feature = "fixture"))]
fn process_output_channels_with_forwarder(
    stdout: impl Read + Send + 'static,
    stderr: prewarm::StderrForwarder,
    parked: Arc<AtomicBool>,
    keep_draining: bool,
    usage_owner: Option<cache_usage::Owner>,
    observer: SessionObserver,
) -> host::Pipe {
    let (sender, receiver) = host::pipe();
    stderr.attach_live(sender.clone(), Arc::clone(&parked));
    observe_stdout(stdout, sender, parked, keep_draining, usage_owner, observer);
    receiver
}

struct SessionChannels {
    receiver: host::Pipe,
    input_receiver: mpsc::Receiver<Result<(), std::io::Error>>,
    rpc_sender: Option<mpsc::Sender<String>>,
    rpc_pending: Option<PendingRpcReplies>,
    rpc_ui: Arc<Mutex<composer::CommandUi>>,
    display: Arc<session_ui::Display>,
    #[cfg(not(feature = "fixture"))]
    opening: idle::Listener,
    #[cfg_attr(feature = "fixture", allow(dead_code))]
    parked: Arc<AtomicBool>,
}

/// A malformed verdict is a protocol error, not a node failure: the runtime
/// synchronously pushes this repair turn into the node's own session before
/// giving up. Two repairs keep the protocol nudge bounded like the runtime's
/// feedback budget cap.
pub(crate) const FEEDBACK_REPAIR_PROMPT: &str =
    "Feedback Protocol Error: final line must be exactly <ACCEPT> or <FEEDBACK>.";
pub(crate) const EMPTY_FEEDBACK_REPAIR_PROMPT: &str = "Feedback cannot be empty.\nEnd your response with exactly one standalone final line:\n<ACCEPT>\nor\n<FEEDBACK>\nIf sending <FEEDBACK>, clearly describe the additional instruction for the target before the marker.";
pub(crate) const FEEDBACK_REPAIR_ATTEMPTS: usize = 2;

fn source_native_agent(
    role: PiRole,
    config: &dyn PiConfig,
    cwd: &Path,
    agent_kind: Option<AgentKind>,
) -> bool {
    role == PiRole::NodeAgent
        && config.environment().is_none()
        && agent_kind.is_some()
        && cwd.canonicalize().ok().is_some_and(|cwd| {
            Path::new(config.repository())
                .canonicalize()
                .ok()
                .is_some_and(|repository| crate::path_identity::same_path(&cwd, &repository))
        })
}

fn is_source_native_agent(request: &PiRequest<'_>) -> bool {
    source_native_agent(
        request.role,
        request.config,
        request.cwd,
        request.binding.agent_kind,
    )
}

/// Serial Agent and source-direct Graph Node Agent each use a source-native
/// shell. Keep them separate from Pi's shared NodeAgent model/settings role.
#[allow(clippy::too_many_arguments)]
pub fn execute(
    run_id: &str,
    config: &impl PiConfig,
    execution: &Execution,
    task: ExecutionInput<'_>,
    feedback_source: bool,
    agent_kind: AgentKind,
    resume_execution_id: Option<&str>,
    initial_recovery: bool,
    images: Option<&[crate::model::ImageAttachment]>,
    root: &Path,
    on_output: impl FnMut(String),
) -> Result<String, ExecutionFailure> {
    execute_bound(
        run_id, config, execution, task, feedback_source, agent_kind, None, resume_execution_id,
        initial_recovery, images, root, on_output,
        #[cfg(not(feature = "fixture"))] None,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn execute_bound(
    run_id: &str,
    config: &impl PiConfig,
    execution: &Execution,
    task: ExecutionInput<'_>,
    feedback_source: bool,
    agent_kind: AgentKind,
    isolated_workspaces_enabled: Option<bool>,
    resume_execution_id: Option<&str>,
    initial_recovery: bool,
    images: Option<&[crate::model::ImageAttachment]>,
    root: &Path,
    on_output: impl FnMut(String),
    #[cfg(not(feature = "fixture"))] launch: Option<LaunchBinding>,
) -> Result<String, ExecutionFailure> {
    #[cfg(feature = "fixture")]
    if config.engine() == crate::fixture::ENGINE {
        let text = match task {
            ExecutionInput::PlannerTurn { .. } | ExecutionInput::PlannerReview { .. } | ExecutionInput::MergerTurn { .. } =>
                return Err("Unexpected Planner input for a node".into()),
            ExecutionInput::Text { text, .. } | ExecutionInput::NodeTurn { text, .. }
            | ExecutionInput::Feedback { text, .. } => text,
            ExecutionInput::Continue => "",
        };
        return crate::fixture::execute(execution, text, feedback_source, on_output)
            .map_err(Into::into);
    }
    if agent_kind == AgentKind::Serial
        && !source_native_agent(
            PiRole::NodeAgent,
            config,
            Path::new(&execution.worktree),
            Some(agent_kind),
        )
    {
        return Err(
            "Serial Agent requires its source project and cannot use a managed environment".into(),
        );
    }
    let session_dir = crate::session_branch::files::node_directory(
        root,
        resume_execution_id.unwrap_or(&execution.id),
    )?;
    // Only a proven pre-session failure may start over in the retained slot.
    // Missing sessions from actual interrupted turns must still fail validation.
    if resume_execution_id.is_some() && !initial_recovery && !cfg!(feature = "fixture") {
        let access = process_control::session_access(&execution.session_id)?;
        let _gate = access.lock().map_err(|error| error.to_string())?;
        process_control::check_current_owner_stop_typed()?;
        process_control::check_session_writer_stop(&execution.session_id)?;
        crate::session_branch::validate_and_rebind_session_cwd(
            &session_dir,
            &execution.session_id,
            Path::new(&execution.worktree),
            || {
                process_control::drain_session_prewarm(
                    &execution.session_id,
                    Duration::from_secs(2),
                )
            },
        )
        .map_err(|error| {
            ExecutionFailure::new(FailureKind::SessionStart, format!("Cannot resume node session: {error}"))
        })?;
    }
    let model_config = PiModelConfig::resolve(PiRole::NodeAgent, config);
    let effective_config = model_config.effective_config(config);
    launch::run_pi_inner(
        PiRequest {
            role: PiRole::NodeAgent,
            config: &effective_config,
            cwd: Path::new(&execution.worktree),
            task,
            session_dir: &session_dir,
            extension: None,
            tools: None,
            session_id: Some(&execution.session_id),
            thinking: model_config.thinking.as_deref(),
            binding: ExecutionBinding {
                run_id: (!run_id.is_empty()).then(|| run_id.to_owned()),
                execution_id: Some(execution.id.clone()),
                agent_kind: Some(agent_kind),
                feedback_source,
                isolated_workspaces_enabled,
                data_root: Some(root.to_owned()),
                ..Default::default()
            },
            system_prompt: None,
            images,
        },
        on_output,
        None,
        None,
        None,
        #[cfg(not(feature = "fixture"))] launch,
    )
}

pub fn feedback_body(output: &str) -> Result<&str, String> {
    feedback(output)?;
    let text = output.trim_end();
    let marker = text.rsplit_once('\n').map_or(0, |(body, _)| body.len());
    Ok(text[..marker].trim_end())
}

pub fn feedback(output: &str) -> Result<bool, String> {
    match output.trim().lines().last().map(str::trim) {
        Some("<ACCEPT>") => Ok(false),
        Some("<FEEDBACK>") => Ok(true),
        _ => {
            Err("Feedback protocol error: final line must be exactly <ACCEPT> or <FEEDBACK>".into())
        }
    }
}

/// Push bounded protocol-repair turns into the node's own session until its
/// verdict is readable. The pushed turn resumes the same Pi session, so the
/// node only restates its verdict; it never repeats the task. Exhausted
/// repairs propagate the original protocol error so completion still fails
/// closed.
fn is_empty_feedback(output: &str) -> bool {
    feedback(output) == Ok(true)
        && feedback_body(output).is_ok_and(|body| body.trim().is_empty())
}

fn validate_feedback_verdict(output: &str) -> Result<(), String> {
    if is_empty_feedback(output) {
        return Err("Feedback cannot be empty.".into());
    }
    feedback(output).map(|_| ())
}

pub fn repair_feedback_verdict(
    run_id: &str,
    config: &ExecutionConfig,
    execution: &Execution,
    agent_kind: AgentKind,
    isolated_workspaces_enabled: Option<bool>,
    output: String,
    resume_execution_id: Option<&str>,
    root: &Path,
    on_output: &mut impl FnMut(String),
) -> Result<String, ExecutionFailure> {
    let mut output = output;
    for attempt in 1..=FEEDBACK_REPAIR_ATTEMPTS {
        if validate_feedback_verdict(&output).is_ok() {
            return Ok(output);
        }
        process_control::check_current_owner_stop_typed()?;
        let empty = is_empty_feedback(&output);
        let prompt = if empty {
            eprintln!(
                "[Pi^n] [Execution] Node '{}' sent <FEEDBACK> with empty body; pushing protocol repair to its session ({attempt}/{FEEDBACK_REPAIR_ATTEMPTS})",
                execution.node
            );
            EMPTY_FEEDBACK_REPAIR_PROMPT
        } else {
            eprintln!(
                "[Pi^n] [Execution] Node '{}' did not end with a standalone <ACCEPT>/<FEEDBACK> line; pushing protocol repair to its session ({attempt}/{FEEDBACK_REPAIR_ATTEMPTS})",
                execution.node
            );
            FEEDBACK_REPAIR_PROMPT
        };
        output = execute_bound(
            run_id,
            config,
            execution,
            prompt.into(),
            true,
            agent_kind,
            isolated_workspaces_enabled,
            resume_execution_id,
            false,
            None,
            root,
            &mut *on_output,
            #[cfg(not(feature = "fixture"))] None,
        )?;
    }
    validate_feedback_verdict(&output)
        .map_err(|message| ExecutionFailure::new(FailureKind::Protocol, message))?;
    Ok(output)
}

#[cfg(test)]
mod tests;
