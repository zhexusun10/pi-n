//! Cross-platform process-tree ownership for Execution Instances.
//!
//! Unix uses a process group. Windows uses a Job Object with kill-on-close so
//! Node, Pi, shells, and their descendants share one lifecycle boundary.
use crate::keyed_gates::KeyedGates;
use crate::model::{ExecutionFailure, FailureKind};
use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, BTreeSet},
    process::{Child, Command},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock, Weak,
    },
    time::{Duration, Instant},
};

#[cfg(unix)]
use std::os::unix::process::CommandExt;

#[cfg(windows)]
use std::os::windows::io::{AsHandle, AsRawHandle, OwnedHandle};

#[cfg(not(feature = "fixture"))]
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ChildState { Running, Exited, Unknown }

#[cfg(not(feature = "fixture"))]
impl ChildState {
    pub(crate) fn observed(result: std::io::Result<Option<std::process::ExitStatus>>) -> Self {
        match result {
            Ok(Some(_)) => Self::Exited,
            Ok(None) => Self::Running,
            Err(_) => Self::Unknown,
        }
    }
}

/// Evidence that the original child can no longer accept work. This is
/// not a drain witness: cleanup must still wait for the leader and its tree.
#[cfg(not(feature = "fixture"))]
pub(crate) fn child_state(child: &mut Child) -> ChildState {
    #[cfg(windows)]
    {
        // Windows publishes the exit status before it signals the handle
        // observed by Child::try_wait. Query the owned handle, never a PID
        // that might have been reused. 259 is also a possible real exit code.
        const STILL_ACTIVE: u32 = 259;
        let mut code = STILL_ACTIVE;
        if unsafe { GetExitCodeProcess(child.as_raw_handle(), &mut code) } != 0 && code != STILL_ACTIVE {
            return ChildState::Exited;
        }
    }
    ChildState::observed(child.try_wait())
}

/// Observing a boundary does not own the worker or postpone its termination.
pub(crate) struct ProcessBoundary {
    #[cfg(unix)]
    pid: u32,
    #[cfg(windows)]
    job: usize,
    #[cfg(windows)]
    leader: OwnedHandle,
    // Termination runs from explicit owners, shutdown and Drop. Darwin reports
    // EPERM when the group is already reduced to zombies, so repeated Linux-style
    // cleanup must stay idempotent instead of surfacing a false failure.
    stopping: AtomicBool,
    terminated: AtomicBool,
    drained: AtomicBool,
    // Only an explicit Stop on this boundary records a signal result. None
    // also covers parking, cleanup, missing ownership and an already empty job.
    stop_signal: Mutex<Option<bool>>,
    #[cfg(test)]
    reject_stop_signal: AtomicBool,
}

// Keep the OS boundary observable even after its last worker drops (termination
// is asynchronous). Registry pins do not keep the worker alive or defer killing it.
struct ProcessTreeInner {
    boundary: Arc<ProcessBoundary>,
}

#[derive(Clone)]
pub struct ProcessTree(Arc<ProcessTreeInner>);

struct RegisteredProcess {
    owner: String,
    worker: Weak<ProcessTreeInner>,
    boundary: Weak<ProcessBoundary>,
    session: Option<(String, Arc<ProcessBoundary>)>,
    // The writer can relinquish authority without killing its process tree.
    // A weak interrupt addresses only one admission, never the next turn.
    source: Option<SourceWriter>,
}

struct SourceWriter {
    resident_owner: String,
    interrupt: Weak<AtomicBool>,
}

#[cfg(not(feature = "fixture"))]
pub(crate) fn bind_source_turn(tree: &ProcessTree, resident_owner: String) -> Arc<AtomicBool> {
    let interrupt = Arc::new(AtomicBool::new(false));
    let mut entries = registry().lock().unwrap_or_else(|e| e.into_inner());
    let entry = registered_process(&mut entries, tree).expect("owned source process");
    entry.source = Some(SourceWriter { resident_owner, interrupt: Arc::downgrade(&interrupt) });
    interrupt
}
type ProcessRegistry = OnceLock<Mutex<Vec<RegisteredProcess>>>;
static PROCESSES: ProcessRegistry = OnceLock::new();
thread_local! {
    static OWNER: RefCell<String> = const { RefCell::new(String::new()) };
    static LIMITS: Cell<JobLimits> = const { Cell::new(JobLimits { memory_bytes: None, cpu_rate: None }) };
}

/// Only checked, host-representable quotas may reach the native Job API.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct JobLimits {
    memory_bytes: Option<usize>,
    cpu_rate: Option<u32>,
}

impl JobLimits {
    pub(crate) fn new(memory_bytes: Option<u64>, cpu_rate: Option<u32>) -> Result<Self, String> {
        if !cfg!(windows) && (memory_bytes.is_some() || cpu_rate.is_some()) {
            return Err("Aggregate CPU/memory quotas require a supported native Job backend on this host; no per-process substitute".into());
        }
        let memory_bytes = memory_bytes
            .map(|bytes| {
                usize::try_from(bytes)
                    .ok()
                    .filter(|&n| n >= 32 * 1024 * 1024)
                    .ok_or("Native memory quota must be at least 32 MiB and fit the host")
            })
            .transpose()?;
        if cpu_rate.is_some_and(|rate| !(1..=10000).contains(&rate)) {
            return Err("Native CPU rate must be 1..10000 basis points".into());
        }
        Ok(Self {
            memory_bytes,
            cpu_rate,
        })
    }

    pub(crate) fn has_cpu_limit(self) -> bool {
        self.cpu_rate.is_some()
    }

    pub(crate) fn has_memory_limit(self) -> bool {
        self.memory_bytes.is_some()
    }
}

/// Limits are attached while the Windows child is still suspended. The TLS
/// binding is scoped to this writer, never leaked into another Run or metadata.
pub(crate) fn with_resource_limits<T>(limits: JobLimits, work: impl FnOnce() -> T) -> T {
    struct Restore(JobLimits);
    impl Drop for Restore {
        fn drop(&mut self) {
            LIMITS.set(self.0);
        }
    }
    let _restore = Restore(LIMITS.replace(limits));
    work()
}

/// Bind process launches in this thread to an individual Run.
pub(crate) fn current_owner() -> Option<String> {
    OWNER.with(|owner| {
        let owner = owner.borrow();
        (!owner.is_empty()).then(|| owner.clone())
    })
}

/// Extract the top-level Run identity from the active thread's owner scope
/// (stripping `:publication`, `:planner`, or `:node:...` suffixes).
pub(crate) fn current_run_id() -> Option<String> {
    current_owner().map(|owner| owner.split(':').next().unwrap_or(&owner).to_owned())
}

pub fn with_owner<T>(run_id: &str, work: impl FnOnce() -> T) -> T {
    struct Restore(String);
    impl Drop for Restore {
        fn drop(&mut self) {
            OWNER.with(|owner| *owner.borrow_mut() = std::mem::take(&mut self.0));
        }
    }
    let previous =
        OWNER.with(|owner| std::mem::replace(&mut *owner.borrow_mut(), run_id.to_owned()));
    let _restore = Restore(previous);
    work()
}

/// Bound a whole background operation, including time spent between Git
/// commands. Stop only its tracked children, never the enclosing Run.
pub(crate) fn within_deadline<T: Send + 'static>(
    deadline: Duration,
    work: impl FnOnce() -> T + Send + 'static,
) -> Option<T> {
    // Keep cancellation registered until both sides have retired, even if
    // the worker finishes just as the waiter decides to time out.
    struct Owner(String);
    impl Drop for Owner {
        fn drop(&mut self) {
            clear_owner_stop(&self.0);
        }
    }
    let owner = Arc::new(Owner(format!("bounded:{}", uuid::Uuid::new_v4())));
    let worker = Arc::clone(&owner);
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::Builder::new()
        .name("bounded-operation".into())
        .spawn(move || {
            let _ = sender.send(with_owner(&worker.0, work));
        })
        .ok()?;
    match receiver.recv_timeout(deadline) {
        Ok(value) => Some(value),
        Err(_) => {
            let _ = stop_owner(&owner.0);
            None
        }
    }
}

fn registry() -> &'static Mutex<Vec<RegisteredProcess>> {
    PROCESSES.get_or_init(|| Mutex::new(Vec::new()))
}

// Node session IDs are globally allocated UUIDs. Serialize only setup that can
// mutate that session or make an unregistered writer runnable, not the turn.
// Edits try this gate rather than waiting for setup while holding the Run mutex.
static SESSION_ACCESS: KeyedGates<String> = KeyedGates::new();
pub(crate) fn session_access(session: &str) -> Result<Arc<Mutex<()>>, String> {
    SESSION_ACCESS.get(session.into())
}

/// Only the speculative spawn and registration, never SDK readiness or a
/// foreground writer. Take this before trying session_access, so an edit
/// can join a racing spawn without waiting for an unrelated session owner.
#[cfg(not(feature = "fixture"))]
pub(crate) fn session_prewarm_spawn(session: &str) -> Result<Arc<Mutex<()>>, String> {
    static SPAWNS: KeyedGates<String> = KeyedGates::new();
    SPAWNS.get(session.into())
}

#[cfg(not(feature = "fixture"))]
pub(crate) fn with_session_prewarm_spawn<T>(
    session: &str, spawn: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let spawning = session_prewarm_spawn(session)?;
    let _spawn = spawning.lock().map_err(|error| error.to_string())?;
    let access = session_access(session)?;
    let _gate = access.try_lock().map_err(|_| "Session already in use")?;
    check_session_prewarm_start(session)?;
    spawn()
}

fn prune_registry(processes: &mut Vec<RegisteredProcess>) {
    processes.retain(|entry| {
        entry.worker.strong_count() > 0
            || entry
                .session
                .as_ref()
                .is_some_and(|(_, boundary)| !boundary.drained.load(Ordering::SeqCst))
    });
}

impl RegisteredProcess {
    fn active_source(&self) -> bool {
        self.source.as_ref().is_some_and(|source| source.interrupt.strong_count() > 0)
    }
}

/// Do not resume or rebind a session whose last stop is still draining. An
/// explicit retry may proceed once termination has actually settled.
pub(crate) fn check_session_writer_stop(session: &str) -> Result<(), String> {
    let pending: Vec<_> = registry()
        .lock()
        .map_err(|error| error.to_string())?
        .iter()
        .filter_map(|entry| {
            let (id, boundary) = entry.session.as_ref()?;
            (id == session
                && (entry.active_source() || entry.worker.strong_count() == 0 || boundary.stopping.load(Ordering::SeqCst)))
                .then(|| boundary.clone())
        })
        .collect();
    for boundary in pending {
        if !boundary.observe_drain()? {
            return Err("Cannot start the session: its previous writer has not drained".into());
        }
    }
    Ok(())
}

pub(crate) const SESSION_PREWARM_OWNER: &str = "node-session-prewarm";

