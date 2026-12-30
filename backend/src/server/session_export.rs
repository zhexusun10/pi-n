//! A sidebar Run can own many Pi sessions. Export only its main conversation:
//! the Planner for a graph, or the current task's shared session for a serial Run.
use super::*;
use crate::session_branch;
use std::{path::Path, process::Command, time::Duration};

pub(super) struct MainSession<'a> {
    pub directory: PathBuf,
    pub id: &'a str,
    pub writer: Option<&'a Execution>,
}

pub(super) fn main_session<'a>(
    root: &Path,
    state: &'a Snapshot,
) -> Result<Option<MainSession<'a>>, String> {
    Uuid::parse_str(&state.run_id).map_err(|_| "Invalid Run ID")?;
    // Export launches from the installation, not the caller's working directory.
    let root = root.canonicalize().map_err(|e| e.to_string())?;
    let Some(task) = state.direct_node() else {
        return Ok(Some(MainSession {
            directory: root.join("planner-sessions").join(&state.run_id),
            id: &state.run_id,
            writer: None,
        }));
    };
    // Pending edits retain exactly one writer, even when all its attempts
    // were superseded. The first attempt still owns the physical file.
    let writer = if state.nodes.is_empty() {
        // Log-only projections can omit the entire node-state map.
        state.latest_attempt(&task.id)
    } else {
        state.node_edit_writer(&task.id)
    };
    let Some(writer) = writer else {
        if state
            .nodes
            .get(&task.id)
            .is_some_and(|node| node.turn.edit_execution_id().is_some())
        {
            return Err("Invalid Direct session writer".into());
        }
        return Ok(None);
    };
    let origin = state.node_session_origin(writer);
    Ok(Some(MainSession {
        directory: session_branch::files::node_directory(&root, &origin.id)?,
        id: &writer.session_id,
        writer: Some(writer),
    }))
}

impl MainSession<'_> {
    pub fn open(&self, state: &Snapshot) -> Result<Option<session_branch::Session>, String> {
        let find = || session_branch::find_session_file(&self.directory, self.id);
        let session = if let Some(writer) = self.writer {
            let session = match session_branch::NodeMarker::pending(state, writer)? {
                Some(marker) => marker.open_locked(&self.directory)?,
                None => match find()? {
                    Some(session) => session,
                    None => return Ok(None),
                },
            };
            session_branch::validate_node_binding(&session.2, &state.run_id, writer)?;
            session
        } else {
            let Some(session) = find()? else { return Ok(None) };
            let config = state.mode.compile_view().config.as_ref().ok_or("Missing Planner configuration")?;
            let repository = Path::new(&config.repository);
            validate_planner_cwd(&session.2, repository)?;
            session
        };
        Ok(Some(session))
    }
}

// Hooks only need the log location; they must not parse or migrate live history.
pub(super) fn main_session_file(
    root: &Path,
    state: &Snapshot,
) -> Result<Option<(PathBuf, String)>, String> {
    let Some(session) = main_session(root, state)? else {
        return Ok(None);
    };
    Ok(
        session_branch::find_session_path(&session.directory, session.id)?
            .map(|path| (path, session.id.to_owned())),
    )
}

pub(super) fn export_source<'a>(
    root: &Path,
    state: &'a Snapshot,
) -> Result<Option<(PathBuf, &'a str)>, String> {
    let Some(session) = main_session(root, state)? else {
        return Ok(None);
    };
    // Fork already owns this gate. Export reads a detached snapshot and
    // may need to finish an interrupted marker on the same writer.
    let access = session.writer.filter(|w| state.pending_node_edit(&w.node).is_some())
        .map(|_| crate::process_control::session_access(session.id)).transpose()?;
    let _gate = access.as_ref().map(|gate| gate.try_lock()
        .map_err(|_| "Pi session is busy; try exporting again after setup finishes")).transpose()?;
    Ok(session.open(state)?.map(|(file, _, _)| (file, session.id)))
}

