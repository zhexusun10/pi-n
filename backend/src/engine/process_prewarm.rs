//! Direct always has a dedicated, project-neutral spare. Planner and source
//! Graph nodes use separate project-scoped slots. All hosts are one-use: Run
//! identity, resources, sessions and tools are installed only after a claim.
//! Project Homes may take a matching spare before any Run exists. Its only
//! binding is then the Home bootstrap, never another task or a saved writer.
use super::{
    prewarm::{Pool, ReadyProcess, Ticket, READINESS},
    PiConfig, PiRequest, PiRole, PREWARM_SHUTTING_DOWN,
};
use crate::{native, process_control};
use serde_json::{json, Map, Value};
use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{atomic::{AtomicBool, Ordering}, mpsc, OnceLock},
    time::{Duration, Instant},
};

#[derive(Clone, PartialEq, Eq)]
struct Key {
    repository: PathBuf,
    generation: u64,
}

static DIRECT: OnceLock<Pool<u64, ReadyProcess>> = OnceLock::new();
static PLANNER: OnceLock<Pool<Key, ReadyProcess>> = OnceLock::new();
static NODE_SOURCE: OnceLock<Pool<Key, ReadyProcess>> = OnceLock::new();

fn mode(role: PiRole) -> &'static str {
    match role {
        PiRole::Planner => "planner",
        PiRole::NodeAgent => "node",
        PiRole::Merger => unreachable!(),
    }
}
fn slot(role: PiRole) -> &'static OnceLock<Pool<Key, ReadyProcess>> {
    match role {
        PiRole::Planner => &PLANNER,
        PiRole::NodeAgent => &NODE_SOURCE,
        PiRole::Merger => unreachable!(),
    }
}
fn key(config: &dyn PiConfig) -> Result<Key, String> {
    Ok(Key {
        generation: super::current_resource_generation(),
        repository: crate::path_identity::actual_path(Path::new(config.repository()))
            .map_err(|e| e.to_string())?,
    })
}

fn prepare_host(
    mut command: Command,
    role: PiRole,
    preparation: &str,
    ticket: &Ticket,
    timeout: Duration,
) -> Result<ReadyProcess, String> {
    // Imports must never see an outer invocation's session or credentials.
    super::launch::bind_session_environment(&mut command, &[]);
    command
        .args(["--pi-n-prewarm", preparation])
        .env("PI_N_MODE", mode(role))
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let prepare = json!({"type":"pi_n_prepare", "role":preparation});
    if preparation == "node" {
        return ReadyProcess::start_with(&mut command, ticket, timeout, prepare, None);
    }
    // Direct and Planner can be claimed while their CLI is still loading.
    // Only complete the speculative phase if nobody needs this bootstrap.
    ReadyProcess::start_with(&mut command, ticket, timeout,
        json!({"type":crate::execution_contract::HOME_BOOTSTRAP, "role":preparation}), Some(prepare))
}

fn schedule_direct(pool: &Pool<u64, ReadyProcess>, timeout: Duration) {
    let generation = super::current_resource_generation();
    pool.request(generation, move |ticket| {
        let process = prepare_host(
            native::direct_prewarm_command()?,
            PiRole::NodeAgent,
            "direct",
            &ticket.prioritized(),
            timeout,
        )?;
        Ok((generation, process))
    });
}

pub(crate) fn warm_direct() {
    if cfg!(test) {
        return;
    }
    // Publish the slot before checking shutdown so a concurrent shutdown
    // either sees and stops this pool or prevents the request below.
    let pool = DIRECT.get_or_init(|| Pool::new("NodeAgent"));
    if !PREWARM_SHUTTING_DOWN.load(Ordering::SeqCst) {
        schedule_direct(pool, READINESS);
    }
}

fn is_direct(request: &PiRequest<'_>) -> bool {
    request.role == PiRole::NodeAgent && request.binding.agent_kind == Some(super::AgentKind::Serial)
}

