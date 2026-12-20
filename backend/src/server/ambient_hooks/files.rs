//! File-authored hooks. The receiver owns credentials and listener lifetimes.
use super::*;
use std::{
    collections::HashMap,
    time::{Duration, Instant, SystemTime},
};

struct FileHook {
    id: String,
    project: String,
    repository: String,
    token: String,
    current: Option<String>,
    seen: Option<Seen>,
    manifest: Option<(SystemTime, u64, Definition)>,
}

impl FileHook {
    fn definition(&mut self, file: &Path, notified: bool) -> Result<Definition, Problem> {
        let metadata = fs::metadata(file).map_err(|e| e.to_string())?;
        let Ok(modified) = metadata.modified() else {
            self.manifest = None;
            return read_definition(file, &metadata, self.current.as_deref());
        };
        // A native notification wins over a matching stamp (coarse timestamp
        // resolution and same-size atomic replacements are both common).
        if !notified {
            if let Some((time, size, definition)) = &self.manifest {
                if (*time, *size) == (modified, metadata.len()) {
                    return Ok(definition.clone());
                }
            }
        }
        self.manifest = None;
        let definition = read_definition(file, &metadata, self.current.as_deref())?;
        self.manifest = Some((modified, metadata.len(), definition.clone()));
        Ok(definition)
    }
}

#[derive(PartialEq)]
struct Version {
    json: String,
    listeners: HashMap<PathBuf, (SystemTime, u64, git2::Oid)>,
}

enum Seen {
    // A deleted manifest cancels even a turn still crossing from events.sqlite.
    Missing,
    Deleted,
    Paused,
    Finished,
    // The previous sidecar left work for this registration. A missing file on
    // the very first scan must cancel it even if connection.json is also gone.
    Pending,
    Active(Version, bool),
    Failed(Option<Version>, Problem, Instant),
}

const RECEIVER_FILES: [&str; 2] = [STATUS_FILE, "connection.json"];

fn missing_status(dir: &Path) -> bool {
    RECEIVER_FILES.iter().any(|file| !dir.join(file).is_file())
}

// Show the fallback even if only a program can supply the message. This is
// not a promise to wake a Run. Legacy script-only hooks have no wake route.
fn default_target(def: &Definition, current: Option<&str>) -> Option<&'static str> {
    if def.dynamic_prompt.is_none() && def.handler().is_none() {
        return None;
    }
    Some(match def.target_run_id.as_deref() {
        Some(id) if Some(id) == current => "current",
        Some(_) => "existing",
        None if matches!(def.mode, Some(Mode::Compile)) => "new-compile",
        None => "new-direct",
    })
}

// The same script requirements apply when editing a paused Hook. Only an
// active watcher subscribes to paths, including those still missing on disk.
fn checked_scripts(
    definition: &Definition,
    dir: &Path,
    watch: Option<(&mut changes::Watches, &str)>,
) -> Result<(Vec<PathBuf>, bool), Problem> {
    let mut listener_scripts: Vec<_> = definition
        .compact
        .iter()
        .flat_map(|plan| plan.listeners.iter())
        .filter_map(|listener| listener.program().script())
        .collect();
    if let Source::Managed { script, .. } = &definition.source {
        listener_scripts.push(script.as_str());
    }
    let handler = definition.handler().and_then(compact::Program::script);
    let condition = match &definition.condition {
        Some(wake::Condition::Script(path)) => Some(path.as_str()),
        _ => None,
    };
    // Named inputs and condition data files are deliberately late-bound: a
    // pre-script may generate the input for the current delivery.
    if let Some((watches, id)) = watch {
        watches.scripts(
            id,
            listener_scripts
                .iter()
                .copied()
                .chain(
                    [handler, condition, definition.script_path()]
                        .into_iter()
                        .flatten(),
                )
                .map(|path| dir.join(path)),
        );
    }
    if handler.is_some_and(|path| !dir.join(path).is_file()) {
        return Err(Problem::new("missing_script","$.handler","Handler script is not a file",
            "Save the script first. Relative script paths are resolved from hook.json, not the project directory."));
    }
    if condition.is_some_and(|path| !dir.join(path).is_file()) {
        return Err(Problem::new(
            "missing_script",
            "$.condition",
            "Condition script is not a file",
            "Check the condition script path relative to hook.json.",
        ));
    }
    let missing_trigger = definition
        .script_path()
        .is_some_and(|path| !dir.join(path).is_file());
    if missing_trigger && definition.dynamic_prompt.is_none() {
        return Err(Problem::new(
            "missing_script",
            "$.triggerScript",
            "Missing triggerScript",
            "Check the triggerScript path relative to hook.json.",
        ));
    }
    let mut paths = Vec::with_capacity(listener_scripts.len());
    for script in listener_scripts {
        let path = listeners::script_path(dir, script).map_err(|_| {
            let field = match &definition.compact {
                Some(plan) if plan.listeners.len() > 1 => {
                    plan.listeners.iter().position(|l| l.program().script()==Some(script))
                        .map(|index| format!("$.listen[{index}]"))
                        .unwrap_or_else(|| "$.listen".to_owned())
                }
                Some(_) => "$.listen".to_owned(),
                None => "$.source.script".to_owned(),
            };
            Problem::new("missing_script",field,"Listener script is not a file",
                "Save the listener script first. Relative script paths are resolved from hook.json.")
        })?;
        paths.push(path);
    }
    Ok((paths, missing_trigger))
}

// Bound both arrays in the CLI response. Identical event patterns can have
// different filters, so preserve order and duplicates, even after shortening.
const CHECK_LIMIT: usize = 12;

