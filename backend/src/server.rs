use crate::{
    api_contract::{ApiError, ApiResult, ErrorCode},
    compiler,
    engine::{PiModelConfig, PiRequest, PiRole},
    model::*,
    runtime::{perform_with_merger, Runtime},
    snapshot_view::snapshot_metadata,
    source_capture::source_lock,
    source_error::SourceError,
};
use serde::Serialize;
use std::{
    collections::BTreeSet,
    fs,
    io::{BufRead, BufReader, Read, Seek, SeekFrom, Write},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex, OnceLock, Weak,
    },
    thread,
};

use uuid::Uuid;

#[cfg(not(feature = "fixture"))]
mod acp_compile;
#[cfg(not(feature = "fixture"))]
pub use acp_compile::run_acp_compile;
pub(crate) mod ambient_hooks;
pub use ambient_hooks::check::{check_hook, check_hook_report};
#[cfg(test)]
mod api_protocol_tests;
mod api_transport;
pub(crate) mod commands;
mod composer;
mod conversation_fork;
mod controls;
mod driver;
mod graph_config;
mod http;
mod planner_context;
mod planner_rpc;
#[cfg(all(test, feature = "fixture"))]
mod planner_test_server;
mod planning_history;
mod planning_metrics;
mod planning_preflight;
mod planning_turn;
mod run_cleanup;
mod run_lifecycle;
mod run_queries;
mod file_changes;
mod file_diff;
mod open_file;
mod branch_status;
mod project_discovery;
mod resident;
mod run_services;
use run_services::record_cache_warming;
mod search;
mod session_export;
mod snapshot_delta;
mod sse;
mod terminal;
mod transcript;
#[path = "workspace_attachments.rs"]
mod workspace_attachments;
mod workspace_images;
use crate::path_identity::same_repository_binding;
#[cfg(all(test, windows))]
use crate::path_identity::windows_repository_key;
use crate::activity::*;
use controls::*;
use driver::*;
use graph_config::*;
use http::*;
use crate::planner_protocol::PLANNER_REWORK_NOTE;
use planner_context::*;
use planner_rpc::*;
use planning_history::*;
use planning_metrics::*;
use planning_preflight::*;
use planning_turn::*;
use run_cleanup::*;
use run_lifecycle::RunLifecycle;
pub use planning_metrics::parse_planning_role_metrics;
pub use planning_preflight::validate_planning_preflight;
use file_changes::*;
use file_diff::*;
use open_file::*;
use project_discovery::*;
use run_services::*;
use sse::*;
use transcript::*;
use workspace_attachments::{delete_workspace_attachment, write_workspace_attachment};

/// The composition root joins the transport registry to framework-free DTOs.
pub fn typescript_contract() -> String {
    crate::wire_contract::render_typescript(commands::policies())
}

pub struct Service {
    runtime: Mutex<Runtime>,
    driving: AtomicBool,
    drive_signal: (Mutex<u64>, Condvar),
    planning: AtomicBool,
    extension: PathBuf,
}

/// Resolve `before` for a settled publication-merger continuation. Reclaiming a
/// successful publication's snapshot is asynchronous, so a plain folder whose
/// snapshot vanished while reading resolves to "no snapshot".
fn merger_continuation_before(worktree: &std::path::Path) -> Result<String, String> {
    if crate::workspace::is_standard_git(worktree) {
        return crate::workspace::repository_git(worktree, &["rev-parse", "HEAD"]);
    }
    let Some(shadow) = crate::workspace::shadow_repo_if_exists(worktree)? else {
        return Ok(String::new());
    };
    let git_dir = shadow.to_str().ok_or("Invalid shadow path")?;
    match crate::workspace::git(worktree, &["--git-dir", git_dir, "rev-parse", "HEAD"]) {
        Ok(head) => Ok(head),
        // The snapshot was reclaimed between the check and this read.
        Err(_) if crate::workspace::shadow_repo_if_exists(worktree)?.is_none() => Ok(String::new()),
        Err(error) => Err(error),
    }
}

enum BatchMaterializeState {
    Idle,
    Running,
    Ready(Result<String, String>),
}

/// Coordinates a single shared source-snapshot collection across sibling
/// workers dispatched in the same batch so one leader materializes once and
/// siblings either adopt its head immediately or receive the same failure
/// without repeating full-repository snapshot retries sequentially.
struct BatchSourceMaterializer {
    state: Mutex<BatchMaterializeState>,
    ready: Condvar,
}

impl BatchSourceMaterializer {
    fn new() -> Self {
        Self {
            state: Mutex::new(BatchMaterializeState::Idle),
            ready: Condvar::new(),
        }
    }

    fn run(
        &self,
        collect: impl FnOnce() -> Result<String, String>,
    ) -> Result<(String, bool), String> {
        let mut guard = self.state.lock().map_err(|error| error.to_string())?;
        loop {
            match &*guard {
                BatchMaterializeState::Ready(result) => {
                    crate::process_control::check_current_owner_stop()?;
                    return result.clone().map(|head| (head, false));
                }
                BatchMaterializeState::Running => {
                    let (next, _) = self
                        .ready
                        .wait_timeout(guard, std::time::Duration::from_millis(50))
                        .map_err(|error| error.to_string())?;
                    guard = next;
                    if let Err(stop) = crate::process_control::check_current_owner_stop() {
                        return Err(stop);
                    }
                }
                BatchMaterializeState::Idle => {
                    *guard = BatchMaterializeState::Running;
                    drop(guard);
                    break;
                }
            }
        }
        struct LeaderGuard<'a> {
            materializer: &'a BatchSourceMaterializer,
            armed: bool,
        }
        impl Drop for LeaderGuard<'_> {
            fn drop(&mut self) {
                if self.armed {
                    if let Ok(mut guard) = self.materializer.state.lock() {
                        *guard = BatchMaterializeState::Ready(Err(
                            "Source materialization worker panicked".into(),
                        ));
                    }
                    self.materializer.ready.notify_all();
                }
            }
        }
        let mut leader = LeaderGuard {
            materializer: self,
            armed: true,
        };
        let outcome = collect();
        let leader_stop = if outcome.is_err() {
            crate::process_control::check_current_owner_stop().err()
        } else {
            None
        };
        let mut guard = self.state.lock().map_err(|error| error.to_string())?;
        if let Some(stop_error) = leader_stop {
            *guard = BatchMaterializeState::Idle;
            leader.armed = false;
            drop(guard);
            self.ready.notify_all();
            return Err(stop_error);
        }
        *guard = BatchMaterializeState::Ready(outcome.clone());
        leader.armed = false;
        drop(guard);
        self.ready.notify_all();
        outcome.map(|head| (head, true))
    }
}