/// A retired writer keeps its Run-scoped process boundary for explicit
/// cleanup, but no longer competes with the next session writer.
#[cfg(not(feature = "fixture"))]
pub(crate) fn reassign_to_service(tree: &ProcessTree, run: &str) -> Result<(), String> {
    // Only called after a confirmed writer fence or observed leader exit.
    // Transfer both identities under the registry lock. A session edit must
    // never select a service just because it once shared the writer's tree.
    transfer_owner(tree, &format!("source-service:{run}:{}", uuid::Uuid::new_v4()), |entry| {
        entry.session = None;
        entry.source = None;
    })
}

#[cfg(not(feature = "fixture"))]
fn check_session_prewarm_start(session: &str) -> Result<(), String> {
    let boundaries = session_boundaries(BoundaryUse::Observe, |entry| {
        entry.session.as_ref().is_some_and(|(id, _)| id == session)
    })?;
    for (_, boundary) in boundaries {
        if !boundary.observe_drain()? {
            return Err("Cannot prewarm a session with an existing writer".into());
        }
    }
    Ok(())
}

/// The caller holds the session setup gate. A cancelled ticket can still
/// have a live child, even if the pool never published it as ready.
pub(crate) fn drain_session_prewarm(session: &str, timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    let boundaries = session_boundaries(BoundaryUse::Stop, |entry| {
        entry.owner == SESSION_PREWARM_OWNER
            && entry.session.as_ref().is_some_and(|(id, _)| id == session)
    })?;
    terminate_and_drain(boundaries, deadline)
        .map_err(|error| format!("Cannot use the session until its prewarm exits: {error}"))
}

pub(crate) fn reap_session_writers() {
    let retired: Vec<_> = match registry().lock() {
        Ok(mut processes) => {
            prune_registry(&mut processes);
            processes
                .iter()
                .filter(|entry| entry.worker.strong_count() == 0)
                .filter_map(|entry| entry.session.as_ref().map(|(_, boundary)| boundary.clone()))
                .collect()
        }
        Err(_) => return,
    };
    for boundary in retired {
        // A failed termination must remain visible to the next edit.
        #[cfg(windows)]
        let _ = request_termination(&boundary);
        let _ = boundary.observe_drain();
    }
}

// Attempt-scoped cancellation closes the preparation/spawn/registration gap.
// Cleared only after the driver observes that attempt's worker has drained.
#[derive(Default)]
struct StoppedOwners {
    scopes: BTreeSet<String>,
    attempts: BTreeSet<String>,
}
static STOPPED_OWNERS: OnceLock<Mutex<StoppedOwners>> = OnceLock::new();
fn stopped_owners() -> &'static Mutex<StoppedOwners> {
    STOPPED_OWNERS.get_or_init(Default::default)
}
pub(crate) fn execution_owner(run: &str, node: &str, execution: &str) -> String {
    format!("{run}:node:{node}:execution:{execution}")
}
/// Planning owns a dedicated process boundary. Cancelling one conversation's
/// Planner turn must not terminate node agents or mergers. Run-wide cleanup
/// still matches the `{run}:` prefix used by `terminate_owner`.
pub(crate) fn planning_owner(run: &str) -> String {
    format!("{run}:planner")
}
/// Publication (including its Merger) owns a dedicated process boundary so
/// stopping a publication Merger does not kill unrelated concurrent node
/// workers while run-wide Stop still matches the `{run}:` prefix.
pub(crate) fn publication_owner(run: &str) -> String {
    format!("{run}:publication")
}
pub(crate) fn stop_owner(owner: &str) -> Result<(), String> {
    stopped_owners()
        .lock()
        .map_err(|e| e.to_string())?
        .scopes.insert(owner.into());
    terminate_owner(owner);
    Ok(())
}

/// Fence active attempts before releasing Runtime. A worker can finish
/// during the Pi handshake and clear its own stop; late drain must not
/// recreate that stop. The session gate stays held through the edit.
pub(crate) struct WriterDrain(Vec<String>);

impl WriterDrain {
    pub(crate) fn request(owners: Vec<String>) -> Result<Self, String> {
        let drain = Self(owners);
        {
            // Detach only these live source writers before fencing the attempt.
            // Serialize with transfer_owner: either settlement has already moved
            // the tree, or the edit leaves it under its resident identity.
            let mut stopped = stopped_owners().lock().map_err(|e| e.to_string())?;
            let mut entries = registry().lock().map_err(|e| e.to_string())?;
            for entry in entries.iter_mut().filter(|e| drain.matches(&e.owner)) {
                let Some(source) = &entry.source else { continue };
                let Some(interrupt) = source.interrupt.upgrade() else { continue };
                if check_paused(&entry.owner, &stopped).is_err() { continue; }
                entry.owner.clone_from(&source.resident_owner);
                interrupt.store(true, Ordering::Release);
            }
            stopped.scopes.extend(drain.0.iter().cloned());
        }
        cancel_operations(|owner| drain.matches(owner));
        Ok(drain)
    }

    fn matches(&self, owner: &str) -> bool {
        self.0.iter().any(|scope| owner_matches_scope(owner, scope))
    }

    /// The session gate excludes a new admission. Wait outside Runtime for
    /// the active owner to hand off its pipes before borrowing the old writer.
    #[cfg(not(feature = "fixture"))]
    pub(crate) fn wait_for_source(&self, session: &str, timeout: Duration) -> Result<(), String> {
        let deadline = Instant::now() + timeout;
        loop {
            let active = registry().lock().map_err(|e| e.to_string())?.iter().any(|entry| {
                entry.session.as_ref().is_some_and(|(id, _)| id == session)
                    && entry.active_source()
            });
            if !active { return Ok(()); }
            if Instant::now() >= deadline {
                return Err("Cannot confirm the active Pi writer stopped; keeping its services".into());
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Physical revocation comes after saved hosts have had the chance
    /// to relinquish just the writer. Never wait here under Runtime.
    pub(crate) fn drain(self, session: &str, timeout: Duration) -> Result<(), String> {
        let deadline = Instant::now() + timeout;
        let boundaries = session_boundaries(BoundaryUse::Edit, |entry| {
            self.matches(&entry.owner) || entry.session.as_ref().is_some_and(|(id, _)| id == session)
        })?;
        terminate_and_drain(boundaries, deadline)
            .map_err(|error| format!("Cannot edit the session until its writers stop: {error}"))
    }
}

type DrainBoundary = (Weak<ProcessTreeInner>, Arc<ProcessBoundary>);

enum BoundaryUse {
    #[cfg(not(feature = "fixture"))]
    Observe,
    Edit,
    Stop,
}

fn session_boundaries(
    purpose: BoundaryUse, matches: impl Fn(&RegisteredProcess) -> bool,
) -> Result<Vec<DrainBoundary>, String> {
    let mut processes = registry().lock().map_err(|error| error.to_string())?;
    prune_registry(&mut processes);
    if matches!(purpose, BoundaryUse::Edit) && processes.iter().any(|entry| {
        matches(entry) && entry.source.is_some() && entry.worker.strong_count() > 0
    }) {
        return Err("Cannot edit before the source writer confirms retirement".into());
    }
    Ok(processes
        .iter()
        .filter(|entry| matches(entry))
        .filter_map(|entry| {
            let boundary = entry.boundary.upgrade()?;
            // Linearize revocation with transfer_owner. Otherwise an edit
            // could capture a writer, let it become a retained service,
            // then signal the service using that stale selection.
            if matches!(purpose, BoundaryUse::Stop | BoundaryUse::Edit) {
                boundary.stopping.store(true, Ordering::SeqCst);
            }
            Some((entry.worker.clone(), boundary))
        })
        .collect())
}

fn terminate_and_drain(boundaries: Vec<DrainBoundary>, deadline: Instant) -> Result<(), String> {
    // Signal every selected boundary before polling any of them. Do not re-signal
    // a retired Unix PGID: the last worker already requested termination and
    // its numeric group ID could have since been recycled.
    for (worker, boundary) in &boundaries {
        if cfg!(windows) || worker.strong_count() > 0 {
            let _ = request_termination(boundary);
        }
    }
    for (_, boundary) in boundaries {
        boundary.drain_until(deadline)?;
    }
    Ok(())
}
pub(crate) fn clear_owner_stop(owner: &str) {
    if let Ok(mut stopped) = stopped_owners().lock() {
        stopped.scopes.remove(owner);
        stopped.attempts.remove(owner);
    }
}
fn owner_matches_scope(owner: &str, scope: &str) -> bool {
    owner == scope
        || (!scope.is_empty()
            && owner
                .strip_prefix(scope)
                .is_some_and(|rest| rest.starts_with(':')))
}

fn check_owner_stop(owner: &str) -> Result<(), ExecutionFailure> {
    check_paused(owner, &*stopped_owners().lock().map_err(|e| e.to_string())?)
        .map_err(|message| ExecutionFailure::new(FailureKind::UserPaused, message))?;
    if operations()
        .lock()
        .map_err(|error| error.to_string())?
        .iter()
        .any(|entry| {
            entry.owner == owner
                && entry.flag
                    .upgrade()
                    .is_some_and(|flag| flag.load(Ordering::SeqCst))
        })
    {
        return Err(ExecutionFailure::new(FailureKind::UserStopped, "Execution cancelled by user"));
    }
    Ok(())
}
fn check_paused(owner: &str, stopped: &StoppedOwners) -> Result<(), String> {
    if stopped.attempts.contains(owner)
        || stopped.scopes.iter().any(|scope| owner_matches_scope(owner, scope))
    {
        Err("Execution paused by user".into())
    } else {
        Ok(())
    }
}

pub(crate) fn sleep_interruptible(duration: Duration) -> Result<(), String> {
    let deadline = Instant::now() + duration;
    loop {
        check_current_owner_stop()?;
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return Ok(());
        };
        if remaining.is_zero() {
            return Ok(());
        }
        std::thread::sleep(remaining.min(Duration::from_millis(50)));
    }
}

pub(crate) fn check_current_owner_stop() -> Result<(), String> {
    check_current_owner_stop_typed().map_err(ExecutionFailure::into_message)
}

pub(crate) fn check_current_owner_stop_typed() -> Result<(), ExecutionFailure> {
    OWNER.with(|owner| check_owner_stop(&owner.borrow()))
}

// Multi-turn operations remain cancellable while no child process exists.
// Weak, scoped entries retire with the operation, so a later explicit retry
// under the same Run owner does not inherit its predecessor's cancellation.
struct ActiveOperation {
    owner: String,
    merger_id: Option<String>,
    flag: Weak<AtomicBool>,
}
static OPERATIONS: OnceLock<Mutex<Vec<ActiveOperation>>> = OnceLock::new();
fn operations() -> &'static Mutex<Vec<ActiveOperation>> {
    OPERATIONS.get_or_init(Default::default)
}

pub(crate) struct OperationControl {
    cancelled: Arc<AtomicBool>,
}
impl OperationControl {
    pub(crate) fn begin() -> Result<Self, String> {
        Self::reserve(&current_owner().unwrap_or_default(), None)
    }

    pub(crate) fn reserve_merger(owner: &str, execution_id: &str) -> Result<Self, String> {
        Self::reserve(owner, Some(execution_id.to_owned()))
    }

