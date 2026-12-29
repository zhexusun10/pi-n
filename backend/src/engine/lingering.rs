//! Backend-owned warm shells and retained background services for source-native conversations.
//!
//! A successful Serial turn parks its Pi process — and any background services it
//! started — so follow-up turns reuse the resident shell. The LRU target is soft:
//! age alone never evicts a session and a service can pin its parent above budget.
//!
//! A lost or replaced agent can still have live descendants (dev servers, watchers).
//! Transfer those to [`LingeringServices`] instead of tearing down their boundary.
//! Edits retire the old writer without revoking service ownership. Explicit
//! Run/workspace deletion, reset, full release and backend shutdown can call
//! [`Worker::retire`] to terminate the entire process tree.

use super::prewarm::Worker;
use std::{collections::BTreeMap, path::PathBuf, sync::{Arc, Mutex}, time::Instant};

/// A parked worker that can distinguish full termination (`retire`) from
/// agent-only reclamation (`evict_preserving_services`).
pub(crate) trait LingeringWorker: Worker + Sized {
    /// Only positive evidence that the agent is alone permits automatic eviction.
    fn can_evict(&self) -> bool;
    // Being unusable (for example, stopping) is not an exit witness.
    fn exited(&mut self) -> bool;
    fn finish_exited(self, checkout: &Checkout<'_, Self>) -> bool;
    fn evict_preserving_services(self, checkout: &Checkout<'_, Self>) -> bool;
    // Only a borrower of this exact parking interval may finish a return.
    // Neither the registry nor its nonblocking snapshots may run the IPC.
    fn rollback_pending(&self) -> bool { false }
    fn finish_rollback(&mut self) {}
}

/// Stable identity of a Serial Pi conversation. Execution ids change across
/// attempts (invalidate/retry), so they must never key a parked shell.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct SessionKey {
    pub repository: PathBuf,
    pub session_id: String,
}

impl SessionKey {
    // Home, active and restored hosts must use the same filesystem identity.
    pub(super) fn new(repository: &std::path::Path, session: &str) -> Result<Self, String> {
        Ok(Self {
            repository: crate::path_identity::actual_path(repository)?,
            session_id: session.to_owned(),
        })
    }

    pub(super) fn process_owner(&self) -> String {
        format!("linger:{}:{}", self.repository.display(), self.session_id)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ParkedEntrySnapshot {
    pub run_id: String,
    pub session_id: String,
    pub repository: String,
    pub idle_secs: u64,
}

type Interval<W> = Arc<Mutex<Option<W>>>;

#[cfg(test)]
thread_local! {
    pub(crate) static BEFORE_HOST_LOCK: std::cell::RefCell<Option<std::sync::mpsc::Sender<()>>> =
        const { std::cell::RefCell::new(None) };
}

fn borrow_worker<W>(worker: &Interval<W>) -> std::sync::MutexGuard<'_, Option<W>> {
    #[cfg(test)]
    BEFORE_HOST_LOCK.with(|signal| {
        if let Some(tx) = signal.take() { let _ = tx.send(()); }
    });
    worker.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Residency {
    // Active turns hold the worker outside the pool but remain revocable.
    Active,
    Parked,
    // An exclusive borrower holds the worker until enqueue or return.
    // The session is still occupied, but this is not an idle agent.
    CheckedOut,
    // The pool already spent one excess slot. Keep the writer fence through
    // the EOF exchange and any later maintenance passes until proven exit.
    Closing,
}

struct Entry<W> {
    key: SessionKey,
    run_id: String,
    worker: Interval<W>,
    last_used: Instant,
    state: Residency,
}

impl<W: LingeringWorker> Entry<W> {
    fn resident(&self) -> bool {
        matches!(self.state, Residency::Parked | Residency::Closing)
    }

    fn take(&self) -> Option<W> {
        self.worker.lock().unwrap_or_else(|e| e.into_inner()).take()
    }

    // An empty slot still in the pool is checked out, not vacant. Neither
    // maintenance nor a failed lock attempt can revoke its right of return.
    fn live_worker(&self) -> Option<bool> {
        if !self.resident() { return None; }
        self.worker.try_lock().map_or(Some(true), |mut slot| slot.as_mut().map(|host| !host.exited()))
    }

    fn alive(&self) -> bool { self.live_worker() != Some(false) }
}

/// Exclusive Run ownership across launch, execution, reservation and
/// retirement. Cleanup revokes the interval even when its process is away.
pub(crate) struct Checkout<'a, W: LingeringWorker> {
    pool: &'a Lingering<W>,
    interval: Interval<W>,
    pub(super) key: SessionKey,
    pub(super) run_id: String,
}

impl<W: LingeringWorker> Checkout<'_, W> {
    // The setup gate is still held. Before successful enqueue a failed
    // launch must remain a visible, occupied reservation, not an active
    // turn hidden from competing claims. Never recreate a revoked entry.
    pub(super) fn mark_enqueued(&self) {
        if let Some(entry) = self.pool.lock().iter_mut().find(|e| Arc::ptr_eq(&e.worker, &self.interval)) {
            debug_assert!(entry.state == Residency::CheckedOut);
            entry.state = Residency::Active;
        }
    }

