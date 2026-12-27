//! Import an immutable Pi checkpoint as a new idle conversation. The
//! source graph, workers, worktrees and file-change evidence stay with its Run.
use super::*;
use crate::session_branch::conversation::{parse_prefix, Checkpoint, Destination};
use crate::store::truncate_summary_title;

#[cfg(test)]
mod tests;

pub(super) fn create(
    service: &Arc<Service>,
    run: String,
    checkpoint: Option<Checkpoint>,
    mode: Option<String>,
    receipt: Option<&mut api_transport::ReceiptGuard>,
) -> ApiResult<Snapshot> {
    let mode = resolve_plan_mode(mode.as_deref()).map_err(ApiError::invalid)?;
    let construction = construction_gate(service)?;
    let _construction = construction
        .try_read()
        .map_err(|_| ApiError::conflict("Workspace is busy"))?;
    let runtime = service.runtime.lock()?;
    if runtime.state.run_id != run || run.is_empty() {
        return Err(ApiError::run_not_found());
    }
    import_admitted(&runtime, checkpoint.as_ref(), mode, receipt).map_err(ApiError::conflict)
}

#[cfg(test)]
fn import(runtime: &Runtime, checkpoint: Option<&Checkpoint>, mode: &str) -> Result<Snapshot, String> {
    import_admitted(runtime, checkpoint, mode, None)
}