    fn reserve(owner: &str, merger_id: Option<String>) -> Result<Self, String> {
        let cancelled = Arc::new(AtomicBool::new(false));
        {
            let mut active = operations().lock().map_err(|error| error.to_string())?;
            active.retain(|entry| entry.flag.strong_count() > 0);
            active.push(ActiveOperation { owner: owner.to_owned(), merger_id, flag: Arc::downgrade(&cancelled) });
        }
        let control = Self { cancelled };
        check_owner_stop(owner).map_err(ExecutionFailure::into_message)?;
        Ok(control)
    }

    #[cfg(test)]
    pub(crate) fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
}
impl Drop for OperationControl {
    fn drop(&mut self) {
        if let Ok(mut active) = operations().lock() {
            let mine = Arc::downgrade(&self.cancelled);
            active.retain(|entry| entry.flag.strong_count() > 0 && !entry.flag.ptr_eq(&mine));
        }
    }
}

/// A Stop command never expands a literal execution name as a prefix. Keep
/// the preparation fence even if a native signal fails. Only the worker's
/// terminal handoff clears it.
pub(crate) fn stop_attempt(owner: &str) -> Result<(), String> {
    stopped_owners().lock().map_err(|e| e.to_string())?
        .attempts.insert(owner.to_owned());
    signal_exact(owner)
}

pub(crate) fn signal_exact(owner: &str) -> Result<(), String> {
    let active = operations().lock().map_err(|e| e.to_string())?;
    for entry in active.iter().filter(|entry| entry.owner == owner) {
        if let Some(flag) = entry.flag.upgrade() {
            flag.store(true, Ordering::SeqCst);
        }
    }
    drop(active);
    signal_trees(matching_trees(|candidate| candidate == owner)?)
}

/// Native acceptance is not drain. Attempt every tree, retaining errors
/// rather than short-circuiting or letting Drop masquerade as confirmation.
fn signal_trees(trees: Vec<ProcessTree>) -> Result<(), String> {
    let mut errors = Vec::new();
    for tree in trees {
        if let Err(error) = tree.signal_stop() {
            errors.push(error.to_string());
        }
    }
    if errors.is_empty() { Ok(()) } else { Err(errors.join("; ")) }
}

/// Merger owners can be reused (inline repair on a node or publication).
/// Pin the reservation identity, not the PID, worker name or Run prefix.
pub(crate) struct MergerStop {
    pub(crate) id: String,
    pub(crate) owner: String,
    flag: Weak<AtomicBool>,
}

impl MergerStop {
    pub(crate) fn capture(id: &str) -> Result<Option<Self>, String> {
        let active = operations().lock().map_err(|e| e.to_string())?;
        let mut candidates = active.iter().filter(|entry| entry.merger_id.as_deref() == Some(id));
        let Some(entry) = candidates.next() else { return Ok(None) };
        if candidates.next().is_some() {
            return Err("Ambiguous Merger reservation".into());
        }
        Ok(Some(Self {
            id: id.into(),
            owner: entry.owner.clone(),
            flag: entry.flag.clone(),
        }))
    }

    pub(crate) fn signal(&self) -> Result<(), String> {
        // Serialize with OperationControl::drop through tree capture only.
        // A replacement under the same owner cannot inherit this signal.
        let active = operations().lock().map_err(|e| e.to_string())?;
        let entry = active.iter().find(|entry| entry.flag.ptr_eq(&self.flag))
            .ok_or("Merger reservation retired")?;
        let flag = self.flag.upgrade().ok_or("Merger reservation retired")?;
        flag.store(true, Ordering::SeqCst);
        let trees = matching_trees(|owner| owner == entry.owner)?;
        drop(active);
        signal_trees(trees)
    }
}

/// Caller holds the Run lock and has matched the running Merger execution.
/// Inline repairs share their worker with the node/publication they unblock;
/// a continuation owns a separate worker. Neither is identified by node name.
pub(crate) fn stop_merger(execution_id: &str) -> Result<(), String> {
    MergerStop::capture(execution_id)?
        .ok_or("Merger execution is no longer active")?
        .signal()
}

fn cancel_operations(matches: impl Fn(&str) -> bool) {
    if let Ok(mut active) = operations().lock() {
        active.retain(|entry| {
            if let Some(flag) = entry.flag.upgrade() {
                if matches(&entry.owner) {
                    flag.store(true, Ordering::SeqCst);
                }
                true
            } else {
                false
            }
        });
    }
}

static RESULTS: OnceLock<Mutex<BTreeMap<String, Arc<AtomicBool>>>> = OnceLock::new();
fn results() -> &'static Mutex<BTreeMap<String, Arc<AtomicBool>>> {
    RESULTS.get_or_init(|| Mutex::new(BTreeMap::new()))
}

/// Cancellation also covers preparation and the spawn/registration gap. It is
/// separate from the Run mutex so an HTTP cancel never waits for the writer.
pub(crate) struct ResultControl {
    run: String,
    cancelled: Arc<AtomicBool>,
}
impl ResultControl {
    pub(crate) fn begin(run: &str) -> Result<Self, String> {
        let mut active = results().lock().map_err(|e| e.to_string())?;
        if active.contains_key(run) {
            return Err("A result execution is already active".into());
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        active.insert(run.into(), cancelled.clone());
        Ok(Self {
            run: run.into(),
            cancelled,
        })
    }
    pub(crate) fn check(&self) -> Result<(), String> {
        if self.cancelled.load(Ordering::SeqCst) {
            Err("Native result execution cancelled; partial workspace retained".into())
        } else {
            Ok(())
        }
    }
    pub(crate) fn finish<T>(
        &self,
        commit: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let mut active = results().lock().map_err(|e| e.to_string())?;
        self.check()?;
        let result = commit();
        active.remove(&self.run);
        result
    }
}
impl Drop for ResultControl {
    fn drop(&mut self) {
        if let Ok(mut active) = results().lock() {
            if active
                .get(&self.run)
                .is_some_and(|flag| Arc::ptr_eq(flag, &self.cancelled))
            {
                active.remove(&self.run);
            }
        }
    }
}
pub(crate) fn cancel_result(run: &str) -> Result<(), String> {
    {
        let active = results().lock().map_err(|e| e.to_string())?;
        active
            .get(run)
            .ok_or("No active result execution to cancel")?
            .store(true, Ordering::SeqCst);
    }
    terminate_owner(run);
    Ok(())
}

/// Configure the child before spawn. Unix process groups are created by the
/// child itself; Windows children are assigned to a Job immediately after
/// spawn by `track`.
pub fn configure_command(command: &mut Command) {
    #[cfg(unix)]
    {
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NEW_PROCESS_GROUP keeps console cancellation independent from
        // the backend console. CREATE_SUSPENDED closes the gap before the Job
        // Object is attached; track resumes the process after assignment.
        command.creation_flags(0x0000_0200 | 0x0000_0004);
    }
}

/// On macOS std creates each pipe and sets FD_CLOEXEC in separate syscalls.
/// A concurrent spawn in that window can inherit a sibling's pipe writer,
/// keeping e.g. Git stderr open for the lifetime of an unrelated Pi worker.
/// Serialize only spawn, never registration, I/O or waiting for the child.
pub(crate) fn spawn_child(command: &mut Command) -> std::io::Result<Child> {
    #[cfg(target_os = "macos")]
    static SPAWN: Mutex<()> = Mutex::new(());
    #[cfg(target_os = "macos")]
    let _guard = SPAWN.lock().unwrap_or_else(|e| e.into_inner());
    command.spawn()
}

pub fn track(child: &Child) -> Result<ProcessTree, String> {
    track_process(child, None).map_err(ExecutionFailure::into_message)
}

/// The caller holds the session gate, if any, from before spawn through
/// registration (Unix starts immediately; Windows resumes after registration).
pub(crate) fn spawn_tracked(
    command: &mut Command,
    session: Option<&str>,
) -> Result<(Child, ProcessTree), String> {
    spawn_tracked_typed(command, session).map_err(ExecutionFailure::into_message)
}

pub(crate) fn spawn_tracked_typed(
    command: &mut Command,
    session: Option<&str>,
) -> Result<(Child, ProcessTree), ExecutionFailure> {
    check_current_owner_stop_typed()?;
    let mut child = spawn_child(command)
        .map_err(|error| format!("Cannot start Execution Instance Engine: {error}"))?;
    let tree = track_process(&child, session).inspect_err(|_| {
        let _ = child.kill();
        let _ = child.wait();
    })?;
    Ok((child, tree))
}

fn track_process(child: &Child, session: Option<&str>) -> Result<ProcessTree, ExecutionFailure> {
    #[cfg(windows)]
    let leader = child.as_handle().try_clone_to_owned().map_err(|error| {
        format!("Cannot retain Windows process handle for drain: {error}")
    })?;
    let boundary = Arc::new(ProcessBoundary {
        #[cfg(unix)]
        pid: child.id(),
        #[cfg(windows)]
        job: create_job(child)?,
        #[cfg(windows)]
        leader,
        stopping: AtomicBool::new(false),
        terminated: AtomicBool::new(false),
        drained: AtomicBool::new(false),
        stop_signal: Mutex::new(None),
        #[cfg(test)]
        reject_stop_signal: AtomicBool::new(false),
    });
    let tree = ProcessTree(Arc::new(ProcessTreeInner {
        boundary: boundary.clone(),
    }));
    let owner = OWNER.with(|owner| owner.borrow().clone());
    {
        let mut processes = registry().lock().map_err(|error| error.to_string())?;
        prune_registry(&mut processes);
        processes.push(RegisteredProcess {
            owner: owner.clone(),
            worker: Arc::downgrade(&tree.0),
            boundary: Arc::downgrade(&boundary),
            session: session.map(|id| (id.into(), boundary)),
            source: None,
        });
    }
    if let Err(error) = check_owner_stop(&owner) {
        tree.terminate();
        return Err(error);
    }
    if results()
        .lock()
        .map_err(|e| e.to_string())?
        .iter()
        .any(|(run, flag)| owner_matches_scope(&owner, run) && flag.load(Ordering::SeqCst))
    {
        tree.terminate();
        return Err("Native result execution cancelled before process registration".into());
    }
    // A Windows child stays suspended until the Job is tracked and the late
    // cancellation checks have passed. A concurrent stop can now find the Job
    // even if it wins just before resume.
    #[cfg(windows)]
    resume_child(child)?;
    Ok(tree)
}

/// A prestarted worker becomes owned by the Run only when its prompt is
/// accepted. Cancellation then kills it just like a normally spawned agent.
pub fn assign_to_current_owner(tree: &ProcessTree) -> Result<(), String> {
    let owner = OWNER.with(|owner| owner.borrow().clone());
    if let Err(error) = reassign_owner(tree, &owner).and_then(|()| check_current_owner_stop()) {
        tree.terminate();
        return Err(error);
    }
    Ok(())
}

/// Move an already-tracked lifecycle boundary to another owner namespace.
///
/// A settled Serial turn parks its process tree, and a source Planner can retain
/// its remaining background services after the Pi worker exits. Their trees
/// move away from the active execution owner so Run completion cannot kill
/// them; backend shutdown and explicit Run cleanup still reclaim them.
/// Claiming a parked Serial tree re-keys it back to the new execution owner.
pub fn reassign_owner(tree: &ProcessTree, owner: &str) -> Result<(), String> {
    transfer_owner(tree, owner, |_| {})
}

fn transfer_owner(
    tree: &ProcessTree, owner: &str, transfer: impl FnOnce(&mut RegisteredProcess),
) -> Result<(), String> {
    // Keep the stop flag and ownership transition ordered in both directions:
    // a parking worker cannot leave a stopped attempt and a resident worker
    // cannot enter one. Never wait for a process with either lock held.
    let stopped = stopped_owners().lock().map_err(|error| error.to_string())?;
    check_paused(owner, &stopped)?;
    let mut processes = registry().lock().map_err(|error| error.to_string())?;
    let entry = registered_process(&mut processes, tree)?;
    check_paused(&entry.owner, &stopped)?;
    if tree.is_stopping() {
        return Err("Cannot transfer a stopping process tree".into());
    }
    entry.owner = owner.to_owned();
    transfer(entry);
    Ok(())
}

#[cfg(not(feature = "fixture"))]
pub(crate) fn bind_session_writer(tree: &ProcessTree, session: &str) -> Result<(), String> {
    let mut processes = registry().lock().map_err(|error| error.to_string())?;
    registered_process(&mut processes, tree)?.session =
        Some((session.into(), tree.0.boundary.clone()));
    Ok(())
}

fn registered_process<'a>(
    processes: &'a mut [RegisteredProcess],
    tree: &ProcessTree,
) -> Result<&'a mut RegisteredProcess, String> {
    let weak = Arc::downgrade(&tree.0);
    processes
        .iter_mut()
        .find(|entry| entry.worker.ptr_eq(&weak))
        .ok_or("Process tree is no longer tracked".into())
}