    pub(crate) fn current(&self) -> bool {
        self.pool.lock().iter().any(|entry| Arc::ptr_eq(&entry.worker, &self.interval))
    }

    /// Restoration can run under Runtime. Do not probe other sessions here.
    pub(crate) fn restore(&self, worker: W) {
        self.publish(worker, Residency::Parked);
    }

    /// EOF cannot be rolled back. Keep only cleanup and exit observation
    /// available; never make this interval a command or launch target.
    pub(super) fn hold_closing(&self, worker: W) {
        self.publish(worker, Residency::Closing);
    }

    /// Settlement runs outside Runtime. Recheck pressure only after publication.
    pub(super) fn park(&self, worker: W) -> bool {
        let Some((previous, over_budget)) = self.publish(worker, Residency::Parked) else { return false };
        if let Some(previous) = previous {
            // Replacement has no more authority to close a serving parent
            // than pressure does. Probe only the precise displaced interval.
            self.pool.release_exited(|entry| Arc::ptr_eq(&entry.worker, &previous));
            self.pool.evict_eligible(0, |entry| Arc::ptr_eq(&entry.worker, &previous));
        }
        if over_budget { self.pool.reap_idle(); }
        true
    }

    fn publish(&self, worker: W, state: Residency) -> Option<(Option<Interval<W>>, bool)> {
        let mut entries = self.pool.lock();
        let Some(index) = entries.iter().position(|e| Arc::ptr_eq(&e.worker, &self.interval)) else {
            // Cleanup already won. Do not resurrect a deleted Run or wait
            // for child shutdown in the rejecting caller's destructor.
            drop(entries);
            let _ = std::thread::Builder::new().name("pi-n-retire-return".into())
                .spawn(move || worker.retire());
            return None;
        };
        let pending = worker.rollback_pending();
        // Give returning commands a new interval: a borrower waiting on the
        // original mutex must not acquire the re-published host by accident.
        let interval = Arc::new(Mutex::new(Some(worker)));
        let mut entry = entries.remove(index);
        entry.worker = interval.clone();
        entry.last_used = Instant::now();
        let previous = entries.iter().find(|e| e.state == Residency::Parked && e.key == entry.key)
            .map(|e| e.worker.clone());
        let active = entry.state == Residency::Active;
        entry.state = state;
        if active { entries.push(entry); } else { entries.insert(index, entry); }
        let over_budget = active && Lingering::parked(&entries) > super::resident::DEFAULT_MAX_PARKED_AGENTS;
        drop(entries);
        if pending {
            // On thread creation failure the first borrower completes the
            // same rollback. This worker never registers a host after IPC.
            let _ = std::thread::Builder::new().name("pi-n-saved-rollback".into()).spawn(move || {
                let mut slot = interval.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(host) = slot.as_mut() { host.finish_rollback(); }
            });
        }
        Some((previous, over_budget))
    }
}

impl<W: LingeringWorker> Drop for Checkout<'_, W> {
    fn drop(&mut self) {
        self.pool.lock().retain(|entry| !Arc::ptr_eq(&entry.worker, &self.interval));
    }
}

/// Oldest first. A claimed session returns at the back after its next turn.
pub(crate) struct Lingering<W> {
    entries: Mutex<Vec<Entry<W>>>,
}

impl<W: LingeringWorker> Lingering<W> {
    pub(crate) fn new() -> Self {
        Self {
            entries: Mutex::new(Vec::new()),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<Entry<W>>> {
        self.entries
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    fn parked(entries: &[Entry<W>]) -> usize {
        entries.iter().filter(|e| e.state == Residency::Parked).count()
    }

    fn checkout<'a>(&'a self, entry: &Entry<W>) -> Checkout<'a, W> {
        Checkout {
            pool: self, interval: entry.worker.clone(),
            key: entry.key.clone(), run_id: entry.run_id.clone(),
        }
    }

    /// A new source host enters under the setup gate. A saved one must
    /// activate its original checkout instead of acquiring a new right.
    pub(super) fn begin(&self, key: SessionKey, run_id: String) -> Checkout<'_, W> {
        let entry = Entry {
            key, run_id, worker: Arc::new(Mutex::new(None)), last_used: Instant::now(), state: Residency::Active,
        };
        let checkout = self.checkout(&entry);
        self.lock().push(entry);
        checkout
    }

    // Multiple live registrations are not permission to choose either
    // writer. Keep their process boundaries visible to explicit cleanup.
    fn unique(entries: &[Entry<W>], key: &SessionKey) -> Result<Option<usize>, String> {
        let mut indices = entries.iter().enumerate()
            .filter(|(_, entry)| entry.state != Residency::Active && &entry.key == key);
        let index = indices.next().map(|(i, _)| i);
        if indices.next().is_some() { return Err("Multiple parked writers for this session".into()); }
        match index.map(|i| entries[i].state) {
            Some(Residency::Closing) => Err("The previous Pi writer is still exiting".into()),
            Some(Residency::CheckedOut) => Err("Pi session is reserved".into()),
            _ => Ok(index),
        }
    }

