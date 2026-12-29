//! One ready slot and one coalesced preparation per role. No model calls.
use crate::process_control;
use serde_json::Value;
use std::{
    io::{BufRead, BufReader, Read, Write},
    process::{Child, Command},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Condvar, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

pub(crate) mod imports;

// The same startup window bounds a speculative readiness probe and the
// priority given to a silent cold launch. It is never a Run timeout.
pub(super) const READINESS: Duration = Duration::from_secs(30);

pub(crate) trait Worker: Send + 'static {
    fn alive(&mut self) -> bool;
    fn retire(self);
    // Additional speculative work only for a worker not already claimed
    // at the first usable boundary. Never called under the pool mutex.
    fn prepare_idle(&mut self, _ticket: &Ticket) -> Result<(), String> { Ok(()) }
    fn ready_ms(&self) -> u128 {
        0
    }
}

#[derive(Clone)]
pub(crate) struct Ticket {
    label: &'static str,
    priority: bool,
    claimed: Arc<AtomicBool>,
    epoch: Arc<AtomicU64>,
    generation: u64,
}

impl Ticket {
    /// A consumed Direct spare should refill before other queued speculation.
    pub(super) fn prioritized(mut self) -> Self {
        self.priority = true;
        self
    }

    // Only full SDK processes queue. Command construction (including a
    // dev-pinned runtime copy) and the Provider/Auth bridge do not.
    fn import_sdk(&self) -> Result<imports::Import<'static>, String> {
        imports::SDK.prepare(self.label, self.priority, || self.cancelled(), || self.claimed.load(Ordering::Acquire))
            .ok_or_else(|| "Superseded prewarm".into())
    }

    pub fn cancelled(&self) -> bool {
        self.epoch.load(Ordering::Acquire) != self.generation
    }
}

type Prepare<K, W> = Box<dyn FnOnce(Ticket) -> Result<(K, W), String> + Send>;

struct Pending<K, W> {
    key: K,
    generation: u64,
    prepare: Prepare<K, W>,
}

struct Ready<K, W> {
    key: K,
    worker: W,
    idle_since: Instant,
}

struct Preparing<K, W> {
    key: K,
    generation: u64,
    // Only one Home may take over this exact startup. Ordinary execution
    // claims still consume ready workers exclusively and never wait.
    bootstrap: Option<mpsc::Sender<W>>,
    claimed: Arc<AtomicBool>,
}

// A waiting Home lends its priority only while it owns this receiver.
// Dropping it never cancels an import that is already running.
pub(super) struct Startup<W> {
    pub(super) receiver: mpsc::Receiver<W>,
    claimed: Arc<AtomicBool>,
}

impl<W> Drop for Startup<W> {
    fn drop(&mut self) {
        self.claimed.store(false, Ordering::Release);
    }
}

struct State<K, W> {
    ready: Option<Ready<K, W>>,
    target: Option<K>,
    pending: Option<Pending<K, W>>,
    preparing: Option<Preparing<K, W>>,
    retired: Vec<W>,
    running: bool,
    stopped: bool,
}

impl<K: Eq, W> State<K, W> {
    // Called with the pool locked after checking the ticket. Consume the
    // claim exactly once. A disconnected receiver leaves us the worker.
    fn hand_off(&mut self, key: &K, worker: W) -> Option<W> {
        let Some(tx) = self.preparing.as_mut()
            .filter(|active| &active.key == key && active.claimed.load(Ordering::Acquire))
            .and_then(|active| active.bootstrap.take())
        else { return Some(worker) };
        match tx.send(worker) {
            Ok(()) => {
                // The recipient may immediately ask for a replacement.
                self.preparing = None;
                None
            }
            Err(undelivered) => Some(undelivered.0),
        }
    }
}

struct Shared<K, W> {
    label: &'static str,
    state: Mutex<State<K, W>>,
    epoch: Arc<AtomicU64>,
    idle: Condvar,
}

pub(crate) struct Pool<K, W> {
    shared: Arc<Shared<K, W>>,
}

/// Serialize selection changes with dispatch, so a delayed startup producer
/// cannot submit an old project after a newer config save or invalidation.
pub(crate) struct Selection(Mutex<u64>);

impl Selection {
    pub const fn new() -> Self {
        Self(Mutex::new(0))
    }

    pub fn begin(&self) -> u64 {
        let mut generation = self.0.lock().unwrap_or_else(|error| error.into_inner());
        *generation += 1;
        *generation
    }

    pub fn dispatch(&self, ticket: u64, action: impl FnOnce()) -> bool {
        let generation = self.0.lock().unwrap_or_else(|error| error.into_inner());
        if *generation != ticket {
            return false;
        }
        action();
        true
    }
}