fn retry_termination(mut terminate: impl FnMut() -> std::io::Result<()>) -> std::io::Result<()> {
    for attempt in 1..=3 {
        match terminate() {
            Ok(()) => return Ok(()),
            Err(error) => {
                // Drop must not panic, including when stderr is unavailable.
                use std::io::Write;
                let _ = writeln!(
                    std::io::stderr(),
                    "Process-tree termination attempt {attempt}/3 failed: {error}"
                );
                if attempt == 3 {
                    return Err(error);
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        }
    }
    Ok(())
}

/// Darwin returns EPERM instead of ESRCH when a process group contains only
/// zombies (for example the leader was already reaped by `wait`). Pi^n's
/// own descendants stay under the same UID, so a live child remains signalable;
/// the EPERM outcome means no writer under this lifecycle boundary is left to
/// terminate. Linux may still report success for zombie-only groups; its live
/// member checks additionally inspect /proc.
#[cfg(unix)]
fn no_signalable_members(error: &std::io::Error) -> bool {
    error.raw_os_error() == Some(libc::ESRCH)
        || cfg!(target_os = "macos") && error.raw_os_error() == Some(libc::EPERM)
}

#[cfg(unix)]
fn group_has_live_members(pid: u32) -> std::io::Result<bool> {
    if unsafe { libc::kill(-(pid as i32), 0) } != 0 {
        let error = std::io::Error::last_os_error();
        return if no_signalable_members(&error) {
            Ok(false)
        } else {
            Err(error)
        };
    }
    #[cfg(target_os = "linux")]
    {
        // A container's PID 1 may never reap orphaned children. Signal 0 then
        // keeps succeeding after SIGKILL although no writer can run. Require
        // two stable, nonempty zombie-only snapshots before declaring drain.
        let first = linux_zombie_members(pid)?;
        return match first {
            Some(members) if !members.is_empty() => {
                // hidepid can omit other-UID members entirely, rather than
                // making stat reads fail. Keep the signal-based refusal when
                // this mount cannot provide a complete membership inventory.
                let mounts = std::fs::read_to_string("/proc/self/mountinfo")?;
                if !linux_proc_visible(&mounts) {
                    return Ok(true);
                }
                Ok(linux_zombie_members(pid)?.as_ref() != Some(&members))
            }
            _ => Ok(true),
        };
    }
    #[cfg(not(target_os = "linux"))]
    Ok(true)
}

#[cfg(target_os = "linux")]
fn linux_proc_visible(mounts: &str) -> bool {
    let mut found = false;
    for line in mounts.lines() {
        let Some((mount, filesystem)) = line.split_once(" - ") else {
            return false;
        };
        let fields = mount.split_ascii_whitespace().collect::<Vec<_>>();
        let filesystem = filesystem.split_ascii_whitespace().collect::<Vec<_>>();
        if fields.len() < 6 || filesystem.len() < 3 {
            return false;
        }
        if fields[4] == "/proc" {
            if filesystem[0] != "proc" {
                return false;
            }
            found = true;
            for option in fields[5].split(',').chain(filesystem[2].split(',')) {
                if option
                    .strip_prefix("hidepid=")
                    .is_some_and(|value| value != "0")
                {
                    return false;
                }
            }
        }
    }
    found
}

#[cfg(target_os = "linux")]
fn linux_process_stat(bytes: &[u8]) -> std::io::Result<(u8, Option<u32>, u64)> {
    let invalid = || {
        std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "Invalid /proc process stat",
        )
    };
    // comm can contain whitespace, parentheses and non-UTF-8 bytes. Only the
    // numeric/state suffix after its final ')' has the kernel's ASCII grammar.
    let end = bytes
        .iter()
        .rposition(|byte| *byte == b')')
        .ok_or_else(invalid)?;
    let suffix = std::str::from_utf8(&bytes[end + 1..]).map_err(|_| invalid())?;
    let fields = suffix.split_ascii_whitespace().collect::<Vec<_>>();
    if fields.len() < 20 || fields[0].len() != 1 {
        return Err(invalid());
    }
    // Linux's do_task_stat initializes pgid to -1 when lock_task_sighand fails
    // during task teardown, so exiting processes legitimately report -1.
    let raw_pgid: i32 = fields[2].parse().map_err(|_| invalid())?;
    if raw_pgid < -1 {
        return Err(invalid());
    }
    Ok((
        fields[0].as_bytes()[0],
        u32::try_from(raw_pgid).ok(),
        fields[19].parse().map_err(|_| invalid())?,
    ))
}

#[cfg(target_os = "linux")]
fn linux_zombie_members(group: u32) -> std::io::Result<Option<BTreeSet<(u32, u64)>>> {
    // Fast path: if the group leader is still alive and in this process group,
    // no full `/proc` table scan is needed to know live members remain.
    if let Some((state, pgid, _)) = linux_stat_at(&std::path::PathBuf::from(format!("/proc/{group}")))? {
        if pgid == Some(group) && !matches!(state, b'Z' | b'X' | b'x') {
            return Ok(None);
        }
    }
    let mut members = BTreeSet::new();
    for entry in std::fs::read_dir("/proc")? {
        let entry = entry?;
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        let Some((state, pgid, started)) = linux_stat_at(&entry.path())? else {
            continue;
        };
        if pgid == Some(group) {
            if !matches!(state, b'Z' | b'X' | b'x') {
                return Ok(None);
            }
            members.insert((pid, started));
            // pthread_exit can leave a zombie leader with live writer threads.
            // /proc's top-level entries enumerate leaders, not those threads.
            let tasks = match std::fs::read_dir(entry.path().join("task")) {
                Ok(tasks) => tasks,
                // Some kernels hide task entries after pthread_exit. Losing
                // that visibility cannot establish that every thread exited.
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(error) => return Err(error),
            };
            let mut observed_leader = false;
            for task in tasks {
                let task = task?;
                let Ok(tid) = task.file_name().to_string_lossy().parse::<u32>() else {
                    continue;
                };
                if let Some((state, pgid, started)) = linux_stat_at(&task.path())? {
                    if pgid == Some(group) {
                        observed_leader |= tid == pid;
                        if !matches!(state, b'Z' | b'X' | b'x') {
                            return Ok(None);
                        }
                        members.insert((tid, started));
                    }
                }
            }
            if !observed_leader {
                return Ok(None);
            }
        }
    }
    Ok(Some(members))
}

#[cfg(target_os = "linux")]
fn linux_stat_at(directory: &std::path::Path) -> std::io::Result<Option<(u8, Option<u32>, u64)>> {
    let stat_path = directory.join("stat");
    for delay_ms in [1u64, 2, 5, 0] {
        match std::fs::read(&stat_path) {
            Ok(bytes) if bytes.is_empty() => {
                // On Linux procfs, a process exiting between open() and read()
                // can yield an empty 0-byte read instead of ESRCH. Retry briefly
                // so a genuinely vanished process resolves to Ok(None), while a
                // persistently empty stat file still fails closed.
                if delay_ms > 0 {
                    std::thread::sleep(std::time::Duration::from_millis(delay_ms));
                    continue;
                }
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "Invalid /proc process stat",
                ));
            }
            Ok(bytes) => return linux_process_stat(&bytes).map(Some),
            Err(error)
                if error.kind() == std::io::ErrorKind::NotFound
                    || error.raw_os_error() == Some(libc::ESRCH) =>
            {
                return Ok(None);
            }
            // An unreadable process must not be assumed to have exited.
            Err(error) => return Err(error),
        }
    }
    unreachable!()
}

#[cfg(unix)]
const TERMINATION_SIGNAL: libc::c_int = libc::SIGKILL;
#[cfg(windows)]
// Distinguish our Job termination from a provider's ordinary exit(1).
const TERMINATION_CODE: u32 = 0xe000_504e;

fn request_termination(boundary: &ProcessBoundary) -> std::io::Result<()> {
    // Serialize cleanup with signal_stop. A cleanup termination cannot
    // race the Stop call and acquire its delivery evidence.
    let _signal = boundary.stop_signal.lock().unwrap_or_else(|e| e.into_inner());
    send_termination(boundary).map(drop)
}

// True only for a native call that actually accepted this signal.
fn send_termination(boundary: &ProcessBoundary) -> std::io::Result<bool> {
    boundary.stopping.store(true, Ordering::SeqCst);
    if boundary.terminated.load(Ordering::SeqCst) || boundary.drained.load(Ordering::SeqCst) {
        return Ok(false);
    }
    #[cfg(unix)]
    {
        let pid = i32::try_from(boundary.pid)
            .ok()
            .filter(|pid| *pid > 1)
            .ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::InvalidInput, "Invalid process group ID")
            })?;
        if unsafe { libc::kill(-pid, TERMINATION_SIGNAL) } != 0 {
            let error = std::io::Error::last_os_error();
            if !no_signalable_members(&error) {
                return Err(std::io::Error::new(
                    error.kind(),
                    format!("kill process group {pid}: {error}"),
                ));
            }
            boundary.drained.store(true, Ordering::SeqCst);
            return Ok(false);
        }
    }
    #[cfg(windows)]
    unsafe {
        if TerminateJobObject(boundary.job as RawHandle, TERMINATION_CODE) == 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    boundary.terminated.store(true, Ordering::SeqCst);
    Ok(true)
}

