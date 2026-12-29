//! Private workspace admission. The driver tracks outstanding inputs while
//! workers check disk, capture source and initialize native environments.
use super::*;
use crate::environment::{EnvironmentConfig, Environments};
use crate::scheduler::dag::{self, invalidates_source_snapshot, Probes, Quote};
use crate::scheduler::DispatchMode;

/// Recompute placement, pinned heads, ownership and free slots at admission.
/// A pause/resume or graph edit must fence the old probe even if the new
/// inputs look identical. Unrelated worker progress must not restart it.
fn preflight_generation(state: &Snapshot) -> Option<i64> {
    state
        .events
        .iter()
        .rev()
        .find(|event| {
            if invalidates_source_snapshot(&event.kind) || event.changes_scheduling(state) {
                return true;
            }
            matches!(
                event.kind,
                EventKind::Created { .. }
                    | EventKind::Approved { .. }
                    | EventKind::DraftEdited { .. }
                    | EventKind::NodeTaskUpdated { .. }
                    | EventKind::ConversationEdited { .. }
                    | EventKind::Invalidated { .. }
                    | EventKind::SourceSnapshotted { .. }
                    | EventKind::PublicationCompleted { .. }
            )
        })
        .map(|event| event.sequence)
}

#[derive(PartialEq, Eq)]
struct Request {
    root: PathBuf,
    run: String,
    epoch: Uuid,
    planning_id: Option<String>,
    sequence: Option<i64>,
    repository: PathBuf,
    // A path can be rebound, or acquire/lose Git metadata, without a Run event.
    directory_id: u128,
    git_marker: bool,
    mode: DispatchMode,
    new_batch: bool,
    sealed_fallback: bool,
    worktrees: PathBuf,
    head: String,
    source_binding: Option<workspace::SourceBinding>,
    capture: bool,
    // DAG dispatch seals each source epoch before starting any worker.
    pin_exclusions: Option<Vec<String>>,
    inputs: disk::Inputs,
    automatic: bool,
    policy: Option<EnvironmentConfig>,
    has_baseline: bool,
}

enum Prepared {
    Ready(PrivateAdmission),
    // The private source is immutable now. Shared workers can run during
    // native initialization without entering the private checkout's inputs.
    Sealed(Vec<EventKind>, workspace::RunSource),
    Deferred(disk::Shortage),
}

type Events = Result<Prepared, String>;

/// A quote can only reach the batch that consumed its events. In particular,
/// a rejected batch cannot leave its budget or source on the next pass.
pub(super) struct PrivateAdmission {
    pub events: Vec<EventKind>,
    pub budget: disk::Budget,
    pub pinned_source: Option<workspace::RunSource>,
}

// Only the freshly allocated UUID manifest belongs to this preparation. Blobs
// and launch records are content-addressed and may be shared with older inputs.
struct ProvisionalVersion {
    root: PathBuf,
    path: PathBuf,
    id: String,
}

/// A preparation can be superseded before admission or dropped in transit.
/// Only a matching committed baseline disarms cleanup of its private version.
#[derive(Default)]
struct Unclaimed(Option<ProvisionalVersion>);

impl Drop for Unclaimed {
    fn drop(&mut self) {
        // A panic after SQLite COMMIT but before projection is ambiguous.
        if std::thread::panicking() { return; }
        let Some(version) = self.0.take() else {
            return;
        };
        let result = crate::path_safety::real_child_path(&version.root, &version.path, true)
            .and_then(|path| match path {
                Some(path) => fs::remove_file(path).map_err(|e| e.to_string()),
                None => Ok(()),
            });
        if let Err(error) = result {
            eprintln!(
                "Cannot discard provisional environment version {}: {error}",
                version.id
            );
        }
    }
}

pub(crate) struct PreflightWork(Arc<Request>);

pub(crate) struct PreflightResult {
    request: Arc<Request>,
    // A worker panic halts the driver; an ordinary probe error can fall back.
    // Both still return the exact flight identity, including during drain.
    result: Result<Events, &'static str>,
    provisional: Unclaimed,
}

impl PreflightWork {
    pub(crate) fn run_background(self) -> PreflightResult {
        self.execute(true)
    }

    fn execute(self, background: bool) -> PreflightResult {
        self.execute_with(|request, provisional| request.execute(provisional, background))
    }

