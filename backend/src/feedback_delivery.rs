//! A Prepared workspace or a copied session is not proof that Pi read a turn.
//! Pin the session's append boundary before launch, then reconcile delivery from
//! Pi's durable user entry. This also covers a crash before output was flushed.
use super::*;
use crate::session_branch::{self, files};
use std::io::{Seek, Write};

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct InputBoundary {
    format: u16,
    execution_id: String,
    session_execution_id: String,
    session_id: String,
    cursor: u64,
    delivery_id: String,
}

fn receipt(root: &Path, id: &str) -> Result<(PathBuf, Option<fs::File>), String> {
    let directory = files::node_directory(root, id)?;
    let path = directory.join("feedback-input.json");
    let existing = if files::directory_exists(&directory)? {
        files::find_private_file(&path)?
    } else {
        None
    };
    Ok((path, existing))
}

pub(in crate::runtime) fn record_feedback_input(root: &Path, job: &Job) -> Result<(), String> {
    let Some(id) = &job.feedback_delivery_id else {
        return Ok(());
    };
    if id != &job.execution.id {
        return Err("Feedback delivery belongs to another execution".into());
    }
    let access = crate::process_control::session_access(&job.execution.session_id)?;
    let _gate = access.lock().map_err(|error| error.to_string())?;
    crate::process_control::check_current_owner_stop()?;
    let (path, existing) = receipt(root, id)?;
    if existing.is_some() {
        return Err(
            "Feedback input boundary already exists; refusing to overwrite delivery evidence"
                .into(),
        );
    }
    #[cfg(not(feature = "fixture"))]
    crate::process_control::drain_session_prewarm(
        &job.execution.session_id,
        std::time::Duration::from_secs(2),
    )?;
    crate::process_control::check_session_writer_stop(&job.execution.session_id)?;
    let origin = job
        .resume_execution_id
        .as_deref()
        .unwrap_or(&job.execution.id);
    let directory = files::node_directory(root, origin)?;
    let cursor = match session_branch::find_session_file(&directory, &job.execution.session_id)? {
        Some(session) => {
            // Already drained. Normalize before pinning the boundary so a
            // spelling-only rewrite at launch cannot move it.
            let cwd = Path::new(&job.execution.worktree);
            session_branch::validate_node_binding(&session.2, &job.run_id, &job.execution)?;
            let file = session.0.clone();
            session_branch::rebind_header(session, cwd)?;
            fs::metadata(file).map_err(|e| e.to_string())?.len()
        }
        None => 0,
    };
    let boundary = InputBoundary {
        format: crate::session_metadata::VERSION,
        execution_id: job.execution.id.clone(),
        session_execution_id: origin.into(),
        session_id: job.execution.session_id.clone(),
        cursor,
        delivery_id: id.clone(),
    };
    fs::create_dir_all(path.parent().unwrap()).map_err(|error| error.to_string())?;
    let temporary = path.with_extension(format!("{}.pending", Uuid::new_v4()));
    let result = (|| -> Result<(), String> {
        let mut output = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|error| error.to_string())?;
        serde_json::to_writer(&mut output, &boundary).map_err(|error| error.to_string())?;
        output.write_all(b"\n").map_err(|error| error.to_string())?;
        output.sync_all().map_err(|error| error.to_string())?;
        drop(output);
        crate::path_identity::replace_file(&temporary, &path)
            .map_err(|error| error.to_string())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

pub(super) fn feedback_input_delivered(
    runtime: &Runtime,
    input: &FeedbackContinuation,
) -> Result<bool, String> {
    let id = input
        .delivery_id
        .as_deref()
        .ok_or("Missing feedback delivery identity")?;
    let started = runtime
        .state
        .executions
        .iter()
        .find(|execution| execution.id == id)
        .ok_or("Missing feedback delivery execution")?;
    // The receipt attests to a byte boundary. It cannot authorize a
    // substitute in another attempt's directory, even with the same UUID.
    let origin = runtime.state.node_session_origin(started);
    let directory = files::node_directory(&runtime.root, &origin.id)?;
    let session = session_branch::find_session_file(&directory, &started.session_id)?;
    if let Some((_, _, header)) = &session {
        session_branch::validate_node_binding(header, &runtime.state.run_id, started)?;
    }
    let activity = || {
        runtime
            .state
            .executions
            .iter()
            .skip_while(|e| e.id != id)
            .any(|e| {
                e.node == started.node
                    && e.session_id == started.session_id
                    && (e.status == "completed" || e.pid.is_some() || e.output_bytes > 0)
            })
    };
    let (_, receipt) = receipt(&runtime.root, id)?;
    let Some(receipt) = receipt else {
        // No boundary means no launch, unless evidence has been lost after
        // activity. Never turn that uncertainty into a duplicate user turn.
        if activity() {
            return Err("Feedback delivery evidence is missing after execution activity".into());
        }
        // A saved user entry can outlive unflushed Output. Only a resumed
        // attempt can legitimately have a file before its own preparation.
        let prepared = origin.id == id || runtime.state.events.iter().any(|event| {
            matches!(&event.kind, EventKind::Prepared { execution_id, .. } if execution_id == id)
        });
        if session.is_some() && prepared {
            // A stop between fork and receipt creation can leave inherited
            // history. Require both the recorded and the current append check.
            if runtime.input_was_unread(started) && runtime.prepared_input_unread(started)? {
                return Ok(false);
            }
            return Err("Feedback delivery evidence is missing for a prepared session; refusing to guess consumption".into());
        }
        return Ok(false);
    };
    let boundary: InputBoundary = serde_json::from_reader(receipt)
        .map_err(|error| format!("Invalid feedback delivery evidence: {error}"))?;
    if boundary.format != crate::session_metadata::VERSION {
        return Err("Unsupported feedback delivery evidence format".into());
    }
    if boundary.execution_id != id
        || boundary.session_id != started.session_id
        || boundary.session_execution_id != origin.id
        || boundary.delivery_id != id
    {
        return Err("Feedback delivery evidence belongs to another execution".into());
    }
    let Some((_, mut reader, _)) = session else {
        if boundary.cursor == 0 && !activity() {
            return Ok(false);
        }
        return Err(
            "Feedback session is missing; refusing to guess whether its turn was delivered".into(),
        );
    };
    let mut line = String::new();
    if boundary.cursor != 0 {
        // The cursor must still end on a complete record. Old equal inputs
        // are not receipts, and corrupt history is not a negative receipt.
        let mut offset = reader.stream_position().map_err(|e| e.to_string())?;
        while offset < boundary.cursor {
            session_branch::read_session_entry(&mut reader, &mut line)?
                .ok_or("Feedback session was truncated before its delivery boundary")?;
            offset += line.len() as u64;
        }
        if offset != boundary.cursor {
            return Err("Invalid feedback delivery boundary".into());
        }
    }
    while let Some(entry) = session_branch::read_session_entry(&mut reader, &mut line)? {
        if matches!(entry.role(), Some("assistant" | "toolResult")) {
            return Err(
                "Feedback turn has activity without a recorded user input; refusing to resend"
                    .into(),
            );
        }
        if entry.role() != Some("user") {
            continue;
        }
        // Only the first new user entry at the pinned cursor is eligible.
        // Its body, image hints and extension edits carry no authority.
        if entry.feedback_id() == Some(boundary.delivery_id.as_str()) {
            return Ok(true);
        }
        return Err("Feedback input differs from the recorded turn; refusing to resend an ambiguous message".into());
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn feedback_recovery_rejects_duplicate_redirected_or_unowned_evidence() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("repo");
        fs::create_dir(&repo).unwrap();
        let mut runtime = Runtime::open(&temp.path().join("data")).unwrap();
        runtime
            .create_with_goal(
                "Review".into(),
                Graph {
                    nodes: vec![Node {
                        id: "task".into(),
                        task: "Review".into(),
                        isolated_workspace: None,
                    }],
                    edges: vec![],
                },
                serde_json::from_value(json!({"repository":repo,"model":"test/model"})).unwrap(),
            )
            .unwrap();
        runtime.set_route("serial").unwrap();
        runtime.approve().unwrap();
        let first = runtime.jobs().unwrap().remove(0).execution;
        let dir = runtime.node_session_directory(&first).unwrap();
        let file = dir.join(format!("pi_n_{}.jsonl", first.session_id));
        fs::create_dir_all(&dir).unwrap();
        let header = json!({"type":"session","version":3,"piNFormat":1,
            "piNRunId":runtime.state.run_id,"id":first.session_id,"cwd":first.worktree});
        let user = json!({"type":"message","id":"u","parentId":null,
            "message":{"role":"user","content":"Review"}});
        let history = format!("{header}\n{user}\n");
        fs::write(&file, &history).unwrap();
        runtime
            .finish(&first, Ok((String::new(), "done".into())))
            .unwrap();
        runtime.intervene("task", "Again").unwrap();
        let mut job = runtime.jobs().unwrap().remove(0);
        assert_eq!(job.resume_execution_id.as_ref(), Some(&first.id));
        let id = &job.execution.id;
        job.feedback_delivery_id = Some(id.clone());
        let input = FeedbackContinuation {
            anchor_execution_id: first.id,
            target: "owner".into(),
            sender: true,
            instruction: Some(job.task.clone()),
            images: None,
            delivery_id: Some(id.clone()),
            dispatched: true,
        };
        let evidence = runtime
            .root
            .join("sessions")
            .join(id)
            .join("feedback-input.json");
        let delivered = || feedback_input_delivered(&runtime, &input);
        let reject = || {
            assert!(!runtime.node_session_missing(&job.execution));
            assert!(record_feedback_input(&runtime.root, &job).is_err());
            assert!(delivered().is_err());
            assert!(!evidence.exists());
        };
        let duplicate = dir.join(format!("other_{}.jsonl", job.execution.session_id));
        fs::copy(&file, &duplicate).unwrap();
        reject();
        fs::remove_file(&duplicate).unwrap();
        let outside = temp.path().join("outside");
        fs::rename(&dir, &outside).unwrap();
        crate::path_safety::directory_link(&outside, &dir);
        reject();
        crate::path_safety::remove_directory_link(&dir);
        fs::rename(&outside, &dir).unwrap();
        fs::hard_link(&file, &outside).unwrap();
        reject();
        fs::remove_file(&outside).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), history);
        fs::write(&file, format!("{history}{{")).unwrap();
        reject();
        fs::write(&file, &history).unwrap();
        record_feedback_input(&runtime.root, &job).unwrap();
        assert!(!delivered().unwrap());
        fs::copy(&file, &duplicate).unwrap();
        assert!(delivered().is_err());
        fs::remove_file(duplicate).unwrap();
        fs::hard_link(&evidence, &outside).unwrap();
        assert!(delivered().is_err());
        fs::remove_file(outside).unwrap();
        fs::write(&file, format!("{history}{{}}\n")).unwrap();
        assert!(delivered().is_err());
        fs::write(&file, &history).unwrap();

        // Even a second real execution of this session is not its file owner.
        let mut boundary: InputBoundary =
            serde_json::from_slice(&fs::read(&evidence).unwrap()).unwrap();
        boundary.session_execution_id = id.clone();
        fs::copy(&file, evidence.with_file_name(file.file_name().unwrap())).unwrap();
        fs::write(&evidence, serde_json::to_vec(&boundary).unwrap()).unwrap();
        assert!(delivered().is_err());
    }
}