pub(super) fn request_for_turn(request: &PiRequest<'_>, refill: bool) {
    if is_direct(request) {
        warm_direct();
    } else {
        request_project(request.config, request.role, refill);
    }
}

pub(super) fn request_project(config: &dyn PiConfig, role: PiRole, refill: bool) {
    if cfg!(test)
        || matches!(role, PiRole::Merger)
        || PREWARM_SHUTTING_DOWN.load(Ordering::SeqCst)
        || config.repository().trim().is_empty()
    {
        return;
    }
    super::with_compile_prewarm(|| {
        if let Err(error) = schedule(config, role, refill, READINESS) {
            eprintln!(
                "[Pi^n] {} process preparation unavailable: {error}",
                role.name()
            );
        }
    });
}

fn schedule(
    config: &dyn PiConfig,
    role: PiRole,
    refill: bool,
    readiness_timeout: Duration,
) -> Result<(), String> {
    // No model/session/resource state exists yet. Model or thinking changes
    // can reuse imports; role, project and auth invalidation still isolate hosts.
    schedule_project(key(config)?, role, refill, readiness_timeout);
    Ok(())
}

fn schedule_project(key: Key, role: PiRole, refill: bool, readiness_timeout: Duration) {
    let prepare_key = key.clone();
    let prepare = move |ticket: Ticket| {
        let command = native::command(role, &prepare_key.repository, &prepare_key.repository)?;
        let process = prepare_host(command, role, mode(role), &ticket, readiness_timeout)?;
        Ok((prepare_key, process))
    };
    let pool = slot(role).get_or_init(|| {
        Pool::new(if role == PiRole::NodeAgent {
            "Graph node"
        } else {
            role.name()
        })
    });
    if PREWARM_SHUTTING_DOWN.load(Ordering::SeqCst) { return; }
    if refill {
        pool.refill(key, prepare);
    } else {
        pool.request(key, prepare);
    }
}

pub(super) fn claim(request: &PiRequest<'_>) -> Option<ReadyProcess> {
    claim_source(request.config, request.role, request.cwd, is_direct(request))
}

fn claim_source(config: &dyn PiConfig, role: PiRole, cwd: &Path, direct: bool) -> Option<ReadyProcess> {
    if matches!(role, PiRole::Merger)
        || (direct && role != PiRole::NodeAgent)
        || PREWARM_SHUTTING_DOWN.load(Ordering::SeqCst)
        || process_control::current_owner().is_none()
        || process_control::check_current_owner_stop().is_err()
    {
        return None;
    }
    let key = key(config).ok()?;
    // An unbound source process cannot acquire a private Graph node's sandbox.
    if !crate::path_identity::same_path(&cwd.canonicalize().ok()?, &key.repository) {
        return None;
    }
    // Check owner stop before taking so a stopped owner never kills a healthy
    // prewarmed worker and leaves its corpse in `Pool.ready`.
    let candidate = if direct {
        DIRECT.get()?.take_if(&key.generation, |_| true)?
    } else {
        slot(role).get()?.take_if(&key, |_| true)?
    };
    if candidate.assign_to_current_owner().is_ok() {
        Some(candidate)
    } else {
        drop(candidate);
        None
    }
}

