//! Run identity, service lookup and lifetime. Only the directory is global;
//! reservations, live owners, hot pins and historical reads share one lease.
use super::{transcript, ApiError, ApiResult, ErrorCode, Service};
use crate::{
    keyed_gates::KeyedGates,
    runtime::{AppContext, Runtime},
    store::Reader,
};
use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    sync::{atomic::AtomicBool, Arc, Condvar, Mutex, OnceLock, RwLock, TryLockError, Weak},
};

// Owned by the primary only. The LRU is an optimization; eviction must
// never decide the lifetime of a paused, not-yet-delivered Direct input.
// Launch pins keep Services alive but are never used to look anything up.
#[derive(Default)]
struct ServicePins {
    recent: Mutex<VecDeque<(String, Arc<Service>)>>,
    #[cfg(not(feature = "fixture"))]
    launching: Mutex<Vec<Arc<Service>>>,
}

struct RunRegistry {
    root: PathBuf,
    app: Weak<AppContext>,
    construction: Arc<RwLock<()>>,
    history: Arc<super::run_queries::HistoryCache>,
    receipts: Arc<super::api_transport::ReceiptOwner>,
    owners: Mutex<HashMap<String, Weak<Service>>>,
    reservations: KeyedGates<String>,
    // The primary binding alone owns this queue. Children cannot pin their
    // own registry through a strong cache cycle or outlive the data lease.
    hot: Weak<ServicePins>,
    primary: Weak<Service>,
}

#[derive(Default)]
struct Directory {
    roots: HashMap<PathBuf, Weak<RunRegistry>>,
    services: HashMap<usize, (Weak<Service>, Weak<RunRegistry>)>,
}

fn directory() -> &'static Mutex<Directory> {
    static DIRECTORY: OnceLock<Mutex<Directory>> = OnceLock::new();
    DIRECTORY.get_or_init(Default::default)
}

fn known_context(service: &Arc<Service>) -> Option<Arc<RunRegistry>> {
    let directory = directory().lock().ok()?;
    let (owner, registry) = directory.services.get(&(Arc::as_ptr(service) as usize))?;
    if !owner.ptr_eq(&Arc::downgrade(service)) {
        return None;
    }
    registry.upgrade()
}

/// Only the pipe owner supplies Run and session identity. The refresh may
/// arrive while the RPC shell is parked, after its original driver exited.
pub(crate) fn record_cache_warming(
    root: &Path, run: &str, session: &str, entries: &[serde_json::Value],
) -> Result<(), String> {
    let registry = directory().lock().map_err(|e| e.to_string())?.roots.get(root).and_then(Weak::upgrade);
    let Some(registry) = registry else { return Ok(()) };
    let Some(app) = registry.app.upgrade() else { return Ok(()) };
    let store = app.writer()?;
    if !store.record_warm_usage(run, session, entries)? { return Ok(()) }
    drop(store);
    registry.history.invalidate(Some(run));
    // A cold constructor can have replayed the old ledger without publishing
    // its owner yet. Wait for that Run only, after commit and without holding
    // any SQLite or registry lock. Release the gate before taking Runtime.
    let owner = match registry.owner(run)? {
        Some(owner) => Some(owner),
        None => {
            let gate = registry.reservation(run)?;
            let _guard = gate.lock().map_err(|e| e.to_string())?;
            registry.owner(run)?
        }
    };
    if let Some(owner) = owner {
        let mut runtime = owner.runtime.lock().map_err(|e| e.to_string())?;
        if runtime.state.run_id == run {
            runtime.refresh_warm_usage()?;
            return Ok(());
        }
    }
    crate::committed::notify_snapshot_changed(run, "");
    Ok(())
}