    #[cfg(test)]
    pub(crate) fn park(&self, key: SessionKey, run_id: String, worker: W) {
        assert!(self.begin(key, run_id).park(worker));
    }

    // Pressure and an explicit agent-only release use the same safety rule.
    // Even stdin EOF can stop a server that depends on its parent.
    fn evict_eligible(&self, limit: usize, matches: impl Fn(&Entry<W>) -> bool) -> usize {
        let candidates = {
            let entries = self.lock();
            if Self::parked(&entries) <= limit {
                return 0;
            }
            entries
                .iter()
                .filter(|entry| entry.state == Residency::Parked && matches(entry))
                .map(|entry| (entry.key.session_id.clone(), entry.worker.clone()))
                .collect::<Vec<_>>()
        };
        let mut released = 0;
        for (session_id, worker) in candidates {
            // A follow-up must not start a second writer during stdin EOF / exit.
            // Never wait for a session that is already being claimed or edited.
            let Ok(access) = crate::process_control::session_access(&session_id) else {
                continue;
            };
            let Ok(_gate) = access.try_lock() else {
                continue;
            };
            // Probing the OS and the live extension runner can block. Hold
            // only this writer, then revalidate the exact parking interval.
            if Self::parked(&self.lock()) <= limit { break; }
            let Ok(mut slot) = worker.try_lock() else { continue };
            if !slot.as_ref().is_some_and(|w| !w.rollback_pending() && w.can_evict()) { continue; }
            let checkout = {
                let mut entries = self.lock();
                if Self::parked(&entries) <= limit { break; }
                let Some(entry) = entries.iter_mut().find(|entry| Arc::ptr_eq(&entry.worker, &worker))
                    else { continue };
                // Reserve under the same lock as the quota check. A concurrent
                // settlement cannot spend this slot while we wait for EOF.
                if entry.state != Residency::Parked { continue; }
                entry.state = Residency::Closing;
                self.checkout(entry)
            };
            // A concurrent command may already have copied the Arc. Fence it
            // before releasing the same lock used for the eligibility check.
            let agent = slot.take().expect("owned resident");
            drop(slot);
            if agent.evict_preserving_services(&checkout) {
                released += 1;
            } else if limit > 0 {
                // EOF may already be in flight. Don't close more writers to
                // meet a soft target while the oldest exit is unconfirmed.
                // Maintenance will recheck; explicit release still visits all.
                break;
            }
        }
        released
    }

    pub(crate) fn has_live(&self, key: &SessionKey) -> bool {
        self.lock()
            .iter_mut()
            .any(|entry| &entry.key == key && entry.alive())
    }

    fn parked_interval(&self, run: Option<&str>, key: &SessionKey) -> Result<Option<Interval<W>>, String> {
        let entries = self.lock();
        let Some(index) = Self::unique(&entries, key)? else { return Ok(None) };
        if run.is_some_and(|owner| entries[index].run_id != owner) {
            return Err("Another Run owns this Pi session".into());
        }
        Ok(Some(entries[index].worker.clone()))
    }

    fn current_index(
        entries: &[Entry<W>], key: &SessionKey, worker: &Interval<W>,
    ) -> Result<usize, String> {
        Self::unique(entries, key)?
            .filter(|&i| Arc::ptr_eq(&entries[i].worker, worker))
            .ok_or_else(|| "The parked Pi session changed during admission".into())
    }

