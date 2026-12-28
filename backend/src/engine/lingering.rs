//! Backend-owned warm shells and retained background services for source-native conversations.
//!
//! A successful Serial turn parks its Pi process — and any background services it
//! started — so follow-up turns reuse the resident shell. The LRU target is soft:
//! age alone never evicts a session and a service can pin its parent above budget.
//!
//! A lost or replaced agent can still have live descendants (dev servers, watchers).
//! Transfer those to [`LingeringServices`] instead of tearing down their boundary.
//! Explicit Run/workspace deletion, workspace reset, history editing, explicit
//! full release, and backend shutdown call [`Worker::retire`] to terminate the
//! entire process tree.

use super::prewarm::Worker;
use std::{collections::BTreeMap, path::PathBuf, sync::{Arc, Mutex}, time::Instant};

/// A parked worker that can distinguish full termination (`retire`) from
/// agent-only reclamation (`evict_preserving_services`).
pub(crate) trait LingeringWorker: Worker + Sized {
    /// Only positive evidence that the agent is alone permits automatic eviction.
    fn can_evict(&self) -> bool;
    fn evict_preserving_services(self, run_id: &str);
}

/// Stable identity of a Serial Pi conversation. Execution ids change across
/// attempts (invalidate/retry), so they must never key a parked shell.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct SessionKey {
    pub repository: PathBuf,
    pub session_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ParkedEntrySnapshot {
    pub run_id: String,
    pub session_id: String,
    pub repository: String,
    pub idle_secs: u64,
}

struct Entry<W> {
    key: SessionKey,
    run_id: String,
    worker: Arc<Mutex<Option<W>>>,
    last_used: Instant,
}

impl<W: LingeringWorker> Entry<W> {
    // Once removed from the pool, a claim or an explicit release takes the
    // only worker. A command which lost the race cannot address a new one.
    fn take(&self) -> W {
        self.worker.lock().unwrap_or_else(|e| e.into_inner()).take().expect("owned resident")
    }