impl<K: Clone + Eq + Send + 'static, W: Worker> Pool<K, W> {
    pub fn new(label: &'static str) -> Self {
        Self {
            shared: Arc::new(Shared {
                label,
                state: Mutex::new(State {
                    ready: None,
                    target: None,
                    pending: None,
                    preparing: None,
                    retired: Vec::new(),
                    running: false,
                    stopped: false,
                }),
                epoch: Arc::new(AtomicU64::new(0)),
                idle: Condvar::new(),
            }),
        }
    }

    /// Latest configuration wins. The factory and teardown never hold the slot lock.
    pub fn request(
        &self,
        key: K,
        prepare: impl FnOnce(Ticket) -> Result<(K, W), String> + Send + 'static,
    ) {
        self.schedule(key, prepare, false);
    }

    /// A completed older request must not undo a newer selection or invalidation.
    pub fn refill(
        &self,
        key: K,
        prepare: impl FnOnce(Ticket) -> Result<(K, W), String> + Send + 'static,
    ) {
        self.schedule(key, prepare, true);
    }

    fn schedule(
        &self,
        key: K,
        prepare: impl FnOnce(Ticket) -> Result<(K, W), String> + Send + 'static,
        refill: bool,
    ) {
        let Ok(mut state) = self.shared.state.lock() else {
            return;
        };
        if state.stopped || (refill && state.target.as_ref() != Some(&key)) {
            return;
        }
        state.target = Some(key.clone());
        let generation = self.shared.epoch.load(Ordering::Acquire);
        if state
            .pending
            .as_ref()
            .is_some_and(|pending| pending.key == key)
            || state
                .preparing
                .as_ref()
                .is_some_and(|active| active.key == key && active.generation == generation)
        {
            return;
        }
        if let Some(ready) = state.ready.as_mut() {
            if ready.key == key && ready.worker.alive() {
                // A previous turn finishing isn't new demand for a spare process.
                if !refill {
                    ready.idle_since = Instant::now();
                }
                return;
            }
        }
        if let Some(ready) = state.ready.take() {
            state.retired.push(ready.worker);
        }
        let generation = self.shared.epoch.fetch_add(1, Ordering::AcqRel) + 1;
        state.pending = Some(Pending {
            key,
            generation,
            prepare: Box::new(prepare),
        });
        if state.running {
            // The previous generation may still be queued for import.
            drop(state);
            imports::SDK.wake();
            return;
        }
        state.running = true;
        let shared = self.shared.clone();
        // Spawn while holding the short state lock so a failed spawn cannot
        // strand a newer request behind a permanently "running" preparation.
        if let Err(error) = thread::Builder::new()
            .name(format!("{}-prewarm", shared.label))
            .spawn(move || Self::prepare_loop(shared))
        {
            state.running = false;
            state.pending = None;
            let retired = std::mem::take(&mut state.retired);
            drop(state);
            for worker in retired {
                worker.retire();
            }
            self.shared.idle.notify_all();
            eprintln!(
                "[Pi^n] {} prewarm unavailable: {error}",
                self.shared.label
            );
        }
    }

    fn prepare_loop(shared: Arc<Shared<K, W>>) {
        loop {
            let claimed = Arc::new(AtomicBool::new(false));
            let (pending, retired) = {
                let Ok(mut state) = shared.state.lock() else {
                    return;
                };
                let pending = state.pending.take();
                let retired = std::mem::take(&mut state.retired);
                state.preparing = pending
                    .as_ref()
                    .map(|pending| Preparing {
                        key: pending.key.clone(), generation: pending.generation, bootstrap: None,
                        claimed: claimed.clone(),
                    });
                (pending, retired)
            };
            for worker in retired {
                worker.retire();
            }
            let Some(pending) = pending else {
                let Ok(mut state) = shared.state.lock() else {
                    return;
                };
                // A request can arrive while old workers are being retired.
                if state.pending.is_some() {
                    continue;
                }
                state.running = false;
                shared.idle.notify_all();
                return;
            };
            let ticket = Ticket {
                label: shared.label,
                priority: false,
                claimed,
                epoch: shared.epoch.clone(),
                generation: pending.generation,
            };
            let result = if ticket.cancelled() {
                Err("Superseded prewarm".into())
            } else {
                (pending.prepare)(ticket.clone())
            };
            // Give a waiting Home first use of the verified process. Do
            // not delay it on optional transports or V8 disk-cache writes.
            let result = match result {
                Ok((key, worker)) => {
                    let unclaimed = {
                        let mut state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                        if ticket.cancelled() || state.stopped { Some(worker) }
                        else { state.hand_off(&key, worker) }
                    };
                    let Some(mut worker) = unclaimed else { continue };
                    if ticket.cancelled() {
                        worker.retire();
                        continue;
                    }
                    match worker.prepare_idle(&ticket) {
                        Ok(()) => Ok((key, worker)),
                        Err(error) => { worker.retire(); Err(error) }
                    }
                }
                Err(error) => Err(error),
            };
            let mut discard = None;
            if let Ok(mut state) = shared.state.lock() {
                match result {
                    Ok((key, worker)) if !ticket.cancelled() && !state.stopped => {
                        let ready_ms = worker.ready_ms();
                        state.target = Some(key.clone());
                        // A second chance for a Home arriving during idle
                        // preparation. No partially prepared worker is cached.
                        if let Some(worker) = state.hand_off(&key, worker) {
                            state.ready = Some(Ready { key, worker, idle_since: Instant::now() });
                            eprintln!("[Pi^n] {} prewarm ready in {ready_ms}ms", shared.label);
                        }
                    }
                    Ok((_, worker)) => discard = Some(worker),
                    Err(error) if !ticket.cancelled() => {
                        eprintln!("[Pi^n] {} prewarm unavailable: {error}", shared.label);
                    }
                    Err(_) => {}
                }
                state.preparing = None;
            } else if let Ok((_, worker)) = result {
                discard = Some(worker);
            }
            if let Some(worker) = discard {
                worker.retire();
            }
        }
    }

    /// Take over an exact preparation, including one waiting for SDK
    /// capacity. No mutex survives the handoff. If the page disappears,
    /// the producer may serve another Home or publish a normal spare.
    pub(super) fn claim_startup(&self, key: &K) -> Option<Startup<W>> {
        let mut state = self.shared.state.lock().ok()?;
        let active = state.preparing.as_mut()?;
        if &active.key != key || active.generation != self.shared.epoch.load(Ordering::Acquire)
            || active.claimed.load(Ordering::Acquire)
        {
            return None;
        }
        let (tx, rx) = mpsc::channel();
        active.bootstrap = Some(tx);
        active.claimed.store(true, Ordering::Release);
        let startup = Startup { receiver: rx, claimed: active.claimed.clone() };
        drop(state);
        imports::SDK.wake();
        Some(startup)
    }

    /// Cheap negative lookup before computing a potentially expensive key.
    /// A positive result is only a hint; take_if still checks the full key.
    pub(super) fn has_candidate(&self, matches: impl FnOnce(&K) -> bool) -> bool {
        self.shared.state.lock().is_ok_and(|state| {
            state.ready.as_ref().is_some_and(|ready| matches(&ready.key))
        })
    }

    /// An unfinished preparation is a miss, never a wait on initialization.
    pub fn take_if(&self, key: &K, accept: impl FnOnce(&W) -> bool) -> Option<W> {
        let mut state = self.shared.state.lock().ok()?;
        let ready = state.ready.as_mut()?;
        if &ready.key != key {
            return None;
        }
        if !ready.worker.alive() {
            let dead = state.ready.take()?;
            drop(state);
            dead.worker.retire();
            return None;
        }
        if !accept(&ready.worker) {
            return None;
        }
        state.ready.take().map(|ready| ready.worker)
    }

    /// Only detach an unclaimed, published worker. Claims and new requests can
    /// proceed while the old process tree is being torn down.
    pub(super) fn reap_idle(&self, ttl: Duration) {
        let Ok(mut state) = self.shared.state.lock() else {
            return;
        };
        if let Some(ready) = state
            .ready
            .take_if(|ready| ready.idle_since.elapsed() >= ttl)
        {
            // A late completion must not refill the expired slot on its own.
            state.target = None;
            drop(state);
            ready.worker.retire();
        }
    }

    pub fn invalidate(&self) {
        self.clear(false);
    }

    pub fn shutdown(&self) {
        self.clear(true);
    }

    fn clear(&self, stopped: bool) {
        let retired = {
            let Ok(mut state) = self.shared.state.lock() else {
                return;
            };
            self.shared.epoch.fetch_add(1, Ordering::AcqRel);
            state.stopped |= stopped;
            state.target = None;
            state.pending = None;
            let mut retired = std::mem::take(&mut state.retired);
            if let Some(ready) = state.ready.take() {
                retired.push(ready.worker);
            }
            retired
        };
        imports::SDK.wake();
        for worker in retired {
            worker.retire();
        }
    }

    pub fn wait_idle(&self, timeout: Duration) -> bool {
        let Ok(state) = self.shared.state.lock() else {
            return false;
        };
        self.shared
            .idle
            .wait_timeout_while(state, timeout, |state| state.running)
            .is_ok_and(|(state, _)| !state.running)
    }
}