fn add_trigger_scope(report: &mut Value, definition: &Definition) {
    if matches!(definition.source, Source::Managed { .. })
        || definition
            .compact
            .as_ref()
            .is_some_and(|plan| !plan.listeners.is_empty())
    {
        report["restartDelayMs"] = json!(definition.restart_delay_ms());
        report["listenerExitHint"] = json!("Managed listeners restart even after a normal exit. To finish the entire Hook permanently, return finished:true from a handler or emit a finished control line on listen.stdout. See events.md.");
    }
    let mut events = Vec::new();
    let mut scopes = Vec::new();
    let mut truncated = false;
    let mut push = |pattern: &str, source: &str, filter_count: usize| {
        let mut chars = pattern.chars();
        let event = chars.by_ref().take(100).collect::<String>();
        truncated |= chars.next().is_some();
        scopes.push(json!({
            "event":event, "source":source, "filterCount":filter_count,
            "wildcard":pattern.contains('*'),
        }));
        events.push(event);
    };
    let count = if let Some(plan) = &definition.compact {
        if matches!(definition.source, Source::Internal {}) {
            report["reentrant"] = json!(plan.reentrant);
            report["reentryHint"] = json!(if plan.reentrant {
                "This Hook can receive repeated turn endings in the same chain. Decide when to stop waking in the handler."
            } else {
                "External wakes do not count as turn callbacks. For repeated checks after a turn callback wakes a conversation, set reentrant:true. See events.md."
            });
        }
        for (event, source, filters) in plan.event_scopes().take(CHECK_LIMIT) {
            push(event, source, filters);
        }
        plan.event_scopes().len()
    } else {
        let source = if matches!(definition.source, Source::Internal {}) {
            "internal"
        } else {
            "external"
        };
        let patterns = definition.wake_event.patterns();
        for event in patterns.iter().take(CHECK_LIMIT) {
            push(event, source, definition.match_fields.len());
        }
        report["hasCondition"] = json!(definition.condition.is_some());
        patterns.len()
    };
    report["events"] = json!(events);
    report["triggerScope"] = Value::Array(scopes);
    report["triggerCount"] = json!(count);
    if truncated || count > CHECK_LIMIT {
        report["eventsTruncated"] = json!(true);
    }
}

// A paused check never publishes a definition, starts a process, fetches a
// provider catalog or reads another conversation. Binding is checked on resume.
fn paused_report(root: &Path, dir: &Path, hook: &FileHook) -> Value {
    let inspect = || -> Result<(Definition, bool), Problem> {
        let path = crate::path_safety::real_child_path(root, &dir.join("hook.json"), true)?
            .ok_or_else(missing_manifest)?;
        let metadata = fs::metadata(&path).map_err(|e| e.to_string())?;
        let definition = read_definition(&path, &metadata, hook.current.as_deref())?;
        let (_, missing) = checked_scripts(&definition, dir, None)?;
        Ok((definition, missing))
    };
    let mut report = match inspect() {
        Ok((definition, missing)) => {
            let mut report = if missing {
                json!({"status":"paused","code":"missing_script","validation":"degraded","retryable":false,
                "path":"$.triggerScript","hint":"The trigger script is missing. The default prompt can still be sent after resume."})
            } else {
                json!({"status":"paused", "code":"paused","validation":"valid","retryable":false,
                "hint":"Definition and referenced script files checked. The Hook remains paused. Targets, model settings and listener startup are checked on resume."})
            };
            add_trigger_scope(&mut report, &definition);
            report
        }
        Err(issue) => {
            let mut report = issue.report("paused");
            report["validation"] = json!("invalid");
            report
        }
    };
    report["scope"] = json!("definition-and-scripts");
    report
}

fn missing_manifest() -> Problem {
    Problem::new(
        "missing_manifest",
        "$",
        "Missing hook.json",
        "Save hook.json at the exact absolute path in this draft, then run this same check.",
    )
}

// Only the watcher can certify which version was loaded. Never return raw
// commands, event filters, prompts, credentials or the contents of a status file.
fn check_report(root: &Path, hook: &FileHook) -> Result<Value, String> {
    let dir = hook_directory(root, &hook.project, &hook.id)?;
    let (version, degraded) = match &hook.seen {
        Some(Seen::Active(version, degraded)) => (version, *degraded),
        Some(Seen::Failed(_, error, _)) => return Ok(error.report("invalid")),
        Some(Seen::Paused) => return Ok(paused_report(root, &dir, hook)),
        Some(Seen::Finished) => return Ok(finished_report()),
        _ => return Ok(missing_manifest().report("inactive")),
    };
    let active: ActiveHook = serde_json::from_str(&version.json).map_err(|e| e.to_string())?;
    let def = &active.definition;
    let mut report = json!({
        "status":if degraded { "degraded" } else { "active" },
        "scope":"configuration",
        "format":if def.compact.is_some() { "compact" } else { "legacy" },
        "project":active.repository,
        "name":def.name.chars().take(160).collect::<String>(),
        "defaultTarget":default_target(def, hook.current.as_deref()),
        "targetRunId":def.target_run_id,
        "hasPrompt":def.dynamic_prompt.is_some(),
        "hasHandler":def.handler().is_some(),
        "handlerCanOverrideTarget":def.handler().is_some(),
    });
    if def.handler().is_some() {
        report["onEmptyHandlerOutput"] = json!(if def.dynamic_prompt.is_some() {
            "use-default-prompt"
        } else {
            "finish"
        });
    }
    // A configured listener is not a health check. Keep this projection well
    // below the CLI response cap even for large arrays or many selectors.
    add_trigger_scope(&mut report, def);
    let has_http = if let Some(plan) = &def.compact {
        report["listenerCount"] = json!(plan.listeners.len());
        report["listenerTransports"] = json!(plan
            .listeners
            .iter()
            .take(CHECK_LIMIT)
            .map(|l| match l {
                compact::Listener::Pipe { .. } => "stdout",
                compact::Listener::Http(_) => "http",
            })
            .collect::<Vec<_>>());
        if plan.listeners.len() > CHECK_LIMIT {
            report["listenerTransportsTruncated"] = json!(true);
        }
        plan.listeners
            .iter()
            .any(|listener| matches!(listener, compact::Listener::Http(_)))
    } else {
        let managed = matches!(def.source, Source::Managed { .. });
        report["listenerCount"] = json!(usize::from(managed));
        report["listenerTransports"] = if managed { json!(["http"]) } else { json!([]) };
        report["hasTriggerScript"] = json!(def.script_path().is_some());
        managed
    };
    if has_http {
        report["httpListenerHint"] =
            json!("HTTP listeners must POST events. Their stdout is ignored.");
    }
    if report["listenerCount"] != 0 {
        report["listenerRuntime"] = json!(listeners::observations(&dir));
    }
    if def.accepts_external() && report["listenerCount"] == 0 {
        report["externalEventHint"] =
            json!("No managed listener is configured. External events require a separate sender.");
    }
    if degraded {
        report["code"] = json!("missing_script");
        report["path"] = json!("$.triggerScript");
        report["error"] = json!("Missing triggerScript; dynamicPrompt will still be sent");
        report["hint"] = json!("Check the script path relative to hook.json.");
        report["retryable"] = json!(false);
    }
    Ok(report)
}