    // Copying an Arc does not authorize a command. Cleanup removes the
    // registration before waiting for the worker, so recheck after every
    // blocking acquisition or rollback, without holding the pool over IPC.
    fn borrow_current<'a>(
        &self, key: &SessionKey, worker: &'a Interval<W>,
    ) -> Result<std::sync::MutexGuard<'a, Option<W>>, String> {
        let mut slot = borrow_worker(worker);
        let host = slot.as_mut().ok_or("Pi session is reserved")?;
        Self::current_index(&self.lock(), key, worker)?;
        if host.rollback_pending() {
            host.finish_rollback();
            Self::current_index(&self.lock(), key, worker)?;
        }
        Ok(slot)
    }

    pub(crate) fn with_parked<T>(&self, run: &str, key: &SessionKey, work: impl FnOnce(&mut W) -> T) -> Option<T> {
        let worker = self.parked_interval(Some(run), key).ok()??;
        let mut slot = self.borrow_current(key, &worker).ok()?;
        Some(work(slot.as_mut()?))
    }

    /// Validate and check out a single parking interval. The slot stays
    /// occupied until commit, rollback or explicit cleanup.
    pub(crate) fn claim_checked(
        &self, run: Option<&str>, key: &SessionKey, check: impl FnOnce(&mut W) -> Result<(), String>,
    ) -> Result<Option<(W, Checkout<'_, W>)>, String> {
        // A user can return before the next sweep. Only actual exit may
        // unblock admission; a closing host never reaches the check callback.
        self.release_exited(|e| {
            e.state == Residency::Closing && &e.key == key && run.is_none_or(|owner| e.run_id == owner)
        });
        let Some(worker) = self.parked_interval(run, key)? else { return Ok(None) };
        let mut slot = self.borrow_current(key, &worker)?;
        check(slot.as_mut().expect("borrowed resident"))?;
        let mut entries = self.lock();
        let index = Self::current_index(&entries, key, &worker)?;
        let owned = slot.take().expect("checked resident");
        entries[index].state = Residency::CheckedOut;
        Ok(Some((owned, self.checkout(&entries[index]))))
    }

    #[cfg(test)]
    pub(crate) fn claim(&self, key: &SessionKey) -> Result<Option<W>, String> {
        let Some((mut worker, checkout)) = self.claim_checked(None, key, |_| Ok(()))? else { return Ok(None) };
        if !worker.exited() {
            Ok(Some(worker))
        } else {
            worker.finish_exited(&checkout);
            Ok(None)
        }
    }

    pub(crate) fn prune_exited(&self, key: &SessionKey) {
        self.release_exited(|entry| &entry.key == key);
    }

    pub(crate) fn reap_idle(&self) -> usize {
        let dead = self.release_exited(|_| true);
        // A previously protected server may have stopped since the last pass.
        dead + self.evict_eligible(super::resident::DEFAULT_MAX_PARKED_AGENTS, |_| true)
    }

    /// Evict parked agents matching `predicate` while preserving any background
    /// services they started. Returns the number of evicted agents.
    pub(crate) fn evict_where(&self, predicate: impl Fn(&str) -> bool) -> usize {
        let dead = self.release_exited(|entry| predicate(&entry.run_id));
        dead + self.evict_eligible(0, |entry| predicate(&entry.run_id))
    }

    fn release_exited(&self, predicate: impl Fn(&Entry<W>) -> bool) -> usize {
        // Even an exited leader can leave a service behind. Leave the
        // exact interval revocable while moving that boundary to services.
        let dead = self.lock().iter_mut()
            .filter(|e| e.resident() && predicate(e))
            .filter_map(|entry| {
                let mut slot = entry.worker.try_lock().ok()?;
                if !slot.as_mut()?.exited() { return None; }
                entry.state = Residency::Closing;
                Some((slot.take()?, self.checkout(entry)))
            }).collect::<Vec<_>>();
        dead.into_iter().map(|(worker, checkout)|
            usize::from(worker.finish_exited(&checkout))).sum()
    }

    /// Resident-only release must not cancel an executing turn or a Home
    /// launch. Deletion and shutdown have authority over those intervals too.
    pub(crate) fn retire_parked(&self, predicate: impl Fn(&str) -> bool) -> usize {
        self.retire_entries(|entry| entry.state != Residency::Active && predicate(&entry.run_id))
    }

    pub(crate) fn retire_where(&self, predicate: impl Fn(&str) -> bool) -> usize {
        self.retire_entries(|entry| predicate(&entry.run_id))
    }

    fn retire_entries(&self, predicate: impl Fn(&Entry<W>) -> bool) -> usize {
        let removed = self.lock().extract_if(.., |entry| predicate(entry)).collect::<Vec<_>>();
        removed.into_iter().filter_map(|entry| entry.take()).map(Worker::retire).count()
    }

    pub(crate) fn shutdown(&self) {
        self.retire_where(|_| true);
    }

    pub(crate) fn snapshot_entries(&self) -> Vec<ParkedEntrySnapshot> {
        let now = Instant::now();
        self.lock()
            .iter()
            .filter_map(|entry| {
                entry.live_worker()?.then(|| ParkedEntrySnapshot {
                    run_id: entry.run_id.clone(),
                    session_id: entry.key.session_id.clone(),
                    repository: entry.key.repository.to_string_lossy().into_owned(),
                    idle_secs: now.saturating_duration_since(entry.last_used).as_secs(),
                })
            })
            .collect()
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.lock().len()
    }
}

struct ServiceEntry<W> {
    run_id: String,
    worker: W,
}

/// Process boundaries held for background services without retaining their agent host.
pub(crate) struct LingeringServices<W> {
    entries: Mutex<Vec<ServiceEntry<W>>>,
}

impl<W: Worker> Default for LingeringServices<W> {
    fn default() -> Self {
        Self {
            entries: Mutex::new(Vec::new()),
        }
    }
}