    fn alive(&self) -> bool {
        self.worker.try_lock().map_or(true, |mut slot| slot.as_mut().is_some_and(Worker::alive))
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

    pub(crate) fn park(&self, key: SessionKey, run_id: String, worker: W) {
        let (previous, over_budget) = {
            let mut entries = self.lock();
            let previous = entries
                .iter()
                .position(|entry| entry.key == key)
                .map(|index| entries.remove(index));
            entries.push(Entry {
                key,
                run_id,
                worker: Arc::new(Mutex::new(Some(worker))),
                last_used: Instant::now(),
            });
            (previous, entries.len() > super::resident::DEFAULT_MAX_PARKED_AGENTS)
        };
        if let Some(previous) = previous {
            previous.take().evict_preserving_services(&previous.run_id);
        }
        if over_budget {
            // Remove exited hosts before considering a live LRU candidate.
            self.reap_idle();
        }
    }

    // Pressure and an explicit agent-only release use the same safety rule.
    // Even stdin EOF can stop a server that depends on its parent.
    fn evict_eligible(&self, limit: usize, matches: impl Fn(&str) -> bool) -> usize {
        let candidates = {
            let entries = self.lock();
            if entries.len() <= limit {
                return 0;
            }
            entries
                .iter()
                .filter(|entry| matches(&entry.run_id))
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
            if self.lock().len() <= limit { break; }
            let Ok(mut slot) = worker.try_lock() else { continue };
            if !slot.as_ref().is_some_and(LingeringWorker::can_evict) { continue; }
            let victim = {
                let mut entries = self.lock();
                if entries.len() <= limit { break; }
                let Some(index) = entries.iter().position(|entry| Arc::ptr_eq(&entry.worker, &worker))
                    else { continue };
                entries.remove(index)
            };
            // A concurrent command may already have copied the Arc. Fence it
            // before releasing the same lock used for the eligibility check.
            let agent = slot.take().expect("owned resident");
            drop(slot);
            agent.evict_preserving_services(&victim.run_id);
            released += 1;
        }
        released
    }

    pub(crate) fn has_live(&self, key: &SessionKey) -> bool {
        self.lock()
            .iter_mut()
            .any(|entry| &entry.key == key && entry.alive())
    }

    /// Borrow only the exact parked owner. Do not hold the pool mutex across
    /// Pi RPC, and never remove the session from explicit cleanup's scope.
    pub(crate) fn with_parked<T>(&self, run: &str, key: &SessionKey, work: impl FnOnce(&mut W) -> T) -> Option<T> {
        let worker = self.lock().iter()
            .find(|entry| entry.run_id == run && &entry.key == key)?.worker.clone();
        let mut slot = worker.lock().unwrap_or_else(|e| e.into_inner());
        slot.as_mut().map(work)
    }

    pub(crate) fn claim(&self, key: &SessionKey) -> Option<W> {
        let entry = {
            let mut entries = self.lock();
            let index = entries.iter().position(|entry| &entry.key == key)?;
            entries.remove(index)
        };
        let mut worker = entry.take();
        if worker.alive() {
            Some(worker)
        } else {
            worker.evict_preserving_services(&entry.run_id);
            None
        }
    }

    // Never wait for a child or transfer a service while holding the session lock.
    fn take_where(&self, predicate: impl FnMut(&mut Entry<W>) -> bool) -> Vec<Entry<W>> {
        self.lock().extract_if(.., predicate).collect()
    }

    pub(crate) fn reap_idle(&self) -> usize {
        let dead = self.release_agents(|entry| !entry.alive());
        // A previously protected server may have stopped since the last pass.
        dead + self.evict_eligible(super::resident::DEFAULT_MAX_PARKED_AGENTS, |_| true)
    }

    /// Evict parked agents matching `predicate` while preserving any background
    /// services they started. Returns the number of evicted agents.
    pub(crate) fn evict_where(&self, predicate: impl Fn(&str) -> bool) -> usize {
        let dead = self.release_agents(|entry| predicate(&entry.run_id) && !entry.alive());
        dead + self.evict_eligible(0, predicate)
    }

    fn release_agents(&self, predicate: impl FnMut(&mut Entry<W>) -> bool) -> usize {
        let removed = self.take_where(predicate);
        let count = removed.len();
        for entry in removed {
            entry.take().evict_preserving_services(&entry.run_id);
        }
        count
    }

    /// Only explicit cleanup may retire an entire tree.
    pub(crate) fn retire_where(&self, predicate: impl Fn(&str) -> bool) -> usize {
        let removed = self.take_where(|entry| predicate(&entry.run_id));
        let count = removed.len();
        for entry in removed {
            entry.take().retire();
        }
        count
    }

    pub(crate) fn shutdown(&self) {
        self.retire_where(|_| true);
    }

    pub(crate) fn snapshot_entries(&self) -> Vec<ParkedEntrySnapshot> {
        let now = Instant::now();
        self.lock()
            .iter_mut()
            .filter_map(|entry| {
                entry.alive().then(|| ParkedEntrySnapshot {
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

    pub(crate) fn hold(&self, run_id: String, mut worker: W) {
        if !worker.alive() {
            worker.retire();
            return;
        }
        let retired = {
            let mut entries = self.lock();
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
        fn evict_preserving_services(self, _run_id: &str) {
            self.evicted.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn key(session: &str) -> SessionKey {
        SessionKey {
            repository: PathBuf::from("C:/repo"),
            session_id: session.into(),
        }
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
        let pool = Lingering::new();
        let (worker, _alive, _retired, _evicted) = worker();
        pool.park(key("a"), "run-a".into(), worker);
        assert!(pool.claim(&key("a")).is_some());
        assert!(pool.claim(&key("a")).is_none());
        assert_eq!(pool.len(), 0);
    }

    #[test]
    fn lru_skips_services_and_reuses_the_most_recent_eight_slots() {
        let pool = Lingering::new();
        let (mut first, _, retired, evicted) = worker();
        first.protected = true;
        pool.park(key("server"), "run-server".into(), first);
        for i in 1..8 {
            pool.park(key(&i.to_string()), format!("run-{i}"), worker().0);
        }
        let used = pool.claim(&key("1")).unwrap();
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
    fn all_protected_sessions_can_exceed_the_budget_until_a_service_stops() {
        let pool = Lingering::new();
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
            let pool = Lingering::new();
            let (worker, alive, retired, evicted) = worker();
            pool.park(key("a"), "run-a".into(), worker);
            alive.store(false, Ordering::SeqCst);
            assert!(!pool.has_live(&key("a")));
            if maintenance {
                assert_eq!(pool.reap_idle(), 1);
            }
            assert!(pool.claim(&key("a")).is_none());
            assert_eq!(retired.load(Ordering::SeqCst), 0);
            assert_eq!(evicted.load(Ordering::SeqCst), 1);
            assert_eq!(pool.len(), 0);
        }
    }

    #[test]
    fn replacing_a_session_preserves_the_previous_shells_services() {
        let pool = Lingering::new();
        let (first, _a, r1, e1) = worker();
        pool.park(key("a"), "run-a".into(), first);
        let (second, _b, _r2, _e2) = worker();
        pool.park(key("a"), "run-b".into(), second);
        assert_eq!(r1.load(Ordering::SeqCst), 0);
        assert_eq!(e1.load(Ordering::SeqCst), 1);
        assert_eq!(pool.len(), 1);
        assert!(pool.claim(&key("a")).is_some());
    }

    #[test]
    fn evict_where_preserves_services_while_retire_where_terminates() {
        let pool = Lingering::new();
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
        let pool = Lingering::new();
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
    fn held_services_retire_only_with_their_run() {
        let pool = LingeringServices::new();
        let (first, _a, r1, _e1) = worker();
        pool.hold("run-a".into(), first);
        let (second, _b, r2, _e2) = worker();
        pool.hold("run-b".into(), second);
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
