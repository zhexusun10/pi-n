//! Private workspace admission. The driver tracks outstanding inputs while
//! workers check disk, capture source and initialize native environments.
use super::*;
use crate::environment::{EnvironmentConfig, Environments};

/// Planner runs in source. Rejecting its candidate does not roll back its
/// writes. Both pending probes and future private checkouts need a new base;
/// an already prepared retry keeps its original inputs.
pub(super) fn invalidates_source_snapshot(kind: &EventKind) -> bool {
    matches!(
        kind,
        EventKind::GraphRevised { .. }
            | EventKind::ManualGraphRevised { .. }
            | EventKind::PlannerTurnAborted { .. }
    )
}

/// Recompute placement, pinned heads, ownership and free slots at admission.
/// A pause/resume or graph edit must fence the old probe even if the new
/// inputs look identical. Unrelated worker progress must not restart it.
fn preflight_generation(state: &Snapshot, dag: bool) -> Option<i64> {
    state
        .events
        .iter()
        .rev()
        .find(|event| {
            if !dag {
                return !matches!(
                    event.kind,
                    EventKind::PlannerTurnProgress { .. } | EventKind::ConversationRenamed { .. }
                );
            }
            if invalidates_source_snapshot(&event.kind) {
                return true;
            }
            matches!(
                event.kind,
                EventKind::Created { .. }
                    | EventKind::Approved { .. }
                    | EventKind::Paused { .. }
                    | EventKind::StopRequested
                    | EventKind::WorkspaceDiskPaused { .. }
                    | EventKind::DispatchPaused { .. }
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
    dag: bool,
    new_batch: bool,
    sealed_fallback: bool,
    worktrees: PathBuf,
    head: String,
    source_binding: Option<workspace::SourceBinding>,
    capture: bool,
    // DAG dispatch seals each source epoch before starting any worker.
    // Legacy private batches retain lazy materialization.
    pin_exclusions: Option<Vec<String>>,
    inputs: disk::Inputs,
    automatic: bool,
    policy: Option<EnvironmentConfig>,
    has_baseline: bool,
}

enum Prepared {
    Ready(Vec<EventKind>, disk::Budget, Option<workspace::RunSource>),
    // The private source is immutable now. Shared workers can run during
    // native initialization without entering the private checkout's inputs.
    Sealed(Vec<EventKind>, workspace::RunSource),
    Deferred(disk::Shortage),
}

type Events = Result<Prepared, String>;

// Only the freshly allocated UUID manifest belongs to this preparation. Blobs
// and launch records are content-addressed and may be shared with older inputs.
struct ProvisionalVersion {
    root: PathBuf,
    path: PathBuf,
    id: String,
}

impl Request {
    fn initializes_environment(&self) -> bool {
        !self.has_baseline && ((self.automatic && self.git_marker) || self.policy.is_some())
    }

    fn owns_source(&self) -> bool {
        self.pin_exclusions.is_some()
            || (!self.has_baseline && self.policy.as_ref().is_some_and(|p| p.import_source))
    }

    fn pin(&self, policy: Option<&EnvironmentConfig>) -> Result<Option<workspace::RunSource>, String> {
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
        Ok(Prepared::Ready(events, budget, pinned_source))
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
    pub(super) budget: Option<disk::Budget>,
    pub(super) pinned_source: Option<workspace::RunSource>,
    provisional: Option<ProvisionalVersion>,
}

impl BatchPreflight {
    pub(super) fn inline() -> Self {
        Self {
            stage: Stage::Inline,
            active: Vec::new(),
            budget: None,
            pinned_source: None,
            provisional: None,
        }
    }

    pub(super) fn confirm_baseline(&mut self, state: &Snapshot) {
        if let (Some(pending), Some(baseline)) = (&self.provisional, &state.environment_baseline) {
            if pending.id == baseline.environment_ref {
                self.provisional = None;
            }
        }
    }

    fn discard_unclaimed(&mut self) {
        self.budget = None;
        self.pinned_source = None;
        let Some(version) = self.provisional.take() else {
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

    pub(super) fn capturing(&self) -> bool {
        self.active.iter().any(|request| request.owns_source())
    }

    pub(super) fn busy(&self) -> bool {
        !self.active.is_empty()
    }

    pub(super) fn preparing(&self, id: &str) -> bool {
        self.active
            .iter()
            .any(|request| request.inputs.selected(id))
    }

    pub(super) fn can_overlap_capture(&self) -> bool {
        !matches!(self.stage, Stage::Inline)
    }

    pub(super) fn capture_requested(&self) -> bool {
        matches!(&self.stage, Stage::Requested(request) if request.owns_source())
    }

    /// Rebuild the same candidate window after a fallback probe completes.
    /// The full request (including every input) is still checked at admission.
    pub(super) fn sealed_fallback(&self, state: &Snapshot) -> bool {
        matches!(&self.stage, Stage::Prepared(request, _)
            if request.sealed_fallback
                && request.sequence == preflight_generation(state, true)
                && request.planning_id == state.planning_id)
    }

    pub(super) fn initializing_environment(&self) -> bool {
        self.active
            .iter()
            .any(|request| request.initializes_environment())
    }

    /// A newly ready branch can outrank every node in an earlier probe.
    /// Keep that probe's selected nodes in the slot window through the pass
    /// that consumes its result. Alternatives never held a reservation.
    pub(super) fn prioritize_reserved(&self, state: &Snapshot, ready: &mut [Node]) {
        let completed = match &self.stage {
            Stage::Prepared(request, _) => Some(request),
            _ => None,
        };
        if self.active.is_empty() && completed.is_none() {
            return;
        }
        let generation = preflight_generation(state, true);
        let current = self.active.iter().chain(completed).filter(|request| {
            request.run == state.run_id
                && request.planning_id == state.planning_id
                && request.sequence == generation
        });
        ready.sort_by_cached_key(|node| {
            !current
                .clone()
                .any(|request| request.inputs.selected(&node.id))
        });
    }

    pub(super) fn filter_private(
        &self,
        ready: &mut Vec<Node>,
        alternatives: &mut Vec<Node>,
        private: &BTreeSet<String>,
    ) {
        if let Stage::Prepared(request, _) = &self.stage {
            // A new sibling may have become ready during this probe. Consume
            // the measured subset first, then refill with the new arrivals.
            if ready
                .iter()
                .any(|node| private.contains(&node.id) && request.inputs.selected(&node.id))
            {
                // A sibling may have freed a slot. Keep promoted alternatives
                // in the original quote until the reserved jobs have started.
                // Dropping them would invalidate even a completed baseline.
                let promoted = ready.extract_if(.., |node| {
                    private.contains(&node.id) && request.inputs.alternative(&node.id)
                });
                alternatives.splice(..0, promoted);
                ready.retain(|node| {
                    !private.contains(&node.id) || request.inputs.selected(&node.id)
                });
                alternatives.retain(|node| {
                    !private.contains(&node.id) || request.inputs.alternative(&node.id)
                });
            }
        }
    }

    /// A turn that forced a fresh snapshot must consume that same snapshot
    /// on its second pass, even if a shared sibling has since started.
    pub(super) fn uses_sealed_input(&self, id: &str, state: &Snapshot) -> bool {
        let matches = |request: &Request| {
            !request.new_batch
                && !request.head.is_empty()
                && request.inputs.selected(id)
                && request.sequence == preflight_generation(state, true)
                && request.planning_id == state.planning_id
        };
        self.active.iter().any(|request| matches(request))
            || matches!(&self.stage, Stage::Prepared(request, _) if matches(request))
    }

    pub(super) fn can_dispatch_shared(&self) -> bool {
        match &self.stage {
            Stage::Requested(request) => request.dag && !request.owns_source(),
            _ => false,
        }
    }

    /// Only immutable requests cross threads. The reservation and any
    /// provisional manifest move back to the driver with the completion.
    pub(crate) fn take_background(&mut self) -> Option<Self> {
        let Stage::Requested(request) = &self.stage else {
            return None;
        };
        if !request.dag {
            return None;
        }
        self.active.push(Arc::clone(request));
        self.discard_unclaimed();
        let mut work = Self::default();
        work.stage = std::mem::take(&mut self.stage);
        Some(work)
    }

    pub(crate) fn run_background(mut self) -> Self {
        self.execute_pending(true);
        self
    }

    pub(crate) fn receive(&mut self, mut completed: Self) {
        let Stage::Prepared(request, _) = &completed.stage else {
            unreachable!()
        };
        self.active.retain(|active| !Arc::ptr_eq(active, request));
        self.stage = std::mem::take(&mut completed.stage);
        self.provisional = completed.provisional.take();
    }

    /// A result not claimed on the next pass (e.g. after pause) is discarded.
    pub(crate) fn run_pending(&mut self) -> bool {
        self.execute_pending(false)
    }

    fn execute_pending(&mut self, background: bool) -> bool {
        self.discard_unclaimed();
        let Stage::Requested(request) = std::mem::take(&mut self.stage) else {
            return false;
        };
        let started = std::time::Instant::now();
        let result = request.execute(&mut self.provisional, background);
        if trace_enabled() {
            eprintln!(
                "[Pi^n] [Dispatch] run={} preflight_us={} ok={}",
                request.run,
                started.elapsed().as_micros(),
                result.is_ok()
            );
        }
        self.stage = Stage::Prepared(request, result);
        true
    }
}

impl Drop for BatchPreflight {
    fn drop(&mut self) {
        // A panic after SQLite COMMIT but before projection is ambiguous.
        // Leave those files to ordinary reachability-based cleanup.
        if !std::thread::panicking() {
            self.discard_unclaimed();
        }
    }
}

pub(super) enum Availability {
    Pending,
    Ready(Vec<EventKind>),
    RetrySealed,
    SharedOnly,
}

#[derive(Clone, Copy)]
pub(super) struct DagInputs<'a> {
    pub private: &'a BTreeSet<String>,
    pub has_sealed_peers: bool,
    pub sealed_fallback: bool,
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
        dag: Option<DagInputs<'_>>,
        slot: &mut BatchPreflight,
    ) -> Result<Availability, String> {
        let planned_private = dag.map(|inputs| inputs.private);
        let config = self.state.config.as_ref().ok_or("Missing config")?;
        let automatic = config.environment.is_none()
            && self.state.environment_policy.is_some()
            && (planned_private.is_none() || new_batch);
        let has_baseline = self.state.environment_baseline.is_some();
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
            planning_id: self.state.planning_id.clone(),
            sequence: preflight_generation(&self.state, planned_private.is_some()),
            repository: repository.to_owned(),
            directory_id: crate::workspace_metadata::file_identity(repository, &metadata)?.0,
            git_marker: repository
                .join(".git")
                .try_exists()
                .map_err(|e| e.to_string())?,
            mode,
            dag: planned_private.is_some(),
            new_batch,
            sealed_fallback: dag.is_some_and(|inputs| inputs.sealed_fallback),
            worktrees: self.run_workspace_root(),
            head: head.to_owned(),
            source_binding: self.source_binding(),
            capture: head.is_empty() && (!self.active() || planned_private.is_some()),
            pin_exclusions: if new_batch && planned_private.is_some() {
                Some(self.exclusions()?)
            } else {
                None
            },
            inputs: disk::Inputs::for_batch(self, ready, alternatives, planned_private),
            automatic,
            policy: config.environment.clone(),
            has_baseline,
        };
        let result = match std::mem::take(&mut slot.stage) {
            Stage::Inline => request.execute(&mut slot.provisional, false),
            Stage::Prepared(previous, result) if request == *previous => result,
            _ => {
                slot.stage = Stage::Requested(Arc::new(request));
                return Ok(Availability::Pending);
            }
        };
        // A failed refresh can race the driver's refill. Give independent
        // sealed inputs their own disk check before pausing the whole Run.
        if let Some(inputs) = dag {
            if !matches!(result, Ok(Prepared::Ready(..) | Prepared::Sealed(..))) {
                let sealed = new_batch && inputs.has_sealed_peers;
                if sealed
                    || ready
                        .iter()
                        .chain(alternatives)
                        .any(|n| !inputs.private.contains(&n.id))
                {
                    if let Err(error) = result {
                        eprintln!("[Pi^n] [Dispatch] Deferring private work: {error}");
                    }
                    slot.discard_unclaimed();
                    return Ok(if sealed {
                        Availability::RetrySealed
                    } else {
                        Availability::SharedOnly
                    });
                }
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
            Prepared::Ready(events, budget, pinned_source) => {
                slot.budget = Some(budget);
                slot.pinned_source = pinned_source;
                Ok(Availability::Ready(events))
            }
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