enum StderrSink {
    Diagnostics(Vec<u8>),
    Live {
        sender: crate::byte_channel::Sender<(bool, String)>,
        parked: Arc<AtomicBool>,
    },
}

/// Continuously drains a prewarmed child's stderr pipe so OS pipe buffers
/// (4-64 KiB) can never fill and deadlock startup/idle wait. Diagnostics are
/// retained up to 16 KiB until `attach_live` hands the stream to `run_turn`.
pub(super) struct StderrForwarder {
    sink: Arc<Mutex<StderrSink>>,
    reader_thread: Option<thread::JoinHandle<()>>,
}

impl StderrForwarder {
    fn spawn(stderr: std::process::ChildStderr) -> Self {
        let sink = Arc::new(Mutex::new(StderrSink::Diagnostics(Vec::new())));
        let reader_sink = Arc::clone(&sink);
        let reader_thread = thread::spawn(move || {
            let mut reader = BufReader::new(stderr);
            for line in reader.by_ref().lines() {
                let text = line.unwrap_or_else(|error| error.to_string());
                let keep_draining = {
                    let Ok(mut guard) = reader_sink.lock() else {
                        break;
                    };
                    match &mut *guard {
                        StderrSink::Diagnostics(buf) => {
                            if buf.len() < 16 * 1024 {
                                let remaining = (16usize * 1024).saturating_sub(buf.len());
                                let bytes = text.as_bytes();
                                let take = bytes.len().min(remaining);
                                buf.extend_from_slice(&bytes[..take]);
                                if buf.len() < 16 * 1024 {
                                    buf.push(b'\n');
                                }
                            }
                            true
                        }
                        StderrSink::Live { sender, parked } => {
                            if parked.load(Ordering::Acquire) {
                                true
                            } else {
                                sender.send((true, text)).is_ok()
                            }
                        }
                    }
                };
                if !keep_draining {
                    let _ = std::io::copy(&mut reader, &mut std::io::sink());
                    break;
                }
            }
        });
        Self {
            sink,
            reader_thread: Some(reader_thread),
        }
    }

