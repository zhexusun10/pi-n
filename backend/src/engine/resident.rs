//! Resident process coordination: runtime resource generation, parked Serial
//! shells, retained background service trees, idle reaping, and explicit release.

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};

#[cfg(not(feature = "fixture"))]
use super::lingering::{self, LingeringWorker};

#[cfg(all(test, not(feature = "fixture")))]
mod tests;

/// Soft LRU target, never a reason to tear down a background service.
pub const DEFAULT_MAX_PARKED_AGENTS: usize = 8;

#[cfg(not(feature = "fixture"))]
use super::{diagnostics::DiagnosticTail, prewarm::Worker, PiRequest, PiRole, SessionChannels};
#[cfg(not(feature = "fixture"))]
use crate::process_control;
#[cfg(not(feature = "fixture"))]
use std::{
    path::Path,
    sync::{mpsc, OnceLock},
    thread,
    time::{Duration, Instant},
};

/// Monotonic generation bumped whenever runtime resources loaded at Pi startup
/// (extensions, provider credentials) change. Parked Serial shells capture this
/// generation at launch and are gracefully rotated (preserving background
/// services) if a newer generation is active when the next turn starts.
static RUNTIME_RESOURCE_GENERATION: AtomicU64 = AtomicU64::new(1);

fn resource_generation(invalidate: bool) -> u64 {
    // Catch edits outside HTTP without re-entering pool invalidation. Publish
    // the new generation under the same lock as its startup inputs.
    #[cfg(not(feature = "fixture"))]
    static LAST: std::sync::Mutex<Option<crate::pi_extensions::StartupInputs>> =
        std::sync::Mutex::new(None);
    #[cfg(not(feature = "fixture"))]
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    #[cfg(not(feature = "fixture"))]
    let invalidate = match crate::pi_extensions::startup_inputs() {
        Ok(inputs) => {
            let changed = last.as_ref().is_some_and(|prior| prior != &inputs);
            *last = Some(inputs);
            invalidate || changed
        }
        Err(_) => true,
    };
    if invalidate {
        RUNTIME_RESOURCE_GENERATION.fetch_add(1, Ordering::AcqRel) + 1
    } else {
        RUNTIME_RESOURCE_GENERATION.load(Ordering::Acquire)
    }
}

pub fn current_resource_generation() -> u64 {
    resource_generation(false)
}

