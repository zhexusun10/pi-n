#[cfg(test)]
use crate::{compiler::compile, workspace::collect_source_snapshot};
use crate::{
    engine,
    model::*,
    runtime_lock::{acquire, RuntimeLock},
    source_capture::source_lock,
    store::Store,
    trace_enabled,
    workspace,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};
use uuid::Uuid;

mod changes;
pub(crate) use changes::RunChanges;
mod completion;
mod context;
mod creation;
mod direct_admission;
pub(crate) use creation::CreationError;
mod recovery;
mod deletion;
mod source_binding;
mod snapshot_cache;
pub(crate) use snapshot_cache::CapturedSnapshot;
mod disk;
pub(crate) use context::{startup_settings, AppContext};
mod retention;
mod execution;
pub(crate) use execution::{DispatchNext, DispatchPass};
mod first_turn;
mod feedback;
mod input;
mod messaging;
mod merger;
mod models;
mod planning;
pub(crate) use planning::{
    PlannerIntent, PlannerTargetError, PlannerTurnKind, RevisionGate, RevisionPlan, RevisionPolicy,
};
mod plan;
mod preflight;
pub(crate) use preflight::{BatchPreflight, PreflightResult};
mod publication;
pub(crate) use publication::{LiveDelivery, PublicationAttempt, PublicationCommit, PublicationJob};
mod result;
mod review;
mod slots;
mod workspaces;
mod worker;
pub use worker::{perform, perform_with_merger, NodeResult};
pub(crate) use worker::perform_dispatched;
pub(crate) use result::perform_result;

#[path = "feedback_continuation.rs"]
mod feedback_continuation;
#[path = "workspace_policy.rs"]
mod workspace_policy;

/// Confirmation is tied to the completed result the user actually reviewed.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManualNodeConfirmation {
    pub id: String,
    pub revision: usize,
    pub head: Option<String>,
    pub execution_id: String,
}

#[derive(Clone, Debug, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManualNodeRequest {
    #[ts(type = "GraphNode")]
    pub node: Node,
    pub from: Option<String>,
    pub to: Option<String>,
    pub feedback: bool,
    #[serde(default)]
    pub confirmed_completed: Vec<ManualNodeConfirmation>,
}

/// Identifies the observation whose affected results the editor is showing.
#[derive(Debug, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManualNodePreview {
    pub run_id: String,
    #[ts(type = "number")]
    pub event_cursor: i64,
    pub invalid_feedback: bool,
    pub completed: Vec<ManualNodeConfirmation>,
}

#[derive(Clone)]
pub struct Job {
    // Cloning a Job must not extend its reservation past Prepared/Failed.
    checkout_ticket: Option<disk::Ticket>,
    pub(crate) plan: plan::ExecutionPlan,
    pub execution: Execution,
    pub run_id: String,
    pub parent_heads: Vec<String>,
    /// Same-batch inputs are not in source, including on preparation retries.
    pub require_parent_heads: bool,
    pub config: ExecutionConfig,
    pub isolated_workspaces_enabled: Option<bool>,
    pub task: String,
    pub literal_slash: bool,
    pub images: Option<Vec<ImageAttachment>>,
    pub feedback_workspace: Option<FeedbackWorkspace>,
    /// A previous attempt of this node already failed inside the pinned
    /// feedback source directory. Its residue (unrecorded snapshot commit or
    /// interrupted writes) belongs to this node's repair, not to a foreign
    /// mutation, so the cleanliness check may adopt it as the retry base.
    pub feedback_repair_retry: bool,
    /// Physical baseline for one-time copies of files that are outside the
    /// recorded Git commit; normal project outputs are inherited through Git.
    pub copy_from_workspace: Option<String>,
    pub history_edit: bool,
    /// A replacement or replay must still see the writer whose tip was verified.
    writer_seal: Option<[u8; 20]>,
    pub feedback_source: bool,
    /// Source input for new work, or the retained prepared input when resuming
    /// a paused private writer after other branches advanced the Run baseline.
    pub expected_source_head: String,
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

pub(crate) fn resolve_repository(root: &Path, config: &dyn engine::PiConfig) -> Result<PathBuf, String> {
    #[cfg(test)]
    REPOSITORY_RESOLUTIONS.with(|count| count.set(count.get() + 1));
    #[cfg(feature = "fixture")]
    if config.engine() == crate::fixture::ENGINE {
        return crate::fixture::repository(root);
    }
    let _ = root;
    let repository = PathBuf::from(config.repository());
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
    #[cfg(not(feature = "fixture"))]
    fn retain_launches(&self, retain: bool);
    fn rebind_after(
        &mut self,
        root: &Path,
        next: &str,
        commit: &dyn Fn() -> Result<(), String>,
    ) -> Result<(), String>;
}

pub struct Runtime {
    pub store: Store,
    // An admitted Pi call belongs to this Run until its worker takes it.
    // Multiple graph nodes may be preparing independently.
    #[cfg(not(feature = "fixture"))]
    launches: BTreeMap<String, engine::LaunchBinding>,
    projection: RuntimeProjection,
    // A replayed writer is historical until an explicit takeover. Fresh
    // dispatches never acquire this marker, even during driver handoff.
    replay_cursor: Option<i64>,
    run_binding: Option<Box<dyn RunBinding>>,
    deferred_sidecar: Option<crate::file_changes::DeferredSidecar>,
    // Not durable: after restart no copy is in flight. Recovery probes again.
    disk_permits: BTreeMap<String, disk::Permit>,
    /// Only the active foreground Planner owns this gate. Never persist an
    /// admission permit or hold it while workers execute or publish files.
    pub(crate) planner_batch_gate: std::sync::Weak<std::sync::RwLock<()>>,
    /// Waiters observe this Runtime only. Neither field is replay evidence.
    pub(crate) changes: Arc<RunChanges>,
    unconfirmed_writers: BTreeSet<String>,
    // A lost SQLite acknowledgement outlives the worker and its driver.
    // Only a fresh projection can resolve the exact installed attempt.
    unconfirmed_publication: Option<(i64, String)>,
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
    pub fn open_lazy(root: &Path) -> Result<Self, String> {
        Self::open_with(root, false)
    }

