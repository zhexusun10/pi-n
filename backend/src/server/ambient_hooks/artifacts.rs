//! The writer can be a different Run from both the draft binding and the wake target.
//! Resolve only registered IDs in the original project, never paths supplied by a message.
use super::*;
use crate::{native::host_path, path_safety::real_child_path, workspace_symlinks::is_link};

pub(super) fn for_each_author(
    reader: &crate::store::Store,
    db: &Connection,
    root: &Path,
    project: &str,
    mut visit: impl FnMut(&str, String),
) -> Result<(), String> {
    let mut registered = db
        .prepare("SELECT 1 FROM hooks JOIN file_hooks USING(id) WHERE project=?1 AND id=?2")
        .map_err(|e| e.to_string())?;
    for (run, repo, prompt) in reader.hook_author_inputs()? {
        if crate::path_identity::path_key(Path::new(&repo)) != project {
            continue;
        }
        // The request may itself quote a different Hook. Only inspect the
        // generated guide, including older slash drafts with no summary.
        let guide = prompt
            .rsplit_once("\n\n---\n\n")
            .map_or(prompt.as_str(), |(_, tail)| tail);
        if !guide.contains("PI_N_LOCAL_DATA") {
            continue;
        }
        let Some(path) = guide.lines().find_map(|line| {
            line.strip_prefix("hook.json：")
                .or_else(|| line.strip_prefix("hook.json: "))
        }) else {
            continue;
        };
        let path = Path::new(path.trim());
        let Some(id) = path
            .parent()
            .and_then(Path::file_name)
            .and_then(|s| s.to_str())
        else {
            continue;
        };
        if !registered
            .exists(params![project, id])
            .map_err(|e| e.to_string())?
            || path != host_path(&hook_directory(root, project, id)?.join("hook.json"))
        {
            continue;
        }
        visit(id, run);
    }
    Ok(())
}

pub(in crate::server) fn list(body: &Value, service: &Arc<Service>) -> Result<Value, String> {
    read_hooks(body, service, Some(argument(body, "hookIds")?))
}

pub(in crate::server) fn project_list(
    body: &Value,
    service: &Arc<Service>,
) -> Result<Value, String> {
    read_hooks(body, service, None)
}

