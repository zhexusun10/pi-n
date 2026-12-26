use crate::{
    compiler::{compile, downstream},
    engine,
    model::*,
    runtime_lock::{acquire, RuntimeLock},
    source_capture::source_lock,
    store::Store,
    trace_enabled,
    workspace::{self, collect_source_snapshot},
};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};
use uuid::Uuid;

mod completion;
mod context;
mod creation;
mod recovery;
mod deletion;
mod source_binding;
mod snapshot_cache;
mod disk;
pub(crate) use context::AppContext;
mod retention;
mod execution;
mod feedback;
mod input;
mod messaging;
mod planning;
mod plan;
mod preflight;
pub(crate) use preflight::BatchPreflight;
mod publication;
mod result;
mod review;
mod slots;
mod workspaces;
mod worker;
pub use worker::{perform, perform_with_merger, NodeResult};
pub(crate) use result::perform_result;

#[path = "feedback_continuation.rs"]
mod feedback_continuation;
#[path = "workspace_policy.rs"]
mod workspace_policy;

/// Confirmation is tied to the completed result the user actually reviewed.
#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualNodeConfirmation {
    pub id: String,
    pub revision: usize,
    pub head: Option<String>,
    pub execution_id: Option<String>,
}

#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualNodeRequest {
    pub node: Node,
    pub from: Option<String>,
    pub to: Option<String>,
    pub feedback: bool,
    #[serde(default)]
    pub confirmed_completed: Vec<ManualNodeConfirmation>,
}

#[derive(Clone)]
pub struct Job {
    // Cloning a Job must not extend its reservation past Prepared/Failed.
    checkout_ticket: Option<disk::Ticket>,
    pub execution: Execution,
    pub agent_kind: engine::AgentKind,
    /// Batch inputs are fully resolved by the scheduler, including an empty
    /// parent set when those results were already delivered into source.
    pub batch_workspaces: bool,
    pub run_id: String,
    pub parent_heads: Vec<String>,
    /// Same-batch inputs are not in source, including on preparation retries.
    pub require_parent_heads: bool,
    pub config: Config,
    pub task: String,
    pub literal_slash: bool,
    pub images: Option<Vec<ImageAttachment>>,
    pub resume_execution_id: Option<String>,
    pub session_fork: Option<Execution>,
    pub feedback_workspace: Option<FeedbackWorkspace>,
    /// A previous attempt of this node already failed inside the pinned
    /// feedback source directory. Its residue (unrecorded snapshot commit or
    /// interrupted writes) belongs to this node's repair, not to a foreign
    /// mutation, so the cleanliness check may adopt it as the retry base.
    pub feedback_repair_retry: bool,
    /// The selected worktree already contains the inherited commit; do not rebuild it from refs.
    pub inherit_workspace: bool,
    /// A failed attempt with durable Prepared evidence. Its own working tree,
    /// including uncommitted files and agent commits, must not be recomposed.
    pub preserved_workspace: Option<Execution>,
    /// Physical baseline for one-time copies of files that are outside the
    /// recorded Git commit; normal project outputs are inherited through Git.
    pub copy_from_workspace: Option<String>,
    pub history_edit: bool,
    /// Admission and the worker must both see the committed Pi edit marker.
    edit_seal: Option<[u8; 20]>,
    pub feedback_source: bool,
    /// Bound user turn whose delivery must be reconciled with Pi's session.
    pub feedback_delivery_id: Option<String>,
    /// First private batch of a plain-directory Run or promoted shared Run:
    /// capture the source before any preparation/handoff.
    pub materialize_source: bool,
    /// Explicit source-native ownership: adaptive shared Graph work or a
    /// post-publication follow-up. No worktree, composition or result commit.
    pub source_direct: bool,
    /// Source input for new work, or the retained prepared input when resuming
    /// a paused private writer after other branches advanced the Run baseline.
    pub expected_source_head: String,
    pub environment_input: Option<crate::environment::CompositeResult>,
    pub environment_sources: Vec<crate::environment::CompositeResult>,
    pub environment_previous: Option<crate::environment::CompositeResult>,
    pub previous_environment_launch: Option<String>,
    pub preserve_failed_environment: bool,
    /// Resume the existing Pi session through its public continuation boundary
    /// rather than sending the original task again.
    pub continuation: bool,
    /// The previous attempt never persisted a Pi conversation (an explicitly
    /// paused preparation, or a startup failure before Pi created its session).
    /// Send the initial task, but retain the selected workspace and session slot.
    pub initial_recovery: bool,
}