/// An in-boundary writer may finish on its own within this window; the node
/// remains `running` while it does. A leaked, long-lived helper (for example a
/// browser launched in the background) is terminated after the grace, so the run
/// cannot be wedged forever.
pub const HANDOFF_DRAIN_GRACE: std::time::Duration = std::time::Duration::from_secs(10);
/// Post-termination confirmation window; SIGKILL delivery is asynchronous.
const POST_TERMINATE_DRAIN: std::time::Duration = std::time::Duration::from_secs(5);
/// Observe-only check used by tests and callers that already terminated, and
/// the historical natural-drain window preserved for native commands.
pub(crate) const OBSERVE_DRAIN: std::time::Duration = std::time::Duration::from_millis(500);

// Read native termination evidence, never a formatted status or stderr.
fn interrupted_exit(status: std::process::ExitStatus, scoped: bool) -> bool {
    if matches!(status.code(), Some(130 | 143)) {
        return true;
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        status.signal().is_some_and(|signal| {
            scoped || matches!(signal, libc::SIGINT | libc::SIGTERM)
        })
    }
    #[cfg(windows)]
    {
        let _ = scoped;
        status.code() == Some(0xc000013a_u32 as i32)
    }
}

impl ProcessTree {
    /// Observe-only drain check with the default handoff budget.
    ///
    /// A successful model response is not a process-drain barrier: callers that
    /// already own termination use this to confirm the lifecycle boundary is
    /// empty. Production handoff uses [`Self::drain_for_handoff`] instead, so a
    /// completed turn is not failed while a killable descendant is still alive.
    pub fn ensure_drained(&self) -> Result<(), String> {
        self.drain(OBSERVE_DRAIN)
    }

    /// Wait for the lifecycle boundary to drain on its own, then terminate and
    /// confirm it is empty before a managed snapshot/handoff.
    ///
    /// The caller keeps the node `running` during `grace`, so a short-lived
    /// helper can flush and exit instead of being killed mid-work. Only a
    /// leftover still alive after that window is terminated, followed by a
    /// bounded drain confirmation. An unavailable boundary query is not proof
    /// of exit. This only accounts for processes inside the owned boundary.
    pub fn drain_for_handoff(&self, grace: std::time::Duration) -> Result<(), String> {
        if self.drain(grace).is_ok() {
            return Ok(());
        }
        // Still alive after the grace: the boundary is ours to clear. Keep the
        // fact observable so a repeated agent-side leak can be diagnosed.
        use std::io::Write;
        let _ = writeln!(
            std::io::stderr(),
            "Managed handoff: background writer(s) did not drain within {grace:?}; terminating the process boundary"
        );
        self.terminate();
        self.drain(POST_TERMINATE_DRAIN)
    }

    #[cfg(not(feature = "fixture"))]
    pub(crate) fn observer(&self) -> Arc<ProcessBoundary> {
        Arc::clone(&self.0.boundary)
    }

    #[cfg(not(feature = "fixture"))]
    pub(crate) fn leader_is_alone(&self) -> bool {
        self.0.boundary.leader_is_alone()
    }

    /// Whether any process is still alive inside this lifecycle boundary.
    ///
    /// Used to decide whether a source Planner left background services that
    /// need a held owner after its Pi worker exits.
    pub fn has_live_members(&self) -> bool {
        !self.0.boundary.observe_drain().unwrap_or(false)
    }

    fn drain(&self, budget: Duration) -> Result<(), String> {
        self.drain_until(Instant::now() + budget)
    }

    pub(crate) fn drain_until(&self, deadline: Instant) -> Result<(), String> {
        self.0.boundary.drain_until(deadline)
    }

    #[cfg(all(test, feature = "fixture"))]
    pub(crate) fn reject_stop_signal(&self) {
        self.0.boundary.reject_stop_signal.store(true, Ordering::SeqCst);
    }

    fn signal_stop(&self) -> std::io::Result<()> {
        let boundary = &self.0.boundary;
        let mut signal = boundary.stop_signal.lock().unwrap_or_else(|e| e.into_inner());
        boundary.stopping.store(true, Ordering::SeqCst);
        retry_termination(|| {
            #[cfg(test)]
            if boundary.reject_stop_signal.load(Ordering::SeqCst) {
                *signal = Some(false);
                return Err(std::io::ErrorKind::PermissionDenied.into());
            }
            match send_termination(boundary) {
                Ok(true) => *signal = Some(true),
                Ok(false) => (),
                Err(error) => {
                    *signal = Some(false);
                    return Err(error);
                }
            }
            Ok(())
        })
    }

    pub(crate) fn stop_signal_sent(&self) -> Option<bool> {
        *self.0.boundary.stop_signal.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn terminate(&self) {
        let _ = retry_termination(|| request_termination(&self.0.boundary));
    }

    /// Remember confirmed emptiness, so cleanup never signals a reused PGID.
    pub fn mark_reaped_if_empty(&self) {
        let _ = self.0.boundary.observe_drain();
    }

    // A reservation can be cancelled after Pi has failed independently. Only
    // attribute our own termination to it, before drain or output callbacks.
    pub(crate) fn interruption_kind(
        &self,
        operation: Option<&OperationControl>,
        status: std::process::ExitStatus,
    ) -> Option<FailureKind> {
        #[cfg(unix)]
        let killed = {
            use std::os::unix::process::ExitStatusExt;
            status.signal() == Some(TERMINATION_SIGNAL)
        };
        #[cfg(windows)]
        let killed = status.code() == Some(TERMINATION_CODE as i32);
        // Operation cancellation can arrive after a timeout or cleanup
        // already terminated this tree. It is not native Stop evidence.
        if killed && self.stop_signal_sent() == Some(true) {
            Some(FailureKind::UserStopped)
        } else {
            interrupted_exit(status, operation.is_some()).then_some(FailureKind::ProcessInterrupted)
        }
    }

    pub(crate) fn is_stopping(&self) -> bool {
        self.0.boundary.is_stopping()
    }
}

#[cfg(all(target_os = "linux", not(feature = "fixture")))]
fn linux_leader_is_alone(leader: u32) -> std::io::Result<bool> {
    use std::fs;
    if !linux_proc_visible(&fs::read_to_string("/proc/self/mountinfo")?) {
        return Ok(false);
    }
    // A direct child can start its own process group. Linux lists children
    // separately for every thread that spawned one.
    for task in fs::read_dir(format!("/proc/{leader}/task"))? {
        if !fs::read(task?.path().join("children"))?.is_empty() {
            return Ok(false);
        }
    }
    let mut found = false;
    for entry in fs::read_dir("/proc")? {
        let Ok(pid) = entry?.file_name().to_string_lossy().parse::<libc::pid_t>() else {
            continue;
        };
        let group = unsafe { libc::getpgid(pid) };
        if group < 0 {
            let error = std::io::Error::last_os_error();
            if error.raw_os_error() != Some(libc::ESRCH) {
                return Err(error);
            }
        } else if group as u32 == leader {
            if pid as u32 != leader {
                return Ok(false);
            }
            found = true;
        }
    }
    Ok(found)
}

impl ProcessBoundary {
    fn is_stopping(&self) -> bool {
        self.stopping.load(Ordering::SeqCst) || self.drained.load(Ordering::SeqCst)
    }

    /// Advisory LRU check, never proof of writer drain. A failed or ambiguous
    /// query pins the agent. Keep the service-preserving handoff even on success:
    /// a child may start between this observation and closing the RPC pipe.
    #[cfg(not(feature = "fixture"))]
    pub(crate) fn leader_is_alone(&self) -> bool {
        if self.is_stopping() {
            return false;
        }
        #[cfg(windows)]
        {
            // Check the leader *after* accounting: a lone surviving service
            // must not be mistaken for a lone agent.
            self.job_active_processes() == Ok(1)
                && unsafe { WaitForSingleObject(self.leader.as_raw_handle(), 0) } == 258
        }
        #[cfg(target_os = "macos")]
        {
            // libproc returns bytes. Also check direct children that created
            // their own process group (e.g. a detached shell).
            const PROC_PGRP_ONLY: u32 = 2;
            const PROC_PPID_ONLY: u32 = 6;
            let mut pids = [0 as libc::pid_t; 2];
            let bytes = std::mem::size_of_val(&pids) as libc::c_int;
            unsafe {
                let members =
                    libc::proc_listpids(PROC_PGRP_ONLY, self.pid, pids.as_mut_ptr().cast(), bytes);
                if members != std::mem::size_of::<libc::pid_t>() as libc::c_int
                    || pids[0] != self.pid as libc::pid_t
                {
                    return false;
                }
                // proc_listpids returns zero for both an empty list and errors.
                *libc::__error() = 0;
                libc::proc_listpids(PROC_PPID_ONLY, self.pid, pids.as_mut_ptr().cast(), bytes) == 0
                    && *libc::__error() == 0
            }
        }
        #[cfg(target_os = "linux")]
        {
            linux_leader_is_alone(self.pid).unwrap_or(false)
        }
        #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
        {
            false
        }
    }

    #[cfg(windows)]
    fn job_active_processes(&self) -> Result<u32, String> {
        unsafe {
            let mut info: JobObjectBasicAccountingInformation = std::mem::zeroed();
            if QueryInformationJobObject(
                self.job as RawHandle,
                1,
                (&mut info as *mut JobObjectBasicAccountingInformation).cast(),
                std::mem::size_of_val(&info) as u32,
                std::ptr::null_mut(),
            ) == 0
            {
                return Err(windows_error("QueryInformationJobObject (drain)"));
            }
            Ok(info.active_processes)
        }
    }

    fn observe_drain(&self) -> Result<bool, String> {
        if self.drained.load(Ordering::SeqCst) {
            return Ok(true);
        }
        #[cfg(windows)]
        let active = unsafe {
            // Job accounting is not a wait on the Pi process handle. Keep a
            // separate exit witness for the session leader, even after the
            // driver's Child and process-tree lease have been dropped.
            match WaitForSingleObject(self.leader.as_raw_handle(), 0) {
                0 => (), // WAIT_OBJECT_0
                258 => return Ok(false), // WAIT_TIMEOUT
                _ => return Err(windows_error("WaitForSingleObject (drain)")),
            }
            self.job_active_processes()? > 0
        };
        #[cfg(unix)]
        let active = group_has_live_members(self.pid)
            .map_err(|error| format!("Cannot confirm native process drain: {error}"))?;
        if !active {
            self.drained.store(true, Ordering::SeqCst);
        }
        Ok(!active)
    }