    fn execute_with(
        self, run: impl FnOnce(&Request, &mut Option<ProvisionalVersion>) -> Events,
    ) -> PreflightResult {
        // The guard lives outside the unwind boundary. No baseline can
        // commit on this thread, so even a failed worker can return it.
        let mut provisional = Unclaimed::default();
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let started = std::time::Instant::now();
            let result = run(&self.0, &mut provisional.0);
            if trace_enabled() {
                eprintln!(
                    "[Pi^n] [Dispatch] run={} preflight_us={} ok={}",
                    self.0.run, started.elapsed().as_micros(), result.is_ok()
                );
            }
            result
        })).map_err(|_| "Private workspace preflight panicked");
        PreflightResult { request: self.0, result, provisional }
    }
}

impl Request {
    fn initializes_environment(&self) -> bool {
        !self.has_baseline && ((self.automatic && self.git_marker) || self.policy.is_some())
    }

    fn owns_source(&self) -> bool {
        self.pin_exclusions.is_some()
            || (!self.has_baseline && self.policy.as_ref().is_some_and(|p| p.import_source))
    }

    fn pin(
        &self,
        policy: Option<&EnvironmentConfig>,
    ) -> Result<Option<workspace::RunSource>, String> {
        let Some(mut paths) = self.pin_exclusions.clone() else {
            return Ok(None);
        };
        if let Some(policy) = policy {
            paths.extend(policy.exclusions());
            paths.sort();
            paths.dedup();
        }
        let lock = source_lock(&self.repository)?;
        let _guard = lock.lock().map_err(|e| e.to_string())?;
        workspace::collect_run_source(&self.repository, &paths, true, self.source_binding.as_ref())
            .map(Some)
            .map_err(crate::source_error::SourceError::into_message)
    }

    fn execute(&self, provisional: &mut Option<ProvisionalVersion>, background: bool) -> Events {
        let estimate = match disk::Estimate::measure(
            &self.repository,
            self.worktrees.clone(),
            &self.head,
            self.capture,
            &self.inputs,
        ) {
            Ok(estimate) => estimate,
            Err(shortage) => return Ok(Prepared::Deferred(shortage)),
        };
        let mut budget = match estimate.reserve() {
            Ok(budget) => budget,
            Err(shortage) => return Ok(Prepared::Deferred(shortage)),
        };
        #[cfg(not(feature = "fixture"))]
        if self.new_batch {
            crate::native::require_graph_execution()?;
        }
        let mut events = Vec::new();
        let resolved;
        let policy = if self.automatic {
            let (environment, reason) =
                crate::environment_automatic::resolve(&self.repository, false)?;
            events.push(EventKind::EnvironmentPolicyResolved {
                environment: environment.clone(),
                reason,
            });
            resolved = environment;
            resolved.as_ref()
        } else {
            self.policy.as_ref()
        };
        if let Some(policy) = policy.filter(|_| !self.has_baseline) {
            if background && !policy.import_source {
                if let Some(source) = self.pin(Some(policy))? {
                    // Reprice checkouts against the sealed tree after capture.
                    // An explicit environment import still needs source exclusion.
                    return Ok(Prepared::Sealed(events, source));
                }
            }
            let store = Environments::new(&self.root, &self.run, policy)?;
            let result = store.initialize(&self.repository)?;
            *provisional = Some(ProvisionalVersion {
                root: self.root.clone(),
                path: store.files.version_path(&result.environment_ref)?,
                id: result.environment_ref.clone(),
            });
            events.push(EventKind::EnvironmentInitialized { result });
            // Baseline commands can take minutes and consume space on either
            // volume. Refresh the free-space sample without rescanning source.
            drop(budget);
            budget = match estimate.reserve() {
                Ok(budget) => budget,
                Err(shortage) => return Ok(Prepared::Deferred(shortage)),
            };
        }
        let pinned_source = self.pin(policy)?;
        Ok(Prepared::Ready(PrivateAdmission { events, budget, pinned_source }))
    }
}

#[derive(Default)]
enum Stage {
    #[default]
    Idle,
    Inline,
    Requested(Arc<Request>),
    Prepared(Arc<Request>, Events),
}

#[derive(Default)]
pub(crate) struct BatchPreflight {
    stage: Stage,
    active: Vec<Arc<Request>>,
    // Keep filesystem cleanup outside the Run lock, even when a pass
    // returns before it reaches the batch transaction.
    provisional: Unclaimed,
}

impl BatchPreflight {
    pub(super) fn inline() -> Self {
        Self {
            stage: Stage::Inline,
            ..Self::default()
        }
    }

    pub(super) fn confirm_baseline(&mut self, state: &Snapshot) {
        if let (Some(pending), Some(baseline)) = (&self.provisional.0, &state.mode.compile_view().environment_baseline) {
            if pending.id == baseline.environment_ref {
                self.provisional.0 = None;
            }
        }
    }