#[test]
fn warming_during_cold_construction_reaches_the_published_owner() {
    use super::service_responsiveness_tests::{primary, stored_run};
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    stored_run(&service, "cold");
    let registry = known_context(&service).unwrap();
    // Pause service_for_run between replay and publication with its ID reserved.
    let gate = registry.reservation("cold").unwrap();
    let guard = gate.lock().unwrap();
    let runtime = service.runtime.lock().unwrap().open_run("cold").unwrap();
    let child = Arc::new(Service {
        runtime: Mutex::new(runtime), driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()), planning: AtomicBool::new(false),
        extension: service.extension.clone(),
    });
    let root = registry.root.clone();
    let write = std::thread::spawn(move || record_cache_warming(&root, "cold", "session", &[
        serde_json::json!({"type":"usage", "kind":"cache_warm", "id":"late", "usage":{"input":7}}),
    ]));
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while !write.is_finished() && Arc::strong_count(&gate) == 1 {
        assert!(std::time::Instant::now() < deadline);
        std::thread::yield_now();
    }
    attach(&child, &mut child.runtime.lock().unwrap(), &registry, None).unwrap();
    drop(guard);
    write.join().unwrap().unwrap();
    assert_eq!(child.runtime.lock().unwrap().state.warm_usage["session"].input, 7);
}

pub(super) fn known_service_root(service: &Arc<Service>) -> Option<PathBuf> {
    known_context(service).map(|r| r.root.clone())
}

/// A history read must never wait on the Runtime just to reach its reader
/// pool. Unregistered callers (e.g. isolated tests) use an uncached handle.
pub(super) fn history_reader(root: &Path) -> Result<Reader, String> {
    let registry = directory().lock().map_err(|e| e.to_string())?.roots.get(root).and_then(Weak::upgrade);
    if let Some(app) = registry.and_then(|r| r.app.upgrade()) {
        app.readers.checkout()
    } else {
        Reader::standalone(&root.join("events.sqlite"))
    }
}

pub(super) fn history_cache(
    service: &Arc<Service>,
) -> Option<Arc<super::run_queries::HistoryCache>> {
    known_context(service).map(|r| r.history.clone())
}

impl RunRegistry {
    fn reservation(&self, id: &str) -> Result<Arc<Mutex<()>>, String> {
        self.reservations.get(id.to_owned())
    }

    fn owner(&self, id: &str) -> Result<Option<Arc<Service>>, String> {
        Ok(self
            .owners
            .lock()
            .map_err(|e| e.to_string())?
            .get(id)
            .and_then(Weak::upgrade))
    }

    fn pin(&self, id: &str, service: Arc<Service>) -> Arc<Service> {
        if self.primary.ptr_eq(&Arc::downgrade(&service)) {
            return service;
        }
        if let Some(hot) = self.hot.upgrade() {
            if let Ok(mut cache) = hot.recent.lock() {
                cache.retain(|(key, saved)| key != id && !Arc::ptr_eq(saved, &service));
                cache.push_back((id.to_owned(), service.clone()));
                if cache.len() > 2 {
                    let retired = cache.pop_front();
                    drop(cache);
                    drop(retired);
                }
            }
        }
        service
    }
}

pub(super) fn reserve_runs(
    service: &Arc<Service>,
    ids: &[String],
) -> ApiResult<Vec<Arc<Mutex<()>>>> {
    lookup_context(service)?
        .reservations
        .get_many(ids)
        .map_err(ApiError::internal)
}

pub(super) fn live_services(root: &Path) -> ApiResult<Vec<Arc<Service>>> {
    let registry = directory().lock()?.roots.get(root).and_then(Weak::upgrade);
    let Some(registry) = registry else {
        return Ok(Vec::new());
    };
    let owners = registry.owners.lock()?;
    Ok(owners.values().filter_map(Weak::upgrade).collect())
}

// Diagnostics and GC must not wait behind an unrelated identity transition.
pub(super) fn try_all_live_services() -> Option<Vec<(String, Arc<Service>)>> {
    let roots: Vec<_> = directory()
        .try_lock()
        .ok()?
        .roots
        .values()
        .filter_map(Weak::upgrade)
        .collect();
    let mut result = Vec::new();
    for registry in roots {
        let owners = registry.owners.try_lock().ok()?;
        result.extend(
            owners
                .iter()
                .filter_map(|(id, weak)| weak.upgrade().map(|s| (id.clone(), s))),
        );
    }
    Some(result)
}

struct RunBinding {
    registry: Arc<RunRegistry>,
    _pins: Option<Arc<ServicePins>>,
    owner: Weak<Service>,
    id: String,
}