// A Home about to start its own Node can instead own a matching startup
// already in progress. Never queue behind another Home, a different project
// or another generation. Only unbound imports have run at this point.
fn home_process<K: Clone + Eq + Send + 'static>(
    pool: Option<&Pool<K, ReadyProcess>>, key: &K, detached: &AtomicBool,
) -> Result<Option<(ReadyProcess, &'static str)>, ()> {
    let Some(pool) = pool else { return Ok(None) };
    let Some(starting) = pool.claim_startup(key) else {
        return Ok(pool.take_if(key, |_| true).map(|p| (p, "bind_spare")));
    };
    // The startup already has a bounded probe. Never stack a fresh cold
    // process on top of a slow or failed startup. No binding was sent, so
    // the same role can still be selected explicitly after a refusal.
    let deadline = Instant::now() + READINESS;
    while !detached.load(Ordering::Acquire) && !PREWARM_SHUTTING_DOWN.load(Ordering::SeqCst)
        && Instant::now() < deadline
    {
        match starting.receiver.recv_timeout(Duration::from_millis(50)) {
            Ok(process) => return Ok(Some((process, "join_spare"))),
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
    }
    Err(())
}

pub(super) struct HomeSpare {
    process: ReadyProcess,
    generation: u64,
    preparation: &'static str,
    pub(super) stage: &'static str,
}

pub(super) fn take_home(
    role: PiRole, repository: &Path, detached: &AtomicBool,
) -> Result<Option<HomeSpare>, ()> {
    if PREWARM_SHUTTING_DOWN.load(Ordering::SeqCst) { return Err(()); }
    // Unit fixtures supply their own command and environment; never let a
    // test claim a process started by another fixture.
    if cfg!(test) || repository.as_os_str().is_empty() { return Ok(None); }
    let generation = super::current_resource_generation();
    let key = Key { repository: repository.to_owned(), generation };
    let (preparation, candidate) = match role {
        PiRole::NodeAgent => {
            let candidate = home_process(DIRECT.get(), &generation, detached)?;
            // A miss can leave a dead or outdated slot even without a Run.
            // Reconcile it on Home demand; the pool coalesces an active refill.
            warm_direct();
            ("direct", candidate)
        }
        PiRole::Planner => ("planner", home_process(PLANNER.get(), &key, detached)?),
        PiRole::Merger => return Err(()),
    };
    let Some((process, stage)) = candidate else { return Ok(None) };
    if generation != super::current_resource_generation() { return Err(()); }
    if role == PiRole::Planner {
        // A late claim cannot replace another project's spare.
        super::with_compile_prewarm(|| schedule_project(key, role, true, READINESS));
    }
    Ok(Some(HomeSpare { process, generation, preparation, stage }))
}

/// Consume exactly one spare. Reuse validated cold argv without sending
/// task credentials. A lost bootstrap receipt must never lead to a second
/// startup. Home attaches its own UI reader before the get_state probe.
pub(super) fn bind_home(
    spare: HomeSpare, command: &Command, repository: &Path,
) -> Result<(ReadyProcess, u64), String> {
    let HomeSpare { mut process, generation, preparation, .. } = spare;
    let cwd = command.get_current_dir().ok_or("Missing Home project")?;
    if !crate::path_identity::same_path(cwd, repository) {
        return Err("Home project changed before binding".into());
    }
    let case_insensitive = match command.get_envs()
        .find(|(key, _)| *key == "PI_N_SOURCE_CASE_INSENSITIVE")
        .and_then(|(_, value)| value).and_then(|value| value.to_str())
    {
        Some("1") => true,
        Some("0") => false,
        _ => return Err("Missing Home project case policy".into()),
    };
    let args = arguments(command)?;
    let Some((_, args)) = args.split_first().filter(|(arg, _)| *arg == "--pi-n-home") else {
        return Err("Expected a Home launch".into());
    };
    process_control::with_owner("", || process.assign_to_current_owner())?;
    process.exchange(json!({
        "type": crate::execution_contract::BIND_HOME, "role": preparation,
        "cwd": cwd, "caseInsensitive": case_insensitive, "args": args,
    }), Duration::from_secs(5))?;
    Ok((process, generation))
}

pub(super) fn bind(
    mut process: ReadyProcess,
    role: PiRole,
    command: &Command,
) -> Result<(ReadyProcess, u128), String> {
    let started = Instant::now();
    process.exchange(binding(role, command)?, Duration::from_secs(30))?;
    // Host-ready is not session-ready. No user prompt is sent until the actual
    // freshly created/resumed Pi session has acknowledged this second probe.
    process.exchange(json!({"type":"get_state"}), Duration::from_secs(30))?;
    Ok((process, started.elapsed().as_millis()))
}

fn arguments(command: &Command) -> Result<Vec<String>, String> {
    command
        .get_args()
        .skip(1)
        .map(|arg| {
            arg.to_str()
                .map(str::to_owned)
                .ok_or_else(|| "Invalid task argument".to_owned())
        })
        .collect()
}

pub(super) fn binding(role: PiRole, command: &Command) -> Result<Value, String> {
    // Reuse the exact host-built cold-launch arguments and environment. No
    // second implementation of Planner tools, prompts, images or auth policy.
    let args = arguments(command)?;
    let environment = command
        .get_envs()
        .map(|(key, value)| {
            Ok((
                key.to_str()
                    .ok_or("Invalid task environment key")?
                    .to_owned(),
                match value {
                    Some(value) => Value::String(
                        value
                            .to_str()
                            .ok_or("Invalid task environment value")?
                            .to_owned(),
                    ),
                    None => Value::Null,
                },
            ))
        })
        .collect::<Result<Map<String, Value>, String>>()?;
    let cwd = command.get_current_dir().ok_or("Missing task cwd")?;
    Ok(json!({"type":"pi_n_bind", "role":mode(role), "cwd":cwd, "args":args, "environment":environment}))
}

/// Never age out Direct. The existing maintenance pass also repairs a failed
/// start or unexpectedly exited spare without a separate timer or retry loop.
pub(super) fn maintain() {
    warm_direct();
    expire_project_spares(Duration::from_secs(5 * 60));
}

fn expire_project_spares(ttl: Duration) {
    for slot in [&PLANNER, &NODE_SOURCE] {
        if let Some(pool) = slot.get() {
            pool.reap_idle(ttl);
        }
    }
}

pub(super) fn invalidate() {
    if let Some(pool) = DIRECT.get() {
        pool.invalidate();
        warm_direct();
    }
    invalidate_project();
}

pub(super) fn invalidate_project() {
    for slot in [&PLANNER, &NODE_SOURCE] {
        if let Some(pool) = slot.get() {
            pool.invalidate();
        }
    }
}
pub(super) fn shutdown() {
    // Set the shutdown flag before iterating slots so no concurrent `request()`
    // can initialize a fresh slot after this loop passes it.
    PREWARM_SHUTTING_DOWN.store(true, Ordering::SeqCst);
    if let Some(pool) = DIRECT.get() {
        pool.shutdown();
    }
    for slot in [&PLANNER, &NODE_SOURCE] {
        if let Some(pool) = slot.get() {
            pool.shutdown();
        }
    }
    if DIRECT.get().is_some_and(|pool| !pool.wait_idle(Duration::from_secs(5))) {
        eprintln!("[Pi^n] Direct preparation shutdown timed out");
    }
    for slot in [&PLANNER, &NODE_SOURCE] {
        if let Some(pool) = slot.get() {
            if !pool.wait_idle(Duration::from_secs(5)) {
                eprintln!("[Pi^n] Process preparation shutdown timed out");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::model::Config;
    use super::*;
    use super::super::ChildReaper;

    struct Cleanup;
    impl Drop for Cleanup {
        fn drop(&mut self) {
            invalidate();
            for slot in [&PLANNER, &NODE_SOURCE] {
                if let Some(pool) = slot.get() {
                    if !pool.wait_idle(Duration::from_secs(5)) {
                        eprintln!("Prepared-role test cleanup did not settle");
                    }
                }
            }
        }
    }

    #[test]
    fn direct_spare_survives_expiry_and_cannot_be_claimed_by_compile() {
        let _guard = super::super::tests::lock_env();
        invalidate();
        let temp = tempfile::tempdir().unwrap();
        let _cleanup = Cleanup;
        let pool = DIRECT.get_or_init(|| Pool::new("NodeAgent"));
        schedule_direct(pool, Duration::from_secs(90));
        assert!(pool.wait_idle(Duration::from_secs(120)));
        expire_project_spares(Duration::ZERO);
        let repo = temp.path().join("project");
        std::fs::create_dir(&repo).unwrap();
        let config: Config = serde_json::from_value(json!({
            "repository": repo, "model": "example/model", "maxParallel": 1,
        })).unwrap();
        let mut spare = process_control::with_owner("direct-spare-test", || {
            assert!(claim_source(&config, PiRole::Planner, &repo, false).is_none());
            assert!(claim_source(&config, PiRole::NodeAgent, &repo, false).is_none());
            assert!(claim_source(&config, PiRole::NodeAgent, temp.path(), true).is_none());
            claim_source(&config, PiRole::NodeAgent, &repo, true).unwrap()
        });
        assert!(!pool.has_candidate(|_| true));
        // Even a malformed host request cannot bind the Direct spare as a Graph node.
        let error = spare.exchange(json!({
            "type": "pi_n_bind", "role": "node", "cwd": repo,
            "environment": {"PI_N_AGENT_KIND":"node", "PI_N_ORIGINAL_ROOT":repo}
        }), Duration::from_secs(10)).unwrap_err();
        assert!(error.contains("Serial identity"), "{error}");
    }

    #[test]
    fn prepared_roles_are_project_scoped_and_model_selection_is_late_bound() {
        // No model request and no session construction: test the unbound host.
        let _guard = super::super::tests::lock_env();
        invalidate();
        let temp = tempfile::tempdir().unwrap();
        // Cancel asynchronous preparation before removing its project or
        // releasing the environment lock, including when an assertion fails.
        let _cleanup = Cleanup;
        let repository = temp.path().join("repository");
        std::fs::create_dir(&repository).unwrap();
        let config = Config {
            repository: repository.to_string_lossy().into(),
            model: "example/model".into(),
            thinking_level: "off".into(),
            max_parallel: 1,
            max_feedback: 0,
            auto_approve: false,
            post_task_review: false,
            isolated_workspaces_enabled: false,
            feedback_enabled: false,
            environment: None,
            role_models: Default::default(),
        };
        for role in [PiRole::Planner, PiRole::NodeAgent] {
            // This checks ownership and late binding, not cold-import latency.
            // Concurrent native SDK imports can be slow on hosted Windows.
            schedule(&config, role, false, Duration::from_secs(90)).unwrap();
        }
        let mut hosts = Vec::new();
        for role in [PiRole::Planner, PiRole::NodeAgent] {
            // Include command construction, spawn, handshake and pool teardown;
            // racing an outer wait against the same RPC deadline hides errors.
            assert!(
                slot(role).get().unwrap().wait_idle(Duration::from_secs(120)),
                "{} preparation did not settle",
                role.name(),
            );
            let other = Config {
                model: "example/other".into(),
                ..config.clone()
            };
            let process = process_control::with_owner("prepared-test", || {
                assert!(claim_source(&config, role, temp.path(), false).is_none());
                claim_source(&other, role, &repository, false)
            })
            .unwrap_or_else(|| panic!("{} was not ready with a late-selected model", role.name()));
            assert!(claim_source(&config, role, &repository, false).is_none());
            let (mut child, stdout, stderr, tree, _, _) = process.commit();
            // Signal EOF to both hosts before waiting for either. A sibling
            // holding a pipe writer can otherwise keep the first host alive.
            drop(child.stdin.take());
            hosts.push((role, ChildReaper::new(child, tree), stdout, stderr));
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        for (role, mut host, _stdout, _stderr) in hosts {
            // Keep the reaper armed for both hosts if the test fails or times out.
            let child = host.as_mut();
            let status = loop {
                if let Some(status) = child.try_wait().unwrap() {
                    break status;
                }
                assert!(
                    Instant::now() < deadline,
                    "{} prewarm host (pid {}) did not exit after stdin EOF",
                    role.name(),
                    child.id(),
                );
                std::thread::sleep(Duration::from_millis(10));
            };
            host.tree.mark_reaped_if_empty();
            assert!(status.success(), "{} prewarm host exited with {status}", role.name());
        }
        assert_eq!(std::fs::read_dir(&repository).unwrap().count(), 0);
    }
}