impl<W: Worker> LingeringServices<W> {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<ServiceEntry<W>>> {
        self.entries
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    /// Full cleanup revokes writer checkouts before draining services.
    /// Validate under the destination lock so cleanup either sees this
    /// transfer or has already revoked it. No process waits under either lock.
    pub(crate) fn hold_checked<A: LingeringWorker>(&self, checkout: &Checkout<'_, A>, mut worker: W) -> bool {
        let run_id = checkout.run_id.clone();
        if !worker.alive() {
            worker.retire();
            return checkout.current();
        }
        let retired = {
            let mut entries = self.lock();
            if !checkout.current() {
                drop(entries);
                worker.retire();
                return false;
            }
            let mut kept = Vec::with_capacity(entries.len() + 1);
            let mut retired = Vec::new();
            for mut entry in entries.drain(..) {
                if entry.worker.alive() {
                    kept.push(entry);
                } else {
                    retired.push(entry.worker);
                }
            }
            kept.push(ServiceEntry { run_id, worker });
            *entries = kept;
            retired
        };
        for worker in retired {
            worker.retire();
        }
        true
    }

    // Copy only observation capabilities, never the service or its ownership.
    // No OS inventory or IPC may wait on the service pool.
    pub(crate) fn probes<T>(&self, probe: impl Fn(&W) -> Option<T>) -> Vec<T> {
        self.lock().iter().filter_map(|entry| probe(&entry.worker)).collect()
    }

    pub(crate) fn prune_dead(&self) -> usize {
        let retired = {
            let mut entries = self.lock();
            let mut kept = Vec::with_capacity(entries.len());
            let mut retired = Vec::new();
            for mut entry in entries.drain(..) {
                if entry.worker.alive() {
                    kept.push(entry);
                } else {
                    retired.push(entry.worker);
                }
            }
            *entries = kept;
            retired
        };
        let count = retired.len();
        for worker in retired {
            worker.retire();
        }
        count
    }

    pub(crate) fn retire_run(&self, run_id: &str) -> usize {
        let retired = {
            let mut entries = self.lock();
            let mut kept = Vec::with_capacity(entries.len());
            let mut retired = Vec::new();
            for entry in entries.drain(..) {
                if entry.run_id == run_id {
                    retired.push(entry.worker);
                } else {
                    kept.push(entry);
                }
            }
            *entries = kept;
            retired
        };
        let count = retired.len();
        for worker in retired {
            worker.retire();
        }
        count
    }

    pub(crate) fn shutdown(&self) -> usize {
        let drained = {
            let mut entries = self.lock();
            entries
                .drain(..)
                .map(|entry| entry.worker)
                .collect::<Vec<_>>()
        };
        let count = drained.len();
        for worker in drained {
            worker.retire();
        }
        count
    }

    /// Count live background service trees per Run ID (pruning dead entries first).
    pub(crate) fn snapshot_by_run(&self) -> BTreeMap<String, usize> {
        let (retired, counts) = {
            let mut entries = self.lock();
            let mut kept = Vec::with_capacity(entries.len());
            let mut retired = Vec::new();
            let mut counts: BTreeMap<String, usize> = BTreeMap::new();
            for mut entry in entries.drain(..) {
                if entry.worker.alive() {
                    *counts.entry(entry.run_id.clone()).or_default() += 1;
                    kept.push(entry);
                } else {
                    retired.push(entry.worker);
                }
            }
            *entries = kept;
            (retired, counts)
        };
        for worker in retired {
            worker.retire();
        }
        counts
    }

    #[cfg(test)]
    pub(crate) fn count_for_run(&self, run_id: &str) -> usize {
        self.lock()
            .iter()
            .filter(|entry| entry.run_id == run_id)
            .count()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    };

    struct FakeWorker {
        protected: bool,
        slow_exit: bool,
        hold_exit: Option<(std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>)>,
        alive: Arc<AtomicBool>,
        retired: Arc<AtomicUsize>,
        evicted: Arc<AtomicUsize>,
    }

    impl Worker for FakeWorker {
        fn alive(&mut self) -> bool {
            self.alive.load(Ordering::SeqCst)
        }
        fn retire(self) {
            self.retired.fetch_add(1, Ordering::SeqCst);
        }
    }

    impl LingeringWorker for FakeWorker {
        fn can_evict(&self) -> bool {
            !self.protected
        }
        fn exited(&mut self) -> bool { !self.alive() }
        fn finish_exited(self, checkout: &Checkout<'_, Self>) -> bool {
            assert!(checkout.current());
            self.evicted.fetch_add(1, Ordering::SeqCst);
            true
        }
        fn evict_preserving_services(mut self, checkout: &Checkout<'_, Self>) -> bool {
            assert!(checkout.current());
            self.evicted.fetch_add(1, Ordering::SeqCst);
            if let Some((started, resume)) = self.hold_exit.take() {
                started.send(()).unwrap();
                resume.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
            }
            if self.slow_exit && self.alive.load(Ordering::SeqCst) {
                checkout.hold_closing(self);
                return false;
            }
            true
        }
    }