impl crate::runtime::RunBinding for RunBinding {
    #[cfg(not(feature = "fixture"))]
    fn retain_launches(&self, retain: bool) {
        // The primary already owns these pins. Pinning it would create a cycle.
        if self.owner.ptr_eq(&self.registry.primary) { return; }
        let (Some(pins), Some(owner)) = (self.registry.hot.upgrade(), self.owner.upgrade()) else {
            return; // application shutdown
        };
        let mut held = pins.launching.lock().unwrap_or_else(|e| e.into_inner());
        if retain {
            held.push(owner);
        } else {
            held.retain(|s| !Arc::ptr_eq(s, &owner));
        }
    }

    fn rebind_after(
        &mut self,
        root: &Path,
        next: &str,
        commit: &dyn Fn() -> Result<(), String>,
    ) -> Result<(), String> {
        if root != self.registry.root {
            return Err("Run data directory changed".into());
        }
        if self.id == next {
            return commit();
        }
        if next.is_empty() {
            commit()?;
            return self.publish(next);
        }
        // Never wait on a reservation while holding a live projection. Do not
        // keep the identity index locked across the durable selection commit.
        let reservation = self.registry.reservation(next)?;
        let _guard = reservation.try_lock().map_err(lookup_contention)?;
        if self
            .registry
            .owner(next)?
            .is_some_and(|other| !self.owner.ptr_eq(&Arc::downgrade(&other)))
        {
            return Err("Run already has another live owner".into());
        }
        commit()?;
        self.publish(next)
    }
}

impl RunBinding {
    fn publish(&mut self, next: &str) -> Result<(), String> {
        let mut runs = self.registry.owners.lock().map_err(|e| e.to_string())?;
        runs.retain(|_, owner| owner.strong_count() > 0);
        if runs
            .get(next)
            .is_some_and(|other| !other.ptr_eq(&self.owner))
        {
            return Err("Run already has another live owner".into());
        }
        if runs
            .get(&self.id)
            .is_some_and(|old| old.ptr_eq(&self.owner))
        {
            runs.remove(&self.id);
        }
        if !next.is_empty() {
            runs.insert(next.to_owned(), self.owner.clone());
        }
        self.id = next.to_owned();
        Ok(())
    }
}

fn attach(
    service: &Arc<Service>,
    runtime: &mut Runtime,
    registry: &Arc<RunRegistry>,
    pins: Option<Arc<ServicePins>>,
) -> Result<(), String> {
    let mut binding = RunBinding {
        registry: registry.clone(),
        _pins: pins,
        owner: Arc::downgrade(service),
        id: String::new(),
    };
    binding.publish(&runtime.state.run_id)?;
    runtime.bind(binding);
    runtime.store.producer = Some(Box::new(super::ambient_hooks::internal::Turns(
        registry.root.clone(),
    )));
    let mut directory = directory().lock().map_err(|e| e.to_string())?;
    directory
        .services
        .retain(|_, (owner, _)| owner.strong_count() > 0);
    directory.services.insert(
        Arc::as_ptr(service) as usize,
        (Arc::downgrade(service), Arc::downgrade(registry)),
    );
    Ok(())
}

fn lookup_context(primary: &Arc<Service>) -> Result<Arc<RunRegistry>, String> {
    if let Some(registry) = known_context(primary) {
        return Ok(registry);
    }
    let mut runtime = primary.runtime.lock().map_err(|e| e.to_string())?;
    if let Some(registry) = known_context(primary) {
        return Ok(registry);
    }
    let mut pins = None;
    let registry = {
        let mut directory = directory().lock().map_err(|e| e.to_string())?;
        directory
            .roots
            .retain(|_, registry| registry.strong_count() > 0);
        let entry = directory.roots.entry(runtime.root.clone()).or_default();
        entry.upgrade().unwrap_or_else(|| {
            let hot = Arc::new(ServicePins::default());
            let registry = Arc::new(RunRegistry {
                root: runtime.root.clone(),
                app: Arc::downgrade(&runtime.app),
                primary: Arc::downgrade(primary),
                construction: Default::default(),
                history: Default::default(),
                receipts: super::api_transport::ReceiptOwner::new(runtime.root.clone()),
                owners: Default::default(),
                reservations: Default::default(),
                hot: Arc::downgrade(&hot),
            });
            pins = Some(hot);
            *entry = Arc::downgrade(&registry);
            registry
        })
    };
    let lock = registry.reservation(&runtime.state.run_id)?;
    let _guard = lock.lock().map_err(|e| e.to_string())?;
    attach(primary, &mut runtime, &registry, pins)?;
    Ok(registry)
}