fn active_direct_runs_for_repository(
    repository: &std::path::Path,
    exclude_run_id: &str,
) -> Vec<String> {
    let mut active = BTreeSet::new();
    for (id, service) in try_all_live_services().unwrap_or_default() {
        if id == exclude_run_id { continue; }
        let Ok(runtime) = service.runtime.try_lock() else {
            continue;
        };
        if !runtime.active() {
            continue;
        }
        let same_repo = runtime
            .source_repository()
            .ok()
            .flatten()
            .is_some_and(|other| crate::path_identity::same_path(&other, repository));
        if !same_repo {
            continue;
        }
        let writes_source_directly = runtime.is_serial()
            || runtime.state.executions.iter().any(|execution| {
                execution.status == "running"
                    && crate::path_identity::same_path(
                        std::path::Path::new(&execution.worktree),
                        repository,
                    )
            });
        if writes_source_directly {
            active.insert(id);
        }
    }
    active.into_iter().collect()
}

fn annotate_concurrent_source_writer_error(
    repository: &std::path::Path,
    run_id: &str,
    error: SourceError,
) -> String {
    let error = match error {
        SourceError::Failed(message) => return message,
        SourceError::Changed(message) | SourceError::LeaseBusy(message) => message,
    };
    let active = active_direct_runs_for_repository(repository, run_id);
    if active.is_empty() {
        error
    } else {
        format!(
            "{error}; active direct session(s) currently writing to this source workspace: {}",
            active.join(", ")
        )
    }
}

/// Lazily materialize the external shadow repository for the first dispatched
/// job of a plain-directory graph run. Git collection runs without the runtime
/// lock; the source lock serializes it with planning and other workers.
#[cfg(test)]
fn materialize_job_source(
    service: &Arc<Service>,
    root: &std::path::Path,
    job: &mut crate::runtime::Job,
) -> Result<(), String> {
    materialize_job_source_in_batch(service, root, job, None)
}