    fn test_pool() -> (Lingering<FakeWorker>, impl Fn(&str) -> SessionKey) {
        // Session gates are process-wide. Parallel tests must not make
        // another pool skip its oldest candidate in try_lock().
        let namespace = uuid::Uuid::new_v4();
        (Lingering::new(), move |session| SessionKey {
            repository: PathBuf::from("C:/repo"),
            session_id: format!("{namespace}:{session}"),
        })
    }

    fn worker() -> (
        FakeWorker,
        Arc<AtomicBool>,
        Arc<AtomicUsize>,
        Arc<AtomicUsize>,
    ) {
        let alive = Arc::new(AtomicBool::new(true));
        let retired = Arc::new(AtomicUsize::new(0));
        let evicted = Arc::new(AtomicUsize::new(0));
        (
            FakeWorker {
                protected: false,
                slow_exit: false,
                hold_exit: None,
                alive: alive.clone(),
                retired: retired.clone(),
                evicted: evicted.clone(),
            },
            alive,
            retired,
            evicted,
        )
    }

    #[test]
    fn claim_returns_the_parked_worker_once() {
        let (pool, key) = test_pool();
        let (worker, _alive, _retired, _evicted) = worker();
        pool.park(key("a"), "run-a".into(), worker);
        assert!(pool.claim(&key("a")).unwrap().is_some());
        assert!(pool.claim(&key("a")).unwrap().is_none());
        assert_eq!(pool.len(), 0);
    }