pub(super) fn export_main_session(
    run: String,
    service: &Arc<Service>,
) -> super::ApiResult<serde_json::Value> {
    let state = history(run.clone(), service)?;
    if state.run_id != run {
        return Err(super::ApiError::conflict("Run identity mismatch"));
    }
    let Some((file, session)) = export_source(&service_data_root(service)?, &state)? else {
        return Ok(serde_json::Value::Null);
    };
    let installation = crate::native::installation_root();
    let mut cmd = Command::new(crate::native::trusted_node()?);
    cmd.current_dir(&installation)
        .arg(crate::native::host_path(
            &installation.join("engine/entrypoint.mjs"),
        ))
        .arg("--pi-n-export-session")
        .arg(crate::native::host_path(&file))
        .arg(session)
        .arg(&run)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .env("PI_N_ACTIVE_RUN_ID", &run);
    crate::native::bind_baseline_context(&mut cmd);
    let output = crate::environment::controlled_output_with_limits(
        cmd,
        Some(Duration::from_secs(45)),
        crate::environment_resources::OutputLimit::checked(64 * 1024 * 1024)?,
    )?;
    let content = String::from_utf8(output).map_err(|_| "Invalid Pi session output")?;
    Ok(serde_json::json!({ "runId": run, "content": content }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn planner_session_redirection_and_ambiguity_never_mean_preflight() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let run = Uuid::new_v4().to_string();
        let state = Snapshot {
            mode: crate::model::CompileState {
                config: Some(
                    serde_json::from_value(serde_json::json!({
                        "repository": root, "model": "test/model"
                    }))
                    .unwrap(),
                ),
                ..Default::default()
            }.into(),
            run_id: run.clone(),
            ..Default::default()
        };
        let dir = root.join("planner-sessions").join(&run);
        let file = dir.join(format!("test_{run}.jsonl"));
        let header = serde_json::json!({"type":"session","version":3,"piNFormat":1,
            "id":run,"piNRunId":run,"cwd":root});
        let user = serde_json::json!({"type":"message","id":"u","parentId":null,
            "message":{"role":"user","content":"task"}});
        let history = format!("{header}\n{user}\n");
        let lookup = || planner_session_for_workspace(&root, &root, &state);
        let rejected = || {
            assert!(lookup().is_err());
            assert!(export_source(&root, &state).is_err());
            assert!(session_branch::session_file(&dir, &run)
                .and_then(|mut file| validate_planner_continuation_history(&mut file, planner_opening(&state))).is_err());
            assert!(session_branch::session_file(&dir, &run)
                .and_then(|file| session_branch::rebind_header(file, &root.join("new"))).is_err());
        };
        assert!(lookup().unwrap().1.is_none());
        fs::create_dir_all(&dir).unwrap();
        let outside = root.join("outside");
        fs::create_dir(&outside).unwrap();
        fs::remove_dir(&dir).unwrap();
        crate::path_safety::directory_link(&outside, &dir);
        rejected();
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
        crate::path_safety::remove_directory_link(&dir);
        fs::create_dir(&dir).unwrap();
        fs::write(&file, &history).unwrap();
        for name in [format!("duplicate_{run}.jsonl"), "unexpected.jsonl".into()] {
            let duplicate = dir.join(name);
            fs::copy(&file, &duplicate).unwrap();
            rejected();
            fs::remove_file(duplicate).unwrap();
        }
        assert_eq!(fs::read_to_string(&file).unwrap(), history);
        assert_eq!(export_source(&root, &state).unwrap().unwrap().0, file);
        fs::write(&file, format!("{history}{{")).unwrap();
        rejected();
        fs::write(&file, format!("{history}{{}}\n")).unwrap();
        let mut session = lookup().unwrap().1.unwrap();
        assert!(validate_planner_continuation_history(&mut session, planner_opening(&state)).is_err());
    }

    #[test]
    fn main_session_resolves_only_the_planner_or_current_serial_origin() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let uuid = || Uuid::new_v4().to_string();
        let mut state = Snapshot {
            run_id: uuid(),
            ..Default::default()
        };
        let create = |dir: PathBuf, id: &str| {
            fs::create_dir_all(&dir).unwrap();
            let file = dir.join(format!("test_{id}.jsonl"));
            fs::write(&file, b"fixture").unwrap();
            file
        };
        assert!(main_session_file(&root, &state).unwrap().is_none());
        let planner = create(
            root.join("planner-sessions").join(&state.run_id),
            &state.run_id,
        );
        assert_eq!(
            main_session_file(&root, &state).unwrap().unwrap().0,
            planner
        );
        state.lifecycle = crate::model::RunState::direct_fixture("completed");
        state.mode = crate::model::RunData::Direct(crate::model::DirectState { config: Default::default() });
        state.original_goal = "go".into();
        assert!(state.mode.compile_view().graph.nodes.is_empty() && state.mode.compile_view().config.is_none());
        assert!(main_session_file(&root, &state).unwrap().is_none());
        let session = uuid();
        let execution = |session: &str| {
            serde_json::from_value::<Execution>(serde_json::json!({
                "id": uuid(), "sessionId": session, "node": "task", "revision": 1, "attempt": 1,
                "worktree": "", "before": "", "status": "completed", "startedAt": 1
            }))
            .unwrap()
        };
        let origin = execution(&session);
        let serial = create(root.join("sessions").join(&origin.id), &session);
        let abandoned = execution(&uuid());
        state.superseded_execution_ids.push(abandoned.id.clone());
        state.executions = vec![origin, execution(&session), abandoned];
        assert_eq!(main_session_file(&root, &state).unwrap().unwrap().0, serial);
        fs::remove_file(serial).unwrap();
        assert!(main_session_file(&root, &state).unwrap().is_none()); // never substitute the Planner
    }
}