    pub(super) fn capturing(&self) -> bool {
        self.active.iter().any(|request| request.owns_source())
    }

    pub(crate) fn busy(&self) -> bool {
        !self.active.is_empty()
    }

    /// Project probe ownership once, before ranking, filtering or selecting
    /// fallbacks. The complete Request comparison at consumption still checks
    /// physical identity, the current disk quote, policy and pinned inputs.
    pub(super) fn dag_probes(
        &self,
        state: &Snapshot,
        epoch: Uuid,
        mode: DispatchMode,
        ready: &[Node],
    ) -> Probes {
        let mut probes = Probes {
            busy: self.busy(),
            capturing: self.capturing(),
            initializing: self
                .active
                .iter()
                .any(|request| request.initializes_environment()),
            overlap: !matches!(self.stage, Stage::Inline),
            ..Default::default()
        };
        if self.active.is_empty() && !matches!(self.stage, Stage::Prepared(..)) {
            return probes;
        }
        let generation = preflight_generation(state);
        let matches = |request: &Request| {
            request.run == state.run_id
                && request.epoch == epoch
                && request.mode == mode
                && request.planning_id == state.mode.compile_view().planning_id
                && request.sequence == generation
        };
        let completed = match &self.stage {
            Stage::Prepared(request, _) if matches(request) => Some(request),
            _ => None,
        };
        for request in &self.active {
            let current = matches(request);
            for node in ready
                .iter()
                .filter(|node| request.inputs.selected(&node.id))
            {
                probes.preparing.insert(node.id.clone());
                if current {
                    probes.reserved.insert(node.id.clone());
                    if !request.new_batch && !request.head.is_empty() {
                        probes.sealed.insert(node.id.clone());
                    }
                }
            }
        }
        if let Some(request) = completed {
            let mut quote = Quote {
                sealed_fallback: request.sealed_fallback,
                ..Default::default()
            };
            for node in ready {
                let id = &node.id;
                if request.inputs.selected(id) {
                    quote.selected.insert(id.clone());
                    probes.reserved.insert(id.clone());
                    if !request.new_batch && !request.head.is_empty() {
                        probes.sealed.insert(id.clone());
                    }
                } else if request.inputs.alternative(id) {
                    quote.alternatives.insert(id.clone());
                }
            }
            probes.quote = Some(quote);
        }
        probes
    }

    pub(super) fn pending_dag(&self) -> dag::ProbeResult {
        let requested = match &self.stage {
            Stage::Requested(request) => Some(request),
            _ => None,
        };
        dag::ProbeResult::Pending {
            shared: requested.is_some_and(|request| !request.owns_source()),
            capture: requested.is_some_and(|request| request.owns_source()),
        }
    }

    /// End the admission pass outside the Run lock. A pause or Planner hold
    /// can skip consumption entirely: drop the prepared result (including
    /// its disk lease) and any unclaimed version before the driver waits.
    pub(crate) fn finish_pass(&mut self) -> Option<PendingProbe<'_>> {
        self.provisional = Unclaimed::default();
        let Stage::Requested(request) = std::mem::take(&mut self.stage) else { return None };
        Some(PendingProbe { request, active: &mut self.active })
    }

    #[cfg(all(test, feature = "fixture"))]
    pub(crate) fn take_background(&mut self) -> Option<PreflightWork> {
        Some(self.finish_pass()?.launch(Ok).unwrap())
    }

    pub(crate) fn receive(&mut self, completed: PreflightResult) -> Result<(), String> {
        let index = self.active.iter().position(|active| Arc::ptr_eq(active, &completed.request))
            .ok_or("Unexpected private preflight completion")?;
        self.active.swap_remove(index);
        self.stage = Stage::Prepared(completed.request, completed.result?);
        self.provisional = completed.provisional;
        Ok(())
    }

    #[cfg(all(test, feature = "fixture"))]
    pub(crate) fn run_pending(&mut self) -> bool {
        let Some(work) = self.take_background() else { return false };
        self.receive(work.execute(false)).unwrap();
        true
    }
}

/// A request is not a flight until the worker was successfully started.
/// Dropping this offer (for example on halt) leaves no outstanding owner.
pub(crate) struct PendingProbe<'a> {
    request: Arc<Request>,
    active: &'a mut Vec<Arc<Request>>,
}

impl PendingProbe<'_> {
    pub(crate) fn launch<T>(
        self, start: impl FnOnce(PreflightWork) -> std::io::Result<T>,
    ) -> std::io::Result<T> {
        let started = start(PreflightWork(Arc::clone(&self.request)))?;
        self.active.push(self.request);
        Ok(started)
    }
}

