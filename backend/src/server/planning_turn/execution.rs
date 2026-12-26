//! Run Pi against the private draft and stream progress. This stage cannot commit a graph.
use super::*;
mod review;
use std::path::Path;
use std::sync::{RwLock, RwLockWriteGuard};

pub(super) struct Candidate {
    pub graph: Graph,
    pub metrics: Option<PlanningRoleMetrics>,
}

// PlanningStarted can register a writer before the first callback or Pi
// launch. Retire it on every exit, including an unwinding stream callback.
struct PlanningWriter<'a> {
    owner: &'a str,
    planning_id: String,
    root: Option<PathBuf>,
}

impl Drop for PlanningWriter<'_> {
    fn drop(&mut self) {
        crate::file_changes::settle_planning(self.owner, &self.planning_id);
        if let Some(root) = &self.root {
            let _ = crate::file_changes::persist_run(root, self.owner);
        }
    }
}

pub(super) fn execute(
    lifecycle: &Lifecycle,
    turn: &mut Turn,
    callbacks: &mut Callbacks<'_>,
) -> ApiResult<Candidate> {
    let mut writer = PlanningWriter {
        owner: &lifecycle.owner,
        planning_id: turn.running.planning_id.clone(),
        root: None,
    };
    (callbacks.started)(&lifecycle.owner, &turn.running.planning_id);
    lifecycle.check_cancelled()?;
    let route = Route {
        plan_type: turn.input.request.target.mode().into(),
    };
    fs::write(
        turn.directory.join("route.json"),
        serde_json::to_vec_pretty(&route).map_err(ApiError::internal)?,
    )
    .map_err(ApiError::internal)?;
    (callbacks.route)(&route);
    if turn.input.kind == TurnKind::New {
        lifecycle.service.runtime.lock()?.emit(EventKind::Routed {
            plan_type: route.plan_type.clone(),
            images: None,
        })?;
    }
    if route.plan_type == "serial" {
        let goal = &turn.input.request.goal;
        return Ok(Candidate {
            graph: Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "task".into(),
                    task: goal.clone(),
                }],
                edges: Vec::new(),
            },
            metrics: None,
        });
    }
    turn.select_workspace(lifecycle)?;
    writer.root = Some(turn.input.root.clone());
    run_planner(lifecycle, turn, callbacks)
}