/// Admission checks apply to the current machine. Replaying a Run must
/// preserve its original environment even on a host that cannot execute it.
pub fn validate_run_settings(config: &Config) -> Result<(), String> {
    config.validate_model_selection()?;
    if let Some(environment) = &config.environment {
        environment.validate()?;
    }
    Ok(())
}

/// Test builds alone support actuator selection.
#[cfg(feature = "fixture")]
fn known_engine(engine: &str) -> bool {
    #[cfg(feature = "fixture")]
    if engine == crate::fixture::ENGINE {
        return true;
    }
    engine == "pi"
}

#[cfg(test)]
thread_local! {
    static REPOSITORY_RESOLUTIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

pub(crate) fn resolve_repository(root: &Path, config: &Config) -> Result<PathBuf, String> {
    #[cfg(test)]
    REPOSITORY_RESOLUTIONS.with(|count| count.set(count.get() + 1));
    #[cfg(feature = "fixture")]
    if config.engine == crate::fixture::ENGINE {
        return crate::fixture::repository(root);
    }
    let _ = root;
    let repository = PathBuf::from(&config.repository);
    workspace::validate_binding(&repository)?;
    Ok(repository)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RecoveryScope {
    AllFailed,
    InterruptedOnly,
}

// Keep the CLI and library path stable; graph analysis does not depend on Runtime.
pub use crate::compiler::PlannerRevisionContext;

pub(crate) struct SlotReclaimPlan {
    canonical_root: PathBuf,
    /// `(original_slot_path, parked_or_original_path)` pairs.
    retired: Vec<(PathBuf, PathBuf)>,
}

impl SlotReclaimPlan {
    pub(crate) fn execute(self) -> Result<(), String> {
        for (original, parked) in self.retired {
            crate::workspace::remove_private_git(&original)?;
            crate::workspace_state::reclaim(&original)?;
            crate::workspace_cleanup::remove_tree(&parked).map_err(|error| error.to_string())?;
        }
        crate::workspace::reclaim_orphan_git_metadata(&self.canonical_root)?;
        Ok(())
    }
}

/// Read-only projection for consumers of a Runtime. In particular, a live
/// Service cannot change `state.run_id` independently of its routing entry.
/// ```compile_fail
/// fn bypass(runtime: &mut pi_n::runtime::Runtime) {
///     runtime.state.run_id = "another".into();
/// }
/// ```
pub struct RuntimeProjection {
    pub state: Snapshot,
}

/// A host can reserve identities across a selection commit. Standalone runtimes
/// need neither a service registry nor an HTTP server.
pub(crate) trait RunBinding: Send {
    fn rebind_after(
        &mut self,
        root: &Path,
        next: &str,
        commit: &dyn Fn() -> Result<(), String>,
    ) -> Result<(), String>;
}

pub struct Runtime {
    pub store: Store,
    projection: RuntimeProjection,
    run_binding: Option<Box<dyn RunBinding>>,
    deferred_sidecar: Option<crate::file_changes::DeferredSidecar>,
    // Not durable: after restart no copy is in flight. Recovery probes again.
    disk_permits: BTreeMap<String, disk::Permit>,
    /// Only the active foreground Planner owns this gate. Never persist an
    /// admission permit or hold it while workers execute or publish files.
    pub(crate) planner_batch_gate: std::sync::Weak<std::sync::RwLock<()>>,
    /// Optional live subscriber for the driver's post-task Planner turns.
    pub(crate) review_output: Option<fn(&str)>,
    // Changes whenever the in-memory snapshot changes. The epoch prevents a
    // client from reusing a version after a backend restart.
    epoch: Uuid,
    cache: snapshot_cache::ProjectionCache,
    pub root: PathBuf,
    pub(crate) app: Arc<AppContext>,
}

impl std::ops::Deref for Runtime {
    type Target = RuntimeProjection;
    fn deref(&self) -> &Self::Target {
        &self.projection
    }
}

// Unit fixtures build synthetic, detached projections field by field. This
// access is absent from the library API and never available on a live owner.
#[cfg(test)]
impl std::ops::DerefMut for Runtime {
    fn deref_mut(&mut self) -> &mut Self::Target {
        assert!(self.run_binding.is_none(), "use replace_state for a registered Run");
        &mut self.projection
    }
}

impl Runtime {
    pub fn open(root: &Path) -> Result<Self, String> {
        Self::open_with(root, true)
    }

    /// Dev-mode variant: open the store without replaying the selected Run.
    /// Long transcript logs are loaded on demand by `open_run` when a run is
    /// actually viewed, so restarting the dev backend does not pay for history
    /// that the browser is not going to display.
    pub fn open_lazy(root: &Path) -> Result<Self, String> {
        Self::open_with(root, false)
    }

    fn open_with(root: &Path, load_selected: bool) -> Result<Self, String> {
        fs::create_dir_all(root).map_err(|error| error.to_string())?;
        let lock = Arc::new(acquire(root)?);
        Self::open_primary_with_lease(root, load_selected, lock)
    }

    pub(crate) fn open_primary_with_lease(
        root: &Path,
        load_selected: bool,
        lock: Arc<RuntimeLock>,
    ) -> Result<Self, String> {
        let store = Store::initialize(&root.join("events.sqlite"))?;
        let state = if load_selected {
            if let Some(run) = store.selected_run()? {
                store.load(&run)?
            } else {
                Snapshot::default()
            }
        } else {
            Snapshot::default()
        };
        Self::from_projection(Arc::new(AppContext::new(root, lock, &store)), store, state)
    }

    fn from_projection(app: Arc<AppContext>, store: Store, state: Snapshot) -> Result<Self, String> {
        #[cfg(feature = "fixture")]
        let mut state = state;
        #[cfg(feature = "fixture")]
        if let Some(config) = state.config.as_mut() {
            if !known_engine(&config.engine) {
                config.engine = "pi".into();
            }
        }
        let mut runtime = Self {
            store,
            projection: RuntimeProjection { state },
            epoch: Uuid::new_v4(),
            cache: Default::default(),
            run_binding: None,
            deferred_sidecar: None,
            disk_permits: BTreeMap::new(),
            planner_batch_gate: Default::default(),
            review_output: None,
            root: app.root.clone(),
            app,
        };
        // The durable file-change sidecar is large on build-heavy Runs and is
        // only read on demand (`get_file_changes`); `persist_run` re-reads and
        // merges it, so opening a Run does not need to parse it up front.
        runtime.recover_interrupted_run()?;
        Ok(runtime)
    }

    /// A run-scoped runtime has its own projection and scheduler but shares the
    /// database and the single-process data-directory lease with its parent.
    pub fn open_run(&self, run_id: &str) -> Result<Self, String> {
        Self::open_run_in(self.app.clone(), run_id)
    }

    /// Replace a live projection only after claiming its new identity. Unscoped
    /// recovery/read runtimes never register themselves as service owners.
    pub(crate) fn replace_state(&mut self, next: Snapshot) -> Result<(), String> {
        if let Some(binding) = &mut self.run_binding {
            binding.rebind_after(&self.root, &next.run_id, &|| Ok(()))?;
        }
        if next.run_id != self.state.run_id {
            self.disk_permits.clear();
        }
        self.projection.state = next;
        Ok(())
    }

    /// Initialize a detached projection, never a registered Service.
    pub fn unbound_state_mut(&mut self) -> Result<&mut Snapshot, String> {
        if self.run_binding.is_some() {
            return Err("Cannot directly mutate a registered Run projection".into());
        }
        Ok(&mut self.projection.state)
    }

    pub(crate) fn bind(&mut self, binding: impl RunBinding + 'static) {
        self.run_binding = Some(Box::new(binding));
    }

    pub(crate) fn into_snapshot(self) -> Snapshot { self.projection.state }

    pub(crate) fn executions_mut(&mut self) -> impl Iterator<Item = &mut Execution> {
        let state = &mut self.projection.state;
        state.executions.iter_mut().chain(&mut state.mergers)
    }

    pub(crate) fn refresh_warm_usage(&mut self) -> Result<(), String> {
        self.projection.state.warm_usage = self.store.warm_usage(&self.state.run_id)?;
        self.refresh_run_metrics();
        self.update_projection(snapshot_cache::Change::Metadata);
        Ok(())
    }

    pub(crate) fn refresh_run_metrics(&mut self) {
        self.projection.state.rebuild_run_metrics();
        self.store.invalidate_checkpoint_hint();
    }

    pub(crate) fn open_run_in(app: Arc<AppContext>, run_id: &str) -> Result<Self, String> {
        let store = app.writer()?;
        let state = if run_id.is_empty() {
            Snapshot::default()
        } else {
            store.load(run_id)?
        };
        Self::from_projection(app, store, state)
    }

    /// Defaults for future runs are deliberately separate from the event projection.
    pub fn save_default_config(&self, config: &Config) -> Result<(), String> {
        self.app.settings.replace(config, None)
    }

    /// Only an absent settings file may use the caller's initial configuration.
    /// A corrupt/unreadable file must not silently restore a stale opt-in.
    pub(crate) fn feedback_enabled(&self, fallback: bool) -> Result<bool, String> {
        self.app.settings.load()
            .map(|config| config.map_or(fallback, |c| c.feedback_enabled))
            .map_err(|error| format!("Cannot read Feedback setting: {error}"))
    }

    /// All graph ingress paths gate new routes, not retained historical work.
    fn validate_feedback_additions(
        graph: &Graph,
        previous: Option<&Graph>,
        enabled: bool,
    ) -> Result<(), String> {
        if enabled {
            return Ok(());
        }
        let retained: BTreeSet<_> = previous
            .into_iter()
            .flat_map(|old| old.edges.iter())
            .filter(|edge| edge.feedback)
            .map(|edge| (&edge.from, &edge.to))
            .collect();
        if graph
            .edges
            .iter()
            .any(|edge| edge.feedback && !retained.contains(&(&edge.from, &edge.to)))
        {
            return Err("Enable Feedback in Settings before adding a feedback edge".into());
        }
        Ok(())
    }

    pub(crate) fn validate_feedback_revision(&self, graph: &Graph) -> Result<(), String> {
        let enabled = self
            .state
            .config
            .as_ref()
            .is_some_and(|config| config.feedback_enabled);
        Self::validate_feedback_additions(graph, Some(&self.state.graph), enabled)
    }

    pub fn emit(&mut self, mut kind: EventKind) -> Result<(), String> {
        kind.validate_current_format()?;
        if matches!(kind, EventKind::Output { .. }) || kind.repository_binding().is_some() {
            return self.commit_batch(vec![kind], None);
        }
        if let EventKind::Prepared { execution_id, .. } = &kind {
            if self.state.config.as_ref().is_some_and(|c| c.environment.is_some())
                && self.state.executions.iter().any(|e| {
                    e.id == *execution_id && !self.state.execution_in_source(e)
                })
            {
                let input = self
                    .environments()?
                    .ok_or("Missing environment store")?
                    .load_record_metadata(execution_id, "before")?;
                if self
                    .state
                    .environment_baseline
                    .as_ref()
                    .is_none_or(|baseline| baseline.domain != input.domain)
                {
                    return Err(
                        "Prepared composite evidence differs from the frozen native domain".into(),
                    );
                }
                return self.emit_outputs(vec![
                    kind.clone(),
                    EventKind::ExecutionInputRecorded {
                        execution_id: execution_id.clone(),
                        input,
                    },
                ]);
            }
        }
        if let EventKind::PublicationCompleted { head } = &kind {
            match self.publication_descriptor(head) {
                Ok(Some(descriptor)) => {
                    return self.emit_outputs(vec![EventKind::ResultPublished { descriptor }, kind])
                }
                Ok(None) => {}
                Err(error) => eprintln!(
                    "[Pi^n] Result descriptor unavailable; publishing code without it: {error}"
                ),
            }
        }
        crate::cleanup::remember_event(&self.root, &self.store, &self.state, &kind)?;
        if let EventKind::MergerFailed {
            execution_id,
            error,
            ..
        } = &kind
        {
            self.store.append(
                &mut self.projection.state,
                EventKind::Output {
                    execution_id: execution_id.clone(),
                    text: format!("\nMerger failed: {error}\n"),
                },
            )?;
        }
        let terminal = match &mut kind {
            EventKind::Failed {
                execution_id: Some(id),
                output_bytes,
                metrics,
                ..
            }
            | EventKind::MergerFinished {
                execution_id: id,
                output_bytes,
                metrics,
                ..
            }
            | EventKind::MergerFailed {
                execution_id: id,
                output_bytes,
                metrics,
                ..
            } => Some((id, output_bytes, metrics)),
            _ => None,
        };
        if let Some((id, output_bytes, metrics)) = terminal {
            *output_bytes = self.store.log_bytes(&self.state.run_id, id)?;
            if let Some(execution) = self
                .state
                .executions
                .iter()
                .chain(&self.state.mergers)
                .find(|e| e.id == *id)
            {
                *output_bytes = (*output_bytes)
                    .max(execution.output_bytes)
                    .max(execution.output.len());
                if metrics.is_none() {
                    *metrics = Some(self.store.terminal_metrics(&self.state.run_id, execution, *output_bytes, "")?);
                }
            }
        }
        if let EventKind::Failed { node, execution_id: Some(id), error, output_bytes, .. } = &mut kind {
            // A feedback stop can surface as an ordinary startup error. An
            // unrelated provider failure is not evidence of interruption.
            if error.kind().interrupted() || self.feedback_interrupts(node) {
                error.input_pending = self.state.executions.iter().rev()
                    .find(|execution| execution.id == *id)
                    .is_some_and(|execution| {
                        // A transient read error must not discard claims.
                        // Admission rechecks before it can send anything.
                        *output_bytes == execution.output_bytes
                            && self.prepared_input_unread(execution).unwrap_or(true)
                    });
            }
            // A late checkout denial and its scheduling barrier must replay
            // together. Do not replace a user pause or a publication lifecycle.
            if error.kind() == FailureKind::WorkspaceDisk && !self.state.paused
                && !self.state.phase.owns_publication()
            {
                if let Some(shortage) = self.disk_permits.get(id).and_then(disk::Permit::shortage) {
                    return self.append_committed(vec![kind, shortage.event()], None, Default::default());
                }
            }
        }
        self.append_committed(vec![kind], None, Default::default())
    }

    pub fn emit_outputs(&mut self, events: Vec<EventKind>) -> Result<(), String> {
        self.commit_batch(events, None)
    }

    /// A checked Run command can supply one compact receipt for the entire
    /// event batch. Every other producer uses the same commit path without it.
    pub(crate) fn emit_command(
        &mut self,
        events: Vec<EventKind>,
        receipt: Option<&crate::store::CommandReceipt>,
    ) -> Result<(), String> {
        self.commit_batch_with_receipt(events, None, receipt)
    }

    fn commit_batch(&mut self, events: Vec<EventKind>, baselines: Option<&mut crate::file_changes::DeferredBaselines>) -> Result<(), String> {
        self.commit_batch_with_receipt(events, baselines, None)
    }

    fn commit_batch_with_receipt(
        &mut self,
        events: Vec<EventKind>,
        baselines: Option<&mut crate::file_changes::DeferredBaselines>,
        receipt: Option<&crate::store::CommandReceipt>,
    ) -> Result<(), String> {
        let options = crate::store::CommitOptions { receipt, select_run: false };
        if events.is_empty() && receipt.is_none() {
            return Ok(());
        }
        if events.iter().all(|kind| matches!(kind, EventKind::Output { .. })) {
            // The streaming channel has no repository or cleanup ownership.
            return self.append_committed(events, baselines, options);
        }
        // A durable binding is already covered by the deletion path's identity
        // reservation and live-owner check. Requiring a second permit here can
        // fail a Planner that was admitted before a rejected removal.
        let gates = events.iter().filter_map(EventKind::repository_binding)
            .filter(|repo| !self.bound_to(repo))
            .map(|repo| self.app.binding_gate(repo)).collect::<Result<Vec<_>, _>>()?;
        let _bindings = gates.iter().map(|gate| gate.try_read().map_err(|_|
            "Project removal in progress; retry the operation".to_owned()
        )).collect::<Result<Vec<_>, _>>()?;
        self.commit_admitted_batch(events, baselines, options)
    }

    fn bound_to(&self, repository: &str) -> bool {
        !self.state.events.is_empty() && self.state.config.as_ref().is_some_and(|current| {
            crate::path_identity::same_repository_binding(&current.repository, repository)
        })
    }

    fn commit_admitted_batch(
        &mut self,
        events: Vec<EventKind>,
        baselines: Option<&mut crate::file_changes::DeferredBaselines>,
        options: crate::store::CommitOptions<'_>,
    ) -> Result<(), String> {
        // Batched creation/admission must preserve the same physical ownership
        // and adopted-source receipts as single-event emit before persistence.
        let mut batch_plan_type = self.state.plan_type.as_deref();
        for kind in &events {
            if let EventKind::Routed { plan_type, .. } = kind {
                batch_plan_type = Some(plan_type.as_str());
            }
            crate::cleanup::remember_event_with_plan_type(
                &self.root,
                &self.store,
                &self.state,
                kind,
                batch_plan_type,
            )?;
        }
        self.append_committed(events, baselines, options)
    }

    /// Defer only reconstructible display data. SQLite, ownership records,
    /// terminal evidence and the live projection are committed synchronously.
    pub(crate) fn defer_sidecar<T>(
        &mut self,
        commit: impl FnOnce(&mut Self) -> T,
    ) -> (T, crate::file_changes::DeferredSidecar) {
        debug_assert!(self.deferred_sidecar.is_none());
        self.deferred_sidecar = Some(Default::default());
        let result = commit(self);
        (result, self.deferred_sidecar.take().expect("worker sidecar scope"))
    }

    fn append_committed(
        &mut self,
        events: Vec<EventKind>,
        baselines: Option<&mut crate::file_changes::DeferredBaselines>,
        options: crate::store::CommitOptions<'_>,
    ) -> Result<(), String> {
        let events = engine::mailbox::with_delivery_evidence(&self.state, events);
        let mut has_non_output = false;
        let mut targets = BTreeMap::<String, (usize, bool)>::new();
        for kind in &events {
            let (execution_id, settled) = match kind {
                EventKind::Output { execution_id, .. } => (execution_id, false),
                EventKind::Finished { execution_id, .. }
                | EventKind::Failed { execution_id: Some(execution_id), .. }
                | EventKind::MergerFinished { execution_id, .. }
                | EventKind::MergerFailed { execution_id, .. } => (execution_id, true),
                _ => {
                    has_non_output = true;
                    continue;
                }
            };
            has_non_output |= settled;
            // A burst needs one pre-commit scan and one owned ID per execution.
            if let Some((_, terminal)) = targets.get_mut(execution_id) {
                *terminal |= settled;
            } else {
                targets.insert(execution_id.clone(), (self.execution_bytes(execution_id), settled));
            }
        }
        let prior = self.state.events.len();
        let metrics_changed = self.store.commit_command(
            &mut self.projection.state,
            events,
            crate::committed::observer(baselines),
            options,
        )?;
        if has_non_output {
            let events = &self.projection.state.events[prior..];
            if !self.disk_permits.is_empty() {
                for event in events {
                    match &event.kind {
                        EventKind::SourceSnapshotted { .. } => {
                            // Free-space probes now see the committed snapshot.
                            // Do not count it again until every checkout finishes.
                            for permit in self.disk_permits.values_mut() {
                                permit.source_recorded();
                            }
                        }
                        EventKind::Prepared { execution_id, .. }
                        | EventKind::Finished { execution_id, .. }
                        | EventKind::Failed { execution_id: Some(execution_id), .. } => {
                            self.disk_permits.remove(execution_id);
                        }
                        _ => {}
                    }
                }
            }
            if trace_enabled() {
                for event in events {
                    self.state.trace_delivery(event);
                }
            }
            crate::committed::publish(crate::committed::CommittedEvent::Batch {
                run: &self.projection.state.run_id,
                root: &self.root,
                events,
                deferred: self.deferred_sidecar.as_mut(),
            });
        }
        let mut crossed_zero = false;
        let mut notifications = Vec::with_capacity(targets.len());
        for (execution_id, (before_bytes, settled)) in targets {
            let after_bytes = self.execution_bytes(&execution_id);
            if before_bytes == 0 && after_bytes > 0 {
                crossed_zero = true;
            }
            notifications.push((execution_id, after_bytes, settled));
        }
        self.update_projection(if has_non_output {
            snapshot_cache::Change::Durable
        } else {
            snapshot_cache::Change::Output {
                notices: &notifications,
                metrics: metrics_changed,
                first_bytes: crossed_zero,
            }
        });
        for (execution_id, after_bytes, settled) in notifications {
            crate::committed::RuntimeNotice::Output(
                &self.state.run_id, &execution_id, after_bytes, settled,
            ).publish();
        }
        Ok(())
    }

    pub(crate) fn result_writer_active(&self) -> bool {
        self.state.result_writer_active()
    }

    pub fn active(&self) -> bool {
        Self::active_state(&self.state)
    }

    pub(crate) fn active_state(state: &Snapshot) -> bool {
        state.phase == RunPhase::LaunchingResult || state.activity_facts().owns_workspace()
    }

    pub(crate) fn is_serial(&self) -> bool {
        self.state.plan_type.as_deref() == Some("serial")
    }

    fn uses_legacy_file_channel(&self) -> bool {
        self.state.nodes.values().any(|node| {
            node.result
                .as_ref()
                .is_some_and(|result| !result.resource_refs.is_empty())
        }) || self.state.executions.iter().any(|execution| {
            execution
                .input
                .as_ref()
                .is_some_and(|result| !result.resource_refs.is_empty())
                || execution
                    .result
                    .as_ref()
                    .is_some_and(|result| !result.resource_refs.is_empty())
        }) || self
            .state
            .published_result
            .as_ref()
            .is_some_and(|descriptor| !descriptor.result.resource_refs.is_empty())
    }

    fn legacy_file_channel_error(&self) -> String {
        "Unsupported workspace file format; start a new Run".into()
    }

    pub(crate) fn require_current_file_contract(&self) -> Result<(), String> {
        if self.uses_legacy_file_channel() {
            Err(self.legacy_file_channel_error())
        } else {
            Ok(())
        }
    }

    /// Approval stays immutable; later Planner writes/publications advance the
    /// inputs of future jobs without replacing an in-flight node's workspace.
    pub(crate) fn latest_source_head(&self) -> &str {
        self.state
            .events
            .iter()
            .rev()
            .find_map(|event| match &event.kind {
                EventKind::GraphRevised {
                    source_head: Some(head),
                    ..
                }
                | EventKind::ManualGraphRevised {
                    source_head: Some(head),
                    ..
                }
                | EventKind::SourceSnapshotted { head }
                | EventKind::PublicationCompleted { head } => Some(head.as_str()),
                // New private batches capture current source after the prior
                // handoff. A suspended batch retains its original baseline:
                // source edits during a pause must not change prepared inputs.
                EventKind::ExecutionBatchStarted {
                    isolated: true,
                    resumed: false,
                    ..
                } => Some(""),
                EventKind::Approved { base } => Some(base.as_str()),
                _ => None,
            })
            .unwrap_or_else(|| {
                self.state
                    .published_head
                    .as_deref()
                    .unwrap_or(&self.state.base)
            })
    }

    pub(crate) fn exclusions(&self) -> Result<Vec<String>, String> {
        let Some(store) = self.environments()? else {
            return Ok(Vec::new());
        };
        let mut paths = self
            .state
            .config
            .as_ref()
            .and_then(|c| c.environment.as_ref())
            .map(|e| e.exclusions())
            .unwrap_or_default();
        let refs = self
            .state
            .executions
            .iter()
            .flat_map(|execution| [execution.input.as_ref(), execution.result.as_ref()])
            .flatten()
            .chain(
                self.state
                    .nodes
                    .values()
                    .filter_map(|node| node.result.as_ref()),
            )
            .chain(
                self.state
                    .published_result
                    .as_ref()
                    .map(|descriptor| &descriptor.result),
            );
        for input in refs {
            paths.extend(store.exclusions(&input.launch_ref)?);
        }
        paths.sort();
        paths.dedup();
        Ok(paths)
    }

    fn environments(&self) -> Result<Option<crate::environment::Environments>, String> {
        self.state
            .config
            .as_ref()
            .and_then(|c| c.environment.as_ref())
            .map(|config| {
                crate::environment::Environments::new(&self.root, &self.state.run_id, config)
            })
            .transpose()
    }
}

#[cfg(test)]
#[path = "runtime_tests.rs"]
mod tests;

#[cfg(all(test, feature = "fixture"))]
#[path = "feedback_settings_tests.rs"]
mod feedback_settings_tests;