pub(super) enum Availability {
    Pending,
    Ready(PrivateAdmission),
    Fallback(dag::Fallback),
}

impl Runtime {
    /// Pending means yield before reserving any batch, slot or Started event.
    /// The next pass must reach the same policy decision on the live snapshot.
    pub(super) fn private_environment_events(
        &mut self,
        repository: &Path,
        mode: DispatchMode,
        new_batch: bool,
        ready: &[Node],
        alternatives: &[Node],
        dag: &dag::Batch,
        slot: &mut BatchPreflight,
    ) -> Result<Availability, String> {
        let config = self.state.mode.compile_view().config.as_ref().ok_or("Missing config")?;
        let automatic = config.environment.is_none()
            && self.state.mode.compile_view().environment_policy.is_some()
            && new_batch;
        let has_baseline = self.state.mode.compile_view().environment_baseline.is_some();
        let head = if new_batch {
            ""
        } else {
            self.latest_source_head()
        };
        // Immediate refills race the first worker's source capture. Wait for
        // the pinned tree rather than scanning the same project a second time.
        if !new_batch && head.is_empty() && !self.disk_permits.is_empty() {
            return Ok(Availability::Pending);
        }
        let metadata = fs::metadata(repository).map_err(|e| e.to_string())?;
        let request = Request {
            root: self.root.clone(),
            run: self.state.run_id.clone(),
            epoch: self.epoch,
            planning_id: self.state.mode.compile_view().planning_id.clone(),
            sequence: preflight_generation(&self.state),
            repository: repository.to_owned(),
            directory_id: crate::workspace_metadata::file_identity(repository, &metadata)?.0,
            git_marker: repository
                .join(".git")
                .try_exists()
                .map_err(|e| e.to_string())?,
            mode,
            new_batch,
            sealed_fallback: dag.sealed_fallback,
            worktrees: self.run_workspace_root(),
            head: head.to_owned(),
            source_binding: self.source_binding(),
            capture: head.is_empty(),
            pin_exclusions: if new_batch {
                Some(self.exclusions()?)
            } else {
                None
            },
            inputs: disk::Inputs::for_batch(self, ready, alternatives, &dag.private),
            automatic,
            policy: config.environment.clone(),
            has_baseline,
        };
        let result = match std::mem::take(&mut slot.stage) {
            Stage::Inline => request.execute(&mut slot.provisional.0, false),
            Stage::Prepared(previous, result) if request == *previous => result,
            _ => {
                slot.stage = Stage::Requested(Arc::new(request));
                return Ok(Availability::Pending);
            }
        };
        if !matches!(result, Ok(Prepared::Ready(..) | Prepared::Sealed(..))) {
            if let Some(fallback) = dag.fallback(new_batch) {
                if let Err(error) = result {
                    eprintln!("[Pi^n] [Dispatch] Deferring private work: {error}");
                }
                return Ok(Availability::Fallback(fallback));
            }
        }
        match result? {
            Prepared::Sealed(mut events, source) => {
                self.remember_source(&self.state.run_id, repository)?;
                self.record_source_snapshot(&mut events, source)?;
                self.emit_outputs(events)?;
                // Re-enter with a pinned source. This request cannot capture
                // again and no source writer could start before the commit.
                self.private_environment_events(
                    repository,
                    mode,
                    false,
                    ready,
                    alternatives,
                    dag,
                    slot,
                )
            }
            Prepared::Ready(admission) => Ok(Availability::Ready(admission)),
            Prepared::Deferred(shortage) => {
                // Let active siblings drain and release their reservations.
                // Never switch a private node to source to fit the budget.
                if !self.active() && !slot.busy() {
                    self.emit(shortage.event())?;
                }
                Ok(Availability::Pending)
            }
        }
    }
}

#[cfg(all(test, feature = "fixture"))]
mod ownership_tests {
    use super::*;