fn materialize_job_source_in_batch(
    service: &Arc<Service>,
    root: &std::path::Path,
    job: &mut crate::runtime::Job,
    batch_materializer: Option<&BatchSourceMaterializer>,
) -> Result<(), String> {
    let repository = crate::runtime::resolve_repository(root, &job.config)?;
    let activity_key = format!("materialize-{}", job.execution.id);
    let _activity = ActivityGuard::begin(
        &job.run_id,
        &activity_key,
        "source_materialize",
        &job.execution.node,
    );
    let mut collect_and_record = || -> Result<String, String> {
        // Hold the source lock across the freshness check, the Git collection and
        // the ownership/event record. Sibling workers of the same first batch are
        // serialized here, so the first one materializes and the rest reuse its
        // commit instead of committing again and duplicating SourceSnapshotted.
        let lock = source_lock(&repository)?;
        let _source_guard = lock.lock().map_err(|error| error.to_string())?;
        // Short lock: read the managed-environment exclusions and this Run's
        // snapshot freshness, then release before any Git work.
        let (exclusions, fresh, source_binding) = {
            let runtime = service.runtime.lock().map_err(|error| error.to_string())?;
            (
                runtime.exclusions()?,
                runtime.job_source_is_fresh(&repository)?,
                runtime.source_binding(),
            )
        };
        let crate::workspace::RunSource { head, branch } = match crate::workspace::collect_run_source(
            &repository, &exclusions, fresh, source_binding.as_ref(),
        ) {
            Ok(source) => source,
            Err(error) => {
                return Err(annotate_concurrent_source_writer_error(
                    &repository,
                    &job.run_id,
                    error,
                ));
            }
        };
        // Short lock: durable ownership and the source snapshot event.
        service
            .runtime
            .lock()
            .map_err(|error| error.to_string())?
            .record_job_source(job, &repository, &head, branch)?;
        Ok(head)
    };
    match batch_materializer {
        Some(materializer) => {
            let (head, recorded_by_leader) = materializer.run(collect_and_record)?;
            if !recorded_by_leader {
                service
                    .runtime
                    .lock()
                    .map_err(|error| error.to_string())?
                    .record_job_source(job, &repository, &head, None)?;
            }
            Ok(())
        }
        None => {
            collect_and_record()?;
            Ok(())
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bootstrap {
    supports_ambient_hooks: bool,
    hide_compile_mode: bool,
    snapshot: serde_json::Value,
    config: Config,
    runs: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    conversations: Option<Vec<crate::store::ConversationSummary>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    unavailable_conversation_ids: Vec<String>,
    data_path: String,
    repository_info: Option<crate::workspace::WorkspaceDirectory>,
    pub effective_role_models: std::collections::HashMap<String, String>,
    pub env_overrides: std::collections::HashMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_preflight: Option<crate::native::HostPreflight>,
}

#[cfg(all(test, feature = "fixture"))]
#[path = "batch_workspace_tests.rs"]
mod batch_workspace_tests;
#[cfg(test)]
#[path = "detached_cleanup_service_tests.rs"]
mod detached_cleanup_service_tests;
#[cfg(test)]
#[path = "file_changes_api_tests.rs"]
mod file_changes_api_tests;
#[cfg(all(test, feature = "fixture"))]
#[path = "merger_continuation_tests.rs"]
mod merger_continuation_tests;
#[cfg(all(test, feature = "fixture"))]
#[path = "node_message_delivery_tests.rs"]
mod node_message_delivery_tests;
#[cfg(all(test, feature = "fixture"))]
#[path = "planner_continuation_tests.rs"]
mod planner_continuation_tests;
#[cfg(all(test, feature = "fixture"))]
#[path = "planner_review_tests.rs"]
mod planner_review_tests;
#[cfg(all(test, feature = "fixture"))]
#[path = "planner_steer_tests.rs"]
mod planner_steer_tests;
#[cfg(all(test, feature = "fixture"))]
#[path = "planner_workspace_tests.rs"]
mod planner_workspace_tests;
#[cfg(test)]
#[path = "planning_lifecycle_tests.rs"]
mod planning_lifecycle_tests;
#[cfg(test)]
#[path = "planning_repository_tests.rs"]
mod planning_repository_tests;
#[cfg(test)]
#[path = "prompt_tests.rs"]
mod prompt_tests;
#[cfg(test)]
#[path = "service_cache_tests.rs"]
mod service_cache_tests;
#[cfg(test)]
#[path = "service_responsiveness_tests.rs"]
mod service_responsiveness_tests;
#[cfg(test)]
#[path = "startup_prewarm_tests.rs"]
mod startup_prewarm_tests;
#[cfg(test)]
#[path = "transcript_page_tests.rs"]
mod transcript_page_tests;

fn load_env_file() {
    let candidates = [
        PathBuf::from(".env"),
        crate::native::installation_root().join(".env"),
        crate::native::installation_root().join("backend/.env"),
    ];
    for path in &candidates {
        if let Ok(content) = fs::read_to_string(path) {
            for line in content.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() || trimmed.starts_with('#') {
                    continue;
                }
                if let Some((k, v)) = trimmed.split_once('=') {
                    let k = k.trim();
                    let v = v.trim().trim_matches('"').trim_matches('\'');
                    if std::env::var(k).is_err() {
                        std::env::set_var(k, v);
                    }
                }
            }
            break;
        }
    }
}

fn bootstrap(service: &Arc<Service>, metadata: bool) -> Result<Bootstrap, String> {
    // The UI detects repository status separately. Git/working-tree scans are
    // not prerequisites for settings or the prewarmed sidebar summary index.
    bootstrap_projection(service, metadata, !metadata, true)
}

fn bootstrap_projection(
    service: &Arc<Service>,
    metadata: bool,
    discover_repository: bool,
    include_conversations: bool,
) -> Result<Bootstrap, String> {
    let (root, snapshot, runs, event_config, app, active_id) = {
        let runtime = service.runtime.lock().map_err(|error| error.to_string())?;
        // Capture the owner with its snapshot. Other services can run newer
        // Planners for entirely different projects in the same data directory.
        let active_id = if service.planning.load(Ordering::SeqCst) {
            active_planning_id(&runtime)?
        } else {
            None
        };
        let snapshot = if metadata {
            snapshot_metadata(&runtime.state)?
        } else {
            serde_json::to_value(&runtime.state).map_err(|e| e.to_string())?
        };
        (
            runtime.root.clone(),
            snapshot,
            runtime.store.runs()?,
            runtime.state.config.clone(),
            runtime.app.clone(),
            active_id,
        )
    };
    #[cfg(feature = "fixture")]
    let entrypoint = crate::native::installation_root().join("engine/entrypoint.mjs");
    // Directory admission can scan a large working tree. Keep it outside the
    // primary Run lock and settings saves; navigation never inspects Git.
    let detected_repo = discover_repository
        .then(|| crate::workspace::inspect_directory(None).ok().flatten())
        .flatten();
    let saved_settings = app.settings.load_settings().ok().flatten();
    let hide_compile_mode = saved_settings.as_ref().is_some_and(|s| s.hide_compile_mode);
    // Settings describe future Runs. Model updates for unstarted/failed nodes
    // are recorded separately; the current Run keeps its original config.
    let mut config = saved_settings.map(|s| s.config)
        .or_else(|| {
            let path = root.join("planning").join(active_id?).join("request.json");
            let bytes = fs::read(crate::path_safety::real_child_path(&root, &path, true).ok()??).ok()?;
            let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
            serde_json::from_value(value["config"].clone()).ok()
        })
        .or(event_config)
        .unwrap_or(Config {
            repository: detected_repo
                .as_ref()
                .map(|r| r.path.clone())
                .unwrap_or_default(),
            model: String::new(),
            role_models: Default::default(),
            thinking_level: "low".into(),
            max_parallel: DEFAULT_MAX_PARALLEL,
            max_feedback: DEFAULT_MAX_FEEDBACK,
            auto_approve: true,
            post_task_review: true,
            planner_write_tools: true,
            feedback_enabled: true,
            isolate_parallel_nodes: true,
            strict_workspace_isolation: false,
            environment: None,
            #[cfg(feature = "fixture")]
            engine: "pi".into(),
            #[cfg(feature = "fixture")]
            pi_command: "node".into(),
            #[cfg(feature = "fixture")]
            pi_args: vec![entrypoint.to_string_lossy().into()],
        });
    config.max_feedback = normalize_max_feedback(config.max_feedback);
    config.max_parallel = normalize_max_parallel(config.max_parallel);
    crate::runtime::validate_run_settings(&config)?;
    // Settings are future-Run defaults, not an environment selection surface.
    // Historical Run/descriptor policies remain in their immutable projections.
    config.environment = None;
    config.clear_legacy_workspace_settings();
    if config.repository.is_empty() {
        if let Some(ref repo) = detected_repo {
            config.repository = repo.path.clone();
        }
    }
    let repository_info = if discover_repository && !config.repository.is_empty() {
        if let Some(ref repo) = detected_repo {
            if repo.path == config.repository
                || crate::path_identity::same_repository_binding(&repo.path, &config.repository)
            {
                Some(repo.clone())
            } else {
                crate::workspace::inspect_directory(Some(std::path::Path::new(&config.repository)))
                    .ok()
                    .flatten()
            }
        } else {
            crate::workspace::inspect_directory(Some(std::path::Path::new(&config.repository)))
                .ok()
                .flatten()
        }
    } else {
        None
    };
    let mut effective_role_models = std::collections::HashMap::new();
    let mut env_overrides = std::collections::HashMap::new();

    let planner_cfg = PiModelConfig::resolve(PiRole::Planner, &config);
    let node_cfg = PiModelConfig::resolve(PiRole::NodeAgent, &config);
    let merger_cfg = PiModelConfig::resolve(PiRole::Merger, &config);

    effective_role_models.insert("planner".into(), planner_cfg.model);
    effective_role_models.insert("nodeAgent".into(), node_cfg.model);
    effective_role_models.insert("merger".into(), merger_cfg.model);

    for (role_name, env_var) in [
        ("planner", "PLANNER_MODEL"),
        ("nodeAgent", "NODE_AGENT_MODEL"),
        ("merger", "MERGER_MODEL"),
    ] {
        if let Ok(val) = std::env::var(env_var) {
            if !val.trim().is_empty() {
                env_overrides.insert(role_name.into(), val);
            }
        }
    }

    for (role_name, role) in [
        ("planner", PiRole::Planner),
        ("nodeAgent", PiRole::NodeAgent),
        ("merger", PiRole::Merger),
    ] {
        if let Ok(value) = std::env::var(role.thinking_env_var()) {
            if !value.trim().is_empty() {
                env_overrides.insert(format!("{role_name}Thinking"), value);
            }
        }
    }

    let (conversations, unavailable_conversation_ids) = if include_conversations {
        match crate::store::conversation_summaries(&root.join("events.sqlite")) {
            Ok(catalog) => (Some(catalog.conversations), catalog.unavailable_run_ids),
            Err(error) => {
                // A display projection is not a prerequisite for settings or
                // startup. Omit it (not an authoritative empty list) on failure.
                eprintln!("[Pi^n] Sidebar metadata unavailable: {error}");
                (None, Vec::new())
            }
        }
    } else {
        (None, Vec::new())
    };
    let host_preflight = include_conversations.then(crate::native::host_preflight);
    Ok(Bootstrap {
        supports_ambient_hooks: true,
        hide_compile_mode,
        snapshot,
        config,
        runs,
        conversations,
        unavailable_conversation_ids,
        data_path: crate::native::host_path(&root).to_string_lossy().into(),
        repository_info,
        effective_role_models,
        env_overrides,
        host_preflight,
    })
}

fn service_data_root(service: &Arc<Service>) -> Result<PathBuf, String> {
    if let Some(root) = known_service_root(service) {
        return Ok(root);
    }
    // Test-created Services do not always go through the server bootstrap,
    // where the root is memoized. Keep the fallback for those callers, but do
    // not use it on the hot path: a historical read must not wait for a busy
    // Runtime projection lock in production.
    service
        .runtime
        .lock()
        .map(|runtime| runtime.root.clone())
        .map_err(|error| error.to_string())
}

fn durable_snapshot_metadata(
    run_id: &str,
    service: &Arc<Service>,
) -> ApiResult<serde_json::Value> {
    let root = service_data_root(service).map_err(ApiError::internal)?;
    let store = history_reader(&root).map_err(ApiError::internal)?;
    let state = run_queries::projection(service, &store, run_id)?;
    snapshot_metadata(&state).map_err(ApiError::internal)
}

#[cfg(test)]
fn snapshot(service: &Arc<Service>) -> Result<Snapshot, String> {
    scoped_snapshot(service, None).map_err(Into::into)
}

fn scoped_snapshot(service: &Arc<Service>, requested: Option<&str>) -> ApiResult<Snapshot> {
    let runtime = service.runtime.lock()?;
    if requested.is_some_and(|id| runtime.state.run_id != id) {
        return Err(ApiError::lookup_busy());
    }
    Ok(runtime.state.clone())
}

fn history(run_id: String, service: &Arc<Service>) -> ApiResult<Snapshot> {
    // Historical replay is a read-only SQLite operation. Do not keep the
    // Run's projection mutex across it: a long event log or checkpoint replay
    // used to block settings, snapshot polling and other foreground requests
    // until the 15-second browser deadline expired.
    let root = service_data_root(service).map_err(ApiError::internal)?;
    let store = history_reader(&root).map_err(ApiError::internal)?;
    run_queries::load(&store, &run_id)
}

fn load_run(run_id: String, service: &Arc<Service>) -> ApiResult<Snapshot> {
    let busy = || ApiError::conflict("Wait for the current operation to finish before switching runs");
    if service.driving.load(Ordering::SeqCst) || service.planning.load(Ordering::SeqCst) {
        return Err(busy());
    }
    let (snapshot, root, fence) = {
        let mut runtime = service.runtime.lock()?;
        if service.driving.load(Ordering::SeqCst) || service.planning.load(Ordering::SeqCst) {
            return Err(busy());
        }
        #[cfg(not(feature = "fixture"))]
        crate::engine::invalidate_warm_node();
        let snapshot = runtime.load_run(&run_id).map_err(ApiError::internal)?;
        #[cfg(not(feature = "fixture"))]
        runtime.warm_completed_serial_node();
        let fence = crate::file_changes::capture_warm_fence(&snapshot, None).ok();
        (snapshot, runtime.root.clone(), fence)
    };
    if let Some(fence) = fence {
        if let Ok(reader) = history_reader(&root) {
            crate::file_changes::warm_scoped_changes(&snapshot, &reader, Some(&root), None, &fence);
        }
    }
    Ok(snapshot)
}

pub(crate) fn decode_base64(input: &str) -> Option<Vec<u8>> {
    crate::codec::decode_base64(input, false, usize::MAX).ok()
}

pub(crate) type PlanningResult = Result<Snapshot, (ApiError, Option<Box<PlanningSummary>>)>;

/// Reclaim a Run's temporary source snapshot once nothing needs it. Takes the
/// per-source lock and re-checks under it: a concurrent dispatch may have
/// materialized a new snapshot while this caller was finishing. Retained
/// results can still release unreachable objects and obsolete views.
fn reclaim_source_snapshot(service: &Arc<Service>, repository: &std::path::Path) {
    let result = (|| -> Result<(), String> {
        let lock = source_lock(repository)?;
        let _guard = lock.lock().map_err(|error| error.to_string())?;
        let candidate = {
            let runtime = service.runtime.lock().map_err(|error| error.to_string())?;
            if !runtime.is_serial() && runtime.state.phase == "completed" {
                Some((
                    runtime.app.clone(),
                    runtime.state.run_id.clone(),
                    runtime.state.published_head.is_some(),
                ))
            } else {
                None
            }
        };
        let Some((app, run_id, has_published_head)) = candidate else {
            return Ok(());
        };
        let reader = app.retention_reader()?;
        if reader.shadow_repo_needed_by_other_run(&run_id, repository)? {
            return Ok(());
        }
        let Some(shadow) = crate::workspace::shadow_repo_if_exists(repository)? else {
            return Ok(());
        };
        if has_published_head && !reader.is_shadow_repo_referenced(&shadow)? {
            crate::workspace::remove_shadow_repo_if(repository, |path| {
                Ok(!reader.is_shadow_repo_referenced(path)?)
            })?;
        } else {
            crate::workspace::prune_shadow_unreachable_for_source_with_retention(
                &shadow,
                Some(repository),
                || {
                    if reader.shadow_repo_needed_by_other_run(&run_id, repository)? {
                        return Ok(None);
                    }
                    let (protected, retained_views) =
                        crate::cleanup::shadow_retention_for_repository(
                            &reader,
                            "",
                            Some(repository),
                        )?;
                    Ok(Some((protected, Some(retained_views))))
                },
            )?;
        }
        Ok(())
    })();
    if let Err(error) = result {
        eprintln!("[Pi^n] Cannot reclaim source snapshot: {error}");
    }
}

#[path = "publication_driver.rs"]
mod publication_driver;

fn detect_repository(
    path: Option<String>,
) -> Result<Option<crate::workspace::WorkspaceDirectory>, String> {
    // Keep the existing command name for clients; this only inspects a folder.
    crate::workspace::inspect_directory(path.as_deref().map(std::path::Path::new))
}

fn argument<T: serde::de::DeserializeOwned>(
    body: &serde_json::Value,
    key: &str,
) -> Result<T, String> {
    serde_json::from_value(body.get(key).cloned().unwrap_or(serde_json::Value::Null))
        .map_err(|error| format!("Invalid {key}: {error}"))
}

fn get_merger_prompt(
    body: &serde_json::Value,
    service: &Arc<Service>,
) -> ApiResult<serde_json::Value> {
    const MAX_MERGER_PROMPT_BYTES: u64 = 2 * 1024 * 1024;

    let run_id: String = argument(body, "runId")?;
    let execution_id: String = argument(body, "executionId")?;
    if execution_id.is_empty()
        || execution_id.contains('/')
        || execution_id.contains('\\')
        || execution_id == "."
        || execution_id == ".."
    {
        return Err("Invalid merger execution ID".into());
    }
    let (mergers_root, fallback_prompt) = {
        let runtime = service.runtime.lock()?;
        if runtime.state.run_id != run_id {
            return Err(ApiError::conflict("Run does not match service"));
        }
        let merger = runtime
            .state
            .mergers
            .iter()
            .find(|m| m.id == execution_id)
            .ok_or_else(|| ApiError::missing("Merger execution not found in run"))?;
        let target_node_name = merger.node.strip_prefix("merge:").unwrap_or(&merger.node);
        let target_task = if merger.node == "merger" {
            publication_driver::merger_query_at_start(&runtime.state, &merger.id)
        } else {
            runtime
                .state
                .graph
                .nodes
                .iter()
                .find(|n| n.id == target_node_name)
                .map(|n| n.task.clone())
                .unwrap_or_else(|| runtime.state.original_goal.clone())
        };
        let fallback = crate::graph_merge::merger_prompt(
            &target_task,
            crate::graph_merge::MergerConflicts::GIT,
        );
        (runtime.root.join("mergers"), fallback)
    };
    let prompt_path = mergers_root.join(&execution_id).join("system-prompt.md");
    if mergers_root.is_dir() {
        if let Some(real_path) =
            crate::path_safety::real_child_path(&mergers_root, &prompt_path, true)?
        {
            let mut options = fs::OpenOptions::new();
            options.read(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.custom_flags(libc::O_NOFOLLOW);
            }
            match options.open(&real_path) {
                Ok(file) => {
                    let metadata = file.metadata().map_err(ApiError::internal)?;
                    if metadata.is_file() {
                        use std::io::Read;
                        let mut buf = Vec::new();
                        file.take(MAX_MERGER_PROMPT_BYTES + 1)
                            .read_to_end(&mut buf)
                            .map_err(ApiError::internal)?;
                        if buf.len() as u64 > MAX_MERGER_PROMPT_BYTES {
                            return Err("Merger system prompt exceeds maximum allowed size".into());
                        }
                        let content = String::from_utf8(buf).map_err(ApiError::internal)?;
                        return Ok(serde_json::json!({
                            "runId": run_id,
                            "executionId": execution_id,
                            "prompt": content,
                        }));
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(ApiError::internal(e)),
            }
        }
    }
    Ok(serde_json::json!({
        "runId": run_id,
        "executionId": execution_id,
        "prompt": fallback_prompt,
    }))
}

pub fn dispatch(service: &Arc<Service>, command: &str, body: serde_json::Value) -> ApiResult<serde_json::Value> {
    commands::lookup(command)?.dispatch(service, body)
}

fn repository_status(repository: String) -> Result<serde_json::Value, String> {
    let path = std::path::Path::new(&repository);
    let error = crate::workspace::validate_binding(path).err();
    let valid = error.is_none();
    // Keep sizeLimitExceeded false for legacy clients. Capacity is a property
    // of a private checkout destination, not of the source binding.
    // Only missing directories may be forgotten automatically.
    let missing = path.is_absolute()
        && path
            .metadata()
            .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound);
    Ok(serde_json::json!({
        "repository": repository, "valid": valid, "missing": missing,
        "directOnly": valid && crate::workspace::direct_only(path),
        "error": error, "sizeLimitExceeded": false,
    }))
}

fn active_planning_service(primary: &Arc<Service>) -> ApiResult<Arc<Service>> {
    let root = service_data_root(primary).map_err(ApiError::internal)?;
    let mut planners = live_services(&root)?.into_iter()
        .filter(|child| !Arc::ptr_eq(child, primary) && child.planning.load(Ordering::SeqCst));
    let first = if primary.planning.load(Ordering::SeqCst) {
        Some(primary.clone())
    } else {
        planners.next()
    };
    let first = first.ok_or_else(ApiError::planner_inactive)?;
    if planners.next().is_some() {
        return Err(ApiError::conflict("Multiple Planners are running; provide a Run ID"));
    }
    Ok(first)
}

fn latest_service(primary: &Arc<Service>) -> ApiResult<Arc<Service>> {
    let root = service_data_root(primary).map_err(ApiError::internal)?;
    let latest = history_reader(&root)
        .and_then(|reader| reader.selected_run()).map_err(ApiError::internal)?;
    if let Some(id) = latest {
        service_for_run(primary, &id, false)
    } else {
        Ok(primary.clone())
    }
}

#[cfg(test)]
fn api_service(primary: &Arc<Service>, command: &str, body: &serde_json::Value) -> ApiResult<Arc<Service>> {
    commands::lookup(command)?.service(primary, body)
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ServerOptions {
    pub emit_ready: bool,
    pub shutdown_on_stdin_eof: bool,
    pub allow_desktop_origins: bool,
}

impl ServerOptions {
    pub fn desktop_sidecar() -> Self {
        Self {
            emit_ready: true,
            shutdown_on_stdin_eof: true,
            allow_desktop_origins: true,
        }
    }

    pub fn from_env() -> Self {
        let desktop = env_flag("PI_N_DESKTOP_SIDECAR");
        Self {
            emit_ready: desktop || env_flag("PI_N_READY_PROTOCOL"),
            shutdown_on_stdin_eof: desktop || env_flag("PI_N_SHUTDOWN_ON_STDIN_EOF"),
            allow_desktop_origins: desktop,
        }
    }
}

fn env_flag(name: &str) -> bool {
    std::env::var(name).is_ok_and(|value| {
        let trimmed = value.trim();
        trimmed == "1" || trimmed.eq_ignore_ascii_case("true")
    })
}

fn bound_server_port(server: &tiny_http::Server) -> Result<u16, String> {
    server
        .server_addr()
        .to_ip()
        .map(|addr| addr.port())
        .filter(|&port| port != 0)
        .ok_or_else(|| "Cannot determine bound HTTP listener port".into())
}

fn format_ready_line(port: u16, data_dir: &std::path::Path) -> String {
    serde_json::json!({
        "type": "pi_n_ready",
        "port": port,
        "dataDir": crate::native::host_path(data_dir).to_string_lossy(),
    })
    .to_string()
}

fn is_stdin_shutdown_command(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.eq_ignore_ascii_case("shutdown") {
        return true;
    }
    serde_json::from_str::<serde_json::Value>(trimmed)
        .ok()
        .is_some_and(|value| {
            value
                .get("type")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|kind| kind.eq_ignore_ascii_case("shutdown"))
                || value
                    .get("command")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|cmd| cmd.eq_ignore_ascii_case("shutdown"))
        })
}

fn watch_stdin_for_shutdown<R: BufRead>(mut reader: R) {
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {
                if is_stdin_shutdown_command(&line) {
                    break;
                }
            }
            Err(_) => break,
        }
    }
}