pub(super) fn register_primary(service: &Arc<Service>) -> Result<(), String> {
    lookup_context(service).map(|_| ())
}

/// The primary is registered before HTTP starts. Every child inherits its
/// registry, so operation lookup never needs to wait for a busy Run.
pub(super) fn receipt_owner(service: &Arc<Service>) -> ApiResult<Arc<super::api_transport::ReceiptOwner>> {
    Ok(lookup_context(service)?.receipts.clone())
}

pub(super) fn app_context(service: &Arc<Service>) -> ApiResult<Arc<AppContext>> {
    lookup_context(service)?
        .app
        .upgrade()
        .ok_or_else(|| ApiError::conflict("Workspace is closed"))
}

pub(super) fn construction_gate(service: &Arc<Service>) -> Result<Arc<RwLock<()>>, String> {
    Ok(lookup_context(service)?.construction.clone())
}

fn lookup_contention<T>(error: TryLockError<T>) -> ApiError {
    match error {
        TryLockError::WouldBlock => ApiError::lookup_busy(),
        TryLockError::Poisoned(error) => error.into(),
    }
}

// Inspect pending launches, not all history. Never enter Runtime with
// the pin mutex held: taking the binding relinquishes its own pin.
#[cfg(not(feature = "fixture"))]
pub(super) fn reap_exited_launches(primary: &Arc<Service>) {
    let Some(pins) = known_context(primary).and_then(|registry| registry.hot.upgrade()) else { return };
    let children = pins.launching.lock().unwrap_or_else(|e| e.into_inner()).clone();
    for service in std::iter::once(primary).chain(&children) {
        if let Ok(mut runtime) = service.runtime.try_lock() {
            runtime.reap_exited_launches();
        }
    }
}

#[cfg(test)]
pub(super) fn hot_count(service: &Arc<Service>) -> usize {
    known_context(service)
        .and_then(|r| r.hot.upgrade())
        .map_or(0, |hot| hot.recent.lock().unwrap().len())
}

/// Retire only the exact unpublished owner while it is still fenced by
/// Runtime. A failed COMMIT acknowledgement can hide an already durable
/// opening, so the next lookup must replay instead of trusting an empty child.
pub(super) fn discard_opening(service: &Arc<Service>, runtime: &mut Runtime, owner: &str) {
    if owner.is_empty() || runtime.state.run_id != owner || !runtime.state.events.is_empty()
        || service.driving.load(std::sync::atomic::Ordering::Acquire)
        || service.planning.load(std::sync::atomic::Ordering::Acquire)
    {
        return;
    }
    if let Err(error) = runtime.replace_state(Default::default()) {
        eprintln!("Cannot release provisional Run {owner}: {error}");
        return;
    }
    if let Some(pins) = known_context(service).and_then(|registry| registry.hot.upgrade()) {
        let mut recent = pins.recent.lock().unwrap_or_else(|error| error.into_inner());
        recent.retain(|(id, child)| id != owner || !Arc::ptr_eq(child, service));
    }
}

pub(super) fn invalidate_service_cache(root: &Path, id: Option<&str>) {
    let registry = directory()
        .lock()
        .ok()
        .and_then(|d| d.roots.get(root).and_then(Weak::upgrade));
    if let Some(registry) = registry {
        if let Some(hot) = registry.hot.upgrade() {
            if let Ok(mut cache) = hot.recent.lock() {
                cache.retain(|(key, _)| id.is_some_and(|id| key != id));
            }
        }
        registry.history.invalidate(id);
    }
    transcript::invalidate_steer_offset_cache(id);
}

pub(super) fn busy_snapshot_poll(
    polling: bool,
    version: &str,
    code: ErrorCode,
) -> Option<serde_json::Value> {
    if !polling || code != ErrorCode::RunLookupBusy {
        return None;
    }
    Some(serde_json::json!({"version": version, "snapshot": null, "activity": [], "busy": true}))
}