    fn open_with(root: &Path, load_selected: bool) -> Result<Self, String> {
        fs::create_dir_all(root).map_err(|error| error.to_string())?;
        let lock = Arc::new(acquire(root)?);
        Self::open_primary_with_lease(root, load_selected, lock, None)
    }

    pub(crate) fn open_primary_with_lease(
        root: &Path,
        load_selected: bool,
        lock: Arc<RuntimeLock>,
        previous_data_dir: Option<PathBuf>,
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
        let app = AppContext::new(root, lock, &store, previous_data_dir);
        Self::from_projection(Arc::new(app), store, state)
    }

    #[cfg(feature = "fixture")]
    fn select_fixture_engine(state: &mut Snapshot) {
        let engine = match &mut state.mode {
            RunData::Direct(direct) => Some(&mut direct.config.engine),
            RunData::Compile(graph) => graph.config.as_mut().map(|config| &mut config.engine),
            RunData::Empty => None,
        };
        if let Some(engine) = engine.filter(|engine| !known_engine(engine)) {
            *engine = "pi".into();
        }
    }

    fn from_projection(app: Arc<AppContext>, store: Store, state: Snapshot) -> Result<Self, String> {
        #[cfg(feature = "fixture")]
        let mut state = state;
        #[cfg(feature = "fixture")]
        Self::select_fixture_engine(&mut state);
        Ok(Self {
            store,
            #[cfg(not(feature = "fixture"))]
            launches: BTreeMap::new(),
            replay_cursor: (!state.events.is_empty()).then(|| state.event_cursor()),
            projection: RuntimeProjection { state },
            epoch: Uuid::new_v4(),
            cache: Default::default(),
            run_binding: None,
            deferred_sidecar: None,
            disk_permits: BTreeMap::new(),
            planner_batch_gate: Default::default(),
            changes: Default::default(),
            unconfirmed_writers: Default::default(),
            unconfirmed_publication: None,
            review_output: None,
            root: app.root.clone(),
            app,
        })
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
        self.install_projection(next);
        Ok(())
    }

    fn install_projection(&mut self, next: Snapshot) {
        self.replay_cursor = None;
        if next.run_id != self.state.run_id {
            #[cfg(not(feature = "fixture"))]
            self.retire_launches();
            self.cache.replies = Default::default();
            self.disk_permits.clear();
            self.unconfirmed_publication = None;
        }
        self.projection.state = next;
        self.unconfirmed_writers.clear();
        if self.publication_verification().is_none() {
            self.unconfirmed_publication = None;
        }
        self.changes.notify();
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
        self.store.save_settings(crate::store::SettingsUpdate {
            config, hide_compile_mode: None, run: None,
        }, None, None)
    }

    pub(crate) fn commit_settings(
        &mut self,
        update: crate::store::SettingsUpdate<'_>,
        receipt: Option<&crate::store::CommandReceipt>,
    ) -> Result<(), String> {
        // Derive the event from the same immutable edit that the settings
        // writer receives. A Home edit can never retarget the selected Run.
        let event = match update.run {
            Some(run) if run != self.state.run_id => return Err("Settings belong to another Run".into()),
            Some(_) => self.model_update_event(update.config)?,
            None => None,
        };
        let app = self.app.clone();
        let _writer = app.settings_writer.lock().map_err(|e| e.to_string())?;
        #[cfg(not(feature = "fixture"))]
        let hidden = update.hide_compile_mode;
        if let Some(event) = event {
            self.commit_batch_with_options(vec![event], None, crate::store::CommitOptions {
                settings: Some(update), receipt, ..Default::default()
            })?;
        } else {
            let state = update.run.map(|_| &self.state);
            self.store.save_settings(update, state, receipt)?;
        }
        #[cfg(not(feature = "fixture"))]
        if let Some(hidden) = hidden {
            crate::engine::set_compile_prewarm_enabled(!hidden);
        }
        Ok(())
    }