    #[test]
    fn lru_skips_services_and_reuses_the_most_recent_eight_slots() {
        let (pool, key) = test_pool();
        let (mut first, _, retired, evicted) = worker();
        first.protected = true;
        pool.park(key("server"), "run-server".into(), first);
        for i in 1..8 {
            pool.park(key(&i.to_string()), format!("run-{i}"), worker().0);
        }
        let used = pool.claim(&key("1")).unwrap().unwrap();
        pool.park(key("1"), "run-1".into(), used);
        pool.park(key("8"), "run-8".into(), worker().0);
        assert_eq!(pool.len(), 8);
        assert_eq!(pool.reap_idle(), 0);
        assert!(pool.has_live(&key("server")));
        assert!(pool.has_live(&key("1")));
        assert!(!pool.has_live(&key("2")));
        assert_eq!(retired.load(Ordering::SeqCst), 0);
        assert_eq!(evicted.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn checked_out_writer_blocks_replacement_without_spending_an_idle_slot() {
        let (pool, key) = test_pool();
        let id = key("reserved");
        pool.park(id.clone(), "run".into(), worker().0);
        let (held, checkout) = pool.claim_checked(Some("run"), &id, |_| Ok(())).unwrap().unwrap();
        let limit = super::super::resident::DEFAULT_MAX_PARKED_AGENTS;
        for i in 0..limit {
            pool.park(key(&i.to_string()), format!("run-{i}"), worker().0);
        }
        assert_eq!(pool.snapshot_entries().len(), limit, "only idle writers spend the soft budget");
        assert!(pool.has_live(&id));
        assert!(pool.claim_checked(Some("run"), &id, |_| Ok(())).is_err());
        assert!(pool.with_parked("run", &id, |_| ()).is_none());
        checkout.restore(held);
        assert_eq!(pool.reap_idle(), 1, "rollback returns the writer to the idle budget");
        assert!(!pool.has_live(&id), "rollback must preserve LRU order");
        assert_eq!(pool.snapshot_entries().len(), limit);
    }

    #[test]
    fn checkout_is_revocable_until_enqueue_then_returns_as_a_new_idle_interval() {
        let (pool, key) = test_pool();
        let id = key("saved");
        pool.park(id.clone(), "run".into(), worker().0);
        let (host, checkout) = pool.claim_checked(Some("run"), &id, |_| Ok(())).unwrap().unwrap();
        checkout.mark_enqueued();
        assert_eq!(pool.retire_parked(|_| true), 0);
        assert!(checkout.current());
        assert!(checkout.park(host));
        assert!(!checkout.current());
        assert_eq!(pool.snapshot_entries().len(), 1);
        let (host, pending) = pool.claim_checked(Some("run"), &id, |_| Ok(())).unwrap().unwrap();
        pool.retire_where(|_| true);
        assert!(!pending.current());
        pending.restore(host);
        assert!(!pool.has_live(&id));
    }

    #[test]
    fn slow_lru_exit_does_not_cascade_to_newer_writers() {
        let (pool, key) = test_pool();
        let (mut oldest, alive, _, attempts) = worker();
        oldest.slow_exit = true;
        pool.park(key("old"), "old".into(), oldest);
        let limit = super::super::resident::DEFAULT_MAX_PARKED_AGENTS;
        for i in 0..limit {
            pool.park(key(&i.to_string()), format!("run-{i}"), worker().0);
        }
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
        assert_eq!(pool.snapshot_entries().len(), limit + 1);
        alive.store(false, Ordering::SeqCst);
        assert_eq!(pool.reap_idle(), 1);
        assert_eq!(pool.snapshot_entries().len(), limit);
        assert!(!pool.has_live(&key("old")));
    }

    #[test]
    fn overlapping_pressure_passes_reserve_only_one_exit_and_keep_the_session_fenced() {
        let (pool, key) = test_pool();
        let (started, waiting) = std::sync::mpsc::channel();
        let (resume, held) = std::sync::mpsc::channel();
        let (mut oldest, alive, _, attempts) = worker();
        oldest.hold_exit = Some((started, held));
        oldest.slow_exit = true;
        pool.park(key("old"), "old".into(), oldest);
        let limit = super::super::resident::DEFAULT_MAX_PARKED_AGENTS;
        for i in 1..limit {
            pool.park(key(&i.to_string()), format!("run-{i}"), worker().0);
        }
        std::thread::scope(|scope| {
            let settlement = scope.spawn(|| pool.park(key("new"), "new".into(), worker().0));
            waiting.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
            let concurrent = pool.reap_idle();
            resume.send(()).unwrap();
            settlement.join().unwrap();
            assert_eq!(concurrent, 0, "maintenance spent the same excess slot twice");
        });
        assert_eq!(pool.reap_idle(), 0);
        assert_eq!(attempts.load(Ordering::SeqCst), 1, "never send EOF twice");
        assert!(pool.has_live(&key("old")));
        assert!(pool.with_parked("old", &key("old"), |_| ()).is_none());
        assert!(pool.claim_checked(Some("old"), &key("old"), |_| Ok(())).is_err());
        alive.store(false, Ordering::SeqCst);
        assert!(pool.claim_checked(Some("other"), &key("old"), |_| Ok(())).is_err());
        assert!(pool.claim_checked(Some("old"), &key("old"), |_| Ok(())).unwrap().is_none());
        assert_eq!(pool.len(), limit);
    }

    #[test]
    fn agent_release_skips_closing_writers_but_full_cleanup_revokes_them() {
        let (pool, key) = test_pool();
        let (mut slow, _, retired, attempts) = worker();
        slow.slow_exit = true;
        pool.park(key("slow"), "run".into(), slow);
        pool.park(key("peer"), "run".into(), worker().0);
        assert_eq!(pool.evict_where(|run| run == "run"), 1);
        assert_eq!(pool.evict_where(|run| run == "run"), 0);
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
        assert_eq!(pool.retire_parked(|run| run == "run"), 1);
        assert_eq!(retired.load(Ordering::SeqCst), 1);
        assert_eq!(pool.len(), 0);
    }

    #[test]
    fn all_protected_sessions_can_exceed_the_budget_until_a_service_stops() {
        let (pool, key) = test_pool();
        for i in 0..9 {
            let mut host = worker().0;
            host.protected = true;
            pool.park(key(&format!("protected-{i}")), format!("run-{i}"), host);
        }
        assert_eq!(pool.reap_idle(), 0);
        assert_eq!(pool.snapshot_entries().len(), 9);
        pool.lock()[4].worker.lock().unwrap().as_mut().unwrap().protected = false;
        assert_eq!(pool.reap_idle(), 1);
        assert_eq!(pool.len(), 8);
        assert!(!pool.has_live(&key("protected-4")));
    }

    #[test]
    fn losing_an_agent_does_not_retire_its_background_services() {
        for maintenance in [false, true] {
            let (pool, key) = test_pool();
            let (worker, alive, retired, evicted) = worker();
            pool.park(key("a"), "run-a".into(), worker);
            alive.store(false, Ordering::SeqCst);
            assert!(!pool.has_live(&key("a")));
            if maintenance {
                assert_eq!(pool.reap_idle(), 1);
            }
            assert!(pool.claim(&key("a")).unwrap().is_none());
            assert_eq!(retired.load(Ordering::SeqCst), 0);
            assert_eq!(evicted.load(Ordering::SeqCst), 1);
            assert_eq!(pool.len(), 0);
        }
    }

    #[test]
    fn replacing_a_session_preserves_the_previous_shells_services() {
        let (pool, key) = test_pool();
        let (first, _a, r1, e1) = worker();
        pool.park(key("a"), "run-a".into(), first);
        let (second, _b, _r2, _e2) = worker();
        pool.park(key("a"), "run-b".into(), second);
        assert_eq!(r1.load(Ordering::SeqCst), 0);
        assert_eq!(e1.load(Ordering::SeqCst), 1);
        assert_eq!(pool.len(), 1);
        assert!(pool.claim(&key("a")).unwrap().is_some());
    }

    #[test]
    fn duplicate_parking_does_not_close_a_protected_parent_or_guess_a_writer() {
        let (pool, key) = test_pool();
        let (mut first, _, retired, evicted) = worker();
        first.protected = true;
        let id = key("collision");
        pool.park(id.clone(), "first".into(), first);
        pool.park(id.clone(), "second".into(), worker().0);
        assert_eq!(pool.len(), 2);
        assert_eq!(retired.load(Ordering::SeqCst), 0);
        assert_eq!(evicted.load(Ordering::SeqCst), 0);
        assert!(pool.claim(&id).is_err());
        assert!(pool.claim_checked(Some("second"), &id, |_| Ok(())).is_err());
        assert!(pool.with_parked("first", &id, |_| ()).is_none());
        assert_eq!(pool.retire_where(|run| run == "first"), 1);
        assert_eq!(retired.load(Ordering::SeqCst), 1);
        assert!(pool.claim_checked(Some("second"), &id, |_| Ok(())).unwrap().is_some());
    }

    #[test]
    fn evict_where_preserves_services_while_retire_where_terminates() {
        let (pool, key) = test_pool();
        let (first, _a, r1, e1) = worker();
        pool.park(key("a"), "run-a".into(), first);
        let (second, _b, r2, e2) = worker();
        pool.park(key("b"), "run-b".into(), second);
        let (mut serving, _, retired, evicted) = worker();
        serving.protected = true;
        pool.park(key("serving"), "run-a".into(), serving);
        assert_eq!(pool.evict_where(|run_id| run_id == "run-a"), 1);
        assert!(pool.has_live(&key("serving")));
        assert_eq!(evicted.load(Ordering::SeqCst), 0);
        assert_eq!(pool.retire_where(|run| run == "run-a"), 1);
        assert_eq!(retired.load(Ordering::SeqCst), 1);
        assert_eq!(r1.load(Ordering::SeqCst), 0);
        assert_eq!(e1.load(Ordering::SeqCst), 1);
        assert_eq!(pool.retire_where(|run_id| run_id == "run-b"), 1);
        assert_eq!(r2.load(Ordering::SeqCst), 1);
        assert_eq!(e2.load(Ordering::SeqCst), 0);
        assert_eq!(pool.len(), 0);
    }

    #[test]
    fn shutdown_retires_everything() {
        let (pool, key) = test_pool();
        let (first, _a, r1, _e1) = worker();
        pool.park(key("a"), "run-a".into(), first);
        let (second, _b, r2, _e2) = worker();
        pool.park(key("b"), "run-b".into(), second);
        pool.shutdown();
        assert_eq!(r1.load(Ordering::SeqCst), 1);
        assert_eq!(r2.load(Ordering::SeqCst), 1);
        assert_eq!(pool.len(), 0);
    }

    #[test]
    fn waiting_command_cannot_borrow_a_revoked_interval_even_if_the_same_key_returns() {
        let (pool, key) = test_pool();
        let id = key("session");
        pool.park(id.clone(), "run".into(), worker().0);
        let old = pool.lock()[0].worker.clone();
        let guard = old.lock().unwrap();
        let (started, waiting) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            let pending = scope.spawn(|| {
                BEFORE_HOST_LOCK.with(|slot| slot.replace(Some(started)));
                pool.with_parked("run", &id, |_| "ran")
            });
            waiting.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
            // Cleanup removes the interval under the pool lock, then takes
            // its worker outside the lock. Force the waiter to win that race.
            let revoked = pool.lock().remove(0);
            pool.park(id.clone(), "run".into(), worker().0);
            drop(guard);
            assert!(pending.join().unwrap().is_none());
            revoked.take().unwrap().retire();
        });
        assert_eq!(pool.with_parked("run", &id, |_| "new"), Some("new"));
    }