pub(super) fn indexed(root: &Path, id: &str) -> Result<Option<Arc<Service>>, String> {
    let registry = directory()
        .lock()
        .map_err(|e| e.to_string())?
        .roots
        .get(root)
        .and_then(Weak::upgrade);
    registry.map_or(Ok(None), |r| r.owner(id))
}

pub(super) fn hot_child_service(
    primary: &Arc<Service>,
    run_id: &str,
) -> ApiResult<Option<Arc<Service>>> {
    let Some(registry) = known_context(primary) else {
        return Ok(None);
    };
    if let Some(child) = registry
        .owner(run_id)
        .map_err(ApiError::internal)?
        .filter(|child| !Arc::ptr_eq(child, primary))
    {
        if !history_reader(&registry.root)
            .and_then(|r| r.contains_run(run_id))
            .map_err(ApiError::internal)?
        {
            return Err(ApiError::run_not_found());
        }
        return Ok(Some(registry.pin(run_id, child)));
    }
    Ok(None)
}

pub(super) fn service_for_run(
    primary: &Arc<Service>,
    run_id: &str,
    create: bool,
) -> ApiResult<Arc<Service>> {
    lookup_run_service(primary, run_id, create, |_| Ok(()))
}

/// Existing services decide under their Runtime lock. A cold lookup must
/// validate immutable selectors before opening a recovering Runtime.
pub(super) fn checked_run_service(
    primary: &Arc<Service>,
    run_id: &str,
    check: impl FnOnce(&crate::store::Store) -> ApiResult<()>,
) -> ApiResult<Arc<Service>> {
    lookup_run_service(primary, run_id, false, check)
}

fn lookup_run_service(
    primary: &Arc<Service>,
    run_id: &str,
    create: bool,
    check: impl FnOnce(&crate::store::Store) -> ApiResult<()>,
) -> ApiResult<Arc<Service>> {
    let registry = lookup_context(primary).map_err(ApiError::internal)?;
    let root = &registry.root;
    if run_id.is_empty() {
        return if primary.runtime.lock()?.state.run_id.is_empty() {
            Ok(primary.clone())
        } else {
            Err(ApiError::run_not_found())
        };
    }
    let reader = history_reader(root).map_err(ApiError::internal)?;
    let exists = || reader.contains_run(run_id).map_err(ApiError::internal);
    let deleted = || reader.run_was_deleted(run_id).map_err(ApiError::internal);
    let existing_owner = || -> ApiResult<Option<Arc<Service>>> {
        let Some(service) = registry.owner(run_id).map_err(ApiError::internal)? else {
            return Ok(None);
        };
        // Provisional owners need not have written their first event yet.
        let is_primary = Arc::ptr_eq(&service, primary);
        if !exists()? && ((!create && !is_primary) || deleted()?) {
            return Err(ApiError::run_not_found());
        }
        Ok(Some(if is_primary {
            service
        } else {
            registry.pin(run_id, service)
        }))
    };
    if let Some(owner) = existing_owner()? {
        return Ok(owner);
    }
    let lookup = registry.reservation(run_id).map_err(ApiError::internal)?;
    let _guard = lookup.lock()?;
    if let Some(owner) = existing_owner()? {
        return Ok(owner);
    }
    let _construction = registry
        .construction
        .try_read()
        .map_err(lookup_contention)?;
    let exists = exists()?;
    if !exists && (!create || deleted()?) {
        return Err(ApiError::run_not_found());
    }
    if exists {
        check(&reader)?;
    }
    let app = registry
        .app
        .upgrade()
        .ok_or_else(|| ApiError::conflict("Workspace is closed"))?;
    let mut runtime =
        Runtime::open_run_in(app, if exists { run_id } else { "" }).map_err(ApiError::internal)?;
    if !exists {
        runtime.unbound_state_mut()?.run_id = run_id.to_owned();
    }
    let child = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: primary.extension.clone(),
    });
    attach(&child, &mut *child.runtime.lock()?, &registry, None).map_err(ApiError::internal)?;
    Ok(registry.pin(run_id, child))
}