    /// Only an absent settings row may use the caller's initial configuration.
    /// A database read failure blocks admission.
    pub(crate) fn apply_graph_settings(&self, config: &mut Config) -> Result<(), String> {
        if let Some(saved) = self.store.settings()? {
            config.apply_workspace_preferences(&saved.config);
        }
        Ok(())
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
            .mode.compile_view().config
            .as_ref()
            .is_some_and(|config| config.feedback_enabled);
        Self::validate_feedback_additions(graph, Some(&self.state.mode.compile_view().graph), enabled)
    }

    pub fn emit(&mut self, kind: EventKind) -> Result<(), String> {
        // Both inline and independent Mergers return their terminal through
        // this boundary. A failed write must not strand a draining revision.
        match &kind {
            EventKind::MergerFinished { execution_id, .. }
            | EventKind::MergerFailed { execution_id, .. } => {
                let id = execution_id.clone();
                self.emit_one(kind).inspect_err(|_| self.mark_unconfirmed_writer(&id))
            }
            _ => self.emit_one(kind),
        }
    }

    fn emit_one(&mut self, mut kind: EventKind) -> Result<(), String> {
        kind.validate_current_format()?;
        if matches!(kind, EventKind::Output { .. }) || kind.repository_binding().is_some() {
            return self.commit_batch(vec![kind], None);
        }
        if let EventKind::Prepared { execution_id, .. } = &kind {
            if self.state.mode.compile_view().config.as_ref().is_some_and(|c| c.environment.is_some())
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
                    .mode.compile_view().environment_baseline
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
        let diagnostic = match &kind {
            EventKind::MergerFailed { execution_id, error, .. } => {
                Some((execution_id.clone(), format!("\nMerger failed: {error}\n")))
            }
            _ => None,
        };
        self.fill_terminal(&mut kind, diagnostic.as_ref().map_or("", |(_, text)| text.as_str()))?;
        if let EventKind::Failed { execution_id: Some(id), error, .. } = &kind {
            // A late checkout denial and its scheduling barrier must replay
            // together. Do not replace a user pause or a publication lifecycle.
            if error.kind() == FailureKind::WorkspaceDisk && !self.state.paused
                && !self.state.phase.owns_publication()
            {
                if let Some(shortage) = self.disk_permits.get(id).and_then(disk::Permit::shortage) {
                    return self.append_committed(vec![kind, shortage.event()], None, Default::default(), None).map_err(Into::into);
                }
            }
        }
        self.append_committed(vec![kind], None, Default::default(), diagnostic).map_err(Into::into)
    }

    /// Include the staged suffix in both metrics and byte counts without
    /// appending it separately from the terminal that owns it.
    fn fill_terminal(&self, kind: &mut EventKind, tail: &str) -> Result<(), String> {
        let terminal = match kind {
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
                .chain(&self.state.mode.compile_view().mergers)
                .find(|e| e.id == *id)
            {
                *output_bytes = (*output_bytes)
                    .max(execution.output_bytes)
                    .max(execution.output.len());
                if metrics.is_none() {
                    *metrics = Some(self.store.terminal_metrics(&self.state.run_id, execution, *output_bytes, tail)?);
                }
            }
            *output_bytes += tail.len();
        }
        Ok(())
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
        self.commit_batch_with_options(events, None, crate::store::CommitOptions {
            receipt, ..Default::default()
        })
    }

    pub(crate) fn emit_withdrawal(
        &mut self, events: Vec<EventKind>, seal: &crate::store::WithdrawalSeal,
    ) -> Result<(), String> {
        self.commit_batch_with_options(events, None, crate::store::CommitOptions {
            withdrawal: Some(seal), ..Default::default()
        })
    }

    fn commit_batch(&mut self, events: Vec<EventKind>, baselines: Option<&mut crate::file_changes::DeferredBaselines>) -> Result<(), String> {
        self.commit_batch_with_options(events, baselines, Default::default())
    }

    fn commit_batch_with_options(
        &mut self,
        events: Vec<EventKind>,
        baselines: Option<&mut crate::file_changes::DeferredBaselines>,
        options: crate::store::CommitOptions<'_>,
    ) -> Result<(), String> {
        if events.is_empty() && options.receipt.is_none() && options.withdrawal.is_none() {
            return Ok(());
        }
        if events.iter().all(|kind| matches!(kind, EventKind::Output { .. })) {
            // The streaming channel has no repository or cleanup ownership.
            return self.append_committed(events, baselines, options, None).map_err(Into::into);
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
        !self.state.events.is_empty() && self.state.repository().is_some_and(|current| {
            crate::path_identity::same_repository_binding(current, repository)
        })
    }

    fn commit_admitted_batch(
        &mut self,
        events: Vec<EventKind>,
        baselines: Option<&mut crate::file_changes::DeferredBaselines>,
        options: crate::store::CommitOptions<'_>,
    ) -> Result<(), String> {
        self.commit_admission(events, baselines, options).map_err(Into::into)
    }

    /// The Home reservation can only be returned on a definite rollback.
    fn commit_admission(
        &mut self,
        events: Vec<EventKind>,
        baselines: Option<&mut crate::file_changes::DeferredBaselines>,
        options: crate::store::CommitOptions<'_>,
    ) -> Result<(), crate::store::CommitError> {
        // Batched creation/admission must preserve the same physical ownership
        // and adopted-source receipts as single-event emit before persistence.
        let mut batch_plan_type = self.state.plan_type();
        for kind in &events {
            match kind {
                EventKind::DirectOpened { .. } => batch_plan_type = Some("serial"),
                EventKind::Created { .. } | EventKind::PlanningStarted { .. } => batch_plan_type = Some("graph"),
                _ => {}
            }
            crate::cleanup::remember_event_with_plan_type(
                &self.root,
                &self.store,
                &self.state,
                kind,
                batch_plan_type,
            )?;
        }
        self.append_committed(events, baselines, options, None)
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
        diagnostic: Option<(String, String)>,
    ) -> Result<(), crate::store::CommitError> {
        let events = self.with_input_decisions(events)?;
        let mut events = engine::mailbox::with_delivery_evidence(&self.state, events);
        // Host diagnostics are transcript bytes, never Pi delivery receipts.
        if let Some((execution_id, text)) = diagnostic {
            events.insert(0, EventKind::Output { execution_id, text });
        }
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
        let mut observe = crate::committed::observer(baselines);
        let mut first_text = Vec::new();
        let metrics_changed = self.store.commit_command(
            &mut self.projection.state,
            events,
            |event| {
                if let crate::committed::CommittedEvent::Output { execution, text, .. } = &event {
                    if self.cache.replies.observe(&execution.id, execution.output_bytes, text) {
                        first_text.push(execution.id.clone());
                    }
                }
                observe(event);
            },
            options,
        )?;
        if has_non_output {
            // COMMIT and reduction succeeded. A single batch may settle
            // writers and start publication; never wake on a partial view.
            self.changes.notify();
            #[cfg(not(feature = "fixture"))]
            self.prune_launches();
            let events = &self.projection.state.events[prior..];
            if !self.disk_permits.is_empty() {
                for event in events {
                    match &event.kind {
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
            if settled {
                self.unconfirmed_writers.remove(&execution_id);
                self.cache.replies.finish(&execution_id);
            }
            crate::committed::RuntimeNotice::Output {
                run: &self.state.run_id, execution: &execution_id, bytes: after_bytes, settled,
                first_text: first_text.contains(&execution_id),
            }.publish();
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

    /// Install a real Direct opening in an isolated test journal. No draft
    /// or approval, even when the fixture previously selected another Run.
    #[cfg(test)]
    pub(crate) fn open_direct_fixture(
        &mut self, goal: String, config: Config, images: Option<Vec<ImageAttachment>>,
    ) -> Result<(), String> {
        if self.state.run_id.is_empty() || !self.state.events.is_empty() {
            self.replace_state(Snapshot { run_id: Uuid::new_v4().to_string(), ..Default::default() })?;
        }
        self.commit_batch_with_options(
            vec![EventKind::DirectOpened {
                goal, config: config.into(), images, literal_slash: false, origin: DirectOrigin::Standalone,
            }],
            None,
            crate::store::CommitOptions { select_run: true, ..Default::default() },
        )
    }

    pub(crate) fn is_serial(&self) -> bool {
        self.state.is_direct()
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
                    .mode.compile_view().published.head
                    .as_deref()
                    .unwrap_or(&self.state.mode.compile_view().base)
            })
    }

    pub(crate) fn exclusions(&self) -> Result<Vec<String>, String> {
        let Some(store) = self.environments()? else {
            return Ok(Vec::new());
        };
        let mut paths = self
            .state
            .mode.compile_view().config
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
                    .mode.compile_view().published.result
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
            .mode.compile_view().config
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
pub(crate) use tests::record_session;

#[cfg(all(test, feature = "fixture"))]
#[path = "feedback_settings_tests.rs"]
mod feedback_settings_tests;