    pub(crate) fn drain_until(&self, deadline: Instant) -> Result<(), String> {
        // Successful kill only requests termination; confirm all members left.
        let mut poll_delay = Duration::from_millis(10);
        loop {
            if self.observe_drain()? {
                return Ok(());
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err("Managed background writers have not drained".into());
            }
            std::thread::sleep(poll_delay.min(remaining));
            poll_delay = (poll_delay * 2).min(Duration::from_millis(100));
        }
    }
}

impl Drop for ProcessTreeInner {
    fn drop(&mut self) {
        let _ = retry_termination(|| request_termination(&self.boundary));
    }
}

#[cfg(windows)]
impl Drop for ProcessBoundary {
    fn drop(&mut self) {
        unsafe {
            if self.job != 0 && CloseHandle(self.job as RawHandle) == 0 {
                use std::io::Write;
                let _ = writeln!(
                    std::io::stderr(),
                    "Closing process job failed: {}",
                    std::io::Error::last_os_error()
                );
            }
        }
    }
}

fn matching_trees(matches: impl Fn(&str) -> bool) -> Result<Vec<ProcessTree>, String> {
    let mut processes = registry().lock().map_err(|error| error.to_string())?;
    prune_registry(&mut processes);
    // Only upgrade matching weak refs. Dropping an unrelated last strong ref
    // here would run termination (and its retries) under the registry lock.
    Ok(processes
        .iter()
        .filter(|entry| matches(&entry.owner))
        .filter_map(|entry| entry.worker.upgrade().map(ProcessTree))
        .collect())
}

fn terminate_matching(matches: impl Fn(&str) -> bool) {
    cancel_operations(&matches);
    for tree in matching_trees(matches).unwrap_or_default() {
        tree.terminate();
    }
}

pub fn terminate_all() {
    terminate_matching(|_| true);
}

pub fn terminate_owner(run_id: &str) {
    terminate_matching(|owner| owner_matches_scope(owner, run_id));
}

pub fn terminate_node(run_id: &str, node: &str) {
    let target = format!("{run_id}:node:{node}");
    terminate_matching(|owner| owner_matches_scope(owner, &target));
}

#[cfg(windows)]
type RawHandle = *mut std::ffi::c_void;

#[cfg(windows)]
#[repr(C)]
struct IoCounters {
    read_operations: u64,
    write_operations: u64,
    other_operations: u64,
    read_bytes: u64,
    write_bytes: u64,
    other_bytes: u64,
}

#[cfg(windows)]
#[repr(C)]
struct JobObjectBasicLimitInformation {
    per_process_user_time_limit: i64,
    per_job_user_time_limit: i64,
    limit_flags: u32,
    minimum_working_set_size: usize,
    maximum_working_set_size: usize,
    active_process_limit: u32,
    affinity: usize,
    priority_class: u32,
    scheduling_class: u32,
}

#[cfg(windows)]
#[repr(C)]
struct JobObjectExtendedLimitInformation {
    basic: JobObjectBasicLimitInformation,
    io: IoCounters,
    process_memory_limit: usize,
    job_memory_limit: usize,
    peak_process_memory_used: usize,
    peak_job_memory_used: usize,
}

#[cfg(windows)]
#[repr(C)]
struct JobObjectBasicAccountingInformation {
    total_user_time: i64,
    total_kernel_time: i64,
    this_period_user_time: i64,
    this_period_kernel_time: i64,
    total_page_fault_count: u32,
    total_processes: u32,
    active_processes: u32,
    total_terminated_processes: u32,
}

#[cfg(windows)]
#[repr(C)]
struct JobObjectCpuRateControlInformation {
    control_flags: u32,
    cpu_rate: u32,
}

#[cfg(windows)]
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: u32 = 9;
#[cfg(windows)]
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn AssignProcessToJobObject(job: RawHandle, process: RawHandle) -> i32;
    fn CloseHandle(handle: RawHandle) -> i32;
    fn CreateJobObjectW(attributes: *const std::ffi::c_void, name: *const u16) -> RawHandle;
    #[cfg(not(feature = "fixture"))]
    fn GetExitCodeProcess(process: RawHandle, exit_code: *mut u32) -> i32;
    fn GetLastError() -> u32;
    fn SetInformationJobObject(
        job: RawHandle,
        class: u32,
        information: *mut std::ffi::c_void,
        length: u32,
    ) -> i32;
    fn TerminateJobObject(job: RawHandle, exit_code: u32) -> i32;
    fn WaitForSingleObject(handle: RawHandle, milliseconds: u32) -> u32;
    fn QueryInformationJobObject(
        job: RawHandle,
        class: u32,
        information: *mut std::ffi::c_void,
        length: u32,
        returned: *mut u32,
    ) -> i32;
}

#[cfg(windows)]
fn windows_error(operation: &str) -> String {
    format!("{operation} failed with Windows error {}", unsafe {
        GetLastError()
    })
}

#[cfg(windows)]
#[link(name = "ntdll")]
extern "system" {
    fn NtResumeProcess(process: RawHandle) -> i32;
}

#[cfg(windows)]
fn create_job(child: &Child) -> Result<usize, String> {
    let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if job.is_null() {
        return Err(windows_error("CreateJobObject"));
    }
    let selected = LIMITS.get();
    let mut limits = JobObjectExtendedLimitInformation {
        basic: JobObjectBasicLimitInformation {
            per_process_user_time_limit: 0,
            per_job_user_time_limit: 0,
            limit_flags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                | if selected.memory_bytes.is_some() {
                    0x0000_0200
                } else {
                    0
                },
            minimum_working_set_size: 0,
            maximum_working_set_size: 0,
            active_process_limit: 0,
            affinity: 0,
            priority_class: 0,
            scheduling_class: 0,
        },
        io: IoCounters {
            read_operations: 0,
            write_operations: 0,
            other_operations: 0,
            read_bytes: 0,
            write_bytes: 0,
            other_bytes: 0,
        },
        process_memory_limit: 0,
        job_memory_limit: selected.memory_bytes.unwrap_or(0),
        peak_process_memory_used: 0,
        peak_job_memory_used: 0,
    };
    let configured = unsafe {
        SetInformationJobObject(
            job,
            JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
            (&mut limits as *mut JobObjectExtendedLimitInformation).cast(),
            std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
        )
    } != 0;
    if !configured {
        let error = windows_error("SetInformationJobObject");
        unsafe { CloseHandle(job) };
        return Err(error);
    }
    if let Some(cpu_rate) = selected.cpu_rate {
        let mut cpu = JobObjectCpuRateControlInformation {
            control_flags: 0x1 | 0x4,
            cpu_rate,
        }; // ENABLE | HARD_CAP
        if unsafe {
            SetInformationJobObject(
                job,
                15,
                (&mut cpu as *mut JobObjectCpuRateControlInformation).cast(),
                std::mem::size_of_val(&cpu) as u32,
            )
        } == 0
        {
            let error = windows_error("SetInformationJobObject (CPU hard cap)");
            unsafe { CloseHandle(job) };
            return Err(error);
        }
    }
    let assigned =
        unsafe { AssignProcessToJobObject(job, child.as_raw_handle() as RawHandle) } != 0;
    if !assigned {
        let error = windows_error("AssignProcessToJobObject");
        unsafe { CloseHandle(job) };
        return Err(format!(
            "Cannot attach Execution Instance to a Windows Job Object: {error}. The host may already be in a non-nestable Job."
        ));
    }
    Ok(job as usize)
}