/// Unified invalidation entrypoint for runtime resource mutations (extension
/// enable/disable, provider auth changes). Bumps the resource generation for
/// resident Serial shells and invalidates prepared & warm-node caches together.
pub fn invalidate_runtime_resources() -> u64 {
    let next = resource_generation(true);
    #[cfg(not(feature = "fixture"))]
    {
        super::invalidate_prepared_processes();
        super::invalidate_warm_node();
    }
    next
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct ParkedAgentStatus {
    pub run_id: String,
    pub session_id: String,
    pub repository: String,
    #[ts(type = "number")]
    pub idle_secs: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundServiceStatus {
    pub run_id: String,
    pub count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct ResidentProcessStatus {
    #[ts(type = "number")]
    pub resource_generation: u64,
    /// Target only: protected sessions may exceed this count.
    pub max_parked_agents: usize,
    /// Zero means no automatic expiration by age.
    #[ts(type = "number")]
    pub idle_ttl_secs: u64,
    pub parked_agents: Vec<ParkedAgentStatus>,
    pub background_services: Vec<BackgroundServiceStatus>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, ts_rs::TS)]
#[serde(rename_all = "lowercase")]
pub enum ResidentReleaseScope {
    /// Reclaim idle parked Pi agents while preserving any running background services.
    Agents,
    /// Terminate retained background service trees without touching parked agents.
    Services,
    /// Terminate both parked agents and retained background services.
    All,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct ResidentReleaseResult {
    pub released_agents: usize,
    pub released_services: usize,
    pub status: ResidentProcessStatus,
}

#[cfg(not(feature = "fixture"))]
pub(super) struct ParkedSerial {
    pub(super) commands: super::idle::Commands,
    pub(super) child: std::process::Child,
    pub(super) tree: process_control::ProcessTree,
    pub(super) channels: SessionChannels,
    pub(super) selection: (String, Option<String>),
    pub(super) resource_generation: u64,
    pub(super) allow_lru: bool,
    pub(super) run_id: String,
}

#[cfg(not(feature = "fixture"))]
impl Worker for ParkedSerial {
    fn alive(&mut self) -> bool {
        // An observation failure is not evidence that the parent exited.
        !matches!(self.child.try_wait(), Ok(Some(_))) && !self.tree.is_stopping()
    }
    fn retire(mut self) {
        self.tree.terminate();
        let _ = self.child.wait();
        self.channels.display.clear();
        self.tree.mark_reaped_if_empty();
    }
}

#[cfg(not(feature = "fixture"))]
impl LingeringWorker for ParkedSerial {
    fn can_evict(&self) -> bool {
        let idle = || !self.commands.pending() && !self.channels.display.waiting_for_user()
            && self.tree.leader_is_alone();
        if !self.allow_lru || !idle() { return false; }
        // Settlement predates parked commands and async extension callbacks.
        // Neither a missing reply nor a bare transport success is permission.
        let request = crate::execution_contract::Command::CheckEviction {}.command();
        let Ok(reply) = self.commands.read(&self.channels, request)
            .and_then(|read| read.wait(Duration::from_millis(250))) else { return false };
        crate::transcript::prompt_reply(&reply) == Some(Ok(crate::transcript::Disposition::Handled))
            && idle()
    }

    fn evict_preserving_services(self, run_id: &str) {
        let effective_run_id = if run_id.is_empty() {
            self.run_id.as_str()
        } else {
            run_id
        };
        reclaim_agent_preserving_services(self.child, self.tree, self.channels, effective_run_id);
    }
}

/// Shut down only the Pi agent process (stdin EOF -> bounded wait -> kill child
/// only) while preserving any surviving background descendants (for example dev
/// servers) in the Run-scoped background services pool.
#[cfg(not(feature = "fixture"))]
pub(super) fn reclaim_agent_preserving_services(
    mut child: std::process::Child,
    tree: process_control::ProcessTree,
    mut channels: SessionChannels,
    run_id: &str,
) {
    channels.parked.store(true, Ordering::Release);
    drop(channels.receiver); // Release any pipe reader blocked on the byte budget.
    channels.display.clear();
    drop(channels.rpc_sender.take());
    let wait_deadline = Instant::now() + Duration::from_secs(2);
    let exited = loop {
        match child.try_wait() {
            Ok(Some(_)) => break true,
            Ok(None) if Instant::now() >= wait_deadline => break false,
            Ok(None) => thread::sleep(Duration::from_millis(10)),
            Err(_) => break true,
        }
    };
    if !exited {
        let _ = child.kill();
        let _ = child.wait();
    }
    if !run_id.is_empty() && tree.has_live_members() {
        let owner = format!("serial-service:{run_id}:{}", uuid::Uuid::new_v4());
        if process_control::reassign_owner(&tree, &owner).is_ok() {
            planner_services().hold(run_id.to_string(), PlannerServiceTree { tree });
            return;
        }
    }
    if tree.has_live_members() {
        tree.terminate();
    } else {
        tree.mark_reaped_if_empty();
    }
}

#[cfg(not(feature = "fixture"))]
static LINGER_POOL: OnceLock<lingering::Lingering<ParkedSerial>> = OnceLock::new();

#[cfg(not(feature = "fixture"))]
pub(super) fn lingering_pool() -> &'static lingering::Lingering<ParkedSerial> {
    LINGER_POOL.get_or_init(lingering::Lingering::new)
}

#[cfg(not(feature = "fixture"))]
pub(super) fn has_live_lingering(repository: &Path, session_id: &str) -> bool {
    let Some(pool) = LINGER_POOL.get() else {
        return false;
    };
    let Ok(repository) = crate::path_identity::actual_path(repository) else {
        return false;
    };
    pool.has_live(&lingering::SessionKey {
        repository,
        session_id: session_id.to_string(),
    })
}

#[cfg(not(feature = "fixture"))]
pub(super) struct PlannerServiceTree {
    pub(super) tree: process_control::ProcessTree,
}

#[cfg(not(feature = "fixture"))]
impl Worker for PlannerServiceTree {
    fn alive(&mut self) -> bool {
        self.tree.has_live_members()
    }

    fn retire(self) {
        if self.tree.has_live_members() {
            self.tree.terminate();
        } else {
            self.tree.mark_reaped_if_empty();
        }
    }
}

#[cfg(not(feature = "fixture"))]
static PLANNER_SERVICES: OnceLock<lingering::LingeringServices<PlannerServiceTree>> =
    OnceLock::new();

#[cfg(not(feature = "fixture"))]
pub(super) fn planner_services() -> &'static lingering::LingeringServices<PlannerServiceTree> {
    PLANNER_SERVICES.get_or_init(lingering::LingeringServices::new)
}

#[cfg(all(test, not(feature = "fixture")))]
pub(crate) fn planner_service_count_for_run(run_id: &str) -> usize {
    planner_services().count_for_run(run_id)
}

/// Park a throwaway shell for a Run/session so runtime tests can observe that a
/// history edit retires the conversation's parked process.
#[cfg(all(test, not(feature = "fixture")))]
pub(crate) fn park_test_shell(run_id: &str, session_id: &str) -> process_control::ProcessTree {
    use super::composer;
    use std::{
        collections::HashMap,
        path::PathBuf,
        process::Stdio,
        sync::{atomic::AtomicBool, Arc, Mutex},
    };
    let mut command = if cfg!(windows) {
        let mut command = std::process::Command::new("cmd");
        command.args(["/C", "ping 127.0.0.1 -n 30 > NUL"]);
        command
    } else {
        let mut command = std::process::Command::new("sh");
        command.args(["-c", "sleep 30"]);
        command
    };
    process_control::configure_command(&mut command);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let (child, tree) = process_control::with_owner(run_id, || {
        process_control::spawn_tracked(&mut command, Some(session_id)).unwrap()
    });
    let (_line_tx, receiver) = super::host::pipe();
    let (_input_tx, input_receiver) = mpsc::channel::<Result<(), std::io::Error>>();
    let (rpc_tx, _rpc_rx) = mpsc::channel::<String>();
    let channels = SessionChannels {
        receiver,
        input_receiver,
        rpc_sender: Some(rpc_tx),
        rpc_pending: Some(Arc::new(Mutex::new(HashMap::new()))),
        rpc_ui: Arc::new(Mutex::new(composer::CommandUi::default())),
        display: Default::default(),
        opening: Default::default(),
        parked: Arc::new(AtomicBool::new(true)),
    };
    lingering_pool().park(
        lingering::SessionKey {
            repository: PathBuf::new(),
            session_id: session_id.into(),
        },
        run_id.into(),
        ParkedSerial {
            commands: Default::default(),
            child,
            tree: tree.clone(),
            channels,
            selection: (String::new(), None),
            resource_generation: current_resource_generation(),
            allow_lru: false,
            run_id: run_id.into(),
        },
    );
    tree
}

/// Stop every parked shell and held background service.
#[cfg(not(feature = "fixture"))]
pub fn stop_lingering() {
    super::home::shutdown();
    if let Some(pool) = LINGER_POOL.get() {
        pool.shutdown();
    }
    stop_planner_services();
}

/// Retire a Run's parked Serial shells (also used when branching its history).
#[cfg(not(feature = "fixture"))]
pub fn stop_lingering_for_run(run_id: &str) {
    if run_id.is_empty() {
        return;
    }
    if let Some(pool) = LINGER_POOL.get() {
        pool.retire_where(|held| held == run_id);
    }
}

#[cfg(not(feature = "fixture"))]
pub fn stop_planner_services() {
    if let Some(pool) = PLANNER_SERVICES.get() {
        pool.shutdown();
    }
}

#[cfg(not(feature = "fixture"))]
pub fn stop_planner_services_for_run(run_id: &str) {
    if !run_id.is_empty() {
        if let Some(pool) = PLANNER_SERVICES.get() {
            pool.retire_run(run_id);
        }
    }
}

/// Reclaim idle spares and dead Home hosts, then reap parked Serial shells (preserving
/// live background services) and prune exited background service trees.
#[cfg(not(feature = "fixture"))]
pub fn reap_idle_lingering() -> usize {
    super::process_prewarm::maintain();
    super::home::reap();
    let reaped = LINGER_POOL
        .get()
        .map(lingering::Lingering::reap_idle)
        .unwrap_or(0);
    if let Some(services) = PLANNER_SERVICES.get() {
        services.prune_dead();
    }
    reaped
}

#[cfg(not(feature = "fixture"))]
pub fn resident_process_status() -> ResidentProcessStatus {
    let parked_agents = LINGER_POOL
        .get()
        .into_iter()
        .flat_map(lingering::Lingering::snapshot_entries)
        .map(|entry| ParkedAgentStatus {
            run_id: entry.run_id,
            session_id: entry.session_id,
            repository: entry.repository,
            idle_secs: entry.idle_secs,
        })
        .collect();
    let background_services = match PLANNER_SERVICES.get() {
        Some(services) => services
            .snapshot_by_run()
            .into_iter()
            .map(|(run_id, count)| BackgroundServiceStatus { run_id, count })
            .collect(),
        None => Vec::new(),
    };
    ResidentProcessStatus {
        resource_generation: current_resource_generation(),
        max_parked_agents: DEFAULT_MAX_PARKED_AGENTS,
        idle_ttl_secs: 0,
        parked_agents,
        background_services,
    }
}

#[cfg(not(feature = "fixture"))]
pub fn release_resident_processes(
    target_run: Option<&str>,
    scope: ResidentReleaseScope,
) -> ResidentReleaseResult {
    let mut released_agents = 0;
    let mut released_services = 0;
    match scope {
        ResidentReleaseScope::Agents => {
            if let Some(pool) = LINGER_POOL.get() {
                released_agents = match target_run {
                    Some(run) => pool.evict_where(|held| held == run),
                    None => pool.evict_where(|_| true),
                };
            }
        }
        ResidentReleaseScope::Services => {
            if let Some(services) = PLANNER_SERVICES.get() {
                released_services = match target_run {
                    Some(run) => services.retire_run(run),
                    None => services.shutdown(),
                };
            }
        }
        ResidentReleaseScope::All => {
            if let Some(pool) = LINGER_POOL.get() {
                released_agents = match target_run {
                    Some(run) => pool.retire_where(|held| held == run),
                    None => pool.retire_where(|_| true),
                };
            }
            if let Some(services) = PLANNER_SERVICES.get() {
                released_services = match target_run {
                    Some(run) => services.retire_run(run),
                    None => services.shutdown(),
                };
            }
        }
    }
    // A pre-admission Home cannot give a resident eviction receipt. Only
    // explicitly releasing everything may discard an unclaimed role host.
    if target_run.is_none() && matches!(scope, ResidentReleaseScope::All) {
        released_agents += super::home::release_idle();
    }
    ResidentReleaseResult {
        released_agents,
        released_services,
        status: resident_process_status(),
    }
}

#[cfg(not(feature = "fixture"))]
pub(super) fn retain_source_services(
    request: &PiRequest<'_>,
    process_tree: &process_control::ProcessTree,
) -> bool {
    if !process_tree.has_live_members() {
        return false;
    }
    let Some(run_id) = request.binding.run_id.clone().filter(|run| !run.is_empty())
    else {
        return false;
    };
    let role = if request.role == PiRole::Planner { "planner" } else { "serial" };
    let owner = format!("{role}-service:{run_id}:{}", uuid::Uuid::new_v4());
    if let Err(error) = process_control::reassign_owner(process_tree, &owner) {
        eprintln!("[Pi^n] Could not retain source {role} background services: {error}");
        return false;
    }
    planner_services().hold(
        run_id,
        PlannerServiceTree {
            tree: process_tree.clone(),
        },
    );
    true
}

#[cfg(feature = "fixture")]
pub fn stop_lingering() {}
#[cfg(feature = "fixture")]
pub fn stop_lingering_for_run(_run_id: &str) {}
#[cfg(feature = "fixture")]
pub fn stop_planner_services() {}
#[cfg(feature = "fixture")]
pub fn stop_planner_services_for_run(_run_id: &str) {}
#[cfg(feature = "fixture")]
pub fn reap_idle_lingering() -> usize {
    0
}
#[cfg(feature = "fixture")]
pub fn resident_process_status() -> ResidentProcessStatus {
    ResidentProcessStatus {
        resource_generation: current_resource_generation(),
        max_parked_agents: DEFAULT_MAX_PARKED_AGENTS,
        idle_ttl_secs: 0,
        parked_agents: Vec::new(),
        background_services: Vec::new(),
    }
}
#[cfg(feature = "fixture")]
pub fn release_resident_processes(
    _run_id: Option<&str>,
    _scope: ResidentReleaseScope,
) -> ResidentReleaseResult {
    ResidentReleaseResult {
        released_agents: 0,
        released_services: 0,
        status: resident_process_status(),
    }
}

/// Serial Agent sessions are the only parked Pi shells. Their model role is
/// `NodeAgent`, but only an explicit Serial identity may enter this pool.
#[cfg(not(feature = "fixture"))]
pub(super) fn serial_linger_key(request: &PiRequest<'_>) -> Option<lingering::SessionKey> {
    // A Serial Agent is never identified by cwd alone: source-direct Graph Node
    // Agents can also run from the bound source and must not claim parked shells.
    if request.role != PiRole::NodeAgent
        || request.binding.agent_kind != Some(super::AgentKind::Serial)
        || request.config.environment.is_some()
    {
        return None;
    }
    let session_id = request.session_id?;
    let cwd = crate::path_identity::actual_path(request.cwd).ok()?;
    let repository =
        crate::path_identity::actual_path(Path::new(&request.config.repository)).ok()?;
    if !crate::path_identity::same_path(&cwd, &repository) {
        return None;
    }
    Some(lingering::SessionKey {
        repository,
        session_id: session_id.to_string(),
    })
}

// A settled Serial shell can still be parked when later workspace/protocol
// finalization fails. Do not resume it with stale model settings on retry.
#[cfg(not(feature = "fixture"))]
pub(super) fn serial_selection(request: &PiRequest<'_>) -> (String, Option<String>) {
    (request.config.model.clone(), request.thinking.map(str::to_owned))
}

#[cfg(not(feature = "fixture"))]
const PARKED_RPC_SWITCH_TIMEOUT: Duration = Duration::from_secs(5);

#[cfg(not(feature = "fixture"))]
pub(super) fn send_parked_rpc(
    host: &mut ParkedSerial,
    payload: serde_json::Value,
    timeout: Duration,
) -> Result<serde_json::Value, String> {
    send_parked_rpc_until_detached(host, payload, timeout, None)
}

#[cfg(not(feature = "fixture"))]
pub(super) fn send_parked_rpc_until_detached(
    host: &mut ParkedSerial,
    payload: serde_json::Value,
    timeout: Duration,
    detached: Option<&std::sync::atomic::AtomicBool>,
) -> Result<serde_json::Value, String> {
    parked_exchange(host, payload, timeout, detached).map_err(|error| match error {
        ParkedRpcError::Rejected(message) | ParkedRpcError::Unconfirmed(message) => message,
    })
}

// Only a correlated negative response proves rejection. Losing a pipe or
// timing out after a write leaves the remote input owner's state unknown.
#[cfg(not(feature = "fixture"))]
pub(super) enum ParkedRpcError {
    Rejected(String),
    Unconfirmed(String),
}

#[cfg(not(feature = "fixture"))]
pub(super) fn parked_exchange(
    host: &mut ParkedSerial,
    mut payload: serde_json::Value,
    timeout: Duration,
    detached: Option<&std::sync::atomic::AtomicBool>,
) -> Result<serde_json::Value, ParkedRpcError> {
    use ParkedRpcError::{Rejected, Unconfirmed};
    let rpc_id = uuid::Uuid::new_v4().to_string();
    payload["id"] = serde_json::Value::String(rpc_id.clone());
    // Only the host-authored operation name may appear in a transport error.
    // A prompt's message can contain the entire private execution binding.
    let method = payload["type"].as_str().unwrap_or("unknown");
    let interactive = matches!(method, "get_state" | "get_commands");
    let mut stderr = DiagnosticTail::default();
    let started = Instant::now();
    let mut deadline = started + timeout;
    if host
        .channels
        .rpc_sender
        .as_ref()
        .is_none_or(|sender| sender.send(payload.to_string()).is_err())
    {
        return Err(Unconfirmed(parked_rpc_failure(
            host,
            method,
            RpcFailure::Input(std::io::ErrorKind::BrokenPipe),
            stderr,
            deadline,
        )));
    }
    let failure = loop {
        if detached.is_some_and(|flag| flag.load(Ordering::Acquire)) {
            return Err(Unconfirmed("Workbench closed during selection".into()));
        }
        process_control::check_current_owner_stop().map_err(Unconfirmed)?;
        if let Ok(Err(error)) = host.channels.input_receiver.try_recv() {
            break RpcFailure::Input(error.kind());
        }
        // A startup question can legitimately outlast ordinary metadata RPC.
        // Keep the usual timeout for silent hosts and bound abandoned reads.
        if interactive && host.channels.display.waiting_for_user() {
            deadline = (Instant::now() + timeout).min(started + Duration::from_secs(300));
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break RpcFailure::Timeout;
        }
        match host
            .channels
            .receiver
            .recv_timeout(remaining.min(Duration::from_millis(50)))
        {
            Ok((true, line)) => stderr.push(&line),
            Ok((false, line)) => {
                let Ok(event) = serde_json::from_str::<serde_json::Value>(&line) else {
                    continue;
                };
                if event["type"].as_str() == Some("response")
                    && event["id"].as_str() == Some(rpc_id.as_str())
                {
                    if method == "prompt" && event["command"] != "prompt" {
                        return Err(Unconfirmed("Unexpected parked RPC command".into()));
                    }
                    return match event["success"].as_bool() {
                        Some(true) => Ok(event),
                        Some(false) => Err(Rejected(event["error"].as_str()
                            .unwrap_or("Parked session rejected RPC command").to_owned())),
                        None => Err(Unconfirmed("Invalid parked RPC response".into())),
                    };
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => break RpcFailure::Disconnected,
        }
    };
    Err(Unconfirmed(parked_rpc_failure(host, method, failure, stderr, deadline)))
}

#[cfg(not(feature = "fixture"))]
enum RpcFailure {
    Input(std::io::ErrorKind),
    Disconnected,
    Timeout,
}

#[cfg(not(feature = "fixture"))]
fn parked_rpc_failure(
    host: &mut ParkedSerial,
    method: &str,
    failure: RpcFailure,
    mut stderr: DiagnosticTail,
    deadline: Instant,
) -> String {
    // The stdin writer can see a broken pipe before the two output readers
    // deliver the startup exception. Never wait for inherited pipes indefinitely.
    let until = deadline.min(Instant::now() + Duration::from_millis(50));
    if matches!(failure, RpcFailure::Input(_)) {
        while Instant::now() < until {
            let remaining = until.saturating_duration_since(Instant::now());
            match host.channels.receiver.recv_timeout(remaining) {
                Ok((true, line)) => stderr.push(&line),
                Ok((false, _)) => {}
                Err(_) => break,
            }
        }
    }

    // EOF can precede exit, or the child can close both pipes and stay alive.
    let status = loop {
        match host.child.try_wait() {
            Ok(None) if Instant::now() < until => thread::sleep(Duration::from_millis(1)),
            result => break result.ok().flatten(),
        }
    };
    let Some(status) = status else {
        return match failure {
            RpcFailure::Disconnected => {
                format!("Parked session disconnected before replying to RPC {method}")
            }
            RpcFailure::Input(error) => {
                format!("Cannot write RPC {method} to parked session: {error}")
            }
            RpcFailure::Timeout => {
                format!("Timed out waiting for parked session RPC {method} response")
            }
        };
    };
    let message = format!("Parked session exited before replying to RPC {method} ({status})");
    if !status.success() {
        if let Some(hint) = stderr.startup_hint() {
            return format!("{message}. {hint}");
        }
    }
    message
}

#[cfg(not(feature = "fixture"))]
fn resolve_parked_model_target(
    host: &mut ParkedSerial,
    desired_model: &str,
    timeout: Duration,
) -> Result<(String, String), String> {
    let slash_count = desired_model.bytes().filter(|&b| b == b'/').count();
    if slash_count == 1 {
        if let Some((provider, model_id)) = desired_model.split_once('/') {
            if !provider.is_empty() && !model_id.is_empty() {
                return Ok((provider.to_string(), model_id.to_string()));
            }
        }
    }
    let response = send_parked_rpc(
        host,
        serde_json::json!({ "type": "get_available_models" }),
        timeout,
    )?;
    let models = response["data"]["models"]
        .as_array()
        .ok_or_else(|| "Missing models array in get_available_models response".to_string())?;
    models
        .iter()
        .find_map(|entry| {
            let provider = entry["provider"].as_str()?;
            let id = entry["id"].as_str()?;
            if format!("{provider}/{id}") == desired_model
                || (slash_count == 0 && id == desired_model)
            {
                Some((provider.to_string(), id.to_string()))
            } else {
                None
            }
        })
        .ok_or_else(|| format!("Model not found in parked session: {desired_model}"))
}

#[cfg(not(feature = "fixture"))]
pub(super) fn switch_parked_serial_selection(
    host: &mut ParkedSerial,
    desired: &(String, Option<String>),
    timeout: Duration,
) -> Result<(), String> {
    let (current_model, current_thinking) = &host.selection;
    let (desired_model, desired_thinking) = desired;
    let model_changed = current_model != desired_model;
    let thinking_changed = current_thinking != desired_thinking;
    if !model_changed && !thinking_changed {
        return Ok(());
    }
    let target_thinking = desired_thinking
        .as_deref()
        .map(str::trim)
        .filter(|level| !level.is_empty());
    if thinking_changed && target_thinking.is_none() {
        return Err("Cannot clear thinking level in-place without an explicit target level".into());
    }
    process_control::check_current_owner_stop()?;
    while host.channels.receiver.try_recv().is_ok() {}
    while host.channels.input_receiver.try_recv().is_ok() {}
    host.channels.parked.store(false, Ordering::Release);
    if model_changed {
        let (provider, model_id) = resolve_parked_model_target(host, desired_model, timeout)?;
        send_parked_rpc(
            host,
            serde_json::json!({
                "type": "set_model",
                "provider": provider,
                "modelId": model_id,
            }),
            timeout,
        )?;
    }
    // `set_model` in Pi applies its own per-model/default thinking level, so
    // always follow up with `set_thinking_level` whenever model or thinking changed.
    if let Some(level) = target_thinking {
        send_parked_rpc(
            host,
            serde_json::json!({
                "type": "set_thinking_level",
                "level": level,
            }),
            timeout,
        )?;
    }
    host.selection = desired.clone();
    Ok(())
}

#[cfg(not(feature = "fixture"))]
pub(super) fn claim_matching_serial(request: &PiRequest<'_>) -> Option<ParkedSerial> {
    let key = serial_linger_key(request)?;
    let mut host = lingering_pool().claim(&key)?;
    let expected_generation = current_resource_generation();
    // The interrupted-input hook is installed at process creation, not per prompt.
    if super::host::requires_fresh_binding(request) {
        let run_id = host.run_id.clone();
        host.evict_preserving_services(&run_id);
        return None;
    }
    if host.resource_generation != expected_generation {
        eprintln!(
            "[Pi^n] Parked Serial resource generation stale ({} != {}); rotating agent while preserving background services",
            host.resource_generation, expected_generation
        );
        let run_id = host.run_id.clone();
        host.evict_preserving_services(&run_id);
        return None;
    }
    let desired = serial_selection(request);
    if host.selection == desired {
        return Some(host);
    }
    match switch_parked_serial_selection(&mut host, &desired, PARKED_RPC_SWITCH_TIMEOUT) {
        Ok(()) => Some(host),
        Err(error) => {
            eprintln!("[Pi^n] Parked Serial in-place model switch failed ({error}); rotating agent while preserving background services");
            let run_id = host.run_id.clone();
            host.evict_preserving_services(&run_id);
            None
        }
    }
}