// Both views use the same receiver-owned state and redacted receipts. Only
// explicitly requested cards enumerate scripts; the overview never walks them.
fn read_hooks(
    body: &Value,
    service: &Arc<Service>,
    requested: Option<Vec<String>>,
) -> Result<Value, String> {
    let repository: String = argument(body, "repository")?;
    let root = service_data_root(service)?;
    if !root.join("ambient-hooks.sqlite").exists() {
        return Ok(json!([]));
    }
    let db = open_database(&root, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let project = crate::path_identity::path_key(Path::new(&repository));
    let mut authors = std::collections::HashMap::new();
    let overview = requested.is_none();
    let mut truncated = false;
    let ids = if let Some(mut ids) = requested {
        truncated = ids.len() > 32;
        ids.truncate(32);
        ids
    } else {
        if root.join("events.sqlite").is_file() {
            let reader = history_reader(&root)?;
            for_each_author(&reader, &db, &root, &project, |id, run| {
                authors.entry(id.to_owned()).or_insert(run);
            })?;
        }
        let mut query = db
            .prepare("SELECT h.id FROM hooks h JOIN file_hooks USING(id) WHERE h.project=?1 ORDER BY h.rowid DESC")
            .map_err(|e| e.to_string())?;
        let rows = query
            .query_map([&project], |row| row.get(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?
    };
    let mut registered = db
        .prepare(
            "SELECT s.name, CASE WHEN s.paused=1 THEN 'paused'
                WHEN s.status IN ('invalid','finished') THEN s.status
                WHEN f.active_definition IS NOT NULL THEN s.status END, s.error
         FROM hooks h JOIN file_hooks f USING(id) LEFT JOIN hook_state s USING(id)
         WHERE h.project=?1 AND h.id=?2",
        )
        .map_err(|e| e.to_string())?;
    // Newest claims first, including quiet decisions. Never return event payloads,
    // script output or the worker instance identifier. Older receipts have no date.
    let mut activity = db
        .prepare(
            "SELECT d.received_at, d.status, r.run_id,
                CASE WHEN json_valid(d.body) THEN substr(json_extract(d.body,'$.type'),1,96) END,
                CASE WHEN d.status='failed' THEN substr(d.error,1,256) END
         FROM deliveries d LEFT JOIN hook_runs r ON d.status='submitted'
            AND r.project=?1 AND r.run_id=d.run_id
         WHERE d.hook=?2 ORDER BY d.received_at DESC,d.rowid DESC LIMIT 6",
        )
        .map_err(|e| e.to_string())?;
    let mut groups = Vec::new();
    // Bound work even if a script installs dependencies or creates a large directory tree.
    let mut remaining = 512;
    for id in &ids {
        let Some((name, status, error)) = registered
            .query_row(params![project, id], |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })
            .optional()
            .map_err(|e| e.to_string())?
        else {
            continue;
        };
        let dir = hook_directory(&root, &project, id)?;
        let manifest = dir.join("hook.json");
        let has_manifest = match real_child_path(&root, &manifest, true) {
            Ok(path) => path.is_some(),
            // An unsafe manifest must not hide the other project Hooks.
            Err(_) if overview => status.as_deref() == Some("invalid"),
            Err(error) => return Err(error),
        };
        let status = match status.as_deref() {
            Some(state @ ("paused" | "finished")) => state,
            _ if !has_manifest => "inactive",
            Some(value @ ("invalid" | "degraded" | "active")) => value,
            _ => "pending",
        };
        if overview && status == "inactive" {
            continue;
        }
        let recent = activity.query_map(params![project, id], |row| {
            let status: String = row.get(1)?;
            // SQLite json_valid accepts some strings that aren't UTF-8. A damaged
            // historical label must not hide all other activity or Hook cards.
            let event = row.get_ref(3)?.as_str().ok();
            let mut item = json!({"at":row.get::<_, Option<i64>>(0)?, "status":receipt_status(&status),
                "runId":row.get::<_, Option<String>>(2)?, "event":event});
            if let Some(error) = row.get::<_, Option<String>>(4)? {
                item["error"] = json!(delivery_error(&error));
            }
            Ok(item)
        }).and_then(|rows| rows.collect::<Result<Vec<_>, _>>()).map_err(|e| e.to_string())?;
        let runtime = if matches!(status, "active" | "degraded") {
            listeners::observations(&dir)
        } else {
            Vec::new()
        };
        let mut group = json!({
            "id":id, "name":name, "status":status, "activity":recent, "listenerRuntime":runtime,
            "error":error.filter(|_| matches!(status,"invalid" | "degraded"))
        });
        if overview {
            group["authorRunId"] = json!(authors.get(id));
        } else {
            let mut files = Vec::new();
            if has_manifest {
                files.push(host_path(&manifest));
            }
            let scripts = dir.join("scripts");
            let mut more = false;
            if real_child_path(&root, &scripts, false)?.is_some() {
                let start = files.len();
                more = collect_scripts(scripts, &mut files, &mut remaining)?;
                files[start..].sort();
            }
            group["directory"] = json!(host_path(&dir));
            group["files"] = json!(files);
            group["truncated"] = json!(more);
            group["checkCommand"] = json!(check::command(id)?);
        }
        groups.push(group);
    }
    if truncated {
        if let Some(last) = groups.last_mut() {
            last["truncated"] = json!(true);
        }
    }
    Ok(Value::Array(groups))
}

// Fence new claims before stopping the listener. Keep the registration until
// its owned directory is gone, so a failed cleanup can be retried from the UI.
pub(in crate::server) fn delete(body: &Value, service: &Arc<Service>) -> Result<Value, String> {
    let repository: String = argument(body, "repository")?;
    let id: String = argument(body, "hookId")?;
    let project = crate::path_identity::path_key(Path::new(&repository));
    let root = service_data_root(service)?;
    let dir = hook_directory(&root, &project, &id)?;
    let mut db = database(&root)?;
    let _edit = listeners::edit_guard()?;
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let registered = tx
        .execute(
            "UPDATE file_hooks SET active_definition=NULL WHERE id=?1 AND EXISTS
                (SELECT 1 FROM hooks WHERE id=?1 AND project=?2)",
            params![id, project],
        )
        .map_err(|e| e.to_string())?;
    if registered == 0 {
        return Err("Hook unavailable in this project".into());
    }
    // Already admitted handlers may still write localData or spill output.
    // A receipt from a previous sidecar does not represent a live worker.
    if tx
        .prepare("SELECT 1 FROM deliveries WHERE hook=?1 AND status=?2")
        .and_then(|mut query| query.exists(params![id, api_transport::instance()]))
        .map_err(|e| e.to_string())?
    {
        return Ok(json!({"deleted":false, "busy":true}));
    }
    real_child_path(&root, &dir, false)?;
    tx.execute(
        "INSERT INTO hook_state(id,paused) VALUES(?1,1)
         ON CONFLICT(id) DO UPDATE SET paused=1 WHERE hook_state.status IS NOT 'finished'",
        [&id],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    changes::subscription(&root, &id, None);

    // Never join a listener or walk its tree while holding a SQLite writer lock.
    let result = (|| {
        listeners::stop(&dir)?;
        if let Some(owned) = real_child_path(&root, &dir, false)? {
            crate::workspace_cleanup::remove_tree(&owned).map_err(|e| e.to_string())?;
        }
        let tx = db.transaction().map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM hooks WHERE id=?1 AND project=?2",
            params![id, project],
        )
        .map_err(|e| e.to_string())?;
        // Keep the file_hooks rowid (the watcher's append-only cursor) and a
        // tombstone that fences stale activations and late outbox deliveries.
        tx.execute(
            "INSERT OR REPLACE INTO hook_state(id,paused,status) VALUES(?1,1,'deleted')",
            [&id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM internal_pending WHERE hook=?1", [&id])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM deliveries WHERE hook=?1", [&id])
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(json!({"deleted":true}))
    })();
    changes::pause_changed(&root, &id);
    sse::notify_hook_activity(&id);
    sse::notify_hook_runs_changed();
    result
}

pub(in crate::server) fn set_paused(body: &Value, service: &Arc<Service>) -> Result<Value, String> {
    let repository: String = argument(body, "repository")?;
    let id: String = argument(body, "hookId")?;
    let paused: bool = argument(body, "paused")?;
    let project = crate::path_identity::path_key(Path::new(&repository));
    let root = service_data_root(service)?;
    let mut db = database(&root)?;
    // Serialize invalidation with listener publication, but never wait for the
    // watcher to observe a pause before rejecting new claims.
    let _edit = listeners::edit_guard()?;
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let changed = tx
        .execute(
            "INSERT INTO hook_state(id, paused)
             SELECT id, ?3 FROM hooks JOIN file_hooks USING(id) WHERE project=?1 AND id=?2
             ON CONFLICT(id) DO UPDATE SET paused=excluded.paused,status=NULL,error=NULL
             WHERE hook_state.status IS NOT 'finished' AND hook_state.paused<>excluded.paused",
            params![project, id, paused],
        )
        .map_err(|e| e.to_string())?;
    if changed == 0 {
        let registered = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM hooks JOIN file_hooks USING(id) WHERE project=?1 AND id=?2)",
            params![project, id], |row| row.get::<_, bool>(0),
        ).map_err(|e| e.to_string())?;
        if !registered {
            return Err("Hook unavailable in this project".into());
        }
        if completion::finished(&tx, &id).map_err(|e| e.to_string())? {
            return Err("This Hook has finished. Create a new Hook to run it again.".into());
        }
        return Ok(json!({"paused":paused}));
    }
    // Resume only requests revalidation. It must never expose an old receiver,
    // even if pause and resume are coalesced into a single watcher batch.
    tx.execute(
        "UPDATE file_hooks SET active_definition=NULL WHERE id=?1",
        [&id],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    changes::subscription(&root, &id, None);
    changes::pause_changed(&root, &id);
    sse::notify_hook_activity(&id);
    Ok(json!({"paused":paused}))
}

fn collect_scripts(
    dir: PathBuf,
    files: &mut Vec<PathBuf>,
    remaining: &mut usize,
) -> Result<bool, String> {
    let mut stack = vec![dir];
    while let Some(dir) = stack.pop() {
        for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
            if *remaining == 0 {
                return Ok(true);
            }
            *remaining -= 1;
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if name.starts_with('.')
                || matches!(
                    name,
                    "__pycache__" | "node_modules" | "connection.json" | STATUS_FILE
                )
            {
                continue;
            }
            // DirEntry::metadata does not follow links. Exclude Windows junctions too.
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            if is_link(&metadata) {
                continue;
            }
            if metadata.is_dir() {
                stack.push(entry.path());
            } else if metadata.is_file() {
                files.push(host_path(&entry.path()));
            }
        }
    }
    Ok(false)
}