    #[test]
    fn cleanup_revokes_the_active_interval_even_if_the_same_key_is_registered_again() {
        let (pool, key) = test_pool();
        let services = LingeringServices::new();
        let checkout = pool.begin(key("session"), "run".into());
        assert_eq!(pool.retire_parked(|_| true), 0);
        assert!(checkout.current());
        pool.retire_where(|run| run == "run");
        pool.park(key("session"), "run".into(), worker().0);
        let (late, _, retired, _) = worker();
        assert!(!services.hold_checked(&checkout, late));
        assert_eq!(retired.load(Ordering::SeqCst), 1);
        assert!(services.snapshot_by_run().is_empty());
        assert!(pool.claim(&key("session")).unwrap().is_some());
    }

    #[test]
    fn held_services_retire_only_with_their_run() {
        let pool = LingeringServices::new();
        let (first, _a, r1, _e1) = worker();
        let (source, key) = test_pool();
        pool.hold_checked(&source.begin(key("a"), "run-a".into()), first);
        let (second, _b, r2, _e2) = worker();
        pool.hold_checked(&source.begin(key("b"), "run-b".into()), second);
        assert_eq!(pool.count_for_run("run-a"), 1);
        assert_eq!(pool.snapshot_by_run().get("run-a"), Some(&1));
        pool.retire_run("run-a");
        assert_eq!(r1.load(Ordering::SeqCst), 1);
        assert_eq!(r2.load(Ordering::SeqCst), 0);
        assert_eq!(pool.count_for_run("run-b"), 1);
        pool.shutdown();
        assert_eq!(r2.load(Ordering::SeqCst), 1);
    }
}