    pub(super) fn attach_live(
        &self,
        sender: crate::byte_channel::Sender<(bool, String)>,
        parked: Arc<AtomicBool>,
    ) {
        if let Ok(mut guard) = self.sink.lock() {
            *guard = StderrSink::Live { sender, parked };
        }
    }

    pub(super) fn diagnostics_after_exit(&mut self) -> String {
        if let Some(handle) = self.reader_thread.take() {
            let _ = handle.join();
        }
        self.sink
            .lock()
            .ok()
            .map(|guard| match &*guard {
                StderrSink::Diagnostics(buf) => String::from_utf8_lossy(buf).into_owned(),
                StderrSink::Live { .. } => String::new(),
            })
            .unwrap_or_default()
    }
}

/// Own an uncommitted process through every failure/cancellation path.
pub(super) struct ReadyProcess {
    child: Option<Child>,
    stdout: Option<BufReader<std::process::ChildStdout>>,
    stderr: Option<StderrForwarder>,
    tree: process_control::ProcessTree,
    pub startup_output: Vec<String>,
    pub ready_ms: u128,
    idle_probe: Option<IdleProbe>,
}

// A bootstrap that no Home claims still has SDK work to do. Keep its
// permit only through that probe, never in the published spare.
struct IdleProbe {
    message: Value,
    remaining: Duration,
    _import: imports::Import<'static>,
}

impl ReadyProcess {
    #[cfg(test)]
    pub fn start(
        command: &mut Command,
        ticket: &Ticket,
        timeout: Duration,
    ) -> Result<Self, String> {
        Self::start_with(
            command,
            ticket,
            timeout,
            serde_json::json!({"type":"get_state"}),
            None,
        )
    }

    pub fn start_with(
        command: &mut Command,
        ticket: &Ticket,
        timeout: Duration,
        message: Value,
        idle: Option<Value>,
    ) -> Result<Self, String> {
        Self::start_with_spawn(ticket, timeout, message, idle, || {
            process_control::configure_command(command);
            process_control::spawn_tracked(command, None)
        })
    }

    pub(super) fn start_with_spawn(
        ticket: &Ticket,
        timeout: Duration,
        message: Value,
        idle: Option<Value>,
        spawn: impl FnOnce() -> Result<(Child, process_control::ProcessTree), String>,
    ) -> Result<Self, String> {
        // Wait before taking the writer gate or starting the RPC deadline.
        let import = ticket.import_sdk()?;
        if ticket.cancelled() {
            return Err("Superseded prewarm".into());
        }
        let started = Instant::now();
        let (mut child, tree) = spawn()?;
        let stdout = child.stdout.take().map(BufReader::new);
        let stderr = child.stderr.take().map(StderrForwarder::spawn);
        let mut process = Self {
            child: Some(child),
            stdout,
            stderr,
            tree,
            startup_output: Vec::new(),
            ready_ms: 0,
            idle_probe: None,
        };
        process.exchange_until(message, timeout, || ticket.cancelled())?;
        let elapsed = started.elapsed();
        process.ready_ms = elapsed.as_millis();
        process.idle_probe = idle.map(|message| IdleProbe {
            message,
            remaining: timeout.saturating_sub(elapsed),
            _import: import,
        });
        Ok(process)
    }

    fn failure(&mut self, error: String) -> String {
        self.tree.terminate();
        let child = self.child.as_mut().unwrap();
        let _ = child.wait();
        self.tree.mark_reaped_if_empty();
        let diagnostics = self
            .stderr
            .as_mut()
            .map(StderrForwarder::diagnostics_after_exit)
            .unwrap_or_default();
        format!("{error}: {}", diagnostics.trim())
    }

    pub fn assign_to_current_owner(&self) -> Result<(), String> {
        process_control::assign_to_current_owner(&self.tree)
    }

    pub fn bind_session_writer(&self, session: &str) -> Result<(), String> {
        process_control::bind_session_writer(&self.tree, session)
    }

    pub fn exchange(&mut self, message: Value, timeout: Duration) -> Result<(), String> {
        self.exchange_until(message, timeout, || false)
    }

    fn exchange_until(
        &mut self, message: Value, timeout: Duration, cancelled: impl Fn() -> bool,
    ) -> Result<(), String> {
        let output = probe(self.child.as_mut().unwrap(), &mut self.stdout, message, timeout, cancelled)
            .map_err(|error| self.failure(error))?;
        self.startup_output.extend(output);
        Ok(())
    }