/// Preload only an explicitly configured project. Repository discovery/status
/// and large snapshot serialization are not prerequisites for warming engines.
#[cfg(any(not(feature = "fixture"), test))]
fn configured_prewarm_config(runtime: &Runtime) -> Option<Config> {
    let saved = runtime.app.settings.load_settings().ok().flatten();
    if saved.as_ref().is_some_and(|s| s.hide_compile_mode) {
        return None;
    }
    saved.map(|s| s.config)
        .or_else(|| runtime.state.config.clone())
        .filter(|config| crate::runtime::validate_run_settings(config).is_ok())
        .filter(|config| !config.repository.trim().is_empty())
}

#[cfg(not(feature = "fixture"))]
fn warm_selected_engines(service: &Arc<Service>) {
    crate::provider_auth::warm();
    let config = {
        let Ok(runtime) = service.runtime.lock() else {
            return;
        };
        let config = configured_prewarm_config(&runtime);
        runtime.warm_completed_serial_node();
        config
    };
    if let Some(config) = config {
        crate::engine::warm_planning_engines(config);
    }
}

#[cfg(not(feature = "fixture"))]
fn warm_selected_engines_on_startup(service: &Arc<Service>, stop: &AtomicBool) {
    // Reserve before sleeping or reading config: a save during either gap
    // supersedes this producer, including roles it has not submitted yet.
    let ticket = crate::engine::begin_planning_prewarm();
    // Start just the project-neutral Direct worker at port bind. Stagger the
    // credential and project workers to keep bootstrap CPU contention low.
    if stop.load(Ordering::SeqCst) {
        return;
    }
    crate::engine::warm_direct();
    for _ in 0..3 {
        if stop.load(Ordering::SeqCst) {
            return;
        }
        thread::sleep(std::time::Duration::from_millis(50));
    }
    if stop.load(Ordering::SeqCst) {
        return;
    }
    crate::provider_auth::warm();
    let config = {
        let Ok(runtime) = service.runtime.lock() else {
            return;
        };
        let config = configured_prewarm_config(&runtime);
        runtime.warm_completed_serial_node();
        config
    };
    if let Some(config) = config {
        crate::engine::warm_planning_engines_staggered(
            config,
            ticket,
            std::time::Duration::from_millis(200),
            std::time::Duration::from_millis(150),
        );
    }
}