fn run_planner(
    lifecycle: &Lifecycle,
    turn: &mut Turn,
    callbacks: &mut Callbacks<'_>,
) -> ApiResult<Candidate> {
    let model = PiModelConfig::resolve(PiRole::Planner, &turn.input.request.config);
    let planner_config = model.effective_config(&turn.input.request.config);
    // The live progress fold reports the model that actually
    // answered, so session details never show an empty model
    // while the turn is still streaming.
    if let Some(role) = turn.running.roles.get_mut("planner") {
        role.model = planner_config.model.clone();
    }
    let mut planner_system_prompt = planner_system_prompt(
        &std::env::var("PLANNER_SYSTEM_PROMPT")
            .unwrap_or_else(|_| PLANNER_PROMPT.trim().to_string()),
        planner_config.post_task_review,
    )?;
    let task = turn.task(lifecycle)?;
    let session = turn.session(lifecycle)?;
    let exchange = review::Exchange::open(&session.graph_path, &turn.running)?;
    if exchange.is_some() {
        planner_system_prompt.push_str(
            "\n\nThis is a post-task review. Call review_goals({}) to read the original requirements. \
             Check the delivered workspace against every item. If something is unmet, use edit_graph \
             to arrange rework. After the last edit, call review_goals with one observation per ID. \
             Cite concrete evidence (file, test result or observed behavior), or explain what could \
             not be verified. A completed node alone is not evidence of success. Do not claim \
             completion while any requirement remains unmet or unverified.",
        );
    }
    let mut output = PlannerOutput::new(turn, &planner_config.model)?;
    let rpc = register_rpc(
        lifecycle,
        &turn.input,
        &session.graph_path,
        callbacks.preview.take(),
    )?;
    let batch_gate = rpc
        .as_ref()
        .map(|guard| guard.mutation_lock.clone())
        .unwrap_or_default();
    let mut tools = PlannerTools {
        lifecycle,
        input: &turn.input,
        graph_path: &session.graph_path,
        rpc,
        batch_gate: &batch_gate,
        fallback_edit: None,
        snapshots: Vec::new(),
    };
    let mut environment = tools.environment()?;
    if !turn.input.legacy_steers.is_empty() {
        environment.push((
            "PI_N_PLANNER_LEGACY_REQUEST",
            turn.directory.join("request.json").to_string_lossy().into_owned(),
        ));
    }
    tools.allow_current_batch()?;
    let extra_args = model
        .thinking
        .as_deref()
        .map(|value| vec!["--thinking", value])
        .unwrap_or_default();
    let planning_id = turn.running.planning_id.clone();
    let start = std::time::Instant::now();
    // From here on even an error cannot prove that Pi did not receive input.
    turn.dispatched = true;
    let result = crate::engine::run_planner_turn(
        PiRequest {
            role: PiRole::Planner,
            config: &planner_config,
            cwd: &turn.input.repository,
            task: crate::engine::PiPrompt {
                text: &task,
                literal_slash: turn.input.request.literal_slash,
            },
            session_dir: &session.directory,
            extension: Some(&lifecycle.service.extension),
            tools: None,
            session_id: Some(&session.id),
            extra_args,
            environment,
            system_prompt: Some(&planner_system_prompt),
            images: turn.input.request.images.as_deref(),
        },
        &planning_id,
        |text| {
            if let Some(text) = review_transcript_line(&text, turn.input.kind == TurnKind::Review) {
                if let Some(event) =
                    output.line(lifecycle, &mut turn.running, &text, callbacks.line)
                {
                    tools.observe(&event);
                }
            }
        },
    );
    // Close admission before inspecting the final graph, including on Pi failure.
    drop(tools);
    let metrics = output.finish(start.elapsed().as_secs_f64())?;
    lifecycle.check_cancelled()?;
    result?;
    if turn.input.kind == TurnKind::Review {
        notify_planning_output(&lifecycle.owner, &turn.running.planning_id);
    }
    let bytes = fs::read(&session.graph_path).map_err(ApiError::internal)?;
    let graph = serde_json::from_slice(&bytes).map_err(ApiError::internal)?;
    if let Some(exchange) = exchange {
        exchange.collect(&graph, &mut turn.running)?;
    }
    fs::write(turn.directory.join("graph.json"), bytes).map_err(ApiError::internal)?;
    Ok(Candidate {
        graph,
        metrics: Some(metrics),
    })
}

fn register_rpc(
    lifecycle: &Lifecycle,
    input: &Admitted,
    graph_path: &Path,
    preview: Option<GraphPreviewCallback>,
) -> ApiResult<Option<PlannerRpcGuard>> {
    let request = &input.request;
    lifecycle.check_cancelled()?;
    #[cfg(all(test, feature = "fixture"))]
    let port = planner_test_server::port(&lifecycle.service)?;
    #[cfg(not(all(test, feature = "fixture")))]
    let port = bound_server_port_value();
    Ok(port
        .map(|port| {
            register_planner_rpc(
                port,
                lifecycle.service.clone(),
                lifecycle.owner.clone(),
                request.target.run_id().map(str::to_owned),
                graph_path.to_owned(),
                request.config.feedback_enabled,
                input.kind == TurnKind::Review,
                preview,
            )
        })
        .transpose()?)
}

struct PlannerTools<'a> {
    lifecycle: &'a Lifecycle,
    input: &'a Admitted,
    graph_path: &'a Path,
    rpc: Option<PlannerRpcGuard>,
    batch_gate: &'a Arc<RwLock<()>>,
    fallback_edit: Option<RwLockWriteGuard<'a, ()>>,
    snapshots: Vec<PathBuf>,
}