    pub fn commit(
        mut self,
    ) -> (
        Child,
        BufReader<std::process::ChildStdout>,
        Option<StderrForwarder>,
        process_control::ProcessTree,
        Vec<String>,
        u128,
    ) {
        (
            self.child.take().unwrap(),
            self.stdout.take().unwrap(),
            self.stderr.take(),
            self.tree.clone(),
            std::mem::take(&mut self.startup_output),
            self.ready_ms,
        )
    }
}

impl Worker for ReadyProcess {
    fn prepare_idle(&mut self, ticket: &Ticket) -> Result<(), String> {
        let Some(probe) = self.idle_probe.take() else { return Ok(()) };
        let start = Instant::now();
        self.exchange_until(probe.message, probe.remaining, || ticket.cancelled())?;
        self.ready_ms += start.elapsed().as_millis();
        Ok(())
    }

    fn alive(&mut self) -> bool {
        self.child
            .as_mut()
            .is_some_and(|child| matches!(child.try_wait(), Ok(None)))
    }
    fn retire(self) {
        drop(self);
    }
    fn ready_ms(&self) -> u128 {
        self.ready_ms
    }
}

impl Drop for ReadyProcess {
    fn drop(&mut self) {
        if let Some(child) = self.child.as_mut() {
            self.tree.terminate();
            let _ = child.wait();
            self.tree.mark_reaped_if_empty();
        }
    }
}