pub fn run() -> Result<(), String> {
    run_with_options(ServerOptions::from_env())
}

pub fn run_with_options(options: ServerOptions) -> Result<(), String> {
    use tiny_http::Server;
    load_env_file();
    let configured_root = crate::workspace::data_root();
    // Resolve format admission and directory ownership before reading config,
    // replacing adapters, or recovering any persisted session/workspace.
    let lazy_primary = std::env::var_os("PI_N_DEV_LAZY_PRIMARY").is_some();
    let directory = crate::startup::select(&configured_root)?;
    // Recovery and every later path (including child engines) must already
    // observe the selected root, rather than the incompatible configured one.
    std::env::set_var("PI_N_DATA_DIR", &directory.root);
    let runtime = directory.open(!lazy_primary)?;
    #[cfg(not(feature = "fixture"))]
    crate::engine::set_compile_prewarm_enabled(!runtime.app.settings.load_settings()
        .ok().flatten().is_some_and(|s| s.hide_compile_mode));
    let root = runtime.root.clone();
    let extension = root.join("pi-n-planner.ts");
    // Format refusal precedes replacement of any persisted adapter resource.
    fs::write(&extension, include_str!("../resources/planner.ts"))
        .map_err(|error| error.to_string())?;
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension,
    });
    register_primary(&service)?;
    crate::engine::register_cache_usage(record_cache_warming);
    #[cfg(not(feature = "fixture"))]
    crate::native::check_retired_leases(&root)?;
    recover_plannings(&service)?;
    // Enqueue pending cleanup metadata synchronously before binding, and run
    // actual directory deletions in the background cleanup thread after bind.
    enqueue_recovered_cleanup_tasks(&service)?;
    let requested_port: u16 = std::env::var("PI_N_PORT")
        .unwrap_or_else(|_| "1421".into())
        .parse()
        .map_err(|_| "Invalid PI_N_PORT")?;
    let server =
        Arc::new(Server::http(("127.0.0.1", requested_port)).map_err(|error| error.to_string())?);
    let bound_port = bound_server_port(&server)?;
    let _bound_port_guard = BoundPortGuard::set(bound_port);
    if root.join("ambient-hooks.sqlite").is_file() {
        if let Err(error) = ambient_hooks::restore(&root, bound_port) {
            eprintln!("Cannot restore project Hooks: {error}");
        }
    }
    // The desktop shell owns its own switch. Never hold a second assertion
    // in its sidecar, even if the parent inherited the standalone opt-in.
    let _keep_awake = if !options.allow_desktop_origins && env_flag("PI_N_KEEP_AWAKE") {
        pi_n_host::keep_awake::Guard::acquire()
            .map_err(|error| eprintln!("[Pi^n] Cannot keep the display awake: {error}"))
            .ok()
    } else {
        None
    };
    #[cfg(unix)]
    let mut signals = {
        let mut list = vec![signal_hook::consts::SIGINT, signal_hook::consts::SIGTERM];
        // Handle SIGHUP (terminal closed on macOS/Linux) so owned background
        // Node/Pi process groups are terminated instead of orphaned, while
        // preserving nohup's SIG_IGN when intentionally detached.
        let hup_ignored = unsafe {
            let mut action: libc::sigaction = std::mem::zeroed();
            libc::sigaction(libc::SIGHUP, std::ptr::null(), &mut action) == 0
                && action.sa_sigaction == libc::SIG_IGN
        };
        if !hup_ignored {
            list.push(signal_hook::consts::SIGHUP);
        }
        signal_hook::iterator::Signals::new(list).map_err(|error| error.to_string())?
    };
    #[cfg(windows)]
    let shutdown_requested = {
        // signal-hook's iterator module is Unix-only; its flag API supports
        // the Windows CRT SIGINT handler without doing work in the handler.
        let requested = Arc::new(AtomicBool::new(false));
        signal_hook::flag::register(signal_hook::consts::SIGINT, requested.clone())
            .map_err(|error| error.to_string())?;
        requested
    };
    let cleanup_stopped = Arc::new(AtomicBool::new(false));
    ambient_hooks::watch(&service, &root, bound_port, cleanup_stopped.clone())?;
    let cleanup_stop = cleanup_stopped.clone();
    let cleanup_service = Arc::downgrade(&service);
    thread::spawn(move || {
        const ORPHAN_SWEEP_INTERVAL: std::time::Duration = std::time::Duration::from_secs(10 * 60);
        let mut delay = std::time::Duration::from_millis(500);
        let mut last_orphan_sweep: Option<std::time::Instant> = None;
        while !cleanup_stop.load(Ordering::SeqCst) {
            crate::cleanup::detached::wait_for_work(delay);
            if cleanup_stop.load(Ordering::SeqCst) {
                return;
            }
            delay = std::time::Duration::from_secs(30);
            if let Some(service) = cleanup_service.upgrade() {
                crate::engine::reap_idle_lingering();
                crate::process_control::reap_session_writers();
                let run_orphan_sweep = last_orphan_sweep
                    .is_none_or(|prev| prev.elapsed() >= ORPHAN_SWEEP_INTERVAL);
                if run_orphan_sweep {
                    last_orphan_sweep = Some(std::time::Instant::now());
                }
                if let Err(error) = retry_cleanup_tasks_with_gc(&service, run_orphan_sweep) {
                    eprintln!("[Pi^n] Cleanup retry failed: {error}");
                }
            } else {
                break;
            }
        }
    });
    let (shutdown_tx, shutdown_rx) = std::sync::mpsc::channel::<&'static str>();
    {
        let signal_tx = shutdown_tx.clone();
        thread::Builder::new()
            .name("pi-n-signal-watcher".into())
            .spawn(move || {
                #[cfg(unix)]
                let stop = signals.forever().next().is_some();
                #[cfg(windows)]
                let stop = {
                    while !shutdown_requested.load(Ordering::SeqCst) {
                        thread::sleep(std::time::Duration::from_millis(50));
                    }
                    true
                };
                if stop {
                    let _ = signal_tx.send("signal");
                }
            })
            .map_err(|error| error.to_string())?;
    }
    if options.shutdown_on_stdin_eof {
        let stdin_tx = shutdown_tx.clone();
        thread::Builder::new()
            .name("pi-n-stdin-shutdown".into())
            .spawn(move || {
                watch_stdin_for_shutdown(BufReader::new(std::io::stdin()));
                let _ = stdin_tx.send("stdin");
            })
            .map_err(|error| error.to_string())?;
    }
    drop(shutdown_tx);
    let shutdown_service = service.clone();
    let shutdown_server = server.clone();
    let shutdown_root = root.clone();
    #[cfg(not(feature = "fixture"))]
    let warm_stop = cleanup_stopped.clone();
    let shutdown_handle = thread::Builder::new()
        .name("pi-n-shutdown".into())
        .spawn(move || {
            if shutdown_rx.recv().is_ok() {
                cleanup_stopped.store(true, Ordering::SeqCst);
                crate::cleanup::detached::wake_worker();
                crate::provider_auth::begin_shutdown();
                crate::native::begin_shutdown();
                #[cfg(not(feature = "fixture"))]
                crate::engine::stop_prewarm();
                crate::engine::stop_lingering();
                // Terminate child processes FIRST so any thread holding a
                // runtime lock while waiting on a subprocess unblocks promptly,
                // and never block shutdown indefinitely on a wedged mutex.
                ambient_hooks::shutdown(&shutdown_root);
                crate::engine::terminate_all();
                close_all_sse_subscribers();
                terminal::shutdown();
                // Collect primary and all active child Run services, then pause
                // or fail in-flight publications with a bounded lock wait.
                let mut services_to_pause: Vec<Arc<Service>> = vec![shutdown_service.clone()];
                if let Ok(live) = live_services(&shutdown_root) {
                    services_to_pause.extend(live.into_iter().filter(|s| !Arc::ptr_eq(s, &shutdown_service)));
                }
                for svc in services_to_pause {
                    let deadline =
                        std::time::Instant::now() + std::time::Duration::from_millis(300);
                    loop {
                        match svc.runtime.try_lock() {
                            Ok(mut runtime) => {
                                if matches!(
                                    runtime.state.phase.as_str(),
                                    "publishing" | "merging"
                                ) {
                                    let _ = runtime.emit(EventKind::PublicationFailed {
                                        error: "Backend stopped during publication; inspect and retry publication."
                                            .into(),
                                    });
                                } else if runtime.state.approved
                                    && (runtime.active() || runtime.state.scheduling_in_progress())
                                {
                                    let _ = runtime.interrupt_scheduling();
                                }
                                break;
                            }
                            Err(std::sync::TryLockError::WouldBlock) => {
                                if std::time::Instant::now() >= deadline {
                                    break;
                                }
                                thread::sleep(std::time::Duration::from_millis(10));
                            }
                            Err(std::sync::TryLockError::Poisoned(_)) => break,
                        }
                    }
                }
                crate::native::shutdown_runtime();
                crate::provider_auth::shutdown();
                shutdown_server.unblock();
            }
        })
        .map_err(|error| error.to_string())?;
    let web_root = crate::native::installation_root().join("dist");
    // Bounded workers keep slow HTTP clients from creating an unbounded number
    // of OS threads; catch_unwind ensures a request panic never kills a worker.
    let (tx, rx) = std::sync::mpsc::sync_channel::<tiny_http::Request>(128);
    let rx = Arc::new(Mutex::new(rx));
    for _ in 0..32 {
        let rx = rx.clone();
        let service = service.clone();
        let web_root = web_root.clone();
        let allow_desktop_origins = options.allow_desktop_origins;
        thread::spawn(move || loop {
            let next = rx.lock().unwrap_or_else(|e| e.into_inner()).recv();
            match next {
                Ok(request) => {
                    if let Err(payload) =
                        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            handle_http_request_with_options(
                                request,
                                &service,
                                &web_root,
                                bound_port,
                                allow_desktop_origins,
                            )
                        }))
                    {
                        let msg = payload
                            .downcast_ref::<&str>()
                            .copied()
                            .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
                            .unwrap_or("unknown panic");
                        eprintln!("[Pi^n] HTTP worker caught panic: {msg}");
                    }
                }
                Err(_) => break,
            }
        });
    }
    // Dev uses Vite's frontend URL; do not invite users into stale dist assets.
    if std::env::var_os("PI_N_DEV_HIDE_BACKEND_URL").is_none() {
        eprintln!(
            "Pi^n backend: http://127.0.0.1:{bound_port} (data: {})",
            root.display()
        );
    }
    if options.emit_ready || requested_port == 0 {
        let ready_line = format_ready_line(bound_port, &root);
        let mut stdout = std::io::stdout().lock();
        writeln!(stdout, "{ready_line}")
            .and_then(|()| stdout.flush())
            .map_err(|error| format!("Cannot emit backend readiness line: {error}"))?;
    }
    // Warm the sidebar independently of engines. This read-only connection never
    // holds a runtime lock or loads full histories, and the cache is invalidated by
    // SQLite commits (including writes made by other Run services).
    let catalog_path = root.join("events.sqlite");
    if let Err(error) = thread::Builder::new()
        .name("sidebar-prewarm".into())
        .spawn(move || {
            if let Err(error) = crate::store::conversation_summaries(&catalog_path) {
                eprintln!("[Pi^n] Sidebar prewarm unavailable: {error}");
            }
        })
    {
        eprintln!("[Pi^n] Cannot start sidebar prewarm: {error}");
    }
    // HTTP workers and shutdown handling are ready before any speculative work.
    // Do not scan the installation cwd or serialize history just to choose a warm key.
    #[cfg(not(feature = "fixture"))]
    {
        let warm_service = Arc::downgrade(&service);
        thread::spawn(move || {
            if let Some(service) = warm_service.upgrade() {
                warm_selected_engines_on_startup(&service, &warm_stop);
            }
        });
    }
    for request in server.incoming_requests() {
        match tx.try_send(request) {
            Ok(()) => {}
            Err(std::sync::mpsc::TrySendError::Full(request)) => {
                respond_closed(
                    request,
                    503,
                    &[("Content-Type", "text/plain; charset=utf-8")],
                    b"Server busy",
                );
            }
            Err(std::sync::mpsc::TrySendError::Disconnected(_)) => break,
        }
    }
    drop(tx);
    let _ = shutdown_handle.join();
    Ok(())
}