impl PlannerTools<'_> {
    fn environment(&self) -> ApiResult<Vec<(&'static str, String)>> {
        let service = &self.lifecycle.service;
        let request = &self.input.request;
        // Use the same live protections as read_graph and edit_graph.
        let unremovable_nodes = request
            .target
            .run_id()
            .and_then(|run_id| {
                let runtime = service.runtime.lock().ok()?;
                (runtime.state.run_id == *run_id).then(|| runtime.planner_unremovable_nodes())
            })
            .unwrap_or_default();
        let mut planner_env = vec![
            ("PI_N_MODE", "planner".into()),
            (
                "PI_N_CONTINUE_INTERRUPTED",
                self.input.continues_context().to_string(),
            ),
            (
                "PI_N_PLANNER_RUN_ID",
                request
                    .target
                    .run_id()
                    .map(str::to_owned)
                    .unwrap_or_default(),
            ),
            ("PI_N_ACTIVE_RUN_ID", self.lifecycle.owner.clone()),
            ("PI_N_GRAPH_PATH", self.graph_path.to_string_lossy().into()),
            (
                "PI_N_COMPILER_PATH",
                std::env::current_exe()
                    .map_err(ApiError::internal)?
                    .to_string_lossy()
                    .into(),
            ),
            (
                "PI_N_UNREMOVABLE_NODES",
                serde_json::to_string(&unremovable_nodes).unwrap_or_else(|_| "[]".into()),
            ),
        ];
        if let Some(guard) = &self.rpc {
            planner_env.push(("PI_N_PLANNER_RPC_URL", guard.url().to_owned()));
            planner_env.push(("PI_N_PLANNER_RPC_TOKEN", guard.token().to_owned()));
        }
        Ok(planner_env)
    }

    // A foreground revision can deliver eligible results while the Planner
    // runs. Share the RPC's draft lock so write-back cannot race an edit
    // that removes or invalidates an input.
    fn allow_current_batch(&self) -> ApiResult<()> {
        if self.input.kind != TurnKind::Revision {
            return Ok(());
        }
        let service = &self.lifecycle.service;
        let continuing = self.input.continuation.is_some();
        if continuing {
            project_planner_graph_preview(service, &self.lifecycle.owner, self.graph_path, false);
        }
        let mut runtime = service.runtime.lock()?;
        if runtime.state.run_id != self.lifecycle.owner {
            return Err(ApiError::conflict("Run changed before Planner launch"));
        }
        if runtime.state.approved
            && (!runtime.state.private_batch.is_empty() || runtime.state.planner_workspaces())
            && (!continuing || runtime.state.preview_graph.is_some())
        {
            runtime.planner_batch_gate = Arc::downgrade(self.batch_gate);
            drop(runtime);
            wake_driver(service);
        }
        Ok(())
    }

    fn observe(&mut self, event: &serde_json::Value) {
        #[cfg(not(feature = "fixture"))]
        if event["type"] == "pi_n_process_started" && self.input.kind != TurnKind::Review {
            crate::engine::warm_source_graph_node(&self.input.request.config);
        }
        let service = &self.lifecycle.service;
        let owner = &self.lifecycle.owner;
        if self.rpc.is_none()
            && self.input.request.target.run_id().is_some()
            && event["type"] == "tool_execution_start"
        {
            // File snapshots are consumed by the native extension. Its provider
            // ID can differ from the unique ID used by the execution log.
            let Some(tool_call_id) = event["piNNativeToolCallId"].as_str()
                .or_else(|| event["toolCallId"].as_str()) else {
                return;
            };
            let snapshot = match event["toolName"].as_str() {
                Some("edit_graph") => {
                    // Hold the same gate from the live snapshot through the preview.
                    self.fallback_edit.get_or_insert_with(|| {
                        self.batch_gate.write().unwrap_or_else(|e| e.into_inner())
                    });
                    write_planner_revision_context(service, owner, self.graph_path, tool_call_id)
                }
                Some("read_graph") => {
                    write_planner_read_snapshot(service, owner, self.graph_path, tool_call_id)
                }
                _ => return,
            };
            match snapshot {
                Ok(path) => self.snapshots.push(path),
                Err(error) => eprintln!("[Pi^n] [Planner] Cannot snapshot runtime state: {error}"),
            }
        }
        if event["type"] == "tool_execution_end" && event["toolName"] == "edit_graph" {
            // RPC edits persist their own previews synchronously.
            if event["isError"] != true
                && !self.rpc.as_ref().is_some_and(|guard| guard.handled_edit())
            {
                project_planner_graph_preview(
                    service,
                    owner,
                    self.graph_path,
                    self.input.kind == TurnKind::Review,
                );
            }
            self.fallback_edit.take();
            wake_driver(service);
        }
    }
}