    fn queued() -> (tempfile::TempDir, Runtime, Vec<Node>, BatchPreflight) {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("input.txt"), "input").unwrap();
        let config: Config = serde_json::from_value(serde_json::json!({
            "repository": source, "model": "test/model", "maxParallel": 1, "maxFeedback": 1,
            "isolatedWorkspacesEnabled": true
        }))
        .unwrap();
        let mut rt = Runtime::open(&temp.path().join("runtime")).unwrap();
        let nodes: Vec<_> = ["first", "next"]
            .into_iter()
            .map(|id| Node {
                id: id.into(),
                task: id.into(),
                isolated_workspace: Some(true),
            })
            .collect();
        rt.create(
            Graph {
                nodes: nodes.clone(),
                edges: vec![],
            },
            config,
        )
        .unwrap();
        rt.set_route("graph").unwrap();
        rt.approve().unwrap();
        let mut probes = BatchPreflight::default();
        let mut jobs = Vec::new();
        rt.collect_dispatch(
            DispatchMode::Normal,
            &[],
            &mut jobs,
            None,
            Some(&mut probes),
        )
        .unwrap();
        assert!(jobs.is_empty());
        (temp, rt, nodes, probes)
    }

    #[test]
    fn preflight_start_failure_and_panic_leave_no_phantom_flights() {
        let (temp, mut rt, _, mut probes) = queued();
        let rejected = probes.finish_pass().unwrap().launch(|_| {
            Err::<(), _>(std::io::Error::other("no worker thread"))
        });
        assert!(rejected.is_err());
        assert!(!probes.busy() && !probes.capturing());

        assert!(rt.driver_pass(false, &mut probes).jobs.is_empty());
        let work = probes.take_background().unwrap();
        let path = temp.path().join("worker-version");
        let result = work.execute_with(|_, version| {
            fs::write(&path, "unclaimed").unwrap();
            *version = Some(ProvisionalVersion {
                root: temp.path().to_owned(), path: path.clone(), id: "worker".into(),
            });
            panic!("interrupted after preparation");
        });
        assert!(probes.busy(), "only the original driver may consume a flight");
        assert!(probes.receive(result).unwrap_err().contains("panicked"));
        assert!(!probes.busy() && !probes.capturing());
        assert!(!path.exists());
        assert!(probes.finish_pass().is_none());
    }

    #[test]
    fn only_the_original_probe_can_replace_an_unclaimed_baseline() {
        let (temp, mut rt, _, mut probes) = queued();
        let active = probes.take_background().unwrap();
        // Same Run, mode and inputs, but another coordinator's request.
        let mut other = BatchPreflight::default();
        assert!(rt.driver_pass(false, &mut other).jobs.is_empty());
        let foreign = other.take_background().unwrap();
        assert!(active.0 == foreign.0);
        assert!(!Arc::ptr_eq(&active.0, &foreign.0));
        let version = |name: &str| {
            let path = temp.path().join(name);
            fs::write(&path, name).unwrap();
            Unclaimed(Some(ProvisionalVersion {
                root: temp.path().to_owned(), path, id: name.into(),
            }))
        };
        // The last pass was interrupted before it consumed this version.
        probes.provisional = version("previous");
        assert!(probes.receive(PreflightResult {
            request: foreign.0, result: Ok(Err("foreign".into())), provisional: version("foreign"),
        }).is_err());
        assert!(probes.busy());
        assert!(temp.path().join("previous").exists());
        assert!(!temp.path().join("foreign").exists());
        probes.receive(PreflightResult {
            request: active.0, result: Ok(Err("current".into())), provisional: version("current"),
        }).unwrap();
        assert!(!probes.busy());
        assert!(!temp.path().join("previous").exists());
        assert!(temp.path().join("current").exists());
        drop(probes);
        assert!(!temp.path().join("current").exists());
    }

    #[test]
    fn dag_quote_and_rank_follow_the_request_while_capture_keeps_physical_ownership() {
        let (_temp, mut rt, nodes, mut probes) = queued();
        let task = probes.take_background().unwrap();
        let normal = DispatchMode::Normal;
        let current = probes.dag_probes(&rt.state, rt.epoch, normal, &nodes);
        assert!(current.capturing && current.reserved.contains("first"));
        for (epoch, mode) in [
            (Uuid::new_v4(), normal),
            (rt.epoch, DispatchMode::DeferPublication),
        ] {
            let stale = probes.dag_probes(&rt.state, epoch, mode, &nodes);
            assert!(stale.capturing && stale.preparing.contains("first"));
            assert!(stale.reserved.is_empty() && stale.sealed.is_empty());
        }
        probes.receive(task.run_background()).unwrap();
        let completed = probes.dag_probes(&rt.state, rt.epoch, normal, &nodes);
        let quote = completed.quote.unwrap();
        assert!(quote.selected.contains("first") && quote.alternatives.contains("next"));
        assert!(probes
            .dag_probes(&rt.state, Uuid::new_v4(), normal, &nodes)
            .quote
            .is_none());
        rt.pause(true).unwrap();
        rt.resume_scheduling().unwrap();
        let stale = probes.dag_probes(&rt.state, rt.epoch, normal, &nodes);
        assert!(stale.reserved.is_empty() && stale.quote.is_none());
        assert!(
            rt.state.executions.is_empty(),
            "a probe is not a Started transaction"
        );
    }
}