#[cfg(test)]
#[path = "http_file_tests.rs"]
mod http_file_tests;
#[cfg(test)]
#[path = "sse_http_tests.rs"]
mod sse_http_tests;

#[cfg(test)]
mod batch_source_materializer_tests {
    use super::BatchSourceMaterializer;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Barrier,
    };
    use std::thread;

    #[test]
    fn shares_single_collection_across_sibling_workers_on_success() {
        let materializer = Arc::new(BatchSourceMaterializer::new());
        let calls = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(Barrier::new(4));
        let mut handles = Vec::new();
        for _ in 0..4 {
            let materializer = materializer.clone();
            let calls = calls.clone();
            let barrier = barrier.clone();
            handles.push(thread::spawn(move || {
                barrier.wait();
                materializer.run(|| {
                    calls.fetch_add(1, Ordering::SeqCst);
                    thread::sleep(std::time::Duration::from_millis(20));
                    Ok("abc123".to_string())
                })
            }));
        }
        let outcomes: Vec<_> = handles
            .into_iter()
            .map(|h| h.join().unwrap().unwrap())
            .collect();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(outcomes.iter().all(|(head, _)| head == "abc123"));
        assert_eq!(outcomes.iter().filter(|(_, leader)| *leader).count(), 1);
    }

    #[test]
    fn propagates_failure_to_all_siblings_without_retrying_per_worker() {
        let materializer = Arc::new(BatchSourceMaterializer::new());
        let calls = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(Barrier::new(4));
        let mut handles = Vec::new();
        for _ in 0..4 {
            let materializer = materializer.clone();
            let calls = calls.clone();
            let barrier = barrier.clone();
            handles.push(thread::spawn(move || {
                barrier.wait();
                materializer.run(|| {
                    calls.fetch_add(1, Ordering::SeqCst);
                    thread::sleep(std::time::Duration::from_millis(20));
                    Err("Source changed while copying project Git (a.txt modified)".into())
                })
            }));
        }
        let errors: Vec<_> = handles
            .into_iter()
            .map(|h| h.join().unwrap().unwrap_err())
            .collect();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(errors
            .iter()
            .all(|e| e.contains("Source changed while copying project Git (a.txt modified)")));
    }

    #[test]
    fn trim_incomplete_utf8_tail_preserves_valid_bytes_and_trims_trailing_partial_after_invalid() {
        use super::trim_incomplete_utf8_tail;
        // Valid UTF-8 is untouched.
        assert_eq!(trim_incomplete_utf8_tail("hello中".as_bytes()), "hello中".len());
        // Interior invalid byte followed by valid ASCII and an incomplete 3-byte UTF-8 prefix:
        // must keep `a` and trim only the trailing incomplete prefix `[0xE4, 0xB8]`.
        let with_ascii = [0xFF, b'x', b'a', 0xE4, 0xB8];
        assert_eq!(trim_incomplete_utf8_tail(&with_ascii), 3);
        // Invalid byte immediately before an incomplete UTF-8 prefix: must still trim the prefix.
        let adjacent_invalid = [0xFF, 0xFF, 0xE4, 0xB8];
        assert_eq!(trim_incomplete_utf8_tail(&adjacent_invalid), 2);
        // Complete multi-byte char after an interior invalid byte: nothing trimmed.
        let complete_tail = [0xFF, b'a', 0xE4, 0xB8, 0xAD];
        assert_eq!(trim_incomplete_utf8_tail(&complete_tail), complete_tail.len());
    }

    #[test]
    fn read_json_request_body_reports_size_limit_even_across_multibyte_utf8_boundary() {
        use super::read_json_request_body;
        // Place a 3-byte UTF-8 char so `max_bytes + 1` splits it mid-codepoint.
        let payload = format!("{{\"text\":\"{}\"}}", "中".repeat(10));
        let max_bytes = 11; // `{"text":"` is 9 bytes; byte 11 splits the first 3-byte `中`.
        let (_, res) = read_json_request_body(payload.as_bytes(), max_bytes);
        assert_eq!(res.unwrap_err(), "Request too large");
        let (_, ok) = read_json_request_body(payload.as_bytes(), payload.len());
        assert_eq!(ok.unwrap()["text"], "中".repeat(10));
    }
}