fn finished_report() -> Value {
    json!({"status":"finished","code":"finished","retryable":false,"scope":"lifecycle",
        "hint":"This Hook has finished permanently. No more events will be accepted. No retry or reactivation is needed."})
}

// Publish a bounded projection for the UI. Never read back connection.json or
// trust an agent-editable file to report activation or delivery outcomes.
fn record_status(
    db: &Connection,
    id: &str,
    name: Option<&str>,
    status: &str,
    error: Option<&str>,
) -> Result<(), String> {
    db.execute(
        "INSERT INTO hook_state(id,name,status,error) VALUES(?1,substr(?2,1,160),?3,substr(?4,1,512))
         ON CONFLICT(id) DO UPDATE SET name=coalesce(excluded.name,name),status=excluded.status,error=excluded.error
         WHERE hook_state.status IS NOT 'finished' AND hook_state.status IS NOT 'deleted'",
        params![id, name, status, error],
    ).map_err(|e| e.to_string())?;
    sse::notify_hook_activity(id);
    Ok(())
}

fn write_invalid(
    db: &Connection,
    hook: &FileHook,
    root: &Path,
    directory: &Path,
    problem: &Problem,
) -> Result<(), String> {
    let error = problem.summary();
    record_status(db, &hook.id, None, "invalid", Some(&error))?;
    write_status(
        root,
        directory,
        json!({"status":"invalid", "error":error}),
        None,
    )
}

fn write_status(
    root: &Path,
    directory: &Path,
    connection: Value,
    target: Option<&str>,
) -> Result<(), String> {
    // A validation already in progress must not recreate a deleted directory
    // through write_file_no_follow's parent creation.
    let _edit = listeners::edit_guard()?;
    if crate::path_safety::real_child_path(root, directory, false)?.is_none() {
        return Ok(());
    }
    // File tools return the whole file to the author. Publish a separate,
    // allowlisted receipt, not the sender's connection details with fields removed.
    let mut public = json!({"status":connection["status"]});
    if let Some(target) = target {
        public["defaultTarget"] = json!(target);
    }
    if let Some(error) = connection.get("error") {
        public["error"] = error.clone();
    }
    for (name, value) in [("connection.json", connection), (STATUS_FILE, public)] {
        let path = directory.join(name);
        crate::path_safety::real_child_path(root, &path, true)?;
        let mut bytes = serde_json::to_vec_pretty(&value).map_err(|e| e.to_string())?;
        bytes.push(b'\n');
        crate::path_safety::write_file_no_follow(&path, &bytes)?;
    }
    Ok(())
}

fn activate(
    db: &Connection,
    service: &Arc<Service>,
    root: &Path,
    port: u16,
    hook: &FileHook,
    directory: &Path,
    active: &ActiveHook,
    version: &Version,
) -> Result<bool, String> {
    let definition = &active.definition;
    let models = definition.model_catalog()?;
    validate_binding(definition, &active.repository, service, models.as_ref())?;
    let url = format!("http://127.0.0.1:{port}/ambient/{}/events", hook.id);
    let _edit = listeners::edit_guard()?;
    if changes::pause_pending(root, &hook.id)
        || crate::path_safety::real_child_path(root, directory, false)?.is_none()
    {
        return Ok(false);
    }
    prepare_directory(root, directory)?;
    listeners::stop(directory)?;
    // A managed listener can post immediately after spawn. Publish its validated
    // definition first so that its initial event already has an active target.
    let published = db
        .execute(
            "UPDATE file_hooks SET active_definition=?1 WHERE id=?2 AND NOT EXISTS
            (SELECT 1 FROM hook_state WHERE id=?2 AND (paused=1 OR status='finished'))",
            params![version.json, hook.id],
        )
        .map_err(|e| e.to_string())?;
    if published == 0 {
        return Ok(false);
    }
    let subscription = matches!(definition.source, Source::Internal {}).then(|| {
        (
            active.repository.as_str(),
            version.json.as_str(),
            internal::needs_log(definition),
        )
    });
    changes::subscription(root, &hook.id, subscription);
    listeners::start_group(
        root,
        directory,
        Arc::downgrade(service),
        &hook.id,
        active,
        &version.json,
        &url,
        &hook.token,
    )?;
    // A conditional Hook may never touch its proposed target. Do not move it
    // into the sidebar Hook group before the first positive decision.
    if let Some(target) = definition
        .target_run_id
        .as_ref()
        .filter(|_| definition.condition.is_none() && definition.handler().is_none())
    {
        definition.record_target(db, &active.repository, target)?;
    }
    // Script-only Hooks also have a writer, even when no Run will ever wake.
    sse::notify_hook_runs_changed();
    Ok(true)
}

fn publish_status(
    db: &Connection,
    root: &Path,
    port: u16,
    hook: &FileHook,
    directory: &Path,
    active: &ActiveHook,
    missing_trigger: bool,
) -> Result<(), String> {
    let mut status = json!({"status":"active", "projectPath":active.repository,
        "definitionPath":crate::native::host_path(&directory.join("hook.json"))});
    if missing_trigger {
        // A pre-script failure is data for a prompt, not a veto on the wake.
        status["status"] = json!("degraded");
        status["error"] = json!("Missing triggerScript; dynamicPrompt will still be sent");
    }
    if active.definition.accepts_external() {
        status["url"] = json!(format!(
            "http://127.0.0.1:{port}/ambient/{}/events",
            hook.id
        ));
        status["token"] = json!(hook.token);
    }
    let error = status["error"].as_str().map(str::to_owned);
    write_status(
        root,
        directory,
        status,
        default_target(&active.definition, hook.current.as_deref()),
    )?;
    record_status(
        db,
        &hook.id,
        Some(&active.definition.name),
        if missing_trigger {
            "degraded"
        } else {
            "active"
        },
        error.as_deref(),
    )
}

fn deactivate(db: &Connection, hook: &FileHook, dir: &Path, deleted: bool) -> Result<(), String> {
    let _edit = listeners::edit_guard()?;
    listeners::stop(dir)?;
    let tx = db.unchecked_transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE file_hooks SET active_definition=NULL WHERE id=?1",
        [&hook.id],
    )
    .map_err(|e| e.to_string())?;
    if deleted {
        tx.execute("DELETE FROM internal_pending WHERE hook=?1", [&hook.id])
            .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())
}