#[cfg(windows)]
fn resume_child(child: &Child) -> Result<(), String> {
    let status = unsafe { NtResumeProcess(child.as_raw_handle() as RawHandle) };
    if status == 0 {
        Ok(())
    } else {
        Err(format!(
            "NtResumeProcess failed with NTSTATUS 0x{:08x}",
            status as u32
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Stdio;

    #[test]
    fn writer_limits_restore_the_outer_scope_on_error_and_unwind() {
        // Exercise TLS independently of whether this host can launch a Windows Job.
        let outer = JobLimits {
            memory_bytes: None,
            cpu_rate: Some(2500),
        };
        assert_eq!(LIMITS.get(), JobLimits::default());
        with_resource_limits(outer, || {
            let result: Result<(), String> = with_resource_limits(JobLimits::default(), || {
                assert_eq!(LIMITS.get(), JobLimits::default());
                Err("writer failed".into())
            });
            assert_eq!(result.unwrap_err(), "writer failed");
            assert_eq!(LIMITS.get(), outer);
            let panic = std::panic::catch_unwind(|| {
                with_resource_limits(JobLimits::default(), || panic!("aborted writer"))
            });
            assert!(panic.is_err());
            assert_eq!(LIMITS.get(), outer);
        });
        assert_eq!(LIMITS.get(), JobLimits::default());
    }

    #[test]
    fn expired_deadline_blocks_work_still_waiting_for_a_gate() {
        let (release, gate) = std::sync::mpsc::channel();
        let (finished, result) = std::sync::mpsc::channel();
        let timed = within_deadline(Duration::from_millis(50), move || {
            gate.recv().unwrap();
            finished.send(check_current_owner_stop()).unwrap();
        });
        assert!(timed.is_none());
        assert!(check_current_owner_stop().is_ok(), "the caller is not cancelled");
        release.send(()).unwrap();
        assert!(result.recv_timeout(Duration::from_secs(5)).unwrap().is_err());
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn zombie_only_process_group_is_drained_and_repeated_cleanup_is_idempotent() {
        let mut command = Command::new("sh");
        command.args(["-c", "exit 0"]);
        configure_command(&mut command);
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut child = command.spawn().unwrap();
        let tree = track(&child).unwrap();
        // Observe exit without reaping, independent of scheduling/load. Linux
        // still reports this zombie-only process group as existing to signal 0.
        let mut info = unsafe { std::mem::zeroed::<libc::siginfo_t>() };
        assert_eq!(
            unsafe {
                libc::waitid(
                    libc::P_PID,
                    child.id(),
                    &mut info,
                    libc::WEXITED | libc::WNOWAIT,
                )
            },
            0
        );
        tree.ensure_drained()
            .expect("a zombie-only group must not fail drain");
        assert!(!tree.has_live_members());
        tree.terminate();
        tree.terminate(); // Owner cleanup, shutdown and Drop may all run.
        let _ = child.wait();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn proc_stat_names_cannot_forge_process_group_or_state() {
        let own = std::fs::read("/proc/self/stat").unwrap();
        let expected = linux_process_stat(&own).unwrap();
        assert_eq!(expected.1, Some(unsafe { libc::getpgrp() } as u32));
        let end = own.iter().rposition(|byte| *byte == b')').unwrap();
        let mut unusual = b"123 (name ) Z 1 999\n\xff)".to_vec();
        unusual.extend_from_slice(&own[end + 1..]);
        assert_eq!(linux_process_stat(&unusual).unwrap(), expected);
        // Exiting tasks whose sighand is detached legitimately report pgid = -1.
        let exiting = b"456 (dying) Z 0 -1 -1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 98765 0";
        assert_eq!(linux_process_stat(exiting).unwrap(), (b'Z', None, 98765));
        for invalid in [
            b"".as_slice(),
            b"123 (missing suffix)",
            b"123 (name) Z 1",
            b"456 (bad) Z 0 -2 -1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 98765 0",
        ] {
            assert!(linux_process_stat(invalid).is_err());
        }
        let temp = tempfile::tempdir().unwrap();
        assert_eq!(linux_stat_at(temp.path()).unwrap(), None);
        std::fs::write(temp.path().join("stat"), b"").unwrap();
        assert_eq!(
            linux_stat_at(temp.path()).unwrap_err().kind(),
            std::io::ErrorKind::InvalidData
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn incomplete_proc_visibility_cannot_authorize_a_zombie_drain() {
        let visible = "20 1 0:5 / /proc rw,nosuid,nodev - proc proc rw";
        assert!(linux_proc_visible(visible));
        for hidden in [
            "hidepid=1",
            "hidepid=2",
            "hidepid=invisible",
            "hidepid=ptraceable",
        ] {
            assert!(!linux_proc_visible(&format!("{visible},{hidden}")));
        }
        assert!(!linux_proc_visible(""));
        assert!(!linux_proc_visible("unparseable mount table"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn zombie_leader_with_live_writer_thread_is_not_drained() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("writer.c");
        let program = temp.path().join("writer");
        std::fs::write(&source, r#"
#include <pthread.h>
#include <unistd.h>
static void *writer(void *unused) { for (;;) usleep(10000); return 0; }
int main(void) { pthread_t thread; if (pthread_create(&thread, 0, writer, 0)) return 1; pthread_exit(0); }
"#).unwrap();
        let output = Command::new("cc")
            .args(["-pthread", "-o"])
            .arg(&program)
            .arg(&source)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let mut command = Command::new(&program);
        configure_command(&mut command);
        let mut child = command.spawn().unwrap();
        let tree = track(&child).unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let state = linux_stat_at(&std::path::PathBuf::from(format!("/proc/{}", child.id())))
                .unwrap()
                .unwrap()
                .0;
            if state == b'Z' {
                break;
            }
            assert!(std::time::Instant::now() < deadline, "leader did not exit");
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        let active = tree.has_live_members();
        let drained = tree.ensure_drained();
        // Reclaim the genuine writer even if an assertion below fails.
        tree.terminate();
        let _ = child.wait();
        assert!(active, "a zombie leader can still own a live writer thread");
        assert!(
            drained.is_err(),
            "live threads must continue to block sealing"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn darwin_permission_denied_only_means_the_group_has_no_signalable_members() {
        assert!(no_signalable_members(&std::io::Error::from_raw_os_error(
            libc::EPERM
        )));
        assert!(no_signalable_members(&std::io::Error::from_raw_os_error(
            libc::ESRCH
        )));
        assert!(!no_signalable_members(&std::io::Error::from_raw_os_error(
            libc::EACCES
        )));
    }

    #[test]
    fn interruption_uses_native_exit_evidence() {
        #[cfg(unix)]
        {
            use std::os::unix::process::ExitStatusExt;
            let raw = std::process::ExitStatus::from_raw;
            assert!(interrupted_exit(raw(130 << 8), false));
            assert!(interrupted_exit(raw(libc::SIGTERM), false));
            assert!(interrupted_exit(raw(libc::SIGINT), false));
            assert!(interrupted_exit(raw(libc::SIGKILL), true));
            assert!(!interrupted_exit(raw(1 << 8), true));
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::ExitStatusExt;
            let raw = std::process::ExitStatus::from_raw;
            assert!(interrupted_exit(raw(0xc000013a), false));
            assert!(interrupted_exit(raw(143), false));
            assert!(!interrupted_exit(raw(1), true));
        }
    }

    #[test]
    fn termination_retries_transient_errors_and_bounds_failures() {
        let mut attempts = 0;
        retry_termination(|| {
            attempts += 1;
            if attempts < 3 {
                Err(std::io::Error::from(std::io::ErrorKind::Interrupted))
            } else {
                Ok(())
            }
        })
        .unwrap();
        assert_eq!(attempts, 3);
        attempts = 0;
        assert!(retry_termination(|| {
            attempts += 1;
            Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
        })
        .is_err());
        assert_eq!(attempts, 3);
    }

    #[test]
    fn result_cancellation_covers_preparation_and_is_linearized_with_commit() {
        let run = "result-cancel-barrier-test";
        let control = ResultControl::begin(run).unwrap();
        assert!(ResultControl::begin(run).is_err());
        cancel_result(run).unwrap();
        assert!(control.check().is_err());
        let mut committed = false;
        assert!(control
            .finish(|| {
                committed = true;
                Ok(())
            })
            .is_err());
        assert!(!committed);
        drop(control);
        let retry = ResultControl::begin(run).unwrap();
        retry.check().unwrap();
        retry.finish(|| Ok(())).unwrap();
        assert!(
            cancel_result(run).is_err(),
            "completed scopes cannot acknowledge a fictitious cancellation"
        );
    }

    #[test]
    fn execution_pause_covers_late_registration_without_poisoning_the_next_attempt() {
        let owner = execution_owner("late-pause-test", "worker", "first");
        stop_owner(&owner).unwrap();
        with_owner(&owner, || {
            assert!(check_current_owner_stop().is_err());
            let mut command = if cfg!(windows) {
                let mut command = Command::new("cmd");
                command.args(["/C", "ping 127.0.0.1 -n 10 > NUL"]);
                command
            } else {
                let mut command = Command::new("sh");
                command.args(["-c", "sleep 10"]);
                command
            };
            command.stdout(Stdio::null()).stderr(Stdio::null());
            configure_command(&mut command);
            let mut child = command.spawn().unwrap();
            assert!(
                track(&child).is_err(),
                "late process must acknowledge cancellation"
            );
            assert!(!child.wait().unwrap().success());
        });
        with_owner(
            &execution_owner("late-pause-test", "worker", "next"),
            || {
                check_current_owner_stop().unwrap();
            },
        );
        clear_owner_stop(&owner);
        assert!(check_owner_stop(&owner).is_ok());
    }

    #[test]
    fn committed_merger_stop_cannot_follow_a_reused_owner() {
        let owner = publication_owner("reserved-inline-stop");
        let first = OperationControl::reserve_merger(&owner, "first-inline-stop").unwrap();
        let stop = MergerStop::capture("first-inline-stop").unwrap().unwrap();
        assert!(!first.cancelled());
        drop(first);
        let next = OperationControl::reserve_merger(&owner, "next-inline-stop").unwrap();
        assert!(stop.signal().is_err());
        assert!(!next.cancelled());
        check_owner_stop(&owner).unwrap();
    }

    #[test]
    fn operation_cancel_covers_process_registration_and_retires_with_its_scope() {
        let run = "multi-turn-stop-test";
        let owner = execution_owner(run, "join", "attempt");
        with_owner(&owner, || {
            let control = OperationControl::begin().unwrap();
            let other = with_owner("unrelated-multi-turn", || {
                OperationControl::begin().unwrap()
            });
            terminate_owner(run);
            assert!(check_current_owner_stop().is_err());
            with_owner("unrelated-multi-turn", || {
                check_current_owner_stop().unwrap()
            });
            assert!(
                OperationControl::begin().is_err(),
                "nested launch must inherit cancellation"
            );

            let mut command = if cfg!(windows) {
                let mut command = Command::new("cmd");
                command.args(["/C", "ping 127.0.0.1 -n 10 > NUL"]);
                command
            } else {
                let mut command = Command::new("sh");
                command.args(["-c", "sleep 10"]);
                command
            };
            command.stdout(Stdio::null()).stderr(Stdio::null());
            configure_command(&mut command);
            let mut child = command.spawn().unwrap();
            assert!(
                track(&child).is_err(),
                "cancellation must cover a late child registration"
            );
            assert!(!child.wait().unwrap().success());
            drop(control);
            let _retry = OperationControl::begin().unwrap();
            check_current_owner_stop().unwrap();
            drop(other);
        });
    }

    #[test]
    fn stopping_one_owner_does_not_terminate_other_run() {
        let spawn = |owner: &str| {
            let mut command = if cfg!(windows) {
                let mut command = Command::new("cmd");
                command.args(["/C", "ping 127.0.0.1 -n 10 > NUL"]);
                command
            } else {
                let mut command = Command::new("sh");
                command.args(["-c", "sleep 10"]);
                command
            };
            configure_command(&mut command);
            command
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let child = command.spawn().unwrap();
            let tree = with_owner(owner, || track(&child).unwrap());
            (child, tree)
        };
        let (mut first, _first_tree) = spawn("first-run");
        let (mut second, second_tree) = spawn("second-run");
        terminate_owner("first-run");
        assert!(!first.wait().unwrap().success());
        assert!(second.try_wait().unwrap().is_none());
        second_tree.terminate();
        let _ = second.wait();
    }

    #[test]
    fn stopping_planning_owner_leaves_node_execution_running() {
        let spawn = |owner: &str| {
            let mut command = if cfg!(windows) {
                let mut command = Command::new("cmd");
                command.args(["/C", "ping 127.0.0.1 -n 10 > NUL"]);
                command
            } else {
                let mut command = Command::new("sh");
                command.args(["-c", "sleep 10"]);
                command
            };
            configure_command(&mut command);
            command
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let child = command.spawn().unwrap();
            let tree = with_owner(owner, || track(&child).unwrap());
            (child, tree)
        };
        let run = "planning-owner-test";
        let planning = planning_owner(run);
        let execution = execution_owner(run, "worker", "attempt");
        let (mut planner, _planner_tree) = spawn(&planning);
        let (mut worker, worker_tree) = spawn(&execution);
        stop_owner(&planning).unwrap();
        assert!(!planner.wait().unwrap().success());
        assert!(
            worker.try_wait().unwrap().is_none(),
            "planning cancellation must not touch a node agent"
        );
        // A run-wide termination still matches the planning owner by prefix.
        terminate_owner(run);
        assert!(!worker.wait().unwrap().success());
        worker_tree.terminate();
        clear_owner_stop(&planning);
    }

    #[test]
    fn reassigned_tree_answers_only_its_new_owner() {
        let mut command = if cfg!(windows) {
            let mut command = Command::new("cmd");
            command.args(["/C", "ping 127.0.0.1 -n 10 > NUL"]);
            command
        } else {
            let mut command = Command::new("sh");
            command.args(["-c", "sleep 10"]);
            command
        };
        configure_command(&mut command);
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut child = command.spawn().unwrap();
        let tree = with_owner("execution-owner", || track(&child).unwrap());
        reassign_owner(&tree, "linger-owner").unwrap();
        // Retry/invalidate target the execution owner; a parked tree must survive.
        terminate_owner("execution-owner");
        assert!(child.try_wait().unwrap().is_none());
        // The parked owner still terminates on shutdown/cleanup.
        terminate_owner("linger-owner");
        assert!(!child.wait().unwrap().success());
    }

    #[test]
    fn claimed_prestarted_process_is_cancelled_with_its_run() {
        let mut command = if cfg!(windows) {
            let mut command = Command::new("cmd");
            command.args(["/C", "ping 127.0.0.1 -n 10 > NUL"]);
            command
        } else {
            let mut command = Command::new("sh");
            command.args(["-c", "sleep 10"]);
            command
        };
        configure_command(&mut command);
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut child = command.spawn().unwrap();
        let tree = track(&child).unwrap();
        with_owner("claimed-run", || assign_to_current_owner(&tree)).unwrap();
        terminate_owner("claimed-run");
        assert!(!child.wait().unwrap().success());
    }

    #[test]
    fn unclaimed_session_prewarm_must_drain_before_replacement() {
        let session = "prewarm-drain-test";
        let access = session_access(session).unwrap();
        let _gate = access.lock().unwrap();
        let spawn = |session| {
            let mut command = Command::new(crate::native::trusted_node().unwrap());
            command.args(["-e", "setTimeout(()=>{}, 30000)"]);
            configure_command(&mut command);
            with_owner(SESSION_PREWARM_OWNER, || {
                spawn_tracked(&mut command, Some(session)).unwrap()
            })
        };
        let (mut prewarm, tree) = spawn(session);
        let (mut other, other_tree) = spawn("unrelated-prewarm-drain-test");
        // OS termination was requested, but the prewarm has not exited yet.
        tree.0.boundary.terminated.store(true, Ordering::SeqCst);
        assert!(drain_session_prewarm(session, Duration::ZERO).is_err());
        tree.0.boundary.terminated.store(false, Ordering::SeqCst);
        drain_session_prewarm(session, Duration::from_secs(2)).unwrap();
        assert!(!prewarm.wait().unwrap().success());
        assert!(other.try_wait().unwrap().is_none());
        other_tree.terminate();
        other.wait().unwrap();
    }

    #[cfg(not(feature = "fixture"))]
    #[test]
    fn session_edit_and_service_transfer_have_one_winner() {
        let session = "session-edit-service-handoff";
        let launch = || {
            let mut command = Command::new(crate::native::trusted_node().unwrap());
            command.args(["-e", "setTimeout(()=>{}, 30000)"]);
            configure_command(&mut command);
            spawn_tracked(&mut command, Some(session)).unwrap()
        };
        let (mut parent, service) = launch();
        reassign_to_service(&service, "service-test").unwrap();
        check_session_prewarm_start(session).unwrap();
        let (mut writer, current) = launch();
        let selected = session_boundaries(BoundaryUse::Stop, |entry| {
            entry.session.as_ref().is_some_and(|(id, _)| id == session)
        }).unwrap();
        assert_eq!(selected.len(), 1);
        assert!(reassign_to_service(&current, "service-test").is_err());
        terminate_and_drain(selected, Instant::now() + Duration::from_secs(2)).unwrap();
        assert!(!writer.wait().unwrap().success());
        assert!(parent.try_wait().unwrap().is_none());
        service.terminate();
        parent.wait().unwrap();
    }

    #[cfg(not(feature = "fixture"))]
    #[test]
    fn session_edit_timeout_cannot_terminate_a_source_or_authorize_a_second_writer() {
        let session = "edit-timeout-live-source";
        let owner = "edit-timeout-attempt";
        let mut command = Command::new(crate::native::trusted_node().unwrap());
        command.args(["-e", "setTimeout(()=>{}, 30000)"]);
        configure_command(&mut command);
        let (mut child, tree) = with_owner(owner, || spawn_tracked(&mut command, Some(session)).unwrap());
        let interrupt = bind_source_turn(&tree, format!("linger:{session}"));
        let drain = WriterDrain::request(vec![owner.into()]).unwrap();
        assert!(interrupt.load(Ordering::Acquire));
        assert!(drain.wait_for_source(session, Duration::ZERO).is_err());
        assert!(check_session_writer_stop(session).is_err());
        assert!(drain.drain(session, Duration::ZERO).is_err());
        clear_owner_stop(owner);
        drop(interrupt);
        // Even losing the active channel is not evidence of retirement.
        let retry = WriterDrain::request(vec![]).unwrap();
        retry.wait_for_source(session, Duration::ZERO).unwrap();
        assert!(retry.drain(session, Duration::ZERO).is_err());
        assert!(!tree.is_stopping());
        assert!(child.try_wait().unwrap().is_none());
        reassign_to_service(&tree, "edit-timeout-run").unwrap();
        WriterDrain::request(vec![]).unwrap().drain(session, Duration::ZERO).unwrap();
        tree.terminate();
        child.wait().unwrap();
    }

    #[test]
    fn session_edit_requires_confirmed_owner_drain() {
        let owner = "session-edit-drain-test";
        let session = "session-edit-drain-test-session";
        let access = session_access(session).unwrap();
        let _gate = access.lock().unwrap();
        let mut command = Command::new(crate::native::trusted_node().unwrap());
        command.args(["-e", "setTimeout(()=>{}, 30000)"]);
        configure_command(&mut command);
        let (mut child, tree) = with_owner(owner, || {
            spawn_tracked(&mut command, Some(session)).unwrap()
        });
        // Model a successful termination request without completed exit yet.
        tree.0.boundary.terminated.store(true, Ordering::SeqCst);
        let drain = WriterDrain::request(vec![owner.into()]).unwrap();
        assert!(check_owner_stop(owner).is_err());
        // An attempt can settle during the unlocked writer handoff.
        clear_owner_stop(owner);
        let pending = drain.drain(session, Duration::ZERO);
        check_owner_stop(owner).unwrap();
        let park = reassign_owner(&tree, "session-edit-drain-test-parked");
        // The driver can settle the attempt before the operator retries. The
        // remaining OS boundary must still be polled without a worker lease.
        drop(tree);
        let retry = WriterDrain::request(vec![]).unwrap().drain(session, Duration::ZERO);
        let resume = check_session_writer_stop(session);
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(pending.unwrap_err().contains("writers have not drained"));
        assert!(park.is_err());
        assert!(retry.unwrap_err().contains("writers have not drained"));
        assert!(resume.is_err());
        WriterDrain::request(vec![]).unwrap().drain(session, Duration::from_secs(2)).unwrap();
        check_session_writer_stop(session).unwrap();
    }

    #[test]
    fn managed_drain_refuses_a_live_owned_descendant_after_its_parent_exits() {
        let temp = tempfile::tempdir().unwrap();
        let marker = temp.path().join("writer-pid");
        let writer = "require('node:fs').writeFileSync(process.argv[1],String(process.pid)); setTimeout(()=>{},90_000)";
        let parent = r#"const fs=require('node:fs'),{spawn}=require('node:child_process');
const [writer,marker]=process.argv.slice(1);
// Windows skips libuv's child Job, not the outer Rust-owned Job.
const child=spawn(process.execPath,['-e',writer,marker],{stdio:'ignore',detached:process.platform==='win32'});
child.once('error',()=>process.exit(1)); child.unref();
const deadline=setTimeout(()=>process.exit(2),5000);
const ready=setInterval(()=>{if(fs.existsSync(marker)){clearInterval(ready);clearTimeout(deadline)}},10);"#;
        let mut command = Command::new(crate::native::trusted_node().unwrap());
        command.args(["-e", parent, writer]).arg(&marker);
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        configure_command(&mut command);
        let mut child = command.spawn().unwrap();
        let tree = track(&child).unwrap();
        assert!(child.wait().unwrap().success());
        assert!(
            marker.is_file(),
            "the writer must actually start before the parent exits"
        );
        assert!(tree
            .ensure_drained()
            .unwrap_err()
            .contains("background writers have not drained"));
        tree.terminate();
    }

    #[test]
    fn handoff_without_grace_kills_an_in_boundary_writer_before_sealing() {
        let temp = tempfile::tempdir().unwrap();
        let marker = temp.path().join("writer-pid");
        let writer = "require('node:fs').writeFileSync(process.argv[1],String(process.pid)); setTimeout(()=>{},90_000)";
        // Unlike the detached refusal case above, this writer stays inside the
        // owned Unix process group / Windows Job, so a completed turn must be
        // drained by terminating it instead of being failed.
        let parent = r#"const fs=require('node:fs'),{spawn}=require('node:child_process');
const [writer,marker]=process.argv.slice(1);
const child=spawn(process.execPath,['-e',writer,marker],{stdio:'ignore',detached:process.platform==='win32'});
child.once('error',()=>process.exit(1)); child.unref();
const deadline=setTimeout(()=>process.exit(2),5000);
const ready=setInterval(()=>{if(fs.existsSync(marker)){clearInterval(ready);clearTimeout(deadline)}},10);"#;
        let mut command = Command::new(crate::native::trusted_node().unwrap());
        command.args(["-e", parent, writer]).arg(&marker);
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        configure_command(&mut command);
        let mut child = command.spawn().unwrap();
        let tree = track(&child).unwrap();
        assert!(child.wait().unwrap().success());
        assert!(
            marker.is_file(),
            "the writer must actually start before the parent exits"
        );
        tree.drain_for_handoff(std::time::Duration::ZERO)
            .expect("an in-boundary writer must be killed and drained before handoff");
    }

    #[test]
    fn handoff_grace_lets_an_in_boundary_writer_finish_on_its_own() {
        let temp = tempfile::tempdir().unwrap();
        let started = temp.path().join("started");
        let done = temp.path().join("done");
        let writer = r#"const fs=require('node:fs');fs.writeFileSync(process.argv[1],'started');setTimeout(()=>fs.writeFileSync(process.argv[2],'done'),300)"#;
        let parent = r#"const fs=require('node:fs'),{spawn}=require('node:child_process');
const [writer,started,done]=process.argv.slice(1);
const child=spawn(process.execPath,['-e',writer,started,done],{stdio:'ignore',detached:process.platform==='win32'});
child.once('error',()=>process.exit(1)); child.unref();
const deadline=setTimeout(()=>process.exit(2),5000);
const ready=setInterval(()=>{if(fs.existsSync(started)){clearInterval(ready);clearTimeout(deadline)}},10);"#;
        let mut command = Command::new(crate::native::trusted_node().unwrap());
        command
            .args(["-e", parent, writer])
            .arg(&started)
            .arg(&done);
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        configure_command(&mut command);
        let mut child = command.spawn().unwrap();
        let tree = track(&child).unwrap();
        assert!(child.wait().unwrap().success());
        assert!(
            started.is_file(),
            "the writer must actually start before the parent exits"
        );
        tree.drain_for_handoff(std::time::Duration::from_secs(5))
            .expect("the writer must drain within the grace");
        assert!(
            done.is_file(),
            "the writer must finish on its own instead of being killed"
        );
    }

    #[test]
    fn tracked_process_can_be_terminated() {
        let mut command = if cfg!(windows) {
            let mut command = Command::new("cmd");
            command.args(["/C", "ping 127.0.0.1 -n 10 > NUL"]);
            command
        } else {
            let mut command = Command::new("sh");
            command.args(["-c", "sleep 10"]);
            command
        };
        configure_command(&mut command);
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut child = command.spawn().unwrap();
        let tree = track(&child).unwrap();
        tree.terminate();
        let status = child.wait().unwrap();
        assert!(!status.success());
    }

    #[test]
    fn parent_owner_stop_blocks_child_scoped_owners_without_affecting_siblings() {
        let run = format!("hier-stop-{}", uuid::Uuid::new_v4());
        let child = execution_owner(&run, "node-a", "exec-1");
        let sibling = format!("{run}0:node:node-a:execution:exec-1");
        stop_owner(&run).unwrap();
        let child_res = with_owner(&child, check_current_owner_stop);
        let sibling_res = with_owner(&sibling, check_current_owner_stop);
        clear_owner_stop(&run);
        assert!(child_res.is_err());
        assert!(sibling_res.is_ok());
    }
}