fn import_admitted(
    runtime: &Runtime,
    checkpoint: Option<&Checkpoint>,
    mode: &str,
    receipt: Option<&mut api_transport::ReceiptGuard>,
) -> Result<Snapshot, String> {
    if !runtime.is_serial() {
        return Err("Only Direct conversations can be branched".into());
    }
    let planner = mode == "graph";
    let state = &runtime.state;
    let root = &runtime.root;
    let mut config = state
        .effective_config()
        .ok_or("Missing conversation configuration")?;
    let gate = runtime.app.binding_gate(&config.repository)?;
    let _binding = gate
        .try_read()
        .map_err(|_| "Project removal in progress; retry the operation")?;
    let cwd = crate::runtime::resolve_repository(root, &config)?;
    // Keep the source project and model choices, but honor current Compile
    // permissions and isolation settings, not a possibly stale Direct snapshot.
    if planner {
        if let Some(saved) = runtime.store.settings()? {
            config = Config {
                repository: config.repository,
                model: config.model,
                thinking_level: config.thinking_level,
                role_models: config.role_models,
                ..saved.config
            };
        }
    }
    config.environment = None;
    let mut goal = state.original_goal.clone();
    let binding = session_export::main_session(root, state)?
        .ok_or("There is no completed reply to branch from yet")?;
    let writer = binding
        .writer
        .filter(|e| state.nodes.contains_key(&e.node))
        .ok_or("Missing Direct conversation")?;
    if let Some(id) = checkpoint.and_then(|point| point.execution_id.as_deref()) {
        // A checkpoint can narrow the active conversation, never select a
        // different file. parse_prefix still requires an active reply there.
        if state.superseded_execution_ids.iter().any(|old| old == id)
            || !state
                .executions
                .iter()
                .any(|e| e.id == id && e.node == writer.node && e.session_id == writer.session_id)
        {
            return Err("This reply is no longer on the active conversation branch".into());
        }
    }
    let session = binding.id;
    let access = crate::process_control::session_access(session)?;
    let _session = access
        .try_lock()
        .map_err(|_| "Pi session is busy; try again after setup finishes")?;
    let mut ancestors = &[][..];
    let mut title = state.original_goal.as_str();
    for event in &state.events {
        match &event.kind {
            EventKind::ConversationBranched {
                lineage,
                base_title,
                ..
            } => {
                ancestors = lineage;
                title = base_title;
            }
            EventKind::ConversationRenamed { title: renamed } => title = renamed,
            _ => {}
        }
    }
    let (source, mut reader, _) = binding.open(state)?.ok_or("Missing Pi session file")?;
    reader.rewind().map_err(|e| e.to_string())?;
    let mut raw = String::new();
    reader.read_to_string(&mut raw).map_err(|e| e.to_string())?;
    drop(_session);
    let mut prefix = parse_prefix(&raw, &source, session, &state.run_id, checkpoint, ancestors)?;
    let mut fork = Snapshot {
        run_id: Uuid::new_v4().to_string(),
        ..Snapshot::default()
    };
    let id = Uuid::new_v4().to_string();
    // A Direct session belongs to its first execution; a Planner session
    // belongs to the Run itself, even before there is a graph to execute.
    let (bucket, owner) = if planner {
        ("planner-sessions", &fork.run_id)
    } else {
        ("sessions", &id)
    };
    let sessions = root.join(bucket);
    let directory = sessions.join(owner);
    if crate::session_branch::files::directory_exists(&directory)? {
        return Err("Refusing to overwrite a forked conversation".into());
    }
    // Interrupted imports have no Run events yet. Give cleanup ownership
    // to the new UUID before creating the session or copying attachments.
    runtime.store.remember_cleanup_targets(&fork.run_id, &BTreeSet::from([
        crate::cleanup::Target::data(bucket, owner),
        crate::cleanup::Target::data(crate::attachment_inputs::BUCKET, &fork.run_id),
        crate::cleanup::Target::data(crate::attachment_inputs::READ_IMAGE_BUCKET, &fork.run_id),
    ]))?;
    fs::create_dir_all(&sessions).map_err(|e| e.to_string())?;
    fs::create_dir(&directory).map_err(|e| e.to_string())?;
    let fork_id = fork.run_id.clone();
    let result = (|| {
        let rebind = |text: &mut String| {
            crate::attachment_inputs::fork_mentions(root, &state.run_id, &fork.run_id, text)
        };
        rebind(&mut goal)?;
        let mut graph = Graph::default();
        if !planner {
            graph.nodes.push(Node {
                isolated_workspace: None,
                id: "task".into(),
                task: goal.clone(),
            });
        }
        let direct_session = (!planner).then(|| Uuid::new_v4().to_string());
        let history = prefix.save(
            root,
            &directory,
            &source,
            &cwd,
            &fork.run_id,
            direct_session
                .as_deref()
                .map_or(Destination::Planner, Destination::Direct),
            rebind,
        )?;
        let bytes = history.output.len();
        let writer = runtime.app.writer()?;
        crate::attachment_inputs::adopt_for_run(
            root,
            &writer,
            &fork.run_id,
            &[&goal],
        )?;
        let mut events = vec![
            EventKind::Created {
                goal,
                graph,
                config,
                planning_id: None,
                planning: None,
            },
            EventKind::WorkspaceIsolationSelected { isolated: false },
        ];
        if planner && !cfg!(feature = "fixture") {
            events.push(EventKind::EnvironmentPolicyRequested);
        }
        events.push(EventKind::Routed {
            plan_type: mode.into(),
            images: history.images,
        });
        // For Compile, the prefix is read-only history, not a worker or a
        // Planner attempt. The user's next message starts the first turn.
        if let Some(session_id) = direct_session {
            let execution = Execution {
                id: id.clone(),
                node: "task".into(),
                session_id,
                revision: 1,
                attempt: 1,
                worktree: cwd.to_string_lossy().into_owned(),
                workspace_lineage: vec![],
                before: String::new(),
                after: None,
                input: None,
                result: None,
                status: "running".into(),
                output: String::new(),
                output_bytes: 0,
                started_at: now(),
                completed_at: None,
                metrics: None,
                pid: None,
            };
            events.push(EventKind::Approved {
                base: String::new(),
            });
            events.push(EventKind::Started {
                execution,
                message_sequences: Some(vec![]),
                fresh_restart: false,
            });
        }
        events.push(EventKind::Output {
            execution_id: id.clone(),
            text: history.output,
        });
        if !planner {
            events.push(EventKind::Finished {
                execution_id: id.clone(),
                head: String::new(),
                output: String::new(),
                output_bytes: bytes,
                metrics: None,
            });
            events.push(EventKind::Settled);
        }
        events.push(EventKind::ConversationBranched {
            execution_id: id,
            planner_history_bytes: planner.then_some(bytes),
            lineage: prefix.lineage,
            opening_timestamp: history.opening_timestamp,
            base_title: truncate_summary_title(title.trim()),
        });
        for event in &events {
            crate::cleanup::remember_event_with_plan_type(root, &writer, &fork, event, Some(mode))?;
        }
        // One atomic import, not a live dispatch: do not replay tool side effects,
        // baseline captures, notifications or Ambient Hook delivery for old turns.
        if let Some(guard) = receipt {
            guard.commit_snapshot(root, &state.run_id, &fork_id, |receipt| {
                writer.commit_command(&mut fork, events, |_| {}, crate::store::CommitOptions {
                    receipt: Some(receipt), ..Default::default()
                }).map(|_| ()).map_err(ApiError::internal)
            })?;
        } else {
            writer.commit_events(&mut fork, events, |_| {})?;
        }
        // The usual Created observer is intentionally skipped above. Sample
        // the new conversation's Fast default once, after the import commits.
        crate::pi_extensions::initialize_run_speed(&fork.run_id);
        Ok(fork)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(directory);
        for bucket in [
            crate::attachment_inputs::BUCKET,
            crate::attachment_inputs::READ_IMAGE_BUCKET,
        ] {
            let target = root.join(bucket).join(&fork_id);
            if let Ok(Some(path)) = crate::path_safety::real_child_path(root, &target, false) {
                let _ = fs::remove_dir_all(path);
            }
        }
    }
    result
}