fn probe(
    child: &mut Child,
    stdout_slot: &mut Option<BufReader<std::process::ChildStdout>>,
    mut message: Value,
    timeout: Duration,
    cancelled: impl Fn() -> bool,
) -> Result<Vec<String>, String> {
    let id = uuid::Uuid::new_v4().to_string();
    message
        .as_object_mut()
        .ok_or("Invalid readiness command")?
        .insert("id".into(), id.clone().into());
    let kind = message["type"]
        .as_str()
        .ok_or("Missing readiness command type")?
        .to_owned();
    let probe_id = id.clone();
    let mut reader = stdout_slot.take().ok_or("Prewarm stdout unavailable")?;
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        // Keep the 8 KiB BufReader intact across probe and commit so post-probe
        // bytes buffered in userspace are never lost and reads avoid 1-byte syscalls.
        let result = (|| -> Result<Vec<String>, String> {
            let mut output = Vec::new();
            let mut bytes = 0;
            loop {
                let mut line = String::new();
                if reader
                    .read_line(&mut line)
                    .map_err(|error| error.to_string())?
                    == 0
                {
                    return Err("Prewarm exited before RPC readiness".into());
                }
                if let Ok(event) = serde_json::from_str::<Value>(&line) {
                    if event["id"] == probe_id && event["type"] == "response" {
                        return if event["success"] == true {
                            Ok(output)
                        } else {
                            Err(format!("Prewarm rejected {kind}: {event}"))
                        };
                    }
                }
                bytes += line.len();
                if bytes > 1024 * 1024 {
                    return Err("Prewarm startup output exceeded 1 MiB".into());
                }
                output.push(line);
            }
        })();
        let _ = tx.send((reader, result));
    });
    let stdin = child.stdin.as_mut().ok_or("Prewarm stdin unavailable")?;
    writeln!(stdin, "{}", message)
        .and_then(|_| stdin.flush())
        .map_err(|error| error.to_string())?;
    let started = Instant::now();
    loop {
        if cancelled() {
            return Err("Superseded prewarm".into());
        }
        let remaining = timeout
            .checked_sub(started.elapsed())
            .ok_or("Prewarm RPC readiness timed out")?;
        match rx.recv_timeout(remaining.min(Duration::from_millis(25))) {
            Ok((reader, result)) => {
                *stdout_slot = Some(reader);
                return result;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(error) => return Err(format!("Prewarm readiness failed: {error}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn delayed_startup_prewarm_cannot_replace_a_newer_selection() {
        let selection = Arc::new(Selection::new());
        let startup = selection.begin();
        let (resume, delayed) = mpsc::channel();
        let (submitted, received) = mpsc::channel();
        let old_selection = selection.clone();
        let worker = thread::spawn(move || {
            delayed.recv().unwrap();
            assert!(!old_selection.dispatch(startup, || submitted.send("old").unwrap()));
        });
        let current = selection.begin();
        assert!(selection.dispatch(current, || {}));
        resume.send(()).unwrap();
        worker.join().unwrap();
        assert!(received.try_recv().is_err());
        // Also guard the gap between roles in a staggered producer.
        selection.begin();
        assert!(!selection.dispatch(current, || panic!("stale next role")));
    }

    struct FakeWorker(usize, Arc<AtomicUsize>);
    impl Worker for FakeWorker {
        fn alive(&mut self) -> bool {
            true
        }
        fn retire(self) {
            self.1.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn sdk_capacity_yields_to_the_exact_home_and_discards_superseded_spares() {
        struct Sdk(usize);
        impl Worker for Sdk {
            fn alive(&mut self) -> bool { true }
            fn retire(self) {}
        }
        let pool = Pool::new("test SDK");
        let busy = imports::SDK.foreground();
        let timeout = Duration::from_secs(5);
        let wait = |key| {
            let deadline = Instant::now() + timeout;
            loop {
                if pool.shared.state.lock().unwrap().preparing.as_ref().is_some_and(|p| p.key == key) {
                    break;
                }
                assert!(Instant::now() < deadline);
                thread::yield_now();
            }
        };
        let (tx, rx) = mpsc::channel();
        let (built, commands) = mpsc::channel();
        let submit = |key| {
            let tx = tx.clone();
            let built = built.clone();
            pool.request(key, move |ticket| {
                built.send(key).unwrap();
                let _import = ticket.import_sdk()?;
                tx.send(key).unwrap();
                Ok((key, Sdk(key)))
            });
        };
        submit(1);
        wait(1);
        assert_eq!(commands.recv_timeout(timeout).unwrap(), 1, "command setup waited for the SDK");
        submit(2);
        wait(2);
        assert_eq!(commands.recv_timeout(timeout).unwrap(), 2);
        assert!(rx.try_recv().is_err(), "a queued spare ran while an SDK was starting");
        assert!(pool.claim_startup(&1).is_none());
        let owner = pool.claim_startup(&2).unwrap();
        assert_eq!(owner.receiver.recv_timeout(timeout).unwrap().0, 2);
        assert_eq!(rx.recv_timeout(timeout).unwrap(), 2);
        assert!(pool.wait_idle(timeout));
        assert!(pool.take_if(&2, |_| true).is_none());
        submit(3);
        wait(3);
        pool.shutdown();
        assert!(pool.wait_idle(timeout), "shutdown waited for another import");
        drop(busy);
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn only_a_foreground_bootstrap_can_skip_idle_preparation() {
        struct Phased {
            idle: bool,
            entered: mpsc::Sender<()>,
            finish: mpsc::Receiver<Result<(), String>>,
        }
        impl Worker for Phased {
            fn alive(&mut self) -> bool { true }
            fn retire(self) {}
            fn prepare_idle(&mut self, _: &Ticket) -> Result<(), String> {
                self.entered.send(()).unwrap();
                self.finish.recv_timeout(Duration::from_secs(5)).unwrap()?;
                self.idle = true;
                Ok(())
            }
        }
        for when in ["early", "late", "abandoned", "unused", "invalidated", "failed"] {
            let pool = Pool::new("test");
            let (ready, booted) = mpsc::channel();
            let (resume, wait) = mpsc::channel();
            let (entered, idle) = mpsc::channel();
            let (release, finish) = mpsc::channel();
            let timeout = Duration::from_secs(5);
            pool.request(1, move |_| {
                ready.send(()).unwrap();
                wait.recv_timeout(timeout).unwrap();
                Ok((1, Phased { idle: false, entered, finish }))
            });
            booted.recv_timeout(timeout).unwrap();
            let mut owner = match when {
                "early" => Some(pool.claim_startup(&1).unwrap()),
                "abandoned" => { drop(pool.claim_startup(&1).unwrap()); None }
                _ => None,
            };
            resume.send(()).unwrap();
            if when != "early" {
                idle.recv_timeout(timeout).unwrap();
                assert!(pool.take_if(&1, |_| true).is_none(), "published a partial spare");
                if matches!(when, "late" | "invalidated" | "failed") {
                    owner = Some(pool.claim_startup(&1).unwrap());
                }
                if when == "invalidated" { pool.invalidate(); }
                release.send(if when == "failed" { Err("idle probe failed".into()) } else { Ok(()) }).unwrap();
                if matches!(when, "invalidated" | "failed") {
                    assert!(pool.wait_idle(timeout));
                    assert!(matches!(owner.unwrap().receiver.try_recv(), Err(mpsc::TryRecvError::Disconnected)));
                    assert!(pool.take_if(&1, |_| true).is_none());
                    continue;
                }
            }
            let worker = if let Some(startup) = owner {
                startup.receiver.recv_timeout(timeout).unwrap()
            } else {
                assert!(pool.wait_idle(timeout));
                pool.take_if(&1, |_| true).unwrap()
            };
            assert_eq!(worker.idle, when != "early");
            assert!(pool.wait_idle(timeout));
            assert!(pool.take_if(&1, |_| true).is_none());
        }
    }

    #[test]
    fn startup_handoff_is_exclusive_and_an_abandoned_claim_returns_the_unbound_worker() {
        for cancel in ["none", "page", "replacement", "generation"] {
            let pool = Pool::new("Home");
            let retired = Arc::new(AtomicUsize::new(0));
            let counter = retired.clone();
            let (entered, entering) = mpsc::channel();
            let (release, released) = mpsc::channel();
            pool.request(1, move |_| {
                entered.send(()).unwrap();
                released.recv_timeout(Duration::from_secs(5)).unwrap();
                Ok((1, FakeWorker(1, counter)))
            });
            entering.recv_timeout(Duration::from_secs(5)).unwrap();
            assert!(pool.claim_startup(&2).is_none());
            let mut owner = pool.claim_startup(&1);
            assert!(owner.is_some());
            assert!(pool.claim_startup(&1).is_none());
            assert!(pool.take_if(&1, |_| true).is_none());
            if matches!(cancel, "page" | "replacement") { drop(owner.take()); }
            if cancel == "replacement" {
                owner = pool.claim_startup(&1);
                assert!(owner.is_some(), "departed Home still held startup priority");
            }
            if cancel == "generation" { pool.invalidate(); }
            release.send(()).unwrap();
            assert!(pool.wait_idle(Duration::from_secs(5)));
            match cancel {
                "page" => pool.take_if(&1, |_| true).unwrap().retire(),
                "generation" => assert!(owner.unwrap().receiver.recv().is_err()),
                _ => owner.unwrap().receiver.recv().unwrap().retire(),
            }
            assert!(pool.take_if(&1, |_| true).is_none());
            assert_eq!(retired.load(Ordering::SeqCst), 1);
        }
    }

    #[test]
    fn preparing_is_nonblocking_and_duplicate_requests_are_coalesced() {
        let pool = Pool::new("test");
        let retired = Arc::new(AtomicUsize::new(0));
        let (entered, entering) = mpsc::channel();
        let (release, released) = mpsc::channel();
        let counter = retired.clone();
        pool.request(1, move |_| {
            entered.send(()).unwrap();
            released.recv_timeout(Duration::from_secs(5)).unwrap();
            Ok((1, FakeWorker(1, counter)))
        });
        entering.recv_timeout(Duration::from_secs(5)).unwrap();
        pool.request(1, |_| panic!("duplicate preparation"));
        assert!(!pool.has_candidate(|_| true));
        assert!(pool.take_if(&1, |_| true).is_none());
        release.send(()).unwrap();
        assert!(pool.wait_idle(Duration::from_secs(5)));
        assert!(pool.has_candidate(|key| *key == 1));
        assert!(!pool.has_candidate(|key| *key == 2));
        let worker = pool.take_if(&1, |_| true).unwrap();
        assert!(!pool.has_candidate(|_| true));
        assert_eq!(worker.0, 1);
        worker.retire();
        assert_eq!(retired.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn idle_reaping_only_retires_unused_spares_until_fresh_demand() {
        let pool = Pool::new("test");
        let retired = Arc::new(AtomicUsize::new(0));
        let prepare = |id| {
            let counter = retired.clone();
            move |_| Ok((1, FakeWorker(id, counter)))
        };
        let ttl = Duration::from_secs(300);
        pool.request(1, prepare(1));
        assert!(pool.wait_idle(Duration::from_secs(5)));
        pool.reap_idle(ttl);
        let claimed = pool.take_if(&1, |_| true).unwrap();
        pool.refill(1, prepare(2));
        assert!(pool.wait_idle(Duration::from_secs(5)));
        pool.request(1, prepare(3)); // renew without replacing the worker
        pool.reap_idle(ttl);
        assert_eq!(retired.load(Ordering::SeqCst), 0);
        let idle_since = || {
            let state = pool.shared.state.lock().unwrap();
            let spare = state.ready.as_ref().unwrap();
            assert_eq!(spare.worker.0, 2);
            spare.idle_since
        };
        let since = idle_since();
        pool.refill(1, prepare(4)); // a finishing turn doesn't renew the spare
        assert_eq!(idle_since(), since);
        pool.reap_idle(Duration::ZERO);
        assert_eq!(retired.load(Ordering::SeqCst), 1);
        pool.refill(1, prepare(5));
        assert!(pool.wait_idle(Duration::from_secs(5)));
        assert!(pool.take_if(&1, |_| true).is_none());
        pool.request(1, prepare(6));
        assert!(pool.wait_idle(Duration::from_secs(5)));
        assert_eq!(pool.take_if(&1, |_| true).unwrap().0, 6);
        claimed.retire();
    }

    #[test]
    fn newer_configuration_supersedes_pending_and_preparing_workers() {
        let pool = Pool::new("test");
        let retired = Arc::new(AtomicUsize::new(0));
        let (entered, entering) = mpsc::channel();
        let (release, released) = mpsc::channel();
        let counter = retired.clone();
        pool.request(1, move |_| {
            entered.send(()).unwrap();
            released.recv_timeout(Duration::from_secs(5)).unwrap();
            Ok((1, FakeWorker(1, counter)))
        });
        entering.recv_timeout(Duration::from_secs(5)).unwrap();
        pool.request(2, |_| panic!("obsolete queued configuration"));
        let counter = retired.clone();
        pool.request(3, move |_| Ok((3, FakeWorker(3, counter))));
        release.send(()).unwrap();
        assert!(pool.wait_idle(Duration::from_secs(5)));
        assert!(pool.take_if(&1, |_| true).is_none());
        assert!(pool.take_if(&2, |_| true).is_none());
        assert_eq!(retired.load(Ordering::SeqCst), 1);
        pool.take_if(&3, |_| true).unwrap().retire();
    }

    #[test]
    fn invalidation_and_shutdown_prevent_late_publication() {
        for shutdown in [false, true] {
            let pool = Pool::new("test");
            let retired = Arc::new(AtomicUsize::new(0));
            let (entered, entering) = mpsc::channel();
            let (release, released) = mpsc::channel();
            let counter = retired.clone();
            pool.request(1, move |ticket| {
                entered.send(()).unwrap();
                released.recv_timeout(Duration::from_secs(5)).unwrap();
                assert!(ticket.cancelled());
                Ok((1, FakeWorker(1, counter)))
            });
            entering.recv_timeout(Duration::from_secs(5)).unwrap();
            if shutdown {
                pool.shutdown();
            } else {
                pool.invalidate();
            }
            release.send(()).unwrap();
            assert!(pool.wait_idle(Duration::from_secs(5)));
            assert!(pool.take_if(&1, |_| true).is_none());
            assert_eq!(retired.load(Ordering::SeqCst), 1);
            let counter = retired.clone();
            pool.request(2, move |_| Ok((2, FakeWorker(2, counter))));
            assert!(pool.wait_idle(Duration::from_secs(5)));
            assert_eq!(pool.take_if(&2, |_| true).is_some(), !shutdown);
        }
    }

    #[test]
    fn failed_preparation_is_retryable_and_claimed_workers_are_independent() {
        let pool = Pool::<usize, FakeWorker>::new("test");
        pool.request(1, |_| Err("test failure".into()));
        assert!(pool.wait_idle(Duration::from_secs(5)));
        assert!(pool.take_if(&1, |_| true).is_none());
        let retired = Arc::new(AtomicUsize::new(0));
        let counter = retired.clone();
        pool.request(1, move |_| Ok((1, FakeWorker(1, counter))));
        assert!(pool.wait_idle(Duration::from_secs(5)));
        assert!(pool.take_if(&1, |_| false).is_none());
        let claimed = pool.take_if(&1, |_| true).unwrap();
        let counter = retired.clone();
        pool.refill(1, move |_| Ok((1, FakeWorker(2, counter))));
        assert!(pool.wait_idle(Duration::from_secs(5)));
        pool.invalidate();
        assert_eq!(retired.load(Ordering::SeqCst), 1);
        assert_eq!(claimed.0, 1);
        claimed.retire();
    }

    #[test]
    fn older_completions_cannot_revert_newer_selections_or_auth_invalidation() {
        let pool = Pool::new("test");
        let retired = Arc::new(AtomicUsize::new(0));
        let counter = retired.clone();
        pool.request(1, move |_| Ok((1, FakeWorker(1, counter))));
        assert!(pool.wait_idle(Duration::from_secs(5)));
        let claimed = pool.take_if(&1, |_| true).unwrap();
        let counter = retired.clone();
        pool.request(2, move |_| Ok((2, FakeWorker(2, counter))));
        assert!(pool.wait_idle(Duration::from_secs(5)));
        pool.refill(1, |_| panic!("old completion reverted the selected model"));
        assert!(pool.wait_idle(Duration::from_secs(5)));
        pool.take_if(&2, |_| true).unwrap().retire();
        pool.invalidate();
        pool.refill(2, |_| panic!("old completion rearmed an invalidated pool"));
        assert!(pool.wait_idle(Duration::from_secs(5)));
        assert!(pool.take_if(&2, |_| true).is_none());
        claimed.retire();
    }

    #[test]
    fn rpc_readiness_preserves_startup_and_post_probe_output() {
        let epoch = Arc::new(AtomicU64::new(0));
        let ticket = Ticket {
            label: "test", priority: false, claimed: Arc::new(AtomicBool::new(true)), epoch, generation: 0,
        };
        let mut command = Command::new("node");
        command.args(["-e", r#"const r=require('node:readline').createInterface({input:process.stdin});console.log(JSON.stringify({type:'startup'}));r.on('line',line=>{const v=JSON.parse(line);console.log(JSON.stringify({type:'response',id:v.id,success:true}));console.log(JSON.stringify({type:'after_probe'}));});"#]);
        command
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let process = ReadyProcess::start(&mut command, &ticket, Duration::from_secs(5)).unwrap();
        assert!(process.startup_output[0].contains("startup"));
        let (mut child, mut stdout, _stderr, tree, _, _) = process.commit();
        let mut line = String::new();
        stdout.read_line(&mut line).unwrap();
        assert!(line.contains("after_probe"));
        tree.terminate();
        child.wait().unwrap();
    }

    #[test]
    fn rejected_silent_and_cancelled_processes_never_become_ready() {
        for (script, timeout, cancelled) in [
            ("require('node:readline').createInterface({input:process.stdin}).on('line',line=>console.log(JSON.stringify({type:'response',id:JSON.parse(line).id,success:false,error:'rejected'})))", Duration::from_secs(5), false),
            ("setInterval(()=>{},1000)", Duration::from_millis(100), false),
            ("setInterval(()=>{},1000)", Duration::from_secs(5), true),
        ] {
            let epoch = Arc::new(AtomicU64::new(0));
            let ticket = Ticket {
                label: "test", priority: false, claimed: Arc::new(AtomicBool::new(true)), epoch: epoch.clone(), generation: 0,
            };
            let mut command = Command::new("node");
            command.args(["-e", script]).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
            if cancelled {
                thread::spawn(move || { thread::sleep(Duration::from_millis(100)); epoch.fetch_add(1, Ordering::SeqCst); });
            }
            assert!(ReadyProcess::start(&mut command, &ticket, timeout).is_err());
        }
    }
}