fn sync_one(
    db: &Connection,
    service: &Arc<Service>,
    root: &Path,
    port: u16,
    hook: &mut FileHook,
    watches: &mut changes::Watches,
    work: &changes::Batch,
) -> Result<(), String> {
    let dir = hook_directory(root, &hook.project, &hook.id)?;
    let replaced = work.replaced.contains(&hook.id) || work.pause_changed.contains(&hook.id);
    let notified =
        replaced || work.all || !watches.available() || work.manifests.contains(&hook.id);
    let state = db
        .prepare_cached("SELECT COALESCE(status,'paused') FROM hook_state WHERE id=?1 AND (paused=1 OR status='finished')")
        .and_then(|mut stmt| stmt.query_row([&hook.id], |row| row.get::<_, String>(0)).optional())
        .map_err(|e| e.to_string())?;
    if let Some(state) = state {
        if state == "deleted" {
            // The delete operation already stopped the listener and removed
            // its directory. Never touch a replacement at that path.
            watches.forget(&hook.id);
            hook.seen = Some(Seen::Deleted);
            return Ok(());
        }
        let finished = state == "finished";
        watches.manifest(&hook.id, &dir);
        watches.scripts(&hook.id, []);
        let unchanged = matches!(
            (&hook.seen, finished),
            (Some(Seen::Paused), false) | (Some(Seen::Finished), true)
        );
        if !unchanged || replaced || missing_status(&dir) {
            deactivate(db, hook, &dir, finished)?;
            changes::subscription(root, &hook.id, None);
            hook.manifest = None;
            if dir.is_dir() {
                let status = if finished { "finished" } else { "paused" };
                write_status(root, &dir, json!({"status":status}), None)?;
            }
            hook.seen = Some(if finished {
                Seen::Finished
            } else {
                Seen::Paused
            });
        }
        return Ok(());
    }
    let candidate = (|| -> Result<Option<(ActiveHook, Version, bool)>, Problem> {
        watches.manifest(&hook.id, &dir);
        let Some(file) = crate::path_safety::real_child_path(root, &dir.join("hook.json"), true)?
        else {
            hook.manifest = None;
            watches.scripts(&hook.id, []);
            return Ok(None);
        };
        let definition = hook.definition(&file, notified).inspect_err(|_| {
            watches.scripts(&hook.id, []);
        })?;
        let (scripts, missing_trigger) =
            checked_scripts(&definition, &dir, Some((watches, &hook.id)))?;
        let mut listeners = HashMap::new();
        for path in scripts {
            let metadata = fs::metadata(&path).map_err(|e| e.to_string())?;
            let modified = metadata.modified().map_err(|e| e.to_string())?;
            let len = metadata.len();
            let cached = match &hook.seen {
                Some(Seen::Active(version, _)) if !notified && !work.scripts.contains(&hook.id) => {
                    version
                        .listeners
                        .get(&path)
                        .copied()
                        .filter(|(time, size, _)| (*time, *size) == (modified, len))
                }
                _ => None,
            };
            let stamp = match cached {
                Some(stamp) => stamp,
                None => (
                    modified,
                    len,
                    git2::Oid::hash_file(git2::ObjectType::Blob, crate::native::host_path(&path))
                        .map_err(|e| e.to_string())?,
                ),
            };
            listeners.insert(path, stamp);
        }
        let repository = definition
            .repository(&hook.repository, root)
            .inspect_err(|_| {
                // A removable project can come back without a manifest change.
                watches.fallback.insert(hook.id.clone());
            })
            .map_err(|_| {
                Problem::new(
                    "invalid_project",
                    if definition.compact.is_some() {
                        "$.project"
                    } else {
                        "$.projectPath"
                    },
                    "Project directory unavailable",
                    "Use an accessible directory that does not contain Pi-n's data directory.",
                )
            })?;
        let active = ActiveHook {
            repository,
            definition,
        };
        let version = Version {
            json: serde_json::to_string(&active).map_err(|e| e.to_string())?,
            listeners,
        };
        Ok(Some((active, version, missing_trigger)))
    })();
    let previous = hook.seen.as_ref();
    let (failed_version, error) = match candidate {
        Ok(None) => {
            if !matches!(hook.seen, None | Some(Seen::Missing))
                || RECEIVER_FILES.iter().any(|f| dir.join(f).is_file())
            {
                deactivate(db, hook, &dir, true)?;
                changes::subscription(root, &hook.id, None);
                record_status(db, &hook.id, None, "inactive", None)?;
                for file in RECEIVER_FILES {
                    if let Some(path) =
                        crate::path_safety::real_child_path(root, &dir.join(file), true)?
                    {
                        fs::remove_file(path).map_err(|e| e.to_string())?;
                    }
                }
            }
            hook.seen = Some(Seen::Missing);
            return Ok(());
        }
        Ok(Some((active, version, missing))) => {
            match previous {
                Some(Seen::Active(last, was_missing)) if last == &version && !replaced => {
                    if *was_missing != missing || missing_status(&dir) {
                        publish_status(db, root, port, hook, &dir, &active, missing)?;
                        hook.seen = Some(Seen::Active(version, missing));
                    }
                    return Ok(());
                }
                Some(Seen::Failed(Some(last), error, time))
                    if last == &version
                        && !replaced
                        && !work.manifests.contains(&hook.id)
                        && !work.scripts.contains(&hook.id)
                        && time.elapsed() < RECONCILE =>
                {
                    if missing_status(&dir) {
                        write_invalid(db, hook, root, &dir, error)?;
                    }
                    return Ok(());
                }
                _ => {}
            }
            let activation = match activate(db, service, root, port, hook, &dir, &active, &version)
            {
                Ok(false) => return Ok(()),
                Ok(true) => publish_status(db, root, port, hook, &dir, &active, missing),
                Err(error) => Err(error),
            };
            match activation {
                Ok(()) => {
                    if previous.is_some() || matches!(active.definition.source, Source::Internal {})
                    {
                        changes::pending(root);
                    }
                    hook.seen = Some(Seen::Active(version, missing));
                    return Ok(());
                }
                Err(error) => (
                    Some(version),
                    Problem::activation(error).for_format(active.definition.compact.is_none()),
                ),
            }
        }
        Err(error) => {
            if !replaced && matches!(previous, Some(Seen::Failed(None,last,_)) if *last == error) {
                if missing_status(&dir) {
                    write_invalid(db, hook, root, &dir, &error)?;
                }
                return Ok(());
            }
            (None, error)
        }
    };
    deactivate(db, hook, &dir, false)?;
    changes::subscription(root, &hook.id, None);
    // Never leave the old Active cache behind if publishing the error fails.
    hook.seen = Some(Seen::Failed(failed_version, error.clone(), Instant::now()));
    write_invalid(db, hook, root, &dir, &error)?;
    Ok(())
}