impl Drop for PlannerTools<'_> {
    fn drop(&mut self) {
        self.fallback_edit.take();
        self.rpc.take();
        // The driver and RPC may still hold leases. Revoke this gate under
        // the same mutex as dispatch before validation or recovery can start.
        if let Ok(mut runtime) = self.lifecycle.service.runtime.lock() {
            if runtime
                .planner_batch_gate
                .ptr_eq(&Arc::downgrade(self.batch_gate))
            {
                runtime.planner_batch_gate = Default::default();
            }
        }
        for path in &self.snapshots {
            let _ = fs::remove_file(path);
        }
    }
}

struct PlannerOutput {
    log: fs::File,
    next_offset: u64,
    error: Option<String>,
    metrics: PlanningRoleMetrics,
}

impl PlannerOutput {
    fn new(turn: &Turn, model: &str) -> ApiResult<Self> {
        // Only the Pi conversation directory is shared across retries.
        let log =
            fs::File::create(turn.directory.join("planner.jsonl")).map_err(ApiError::internal)?;
        crate::file_changes::reset_planning(
            turn.running.run_id.as_deref().unwrap_or_default(),
            &turn.running.planning_id,
        );
        Ok(Self {
            log,
            next_offset: 0,
            error: None,
            metrics: PlanningRoleMetrics {
                model: model.into(),
                ..Default::default()
            },
        })
    }

    fn line(
        &mut self,
        lifecycle: &Lifecycle,
        running: &mut PlanningSummary,
        text: &str,
        on_planner_line: &mut dyn FnMut(&str),
    ) -> Option<serde_json::Value> {
        let service = &lifecycle.service;
        let owner = &lifecycle.owner;
        let planning_id = &running.planning_id;
        let repo_str = running.repository.as_deref().unwrap_or_default();
        let trimmed = text.trim();
        let is_plain_delta = trimmed.contains("\"assistantMessageEvent\"")
            && !trimmed.contains("\"timestamp\"")
            && !trimmed.contains("\"piNReceivedAt\"")
            && !trimmed.contains('\n');
        let parsed_event = if !is_plain_delta
            && !trimmed.is_empty()
            && !trimmed.starts_with("[stderr]")
            && trimmed.starts_with('{')
            && !trimmed.contains('\n')
        {
            serde_json::from_str::<serde_json::Value>(trimmed).ok()
        } else {
            None
        };
        if parsed_event.is_none() && trimmed.contains('\n') {
            for line in text.lines() {
                accumulate_planning_role_line(&mut self.metrics, line);
            }
        }
        match self.log.write_all(text.as_bytes()) {
            Ok(()) => {
                // Commit the user row before recording consumption;
                // a crash must not hide an accepted message.
                let offset = self.error.is_none().then_some(self.next_offset);
                self.next_offset += text.len() as u64;
                if let Some(event) = &parsed_event {
                    observe_planner_steer_value(service, owner, planning_id, event, offset);
                }
                notify_planning_output(owner, planning_id);
            }
            Err(error) => self.error = Some(error.to_string()),
        }
        if text.contains("\"tool") || text.contains("\"pi_n_process") {
            crate::file_changes::update_planning_from_log_chunk(
                owner,
                planning_id,
                repo_str,
                repo_str,
                text,
            );
        }
        on_planner_line(text);
        // Publish live Planner usage at assistant-message
        // and tool boundaries so the session token panel
        // does not wait for the committed turn summary.
        if let Some(event) = &parsed_event {
            accumulate_planning_role_value(&mut self.metrics, event);
            let advanced = running
                .roles
                .get_mut("planner")
                .is_some_and(|role| accumulate_planning_role_value(role, event));
            if advanced {
                if let Ok(mut runtime) = service.runtime.lock() {
                    if runtime.state.run_id == *owner {
                        let _ = runtime.emit(EventKind::PlannerTurnProgress {
                            planning: running.clone(),
                        });
                    }
                }
            }
        }
        parsed_event
    }

    fn finish(mut self, wall_seconds: f64) -> ApiResult<PlanningRoleMetrics> {
        if let Some(error) = self.error {
            return Err(ExecutionFailure::new(
                FailureKind::Persistence,
                format!("Cannot persist planning output: {error}"),
            )
            .into());
        }
        finalize_planning_role_metrics(&mut self.metrics);
        if self.metrics.duration_seconds == 0.0 {
            self.metrics.duration_seconds = wall_seconds;
        }
        Ok(self.metrics)
    }
}