#[derive(Default)]
struct Registry {
    hooks: HashMap<String, FileHook>,
    last_row: i64,
}

impl Registry {
    // file_hooks slots are append-only. A manager deletion revokes the owner
    // row, but its slot must not be reused below this watcher's cursor.
    fn refresh(&mut self, db: &Connection) -> Result<(), String> {
        let mut query = db
            .prepare_cached(
                "SELECT f.rowid,h.id,h.project,h.repository,h.token,
                        EXISTS(SELECT 1 FROM internal_pending p WHERE p.hook=f.id), h.editor
                 FROM file_hooks f JOIN hooks h ON h.id=f.id WHERE f.rowid>?1 ORDER BY f.rowid",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = query.query([self.last_row]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let id: String = row.get(1).map_err(|e| e.to_string())?;
            self.hooks.entry(id.clone()).or_insert(FileHook {
                id,
                project: row.get(2).map_err(|e| e.to_string())?,
                repository: row.get(3).map_err(|e| e.to_string())?,
                token: row.get(4).map_err(|e| e.to_string())?,
                current: row
                    .get::<_, String>(6)
                    .map_err(|e| e.to_string())?
                    .strip_prefix("current:")
                    .map(str::to_owned),
                seen: row
                    .get::<_, bool>(5)
                    .map_err(|e| e.to_string())?
                    .then_some(Seen::Pending),
                manifest: None,
            });
            self.last_row = row.get(0).map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

const RECONCILE: Duration = Duration::from_secs(30);
const POLL: Duration = Duration::from_secs(1);

struct Schedule {
    reconcile: Instant,
    poll: Instant,
    drain: Option<Instant>,
}

impl Schedule {
    fn next(
        &mut self,
        inbox: &changes::Inbox,
        watches: Option<&changes::Watches>,
    ) -> (changes::Batch, bool) {
        let deadline = self
            .drain
            .unwrap_or(self.reconcile)
            .min(self.reconcile)
            .min(self.poll);
        let mut work = inbox.take(deadline.saturating_duration_since(Instant::now()));
        let now = Instant::now();
        if now >= self.poll {
            self.poll = now + POLL;
            if let Some(watches) = watches {
                work.ids.extend(watches.fallback.iter().cloned());
            }
        }
        // A periodic sweep can use cached manifests. On a native overflow or
        // directory replacement, rebuild subscriptions and distrust the cache.
        let reconcile = work.all || now >= self.reconcile;
        if reconcile {
            self.reconcile = now + RECONCILE;
        }
        work.drain |= reconcile || self.drain.is_some_and(|until| now >= until);
        (work, reconcile)
    }
}

pub(in crate::server) fn watch(
    service: &Arc<Service>,
    root: &Path,
    port: u16,
    stop: Arc<AtomicBool>,
) -> Result<(), String> {
    let outbox = crate::store::Store::open_outbox(&root.join("events.sqlite"))?;
    // Before accepting input, resolve only provisional turns left by a crash.
    // Live scheduling still owns the normal settlement barrier.
    let mut recovery = internal::recover(&outbox, root)?;
    let mut db = if root.join("ambient-hooks.sqlite").is_file() {
        let db = initialize_database(root)?;
        db.execute(
            "UPDATE file_hooks SET active_definition=NULL WHERE active_definition IS NOT NULL",
            [],
        )
        .map_err(|e| e.to_string())?;
        Some(db)
    } else {
        None
    };
    let inbox = changes::Inbox::register(root);
    let service = Arc::downgrade(service);
    let root = root.to_owned();
    thread::Builder::new()
        .name("ambient-hook-files".into())
        .spawn(move || {
            let mut registry = Registry::default();
            let mut watches = None;
            let mut schedule = Schedule {
                reconcile: Instant::now(),
                poll: Instant::now(),
                drain: None,
            };
            while !stop.load(Ordering::Acquire) {
                let (mut work, reconcile) = schedule.next(&inbox, watches.as_ref());
                if stop.load(Ordering::Acquire) || service.strong_count() == 0 {
                    break;
                }
                // The regular poll also wakes idle watchers. A recovered seal
                // signals the normal drain even when no new input arrives.
                recovery.retry_due(&outbox, &root);
                if !work.drain && work.ids.is_empty() {
                    continue;
                }
                let Some(service) = service.upgrade() else {
                    break;
                };
                if db.is_none() {
                    if !root.join("ambient-hooks.sqlite").is_file() {
                        continue;
                    }
                    match initialize_database(&root) {
                        Ok(connection) => db = Some(connection),
                        Err(e) => {
                            eprintln!("Cannot open Hook database: {e}");
                            schedule.reconcile = Instant::now() + POLL;
                            continue;
                        }
                    }
                }
                let db = db.as_ref().unwrap();
                if reconcile || work.ids.iter().any(|id| !registry.hooks.contains_key(id)) {
                    if let Err(e) = registry.refresh(db) {
                        eprintln!("Cannot load Hook registrations: {e}");
                        schedule.reconcile = Instant::now() + POLL;
                        schedule.drain = None;
                        continue;
                    }
                }
                if work.all || (reconcile && watches.as_ref().is_some_and(|w| !w.available())) {
                    watches = None;
                }
                let watches =
                    watches.get_or_insert_with(|| changes::Watches::new(&root, inbox.clone()));
                if reconcile {
                    work.ids.extend(registry.hooks.keys().cloned());
                }
                for id in &work.ids {
                    let checks = work.checks.get(id);
                    let Some(hook) = registry.hooks.get_mut(id) else {
                        for reply in checks.into_iter().flatten() {
                            let _ = reply.send(Err("Unknown Hook ID".into()));
                        }
                        continue;
                    };
                    let result = sync_one(db, &service, &root, port, hook, watches, &work);
                    if matches!(hook.seen, Some(Seen::Deleted)) {
                        registry.hooks.remove(id);
                        for reply in checks.into_iter().flatten() {
                            let _ = reply.send(Err("Unknown Hook ID".into()));
                        }
                        continue;
                    }
                    if let Err(e) = &result {
                        eprintln!("Cannot synchronize Hook {id}: {e}");
                        watches.fallback.insert(id.clone());
                    }
                    if let Some(checks) = checks {
                        let report = match completion::finished(db, id) {
                            Err(error) => Err(error.to_string()),
                            Ok(true) => Ok(finished_report()),
                            Ok(false) if changes::pause_pending(&root, id) =>
                                Ok(json!({"status":"pending", "code":"receiver_pending", "retryable":true,
                                    "hint":"The pause state changed. Retry this check."})),
                            Ok(false) => result.and_then(|_| check_report(&root, hook)),
                        };
                        for reply in checks {
                            let _ = reply.send(report.clone());
                        }
                    }
                }
                // On startup reconcile files before consuming the durable backlog.
                // Afterwards, enqueue signals and busy retries don't touch any files.
                if work.drain {
                    let retained = |id: &str| {
                        // Deletion and permanent completion cancel queued work.
                        // Keep admitted turns for registrations awaiting validation.
                        registry
                            .hooks
                            .get(id)
                            .is_none_or(|h| !matches!(h.seen, Some(Seen::Missing | Seen::Finished)))
                    };
                    schedule.drain = match internal::drain(db, &service, &root, &outbox, retained) {
                        Ok(false) => match outbox.next_outbox_retry() {
                            Ok(delay) => delay.map(|delay| Instant::now() + delay),
                            Err(e) => {
                                eprintln!("Cannot read Hook retry schedule: {e}");
                                Some(Instant::now() + POLL)
                            }
                        },
                        Ok(true) => Some(Instant::now() + Duration::from_millis(250)),
                        Err(e) => {
                            eprintln!("Cannot drain internal Hooks: {e}");
                            Some(Instant::now() + Duration::from_secs(1))
                        }
                    };
                }
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ambient_pause_coalesced_resume_requires_fresh_activation() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let project = tempfile::tempdir().unwrap();
        let repo = project.path();
        let service = Arc::new(Service {
            runtime: Mutex::new(Runtime::open_lazy(&root).unwrap()),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), Condvar::new()),
            planning: AtomicBool::new(false),
            extension: root.join("unused"),
        });
        let db = initialize_database(&root).unwrap();
        let draft = draft(&json!({"repository":repo}), &service).unwrap();
        let file = PathBuf::from(draft["definitionPath"].as_str().unwrap());
        let id = file
            .parent()
            .unwrap()
            .file_name()
            .unwrap()
            .to_str()
            .unwrap();
        let inbox = changes::Inbox::register(&root);
        let mut watches = changes::Watches::new(&root, inbox.clone());
        let mut registry = Registry::default();
        registry.refresh(&db).unwrap();
        let hook = registry.hooks.get_mut(id).unwrap();
        let mut sync = |batch: &changes::Batch| {
            sync_one(&db, &service, &root, 1234, hook, &mut watches, batch).unwrap();
        };
        let enabled = || {
            db.query_row(
                "SELECT active_definition IS NOT NULL FROM file_hooks WHERE id=?1",
                [id],
                |r| r.get::<_, bool>(0),
            )
            .unwrap()
        };
        let pause = |paused: bool| {
            artifacts::set_paused(
                &json!({
                    "repository":repo, "hookId":id, "paused":paused
                }),
                &service,
            )
            .unwrap();
        };
        let manifest = json!({"on":["build","pi:*"],"prompt":"ok"});
        fs::write(&file, manifest.to_string()).unwrap();
        sync(&changes::Batch::default());
        assert!(enabled());
        assert_eq!(
            changes::subscriptions(&root, repo.to_str().unwrap())
                .0
                .len(),
            1
        );
        pause(false);
        assert!(
            enabled(),
            "redundant resume must not disable a running Hook"
        );
        pause(true);
        assert!(!enabled());
        assert!(changes::subscriptions(&root, repo.to_str().unwrap())
            .0
            .is_empty());
        pause(false);
        assert!(!enabled(), "resume must never reopen the previous snapshot");
        // Both transitions happened before the watcher took one batch. The
        // cached version is identical but must be republished and subscribed.
        let batch = inbox.take(Duration::ZERO);
        assert!(batch.pause_changed.contains(id));
        sync(&batch);
        assert!(enabled());
        assert_eq!(
            changes::subscriptions(&root, repo.to_str().unwrap())
                .0
                .len(),
            1
        );
        pause(true);
        fs::write(&file, "{}").unwrap();
        pause(false);
        sync(&inbox.take(Duration::ZERO));
        assert!(!enabled());
        let public = fs::read(file.with_file_name(STATUS_FILE)).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&public).unwrap()["status"],
            "invalid"
        );
    }

    #[test]
    fn ambient_finished_survives_registration_reload_and_stale_publication() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let project = tempfile::tempdir().unwrap();
        let repo = project.path();
        let service = Arc::new(Service {
            runtime: Mutex::new(Runtime::open_lazy(&root).unwrap()),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), Condvar::new()),
            planning: AtomicBool::new(false),
            extension: root.join("unused"),
        });
        let mut db = initialize_database(&root).unwrap();
        let draft = draft(&json!({"repository":repo}), &service).unwrap();
        let file = PathBuf::from(draft["definitionPath"].as_str().unwrap());
        let dir = file.parent().unwrap();
        let id = dir.file_name().unwrap().to_str().unwrap();
        let manifest = json!({"on":["pi:*","ready"],"prompt":"done"});
        fs::write(&file, manifest.to_string()).unwrap();
        let load = |db: &Connection| {
            let inbox = changes::Inbox::register(&root);
            let mut watches = changes::Watches::new(&root, inbox.clone());
            let mut registry = Registry::default();
            registry.refresh(db).unwrap();
            let hook = registry.hooks.get_mut(id).unwrap();
            sync_one(
                db,
                &service,
                &root,
                1234,
                hook,
                &mut watches,
                &changes::Batch::default(),
            )
            .unwrap();
            (inbox, check_report(&root, hook).unwrap())
        };
        let (inbox, report) = load(&db);
        assert_eq!(report["status"], "active");
        let version: String = db
            .query_row(
                "SELECT active_definition FROM file_hooks WHERE id=?1",
                [id],
                |r| r.get(0),
            )
            .unwrap();
        db.execute(
            "INSERT INTO internal_pending VALUES(?1,'stale',?2,'{}','[]')",
            params![id, version],
        )
        .unwrap();
        let permit = completion::Permit::reserve(id).unwrap();
        assert!(!permit
            .commit(&mut db, &root, dir, "outdated", None)
            .unwrap());
        assert!(!completion::finished(&db, id).unwrap());
        assert!(permit.commit(&mut db, &root, dir, &version, None).unwrap());
        drop(permit);
        assert!(changes::subscriptions(&root, repo.to_str().unwrap())
            .0
            .is_empty());
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM internal_pending", [], |r| r
                .get::<_, usize>(0))
                .unwrap(),
            0
        );
        record_status(&db, id, Some("stale"), "active", None).unwrap();
        assert!(completion::finished(&db, id).unwrap());
        drop(inbox);
        drop(db);
        // A new receiver and registry must use the DB even if status files
        // were lost or the user has since edited the original manifest.
        fs::remove_file(dir.join(STATUS_FILE)).unwrap();
        fs::write(&file, json!({"on":"*","prompt":"replacement"}).to_string()).unwrap();
        let db = initialize_database(&root).unwrap();
        let (_inbox, report) = load(&db);
        assert_eq!(report["status"], "finished");
        assert!(db
            .query_row(
                "SELECT active_definition IS NULL FROM file_hooks WHERE id=?1",
                [id],
                |r| r.get::<_, bool>(0)
            )
            .unwrap());
        let status: Value =
            serde_json::from_slice(&fs::read(dir.join(STATUS_FILE)).unwrap()).unwrap();
        assert_eq!(status, json!({"status":"finished"}));
    }

    #[test]
    fn ambient_check_reports_reentry_without_changing_old_subscription_snapshots() {
        let mut manifest = json!({"on":["pi:*", "custom"], "prompt":"x"});
        let snapshot = |manifest: &Value| {
            let def = compact::parse(&serde_json::to_vec(manifest).unwrap(), None).unwrap();
            serde_json::to_string(&def).unwrap()
        };
        let original = snapshot(&manifest);
        assert!(!original.contains("reentrant"));
        for enabled in [false, true] {
            manifest["reentrant"] = json!(enabled);
            let encoded = snapshot(&manifest);
            assert_eq!(encoded == original, !enabled);
            let restored = serde_json::from_str(&encoded).unwrap();
            let mut report = json!({});
            add_trigger_scope(&mut report, &restored);
            assert_eq!(report["reentrant"], enabled);
            let hint = report["reentryHint"].as_str().unwrap();
            assert_eq!(hint.contains("reentrant:true"), !enabled);
        }
    }

    #[test]
    fn ambient_check_trigger_scope_bounds_event_names_and_selector_count() {
        let short = "改".repeat(100);
        let long = format!("{short}*");
        for count in [1, CHECK_LIMIT, CHECK_LIMIT + 1] {
            let mut on = vec![short.clone(); count];
            if count == 1 {
                on[0] = long.clone();
            }
            let manifest = json!({"name":"test","on":on,"prompt":"run"});
            let def = compact::parse(manifest.to_string().as_bytes(), None).unwrap();
            let mut report = json!({});
            add_trigger_scope(&mut report, &def);
            assert_eq!(report["triggerCount"], count);
            assert_eq!(
                report["eventsTruncated"].as_bool().unwrap_or(false),
                count != CHECK_LIMIT
            );
            for key in ["events", "triggerScope"] {
                assert_eq!(
                    report[key].as_array().unwrap().len(),
                    count.min(CHECK_LIMIT)
                );
            }
            assert_eq!(report["events"][0], short);
            assert_eq!(report["triggerScope"][0]["event"], short);
            assert_eq!(report["triggerScope"][0]["wildcard"], count == 1);
        }
    }

    #[test]
    fn ambient_watch_public_status_distinguishes_default_route_from_draft_binding() {
        let id = Uuid::new_v4().to_string();
        let classify = |body: Value| {
            let def = compact::parse(body.to_string().as_bytes(), Some(&id)).unwrap();
            default_target(&def, Some(&id))
        };
        assert_eq!(
            classify(json!({"on":"x", "handler":"a.js"})),
            Some("new-direct")
        );
        assert_eq!(
            classify(json!({"on":"x", "handler":"a.js", "target":"current"})),
            Some("current")
        );
        assert_eq!(
            classify(json!({"name":"legacy","wakeEvent":"x","triggerScript":"a.js"})),
            None
        );
        assert_eq!(
            classify(json!({"on":"x", "handler":"a.js", "prompt":"go"})),
            Some("new-direct")
        );
        assert_eq!(
            classify(json!({"on":"x", "target":"current", "prompt":"go"})),
            Some("current")
        );
        assert_eq!(
            classify(json!({"on":"x", "target":{"run":id}, "prompt":"go"})),
            Some("current")
        );
        assert_eq!(
            classify(json!({"on":"x", "target":Uuid::new_v4().to_string(), "prompt":"go"})),
            Some("existing")
        );
        assert_eq!(
            classify(json!({"on":"x", "target":{"mode":"compile"}, "prompt":"go"})),
            Some("new-compile")
        );
    }

    #[test]
    fn ambient_watch_migrates_and_loads_only_new_registrations() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        assert!(database(root).is_err());
        let path = root.join("ambient-hooks.sqlite");
        assert!(!path.exists());
        Connection::open(path)
            .unwrap()
            .execute_batch(
                "CREATE TABLE file_hooks (id TEXT PRIMARY KEY, active_definition TEXT);
             INSERT INTO file_hooks(id) VALUES('old');",
            )
            .unwrap();
        let db = initialize_database(root).unwrap();
        db.execute(
            "INSERT INTO hooks VALUES ('old','project','repo','token','',NULL)",
            [],
        )
        .unwrap();
        let mut registry = Registry::default();
        registry.refresh(&db).unwrap();
        assert_eq!(registry.hooks["old"].token, "token");
        let cursor = registry.last_row;
        db.execute_batch(
            "INSERT INTO hooks VALUES ('new','project','repo','token2','',NULL);
                          INSERT INTO file_hooks(id) VALUES('new');",
        )
        .unwrap();
        registry.refresh(&db).unwrap();
        assert_eq!(registry.hooks.len(), 2);
        assert!(registry.last_row > cursor);
        assert_eq!(registry.hooks["new"].token, "token2");
        // Prove neither the hot path nor a second initialization replays setup DDL.
        db.execute("DROP INDEX internal_subscriptions", []).unwrap();
        for connection in [database(root).unwrap(), initialize_database(root).unwrap()] {
            assert_eq!(
                connection
                    .query_row(
                        "SELECT count(*) FROM sqlite_master WHERE name='internal_subscriptions'",
                        [],
                        |r| r.get::<_, i64>(0)
                    )
                    .unwrap(),
                0
            );
        }
    }

    #[test]
    fn ambient_watch_native_save_bypasses_unchanged_metadata() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("hook.json");
        let mut hook = FileHook {
            id: "draft".into(),
            project: String::new(),
            repository: String::new(),
            token: String::new(),
            current: None,
            seen: None,
            manifest: None,
        };
        let manifest = |name: &str| {
            json!({"name":name,"wakeEvent":"build","matchFields":{},"dynamicPrompt":"report"})
                .to_string()
        };
        fs::write(&file, manifest("old")).unwrap();
        assert_eq!(hook.definition(&file, false).unwrap().name, "old");
        let time = fs::metadata(&file).unwrap().modified().unwrap();
        crate::path_safety::write_file_no_follow(&file, manifest("new").as_bytes()).unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(time)
            .unwrap();
        assert_eq!(hook.definition(&file, false).unwrap().name, "old");
        assert_eq!(hook.definition(&file, true).unwrap().name, "new");
        fs::write(&file, manifest("changed-length")).unwrap();
        assert_eq!(
            hook.definition(&file, false).unwrap().name,
            "changed-length"
        );
    }

    #[test]
    fn ambient_watch_restores_pending_only_for_unchanged_available_hooks() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let projects = tempfile::tempdir().unwrap();
        let service = Arc::new(Service {
            runtime: Mutex::new(Runtime::open_lazy(&root).unwrap()),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), Condvar::new()),
            planning: AtomicBool::new(false),
            extension: root.join("unused"),
        });
        let db = initialize_database(&root).unwrap();
        // Model a restart: the queue was committed, but no worker claimed it.
        let seed = |name: &str, count: usize| {
            let repo = projects.path().join(name);
            fs::create_dir(&repo).unwrap();
            let draft = draft(&json!({"repository":repo}), &service).unwrap();
            let manifest = PathBuf::from(draft["definitionPath"].as_str().unwrap());
            let dir = manifest.parent().unwrap();
            let id = dir.file_name().unwrap().to_str().unwrap().to_owned();
            fs::write(
                dir.join("scripts/log.cjs"),
                "require('fs').appendFileSync('log','x')",
            )
            .unwrap();
            let body = json!({"name":name,"source":{"type":"internal"},"wakeEvent":internal::EVENT,
                "triggerScript":"scripts/log.cjs"});
            fs::write(&manifest, body.to_string()).unwrap();
            let definition: Definition = serde_json::from_value(body).unwrap();
            let repository = definition
                .repository(repo.to_str().unwrap(), &root)
                .unwrap();
            let version = serde_json::to_string(&ActiveHook {
                repository,
                definition,
            })
            .unwrap();
            for n in 0..count {
                let event = format!("turn:{name}:{n}");
                let data = json!({"id":event,"type":internal::EVENT,"payload":{"runId":name,"status":"completed"}});
                db.execute(
                    "INSERT INTO internal_pending VALUES(?1,?2,?3,?4,'[]')",
                    params![id, event, version, data.to_string()],
                )
                .unwrap();
            }
            (id, repo, manifest)
        };
        let (offline, repo, _) = seed("offline", 1);
        // More than a full page is unavailable. Ready rows must not starve.
        let (blocked, absent, _) = seed("blocked", 32);
        let (deleted, _, removed) = seed("deleted", 1);
        let (edited, _, changed) = seed("edited", 1);
        let (ready, _, _) = seed("ready", 1);
        let detached = projects.path().join("detached");
        fs::rename(&repo, &detached).unwrap();
        fs::rename(absent, projects.path().join("other")).unwrap();
        fs::remove_file(removed).unwrap();
        fs::write(
            changed,
            json!({"name":"edited","wakeEvent":"different","triggerScript":"scripts/log.cjs"})
                .to_string(),
        )
        .unwrap();
        let pending = |id: &str| {
            db.query_row(
                "SELECT COUNT(*) FROM internal_pending WHERE hook=?1",
                [id],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
        };
        let completed = |id: &str| {
            db.query_row(
                "SELECT EXISTS(SELECT 1 FROM deliveries WHERE hook=?1 AND status='completed')",
                [id],
                |r| r.get::<_, bool>(0),
            )
            .unwrap()
        };
        let wait = |id: &str| {
            let deadline = Instant::now() + Duration::from_secs(6);
            while !completed(id) {
                assert!(Instant::now() < deadline, "no delivery for {id}");
                thread::sleep(Duration::from_millis(20));
            }
        };
        let stop = Arc::new(AtomicBool::new(false));
        watch(&service, &root, 1234, stop.clone()).unwrap();
        wait(&ready);
        assert_eq!((pending(&offline), pending(&blocked)), (1, 32));
        assert_eq!((pending(&deleted), pending(&edited)), (0, 0));
        assert!(!completed(&deleted) && !completed(&edited));
        fs::rename(detached, &repo).unwrap();
        wait(&offline);
        assert_eq!(pending(&offline), 0);
        assert_eq!(fs::read_to_string(repo.join("log")).unwrap(), "x");
        assert_eq!(pending(&blocked), 32);
        stop.store(true, Ordering::Release);
        changes::pending(&root);
    }

    #[test]
    fn ambient_watch_queue_and_busy_retries_do_not_rescan() {
        let inbox = changes::Inbox::default();
        let later = Instant::now() + RECONCILE;
        let mut schedule = Schedule {
            reconcile: later,
            poll: later,
            drain: Some(Instant::now()),
        };
        let (work, full) = schedule.next(&inbox, None);
        assert!(work.drain && !full && work.ids.is_empty());
        schedule.drain = None;
        schedule.poll = Instant::now();
        let (work, full) = schedule.next(&inbox, None);
        assert!(!work.drain && !full && work.ids.is_empty());
        schedule.reconcile = Instant::now();
        let (work, full) = schedule.next(&inbox, None);
        assert!(work.drain && full && !work.all);
    }
}
