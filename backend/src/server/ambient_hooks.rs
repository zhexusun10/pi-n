//! Project-owned event definitions. Only the receiver turns event data into Pi input.
use super::*;
pub(super) mod artifacts;
mod changes;
pub(super) mod check;
mod compact;
mod completion;
mod diagnostic;
mod files;
mod guide;
mod inputs;
pub(crate) mod internal;
mod listeners;
mod models;
#[cfg(test)]
mod observation_tests;
mod output;
mod prompt;
mod stream;
mod trigger_script;
mod wake;
use crate::api_contract::{ControlAction, ControlRequest};
use diagnostic::Problem;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::path::Path;

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Mode {
    Direct,
    Compile,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Definition {
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    project_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dynamic_prompt: Option<String>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    inputs: inputs::Inputs,
    #[serde(skip_serializing_if = "Option::is_none")]
    mode: Option<Mode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thinking_level: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    planner_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    planner_thinking_level: Option<String>,
    /// None creates a fresh Run on each matching delivery.
    target_run_id: Option<String>,
    source: Source,
    compact: compact::Plan,
}

// Struct variants make serde reject stray fields even for sources without options.
#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
enum Source {
    External {},
    Internal {},
}

#[cfg(test)]
fn test_definition(manifest: Value) -> Definition {
    compact::parse(manifest.to_string().as_bytes(), None).unwrap()
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct HookEvent {
    // Keep the sorted key order of the original Value::to_string() receipts.
    id: String,
    payload: Map<String, Value>,
    #[serde(rename = "type")]
    kind: String,
}

// Some Windows tools prefix UTF-8 JSON with a BOM. Count the original bytes
// against each limit and strip only the signature, never text inside the JSON.
fn json_document(bytes: &[u8]) -> &[u8] {
    bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes)
}

impl HookEvent {
    fn decode(bytes: &[u8]) -> Result<Self, HttpFailure> {
        // Serde also accepts positional arrays for named structs. Read the
        // object directly: a Value intermediate would discard duplicate keys.
        if !bytes.trim_ascii_start().starts_with(b"{") {
            return Err((400, "Expected a Hook event object".into()));
        }
        serde_json::from_slice(bytes).map_err(|_| {
            (
                400,
                "Expected string id and type, and an object payload".into(),
            )
        })
    }

    fn encoded(&self) -> String {
        serde_json::to_string(self).expect("Hook events contain only JSON values")
    }
}

impl Definition {
    fn validate(&self) -> Result<(), String> {
        if self.name.trim().is_empty() {
            return Err("Hook name is required".into());
        }
        if self
            .target_run_id
            .as_deref()
            .is_some_and(|id| id.trim().is_empty())
        {
            return Err("targetRunId must be a non-empty conversation ID".into());
        }
        match &self.dynamic_prompt {
            Some(text) if text.trim().is_empty() => {
                return Err("The prompt must not be blank; omit it for a script-only Hook".into())
            }
            Some(text) => {
                inputs::validate(&self.inputs)?;
                prompt::prepare(text, self, None)?;
            }
            None if !self.inputs.is_empty() => return Err("Hook inputs require a prompt".into()),
            None if self.handler().is_none() => return Err("A Hook needs a prompt or handler".into()),
            None => {}
        }
        if serde_json::to_vec(self).map_err(|e| e.to_string())?.len() > 32 * 1024 {
            return Err("Hook definition exceeds 32 KiB".into());
        }
        Ok(())
    }

    fn handler(&self) -> Option<&compact::Program> {
        self.compact.handler.as_ref()
    }

    fn accepts_external(&self) -> bool {
        self.compact.external()
    }

    fn matches_event(&self, event: &HookEvent) -> bool {
        self.compact.accepts(event)
    }

    fn prepare_wake(
        &self,
        id: &str,
        directory: &Path,
        event: &HookEvent,
        decision: Option<&Value>,
    ) -> Result<Option<prompt::Prompt>, String> {
        let Some(template) = &self.dynamic_prompt else {
            return Ok(None);
        };
        let mut inputs = json!({
            "hook": {"id": id, "name": self.name, "directory": crate::native::host_path(directory)},
            "event": event
        });
        if let Some(value) = decision {
            inputs["data"] = value.clone();
        }
        prompt::prepare(template, self, Some(&inputs)).map(Some)
    }

    fn wake_target(&self, task: prompt::Prompt) -> (String, prompt::Prompt) {
        let run = self
            .target_run_id
            .clone()
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        (run, task)
    }

    fn record_target(&self, db: &Connection, repository: &str, run: &str) -> Result<(), String> {
        db.execute(
            "INSERT OR IGNORE INTO hook_runs(project,run_id,name) VALUES (?1,?2,?3)",
            params![
                crate::path_identity::path_key(Path::new(repository)),
                run,
                self.name
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }
}

const PORT_FILE: &str = "ambient-hook-port";

pub(super) fn publish_port(root: &Path, port: u16) -> Result<(), String> {
    let mut file = tempfile::NamedTempFile::new_in(root).map_err(|e| e.to_string())?;
    writeln!(file, "{port}").map_err(|e| e.to_string())?;
    file.persist(root.join(PORT_FILE))
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn open_database(root: &Path, flags: OpenFlags) -> Result<Connection, String> {
    let path = root.join("ambient-hooks.sqlite");
    crate::path_safety::real_child_path(root, &path, true)?;
    if flags.contains(OpenFlags::SQLITE_OPEN_CREATE) {
        if let Some(probe) = crate::sqlite::probe_database(&path)? {
            if !crate::sqlite::is_uninitialized(&probe)? {
                require_database_format(&probe)?;
            }
        }
    }
    #[cfg(unix)]
    if flags.contains(OpenFlags::SQLITE_OPEN_CREATE) {
        use std::os::unix::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(&path)
            .map_err(|e| e.to_string())?;
    }
    let db = Connection::open_with_flags(path, flags).map_err(|e| e.to_string())?;
    if !flags.contains(OpenFlags::SQLITE_OPEN_CREATE) {
        require_database_format(&db)?;
    }
    Ok(db)
}

use crate::hook_resources::{require_database_format, APPLICATION_ID, DATABASE_FORMAT};

// Only startup and draft creation may create the database. In particular,
// receipt lookups and Run callbacks never execute DDL or create an empty store.
fn database(root: &Path) -> Result<Connection, String> {
    open_database(root, OpenFlags::SQLITE_OPEN_READ_WRITE)
}

fn initialize_database(root: &Path) -> Result<Connection, String> {
    let mut db = open_database(
        root,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
    )?;
    // Concurrent draft creation and receiver startup serialize the first write.
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    if crate::sqlite::is_uninitialized(&tx)? {
        tx.execute_batch("
    CREATE TABLE hooks (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, repository TEXT NOT NULL,
      token TEXT NOT NULL, current_run_id TEXT
    );
    CREATE TABLE file_hooks (id TEXT PRIMARY KEY, active_definition TEXT);
    CREATE INDEX internal_subscriptions ON file_hooks(id)
      WHERE json_extract(active_definition,'$.definition.source.type')='internal';
    CREATE TABLE deliveries (hook TEXT NOT NULL, event TEXT NOT NULL, body TEXT NOT NULL, run_id TEXT NOT NULL, status TEXT NOT NULL, error TEXT, received_at INTEGER NOT NULL, PRIMARY KEY(hook,event));
    CREATE INDEX deliveries_by_run ON deliveries(run_id);
    CREATE TABLE internal_turns(run TEXT PRIMARY KEY, seq INTEGER NOT NULL);
    CREATE TABLE internal_pending(hook TEXT NOT NULL,event TEXT NOT NULL,definition TEXT NOT NULL,body TEXT NOT NULL,path TEXT NOT NULL,PRIMARY KEY(hook,event));
    CREATE TABLE hook_runs (
      project TEXT NOT NULL, run_id TEXT NOT NULL, name TEXT NOT NULL, last_wake_at INTEGER, PRIMARY KEY(project,run_id)
    );
    CREATE TABLE hook_state (id TEXT PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0,
        name TEXT, status TEXT, error TEXT);
    CREATE INDEX deliveries_recent ON deliveries(hook, received_at);
    ").map_err(|e| e.to_string())?;
        tx.pragma_update(None, "application_id", APPLICATION_ID).map_err(|e| e.to_string())?;
        tx.pragma_update(None, "user_version", DATABASE_FORMAT).map_err(|e| e.to_string())?;
    } else {
        require_database_format(&tx)?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(db)
}

use crate::hook_resources::hook_directory;

fn prepare_directory(root: &Path, directory: &Path) -> Result<(), String> {
    for name in ["scripts", "localData"] {
        let path = directory.join(name);
        crate::path_safety::real_child_path(root, &path, false)?;
        fs::create_dir_all(&path).map_err(|e| e.to_string())?;
        crate::path_safety::real_child_path(root, &path, false)?;
    }
    Ok(())
}

fn read_definition(
    file: &Path,
    metadata: &fs::Metadata,
    current: Option<&str>,
) -> Result<Definition, Problem> {
    if !metadata.is_file() || metadata.len() > 64 * 1024 {
        return Err(Problem::new(
            "invalid_file",
            "$",
            "Cannot read hook.json",
            "Save a regular hook.json file of at most 64 KiB at the draft path.",
        ));
    }
    let bytes = fs::read(file).map_err(|e| e.to_string())?;
    compact::parse(&bytes, current)
}

fn target_mode(repository: &str, state: &Snapshot) -> Result<Mode, String> {
    if !state.repository().is_some_and(|bound| same_repository_binding(repository, bound)) {
        return Err("Target conversation belongs to a different project".into());
    }
    match state.plan_type() {
        Some("serial") => Ok(Mode::Direct),
        Some("graph") => Ok(Mode::Compile),
        _ => Err("Target conversation has no execution mode".into()),
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct ActiveHook {
    repository: String,
    definition: Definition,
}

impl Definition {
    fn repository(&self, origin: &str, root: &Path) -> Result<String, String> {
        let directory = self
            .project_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|path| Path::new(origin).join(path))
            .unwrap_or_else(|| PathBuf::from(origin));
        check_data_location(root, &directory)?;
        let actual = crate::path_identity::actual_path(&directory)?;
        Ok(crate::native::host_path(&actual)
            .to_string_lossy()
            .into_owned())
    }
}

fn check_data_location(root: &Path, repo: &Path) -> Result<(), String> {
    if !repo.is_absolute() || !repo.is_dir() {
        return Err("Select a project directory".into());
    }
    if root
        .canonicalize()
        .map_err(|e| e.to_string())?
        .starts_with(repo.canonicalize().map_err(|e| e.to_string())?)
    {
        return Err("Configure a pi-n data directory outside this project".into());
    }
    Ok(())
}

// Use the same project main session as sidebar export. Only locate the existing
// file; never export or parse its contents just to create a Hook.
fn log_path(root: &Path, state: &Snapshot) -> Option<PathBuf> {
    let (file, _) = session_export::main_session_file(root, state).ok()??;
    Some(crate::native::host_path(&file))
}

pub(super) fn draft(body: &Value, service: &Arc<Service>) -> Result<Value, String> {
    let repository: String = argument(body, "repository")?;
    let root = service_data_root(service)?;
    let repo = Path::new(&repository);
    check_data_location(&root, repo)?;
    let project = crate::path_identity::path_key(repo);
    let id = Uuid::new_v4().to_string();
    let directory = hook_directory(&root, &project, &id)?;
    // Bind the draft once. Delivery never consults a later sidebar selection.
    let selected = body
        .get("sourceRunId")
        .and_then(Value::as_str)
        .and_then(|run| {
            let state = history(run.into(), service).ok()?;
            (state.run_id == run
                && state.repository().is_some_and(|bound| same_repository_binding(&repository, bound)))
            .then_some(state)
        });
    let mut db = initialize_database(&root)?;
    let tx = db.transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO hooks(id,project,repository,token,current_run_id) VALUES (?1,?2,?3,?4,?5)",
        params![
            id,
            project,
            repository,
            Uuid::new_v4().simple().to_string(),
            selected.as_ref().map(|state| state.run_id.as_str())
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.execute("INSERT INTO file_hooks(id) VALUES (?1)", [&id])
        .map_err(|e| e.to_string())?;
    prepare_directory(&root, &directory)?;
    tx.commit().map_err(|e| e.to_string())?;
    let mut destination = json!({
        "definitionPath": crate::native::host_path(&directory.join("hook.json")),
        "scriptsDirectory": crate::native::host_path(&directory.join("scripts")),
        "localData": crate::native::host_path(&directory.join("localData")),
        "dataRoot": crate::native::host_path(&root),
    });
    if let Some(command) = check::command(&id)? {
        destination["checkCommand"] = json!(command);
    }
    changes::refresh(&root, id);
    // A new conversation may not have a session file yet. Never substitute a
    // different Run's log if the sidebar changed while the draft was opening.
    if let Some(state) = selected {
        destination["currentRunId"] = json!(state.run_id);
        if let Ok(mode) = target_mode(&repository, &state) {
            destination["currentMode"] = json!(mode);
        }
        if let Some(path) = log_path(&root, &state) {
            destination["sourceLogPath"] = json!(path);
        }
    }
    if body["modelCatalog"] == true {
        // Optional reference material. Provider availability must never gate a
        // script-only draft, or a Hook that simply inherits the target profile.
        if let Ok(path) = models::write_reference(&root, &directory) {
            destination["modelCatalogPath"] = json!(path);
        }
    }
    let reference = guide::write(&root, &directory, body["language"] == "zh-CN", &destination)?;
    destination["referenceDirectory"] = json!(reference);
    Ok(destination)
}

fn validate_binding(
    definition: &Definition,
    repository: &str,
    service: &Arc<Service>,
    catalog: Option<&Value>,
) -> Result<(), String> {
    if let Some(target) = &definition.target_run_id {
        let state =
            history(target.clone(), service).map_err(|_| "Target conversation unavailable")?;
        let mode = target_mode(repository, &state)?;
        if let Some(catalog) = catalog {
            match mode {
                Mode::Direct => {
                    let mut config = state.effective_execution_config().ok_or("Target project unavailable")?;
                    definition.apply_execution_models(&mut config, catalog)?;
                }
                Mode::Compile => {
                    let mut config = state.effective_config().ok_or("Target project unavailable")?;
                    definition.apply_models(&mut config, mode, catalog)?;
                }
            }
        }
    } else if let Some(catalog) = catalog {
        let mut config = bootstrap_projection(service, true, false, false)?.config;
        definition.apply_models(
            &mut config,
            definition.mode.unwrap_or(Mode::Direct),
            catalog,
        )?;
    }
    Ok(())
}

pub(super) fn runs(body: &Value, service: &Arc<Service>) -> Result<Value, String> {
    let repository: String = argument(body, "repository")?;
    let root = service_data_root(service)?;
    if !root.join("ambient-hooks.sqlite").exists() {
        return Ok(json!({"runs":[], "hasHooks":false}));
    }
    let db = open_database(&root, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let project = crate::path_identity::path_key(Path::new(&repository));
    // A project can have live Hooks but no remaining sidebar conversations.
    let response = |runs: Vec<Value>| -> Result<Value, String> {
        let has_hooks = db
            .prepare(
                "SELECT 1 FROM hooks h JOIN file_hooks f USING(id) LEFT JOIN hook_state s USING(id)
                 WHERE h.project=?1 AND (f.active_definition IS NOT NULL OR s.paused=1
                   OR (s.id IS NOT NULL AND s.status IS NOT 'inactive')) LIMIT 1",
            )
            .and_then(|mut query| query.exists([&project]))
            .map_err(|e| e.to_string())?;
        Ok(json!({"runs":runs, "hasHooks":has_hooks}))
    };
    let mut query = db
        .prepare(
            "SELECT run_id, name, last_wake_at FROM hook_runs
             WHERE project=?1 AND last_wake_at IS NOT NULL",
        )
        .map_err(|e| e.to_string())?;
    let rows = query
        .query_map([&project], |r| {
            let name: String = r.get(1)?;
            let wake: Option<i64> = r.get(2)?;
            Ok((r.get::<_, String>(0)?, (name, wake)))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<std::collections::BTreeMap<_, _>, _>>()
        .map_err(|e| e.to_string())?;
    let events = root.join("events.sqlite");
    if !events.is_file() {
        return response(Vec::new());
    }
    let reader = history_reader(&root)?;
    // Authoring is display metadata only. Never grant a writer the access of a
    // delivery target or mistake the selected Compile for its Direct writer.
    let mut rows = rows;
    artifacts::for_each_author(&reader, &db, &root, &project, |_, run| {
        rows.entry(run)
            .or_insert_with(|| ("Ambient Hook".into(), None));
    })?;
    let ids: Vec<_> = rows.keys().map(String::as_str).collect();
    let visible = reader.visible_run_ids(&ids)?;
    let mut result = Vec::new();
    for (id, (name, wake)) in rows {
        if visible.contains(&id) {
            let mut item = json!({"runId":id, "name":name});
            if let Some(at) = wake {
                item["lastWakeAt"] = json!(at);
            }
            result.push(item);
        }
    }
    response(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ambient_direct_wake_cannot_follow_a_retired_writer_or_release_a_new_pause() {
        let root = tempfile::tempdir().unwrap();
        let service = crate::server::service_responsiveness_tests::primary(root.path());
        service.driving.store(true, Ordering::SeqCst); // no worker launch
        let (live, paused) = {
            let mut rt = service.runtime.lock().unwrap();
            let config = json!({"repository":root.path(),"model":"test/model"});
            rt.open_direct_fixture("work".into(), serde_json::from_value(config).unwrap(), None).unwrap();
            rt.emit(EventKind::Started {
                execution: serde_json::from_value(json!({
                    "id":"writer","node":"task","sessionId":"session","revision":1,
                    "attempt":1,"status":"running","worktree":root.path(),"before":"base","startedAt":1
                })).unwrap(),
                message_sequences: None, fresh_restart: false,
            }).unwrap();
            let live = DirectWake::capture(&rt.state);
            rt.emit(EventKind::Finished {
                execution_id: "writer".into(), head: "result".into(),
                output: String::new(), output_bytes: 0, metrics: None,
            }).unwrap();
            rt.emit(EventKind::Settled).unwrap();
            rt.pause(true).unwrap();
            (live, DirectWake::capture(&rt.state))
        };
        assert!(submit_direct_wake(&service, live, "stale".into(), || panic!("retired")).is_err());
        assert_eq!(service.runtime.lock().unwrap().state.event_cursor(), paused.seen);
        submit_direct_wake(&service, paused, "  /goal next".into(), || {
            service.runtime.lock().unwrap().pause(true).unwrap();
        }).unwrap();
        let rt = service.runtime.lock().unwrap();
        assert!(rt.state.paused);
        let pending = &rt.state.nodes["task"].pending_messages;
        assert_eq!(pending.len(), 1);
        assert!(pending[0].literal_slash, "Hook text must not invoke a Pi command");
        service.driving.store(false, Ordering::SeqCst);
    }

    #[test]
    fn ambient_hook_rejects_noncurrent_stores_without_modifying_them() {
        for (application, version) in [(0, 0), (0, DATABASE_FORMAT), (APPLICATION_ID, 999)] {
            let root = tempfile::tempdir().unwrap();
            let path = root.path().join("ambient-hooks.sqlite");
            let db = Connection::open(&path).unwrap();
            db.execute_batch("CREATE TABLE original(value); INSERT INTO original VALUES('keep');").unwrap();
            db.pragma_update(None, "application_id", application).unwrap();
            db.pragma_update(None, "user_version", version).unwrap();
            drop(db);
            let before = fs::read(&path).unwrap();
            for result in [initialize_database(root.path()), database(root.path()),
                open_database(root.path(), OpenFlags::SQLITE_OPEN_READ_ONLY)] {
                assert!(result.unwrap_err().contains("Unsupported Ambient Hooks database format"));
            }
            assert_eq!(fs::read(&path).unwrap(), before);
        }
    }

    #[test]
    fn ambient_hook_refuses_a_partial_restore_before_opening_sqlite() {
        for suffix in ["-wal", "-shm", "-journal"] {
            for truncated in [false, true] {
                let root = tempfile::tempdir().unwrap();
                let main = root.path().join("ambient-hooks.sqlite");
                let side = root.path().join(format!("ambient-hooks.sqlite{suffix}"));
                if truncated {
                    fs::write(&main, []).unwrap();
                }
                fs::write(&side, b"preserve").unwrap();
                let error = initialize_database(root.path()).unwrap_err();
                assert!(error.contains(suffix), "{error}");
                assert_eq!(fs::read(&side).unwrap(), b"preserve");
                assert_eq!(main.exists(), truncated);
                if truncated {
                    assert_eq!(fs::metadata(&main).unwrap().len(), 0);
                }
            }
        }
    }

    #[test]
    fn ambient_hook_rejects_nullable_receipts_before_claiming_or_replaying() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("ambient-hooks.sqlite");
        let db = Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE deliveries(received_at INTEGER);
            INSERT INTO deliveries VALUES(NULL);").unwrap();
        db.pragma_update(None, "application_id", APPLICATION_ID).unwrap();
        db.pragma_update(None, "user_version", DATABASE_FORMAT).unwrap();
        drop(db);
        let before = fs::read(&path).unwrap();
        for result in [initialize_database(root.path()), database(root.path())] {
            assert!(result.unwrap_err().contains("Unsupported Ambient Hooks receipt format"));
        }
        assert_eq!(fs::read(path).unwrap(), before);
    }

    #[test]
    fn ambient_external_wire_preserves_receipt_identity_and_rejects_ambiguous_envelopes() {
        let raw = r#"  {"type":"job","payload":{"z":1,"a":["工作",true]},"id":"retry"}"#;
        let canonical: Value = serde_json::from_str(raw).unwrap();
        let mut bytes = format!("\u{feff}{raw}").into_bytes();
        bytes.resize(EXTERNAL_LIMIT, b' ');
        let event = read_http_event(bytes.as_slice()).unwrap();
        assert_eq!(event.encoded(), canonical.to_string());
        bytes.push(b' ');
        assert!(matches!(read_http_event(bytes.as_slice()), Err((400, _))));
        for invalid in [
            r#"["x",{},"job"]"#,
            r#"{"id":"x","id":"y","type":"job","payload":{}}"#,
            r#"{"id":"x","type":"job","type":"other","payload":{}}"#,
            r#"{"id":"x","type":"job","payload":{},"payload":{"PRIVATE":1}}"#,
            r#"{"id":"x","type":"job","payload":{},"finished":true}"#,
            r#"{"id":"x","type":"job","payload":[]}"#,
            r#"{"id":"x","type":"job","payload":null}"#,
            r#"{"finished":true}"#,
        ] {
            let Err((400, error)) = read_http_event(invalid.as_bytes()) else {
                panic!("accepted an invalid HTTP event");
            };
            assert!(!error.contains("PRIVATE"));
        }
    }

    #[test]
    fn ambient_external_snapshot_rejects_late_claims_and_keeps_receipts() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let service = Arc::new(Service {
            runtime: Mutex::new(Runtime::open_lazy(root).unwrap()),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), Condvar::new()),
            planning: AtomicBool::new(false),
            extension: root.join("unused"),
        });
        let db = initialize_database(root).unwrap();
        let hook = "compact";
        let manifest = json!({"on":"build","handler":"missing.js"});
        let active = ActiveHook {
            repository: root.to_string_lossy().into_owned(),
            definition: compact::parse(manifest.to_string().as_bytes(), None).unwrap(),
        };
        // Preserve the exact DB representation. Re-encoding the decoded
        // object, even with identical semantics, loses this whitespace.
        let original = serde_json::to_string_pretty(&active).unwrap();
        let send = |event: &str| {
            receive_external(
                database(root).unwrap(),
                &service,
                hook,
                active.clone(),
                &original,
                root,
                HookEvent {
                    id: event.into(),
                    kind: "build".into(),
                    payload: Map::new(),
                },
                false,
            )
        };
        db.execute("INSERT INTO file_hooks(id) VALUES(?1)", [hook])
            .unwrap();
        // Deletion or validation failure invalidated the definition after
        // the HTTP header was read, but before the body was available.
        assert_eq!(send("late").unwrap_err().0, 409);
        let mut replacement = active.clone();
        replacement.definition.name = "replacement".into();
        db.execute(
            "UPDATE file_hooks SET active_definition=?1 WHERE id=?2",
            params![serde_json::to_string(&replacement).unwrap(), hook],
        )
        .unwrap();
        assert_eq!(send("late").unwrap_err().0, 409);
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM deliveries WHERE hook=?1",
                [hook],
                |row| row.get::<_, usize>(0)
            )
            .unwrap(),
            0
        );
        // The rejected event is retryable. Once admitted, a request still
        // carrying the original snapshot can read its receipt after edits.
        db.execute(
            "UPDATE file_hooks SET active_definition=?1 WHERE id=?2",
            params![original, hook],
        )
        .unwrap();
        assert_eq!(send("late").unwrap().0, 202);
        db.execute(
            "UPDATE file_hooks SET active_definition=NULL WHERE id=?1",
            [hook],
        )
        .unwrap();
        let start = std::time::Instant::now();
        loop {
            let (code, receipt) = send("late").unwrap();
            assert_eq!(code, 200);
            if receipt["status"] == "failed" {
                break;
            }
            assert!(start.elapsed() < std::time::Duration::from_secs(5));
            thread::sleep(std::time::Duration::from_millis(20));
        }
    }

    #[test]
    fn ambient_watch_concurrent_claim_and_read_only_receipt_poll() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let service = Arc::new(Service {
            runtime: Mutex::new(Runtime::open_lazy(root).unwrap()),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), Condvar::new()),
            planning: AtomicBool::new(false),
            extension: root.join("unused"),
        });
        let db = initialize_database(root).unwrap();
        let send = |connection, kind: &str| {
            let definition = test_definition(json!({"name":"Test", "on":"build", "handler":"missing.js"}));
            receive(
                connection,
                &service,
                "hook".into(),
                ActiveHook {
                    repository: "repo".into(),
                    definition,
                },
                None,
                false,
                root,
                HookEvent {
                    id: kind.into(),
                    kind: kind.into(),
                    payload: Map::new(),
                },
                internal::Origin::default(),
            )
            .unwrap()
        };
        let barrier = std::sync::Barrier::new(4);
        let mut statuses = thread::scope(|scope| {
            let jobs: Vec<_> = (0..4)
                .map(|_| {
                    scope.spawn(|| {
                        let connection = database(root).unwrap();
                        barrier.wait();
                        send(connection, "build").0
                    })
                })
                .collect();
            jobs.into_iter()
                .map(|job| job.join().unwrap())
                .collect::<Vec<_>>()
        });
        statuses.sort_unstable();
        assert_eq!(statuses, [200, 200, 200, 202]);
        db.execute_batch("BEGIN IMMEDIATE").unwrap();
        for kind in ["build", "ignored"] {
            let connection = database(root).unwrap();
            connection.busy_timeout(std::time::Duration::ZERO).unwrap();
            assert_eq!(send(connection, kind).0, 200);
        }
        db.execute_batch("ROLLBACK").unwrap();
    }

    #[test]
    fn ambient_delivery_receipts_keep_handler_output_private() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let service = Arc::new(Service {
            runtime: Mutex::new(Runtime::open_lazy(root).unwrap()),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), Condvar::new()),
            planning: AtomicBool::new(false),
            extension: root.join("unused"),
        });
        let db = initialize_database(root).unwrap();
        let manifest = json!({"on":"build","handler":{"program":"node","args":["-e",
            "require('fs').appendFileSync('calls','x');console.log(JSON.stringify({wake:'PRIVATE_MARKER'}))"]}});
        let active = ActiveHook {
            repository: root.to_string_lossy().into_owned(),
            definition: compact::parse(manifest.to_string().as_bytes(), None).unwrap(),
        };
        let send = |body: Value| {
            receive(
                database(root).unwrap(),
                &service,
                "hook".into(),
                active.clone(),
                None,
                false,
                root,
                HookEvent::decode(&serde_json::to_vec(&body).unwrap())?,
                internal::Origin::default(),
            )
        };
        let invalid =
            send(json!({"type":"build","id":"1","payload":"PRIVATE_MARKER"})).unwrap_err();
        assert_eq!(invalid.0, 400);
        assert!(!invalid.1.contains("PRIVATE_MARKER"));
        let blank = send(json!({"type":"  ","id":"1","payload":{}})).unwrap_err();
        assert_eq!(blank.0, 400);
        let event = json!({"type":"build","id":"1","payload":{}});
        assert_eq!(send(event.clone()).unwrap().0, 202);
        let until = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            let (code, receipt) = send(event.clone()).unwrap();
            assert_eq!(code, 200);
            assert!(receipt["runId"].is_null());
            if receipt["status"] == "failed" {
                assert_eq!(receipt["error"], compact::INVALID_REPLY);
                break;
            }
            assert_eq!(receipt["status"], "accepted");
            assert!(std::time::Instant::now() < until);
            thread::sleep(std::time::Duration::from_millis(20));
        }
        let stored: String = db
            .query_row("SELECT error FROM deliveries", [], |r| r.get(0))
            .unwrap();
        assert_eq!(stored, compact::INVALID_REPLY);
        db.execute(
            "UPDATE deliveries SET error='Invalid handler response: PRIVATE_MARKER'",
            [],
        )
        .unwrap();
        assert_eq!(send(event).unwrap().1["error"], compact::INVALID_REPLY);
        assert_eq!(fs::read_to_string(root.join("calls")).unwrap(), "x");
        for error in [
            "inputs.PRIVATE_MARKER: missing",
            "Model unavailable: PRIVATE_MARKER",
            "Missing Hook field: payload.PRIVATE_MARKER",
            "PRIVATE_MARKER",
        ] {
            assert!(!delivery_error(error).contains("PRIVATE_MARKER"));
        }
    }

    #[test]
    fn project_hook_matches_and_renders_once() {
        let definition = test_definition(json!({
            "name":"CI", "on":{"event":"build","success":false},
            "prompt":"Analyze {{payload.build.branch}}"
        }));
        let mut event: HookEvent = serde_json::from_value(json!({
            "id":"delivery-1", "type":"build", "payload":{"success":true, "build":{"branch":"{{payload.secret}}"}}
        })).unwrap();
        let directory = Path::new("/data/hook");
        assert!(!definition.matches_event(&event));
        event.payload.insert("success".into(), json!(false));
        assert!(definition.matches_event(&event));
        let task = definition
            .prepare_wake("ci", directory, &event, None)
            .unwrap()
            .unwrap();
        assert_eq!(
            task.finish(|_| unreachable!()).unwrap(),
            "Analyze {{payload.secret}}"
        );
    }

    #[test]
    fn project_hook_rejects_retired_options_and_missing_actions() {
        for manifest in [
            json!({"name":"Log","wakeEvent":"ready","triggerScript":"log.js"}),
            json!({"on":"ready","dynamicPrompt":"old"}),
            json!({"on":"ready","prompt":"go","mode":"direct"}),
            json!({"on":"ready","handler":null}),
            json!({"on":"ready"}),
        ] {
            assert!(compact::parse(manifest.to_string().as_bytes(), None).is_err());
        }
    }

    #[cfg(feature = "fixture")]
    #[test]
    fn project_hook_launches_direct_and_revises_the_same_compile_run() {
        let tmp = tempfile::tempdir().unwrap();
        let repository = crate::fixture::repository(tmp.path()).unwrap();
        let root = tmp.path().join("data");
        let script = tmp.path().join("pi.cjs");
        fs::write(&script, r#"
const fs = require('node:fs');
const task = fs.readFileSync(0, 'utf8');
if (process.env.PI_N_GRAPH_PATH) {
  fs.writeFileSync(process.env.PI_N_GRAPH_PATH, JSON.stringify({
    nodes: [{ id: 'work', task: 'Report' }], edges: []
  }));
} else {
  require('node:child_process').execFileSync(process.execPath, [task]);
}
console.log(JSON.stringify({
  type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }] }
}));
"#).unwrap();
        let runtime = Runtime::open(&root).unwrap();
        let config: Config = serde_json::from_value(json!({
            "repository": repository, "model":"mock/model", "piCommand":"node",
            "piArgs":[script], "autoApprove":false, "postTaskReview":false
        }))
        .unwrap();
        runtime.save_default_config(&config).unwrap();
        let service = Arc::new(Service {
            runtime: Mutex::new(runtime),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), Condvar::new()),
            planning: AtomicBool::new(false),
            extension: root.join("unused"),
        });
        let catalog = json!({"models":[
            {"provider":"mock","id":"worker","available":true,"thinkingLevels":["low"]},
            {"provider":"mock","id":"planner","available":true,"thinkingLevels":["medium","high"]}
        ]});
        let db = initialize_database(&root).unwrap();
        for route in ["graph", "serial"] {
            let mut target = json!({"model":"mock/worker","thinking":"low"});
            if route == "graph" {
                target["mode"] = json!("compile");
                target["planner"] = json!({"model":"mock/planner","thinking":"high"});
            }
            let mut definition = test_definition(json!({
                "name":"Build","on":"build","target":target,
                "prompt":"{{hook.dir}}/scripts/check.cjs"
            }));
            let id = Uuid::new_v4().to_string();
            let repo = repository.to_str().unwrap();
            let directory = hook_directory(&root, repo, &id).unwrap();
            prepare_directory(&root, &directory).unwrap();
            let helper = directory.join("scripts/check.cjs");
            fs::write(
                &helper,
                "require('fs').writeFileSync(require('path').join(__dirname,'called'), 'ok')",
            )
            .unwrap();
            let event = HookEvent {
                id: "delivery".into(),
                kind: "build".into(),
                payload: Map::new(),
            };
            let task = definition
                .prepare_wake(&id, &directory, &event, None)
                .unwrap()
                .unwrap();
            let prompt = task.finish(|_| unreachable!()).unwrap();
            definition.record_target(&db, repo, &id).unwrap();
            let before = crate::model::now();
            deliver(
                &service,
                &db,
                repo,
                &definition,
                &id,
                prompt,
                Some(&catalog),
            )
            .unwrap();
            let request = json!({"repository":repo});
            let sidebar = runs(&request, &service).unwrap();
            let card = sidebar["runs"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["runId"] == id)
                .unwrap();
            assert!(card["lastWakeAt"].as_u64().unwrap() >= before);
            let state = history(id.clone(), &service).unwrap();
            assert_eq!(state.plan_type(), Some(route));
            assert_eq!(state.run_id, id);
            let initial = state.effective_execution_config().unwrap();
            assert_eq!(initial.model, "mock/model");
            assert_eq!(initial.node_agent_settings().model, "mock/worker");
            assert_eq!(
                initial.node_agent_settings().thinking_level.as_deref(),
                Some("low")
            );
            if route == "graph" {
                let initial = state.effective_config().unwrap();
                assert_eq!(initial.role_models["planner"].model, "mock/planner");
                assert_eq!(
                    initial.role_models["planner"].thinking_level.as_deref(),
                    Some("high")
                );
                assert!(!state.approved());
                definition.target_run_id = Some(id.clone());
                definition.mode = None;
                definition.model = None;
                definition.thinking_level = Some(" ".into());
                definition.planner_model = None;
                definition.planner_thinking_level = Some("medium".into());
                deliver(
                    &service,
                    &db,
                    repo,
                    &definition,
                    &id,
                    "Revise".into(),
                    Some(&catalog),
                )
                .unwrap();
                let revision = history(id.clone(), &service).unwrap();
                assert_ne!(
                    state.current_planning_id().expect("initial planning ID"),
                    revision.current_planning_id().expect("revised planning ID"),
                );
                assert_eq!(revision.run_id, id);
                let updated = revision.effective_config().unwrap();
                assert_eq!(updated.role_models["planner"].model, "mock/planner");
                assert_eq!(
                    updated.role_models["planner"].thinking_level.as_deref(),
                    Some("medium")
                );
                assert_eq!(updated.node_agent_settings(), initial.node_agent_settings());
            } else {
                assert!(state.execution_admitted() && !state.approved());
                assert!(state.direct_config().is_some() && state.mode.compile_view().config.is_none());
                assert!(state.mode.compile_view().plan.is_none() && state.mode.compile_view().graph.nodes.is_empty());
                assert!(!initial.role_models.contains_key("planner"));
                assert!(matches!(state.events[0].kind, EventKind::DirectOpened { .. }));
                assert!(!state.events.iter().any(|e| e.kind.compile_only()));
                let direct = service_for_run(&service, &id, false).unwrap();
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
                while direct.driving.load(Ordering::Acquire) {
                    assert!(std::time::Instant::now() < deadline);
                    thread::sleep(std::time::Duration::from_millis(20));
                }
                assert!(!snapshot(&direct).unwrap().executions.is_empty());
                assert_eq!(
                    fs::read_to_string(directory.join("scripts/called")).unwrap(),
                    "ok"
                );

                // Hold the driver at the admission boundary. A Pause during
                // sidebar persistence must not undo delivery or wake the task.
                direct.driving.store(true, Ordering::SeqCst);
                let wake = {
                    let mut runtime = direct.runtime.lock().unwrap();
                    runtime.pause(true).unwrap();
                    DirectWake::capture(&runtime.state)
                };
                submit_direct_wake(&direct, wake, "Next wake".into(), || {
                    direct.runtime.lock().unwrap().pause(true).unwrap();
                })
                .unwrap();
                let runtime = direct.runtime.lock().unwrap();
                assert!(runtime.state.paused, "a newer Pause must win the Hook wake");
                assert_eq!(runtime.state.nodes["task"].pending_messages.len(), 1);
                direct.driving.store(false, Ordering::SeqCst);
            }
        }
    }
}

struct WorkerSlot;
static WORKERS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

impl WorkerSlot {
    const LIMIT: usize = 8;

    fn acquire() -> Option<Self> {
        let occupied = WORKERS.fetch_add(1, Ordering::AcqRel);
        let slot = Self;
        (occupied < Self::LIMIT).then_some(slot)
    }
}
impl Drop for WorkerSlot {
    fn drop(&mut self) {
        WORKERS.fetch_sub(1, Ordering::AcqRel);
    }
}

struct DirectWake {
    run: String,
    seen: i64,
    execution: Option<String>,
}

impl DirectWake {
    // Pin an observed live writer just as we pin an admitted Planner below.
    // Only a passive intervention can meet a newly started task at dispatch.
    fn capture(state: &Snapshot) -> Self {
        Self {
            run: state.run_id.clone(),
            seen: state.event_cursor(),
            execution: state.latest_attempt("task")
                .filter(|e| e.status == "running")
                .map(|e| e.id.clone()),
        }
    }
}

// A Hook delivers message text, never a command invocation. Controls trim
// the instruction before dispatch, so check the same leading character.
fn wake_input(action: ControlAction, run: &str, request_id: &str, prompt: String) -> ControlRequest {
    ControlRequest {
        request_id: Some(request_id.into()),
        literal_slash: Some(prompt.trim_start().starts_with('/')),
        instruction: Some(prompt),
        ..ControlRequest::new(action, Some(run.into()))
    }
}

fn submit_direct_wake(
    target: &Arc<Service>,
    wake: DirectWake,
    prompt: String,
    note_wake: impl FnOnce(),
) -> Result<(), String> {
    let DirectWake { run, seen, execution } = wake;
    let request_id = Uuid::new_v4().to_string();
    let receipt = dispatch_control(
        ControlRequest {
            node: Some("task".into()),
            branch_sequence: execution.is_none().then_some(seen),
            execution_id: execution,
            ..wake_input(ControlAction::Intervene, &run, &request_id, prompt)
        },
        target,
    )?;
    note_wake();
    // A steer or queued input never owns a scheduling release. Only this
    // request's committed replacement can release the pause it observed.
    if receipt.paused && receipt.run_projection().capabilities.resume.allowed
        && receipt.events.iter().rev().take_while(|e| e.sequence > seen).any(|e| {
            matches!(&e.kind, EventKind::Invalidated { request_id: Some(id), .. } if id == &request_id)
        })
    {
        let resume = ControlRequest {
            recovery_sequence: Some(seen),
            ..ControlRequest::new(ControlAction::ResumeAfterIntervention, Some(run))
        };
        // Delivery already committed. A later Pause wins, but never makes
        // this Hook message eligible for another submission.
        if let Err(error) = dispatch_control(resume, target) {
            if error.code != ErrorCode::Conflict {
                return Err(error.into());
            }
        }
    }
    Ok(())
}

fn deliver(
    service: &Arc<Service>,
    db: &Connection,
    repo: &str,
    definition: &Definition,
    run: &str,
    prompt: String,
    catalog: Option<&Value>,
) -> Result<(), String> {
    // Record admission, not the earlier resource binding or the end of a
    // potentially long Planner turn. A sidebar write must never retry a send.
    let note_wake = || {
        if let Err(error) = db.execute(
            "UPDATE hook_runs SET last_wake_at=?3 WHERE project=?1 AND run_id=?2",
            params![
                crate::path_identity::path_key(Path::new(repo)),
                run,
                crate::model::now()
            ],
        ) {
            eprintln!("Cannot record Hook wake: {error}");
        }
        sse::notify_hook_runs_changed();
    };
    let new_run = definition.target_run_id.is_none();
    let target = service_for_run(service, run, new_run)?;
    let (mode, config) = if new_run {
        let mode = definition.mode.unwrap_or(Mode::Direct);
        let mut config = bootstrap_projection(&target, true, false, false)?.config;
        config.repository = repo.to_owned();
        if let Some(catalog) = catalog {
            definition.apply_models(&mut config, mode, catalog)?;
        }
        (mode, config)
    } else {
        let (config, planning_id) = {
            let mut rt = target.runtime.lock().map_err(|e| e.to_string())?;
            if rt.state.run_id != run {
                return Err("Target conversation changed".into());
            }
            let mode = target_mode(repo, &rt.state)?;
            if matches!(mode, Mode::Direct) {
                if let Some(catalog) = catalog {
                    let mut config = rt.state.effective_execution_config().ok_or("Target project unavailable")?;
                    definition.apply_execution_models(&mut config, catalog)?;
                    rt.update_execution_models(&config)?;
                }
                let wake = DirectWake::capture(&rt.state);
                drop(rt);
                return submit_direct_wake(&target, wake, prompt, note_wake);
            }
            // Choose between a new revision and input to this exact turn once.
            // A busy slot without an admitted attempt cannot accept a Hook yet.
            let planning_id = if target.planning.load(Ordering::SeqCst) {
                Some(active_planning_id(&rt)?.ok_or_else(ApiError::planner_inactive)?)
            } else {
                None
            };
            let mut config = rt
                .state
                .effective_config()
                .ok_or("Target project unavailable")?;
            if let Some(catalog) = catalog {
                definition.apply_models(&mut config, mode, catalog)?;
                rt.update_node_models(&config)?;
            }
            (config, planning_id)
        };
        if let Some(planning_id) = planning_id {
            let request_id = Uuid::new_v4().to_string();
            let receipt = dispatch_control(
                ControlRequest {
                    planning_id: Some(planning_id.clone()),
                    ..wake_input(ControlAction::SteerPlanner, run, &request_id, prompt)
                },
                &target,
            )?;
            let key = DeliveryTarget::Planner(planning_id.as_str()).request(&request_id);
            if let Some(error) = key.failure(&receipt) {
                return Err(error.to_owned());
            }
            note_wake();
            return Ok(());
        }
        (Mode::Compile, config)
    };
    // Only a committed admission may name a new conversation or count as
    // a wake. Direct has no Planner callback or planning attempt to await.
    let admitted = |run_id: &str| {
        if new_run {
            if let Err(error) = composer::rename(
                &json!({"runId": run_id, "title": definition.name, "detail": "metadata"}),
                &target,
            ) {
                eprintln!("Cannot title Hook conversation: {error}");
            }
        }
        note_wake();
    };
    if matches!(mode, Mode::Direct) {
        let snapshot = direct::start_reserved(&target, run, crate::api_contract::DirectRequest {
            goal: prompt,
            config: config.into(),
            images: None,
            literal_slash: Some(true),
            workbench_session_id: None,
            session_binding: None,
            opening_ticket: None,
        })?;
        admitted(&snapshot.run_id);
        return Ok(());
    }
    let turn = TurnRequest::literal_message(
        prompt, config, None, "graph", definition.target_run_id.clone(),
    )?;
    turn.submit(
        &target,
        PlannerCallbacks {
            started: &mut |run_id, _| admitted(run_id),
            route: &mut |_| {},
            preview: None,
            line: &mut |_| {},
        },
    )
    .map(|_| ())
    .map_err(|failure| match failure {
        planning_turn::TurnFailure::Rejected(error)
        | planning_turn::TurnFailure::Failed { error, .. } => error.into(),
    })
}

type HttpFailure = (u16, String);
fn internal(error: impl std::fmt::Display) -> HttpFailure {
    (500, error.to_string())
}

// Failures reach the HTTP sender, which need not be the author of the Hook.
// Limit public descriptions on both write and read. Never expose handler
// output, input names, model settings or paths from the receipt.
fn delivery_error(reason: &str) -> &str {
    match reason {
        internal::INVALID_PENDING
        | "Expected one handler JSON object or no stdout"
        | "Empty handler prompt"
        | "Handler requested wake without a prompt"
        | "Expanded Hook prompt is empty"
        | "Expected UTF-8 text"
        | "Hook control JSON exceeds 8 MiB"
        | "Trigger script is missing or is not a regular file"
        | "Expected a conversation ID or current"
        | "Target conversation unavailable"
        | "Target conversation belongs to a different project"
        | "An existing conversation keeps its mode; omit target.mode"
        | "Planner model settings require a Compile conversation" => reason,
        s if s.starts_with("Invalid handler response") => compact::INVALID_REPLY,
        s if s.starts_with("Missing Hook field") => "Missing Hook field required by the prompt",
        s if s.starts_with("Script timed out") => "Script timed out",
        s if s.starts_with("Script failed") => "Script failed",
        s if s.starts_with("inputs.") || s.starts_with("Hook input") => "Hook input unavailable",
        s if s.starts_with("Model unavailable") => "Model unavailable for the selected target",
        s if s.starts_with("Thinking level") => "Thinking level unavailable for the selected model",
        _ => "Hook delivery failed",
    }
}

fn previous_receipt(
    db: &Connection,
    id: &str,
    event: &str,
    encoded: &str,
) -> Result<Option<Value>, HttpFailure> {
    let receipt: Option<(String, Option<String>, String, Option<String>)> = db
        .query_row(
            "SELECT body,NULLIF(run_id,''),status,error FROM deliveries WHERE hook=?1 AND event=?2",
            params![id, event],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(internal)?;
    if let Some((original, run, status, error)) = receipt {
        if original != encoded {
            return Err((409, "Event id reused with different content".into()));
        }
        let status = receipt_status(&status);
        let error = error.as_deref().map(delivery_error);
        return Ok(Some(json!({"status":status,"runId":run,"error":error})));
    }
    Ok(None)
}

// A previous sidecar may have handed off the event before it stopped.
fn receipt_status(status: &str) -> &str {
    if status == api_transport::instance() {
        "accepted"
    } else if Uuid::parse_str(status).is_ok() {
        "unknown"
    } else {
        status
    }
}

fn receive(
    mut db: Connection,
    service: &Arc<Service>,
    id: String,
    active: ActiveHook,
    snapshot: Option<&str>,
    finish_after_event: bool,
    directory: &Path,
    event: HookEvent,
    origin: internal::Origin,
) -> Result<(u16, Value), HttpFailure> {
    let ActiveHook {
        repository,
        definition,
    } = active;
    if event.id.trim().is_empty() || event.id.len() > 256 {
        return Err((400, "Invalid event id".into()));
    }
    if event.kind.trim().is_empty() {
        return Err((400, "Invalid event type".into()));
    }
    let encoded = event.encoded();
    // Receipt polling, ignored events and template validation need no writer lock.
    if let Some(receipt) = previous_receipt(&db, &id, &event.id, &encoded)? {
        return Ok((200, receipt));
    }
    if !definition.matches_event(&event) {
        return Ok((200, json!({"status":"ignored"})));
    }
    let mut completion = if finish_after_event {
        Some(completion::Permit::reserve(&id)?)
    } else if completion::pending(&id) {
        return Err((429, "Hook is finishing".into()));
    } else {
        None
    };
    // A local decision may reject the event or replace both task and target.
    // Claim the receipt first. Only the winning worker may execute user code.
    let deferred = definition.handler().is_some();
    let wake = if !deferred {
        definition
            .prepare_wake(&id, directory, &event, None)
            .map_err(|e| (400, delivery_error(&e).to_owned()))?
            .map(|task| definition.wake_target(task))
    } else {
        None
    };
    let run = wake.as_ref().map(|(id, _)| id.as_str());
    let tx = db.transaction().map_err(internal)?;
    // The UNIQUE key arbitrates concurrent first deliveries, not the unlocked
    // read above. A deferred receipt has no Run until the handler requests one.
    let inserted = tx
        .execute(
            // HTTP can block on a request body and stdout can wait for a slot.
            // Compare the exact receiver snapshot inside the claim, so an edit
            // or deletion cannot deliver to the previous destination. Recheck
            // internal turns in case of a concurrent pause or completion.
            "INSERT INTO deliveries(hook,event,body,run_id,status,received_at)
             SELECT ?1,?2,?3,?4,?5,unixepoch() WHERE NOT EXISTS
                (SELECT 1 FROM hook_state WHERE id=?1 AND (paused=1 OR status='finished'))
               AND (?6 IS NULL OR EXISTS
                (SELECT 1 FROM file_hooks WHERE id=?1 AND active_definition=?6))
             ON CONFLICT(hook,event) DO NOTHING",
            params![
                id,
                event.id,
                encoded,
                run.unwrap_or_default(),
                api_transport::instance(),
                snapshot,
            ],
        )
        .map_err(internal)?;
    if inserted == 0 {
        if let Some(receipt) = previous_receipt(&tx, &id, &event.id, &encoded)? {
            return Ok((200, receipt));
        }
        let paused = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM hook_state WHERE id=?1 AND paused=1)",
                [&id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(internal)?;
        return Err((
            409,
            if paused {
                "Hook is paused".into()
            } else {
                "Hook definition changed or became inactive. Check the current definition before retrying.".into()
            },
        ));
    }
    // A busy result rolls the uncommitted claim back, so it remains retryable.
    let slot = WorkerSlot::acquire().ok_or((429, "Hook workers are busy".into()))?;
    if let Some(run) = run {
        definition
            .record_target(&tx, &repository, run)
            .map_err(internal)?;
    }
    tx.commit().map_err(internal)?;
    sse::notify_hook_activity(&id);
    let result = json!({"status":"accepted", "runId":run});
    let service = service.clone();
    let directory = directory.to_owned();
    let event_id = event.id.clone();
    let hook = id.clone();
    let delivery = event_id.clone();
    let root = service_data_root(&service).map_err(internal)?;
    let receiver_root = root.clone();
    let snapshot = snapshot.filter(|_| finish_after_event || definition.handler().is_some()).map(str::to_owned);
    let spawned = thread::Builder::new()
        .name("ambient-hook".into())
        .spawn(move || {
            let _slot = slot;
            let context = trigger_script::Context {
                project: &repository,
                directory: &directory,
                event: &encoded,
                source_log: origin.source_log.as_ref(),
            };
            let outcome = (|| -> Result<&'static str, String> {
                let mut definition = definition;
                let wake = if definition.handler().is_some() {
                    let (action, finish) = compact::handle(&mut definition, &hook, &event, &context)?;
                    if finish && completion.is_none() {
                        let Some(permit) = completion::Permit::after_handler(
                            &db, &hook, snapshot.as_deref().ok_or("Missing Hook snapshot")?,
                        )? else {
                            return Ok("ignored");
                        };
                        completion = Some(permit);
                    }
                    match action {
                        compact::Decision::Skip => return Ok("ignored"),
                        compact::Decision::Done => return Ok("completed"),
                        compact::Decision::Wake(task) => Some(definition.wake_target(task)),
                    }
                } else {
                    wake
                };
                match wake {
                    Some((run, task)) => task
                        .finish(inputs::resolver(&definition.inputs, &context))
                        .and_then(|prompt| {
                            if prompt.trim().is_empty() {
                                return Err("Expanded Hook prompt is empty".into());
                            }
                            let prompt = output::message(&directory, prompt)?;
                            let catalog = definition.model_catalog()?;
                            if deferred {
                                // A handler can change the target. Verify ownership before
                                // recording a Run or exposing its Hook directories.
                                validate_binding(&definition, &repository, &service, catalog.as_ref())?;
                                let tx = db.transaction().map_err(|e| e.to_string())?;
                                tx.execute(
                                    "UPDATE deliveries SET run_id=?1 WHERE hook=?2 AND event=?3",
                                    params![run, hook, delivery],
                                )
                                .map_err(|e| e.to_string())?;
                                definition.record_target(&tx, &repository, &run)?;
                                tx.commit().map_err(|e| e.to_string())?;
                            }
                            internal::dispatch(&run, origin.lineage, || {
                                deliver(
                                    &service,
                                    &db,
                                    &repository,
                                    &definition,
                                    &run,
                                    prompt,
                                    catalog.as_ref(),
                                )
                            })?;
                            Ok("submitted")
                        }),
                    None => Err("Hook did not supply a prompt".into()),
                }
            })();
            let (status, error) = match outcome {
                Ok(status) => (status, None),
                Err(error) => ("failed", Some(delivery_error(&error).to_owned())),
            };
            let finalized = match (completion.as_ref(), snapshot.as_deref(), error.as_ref()) {
                (Some(permit), Some(encoded), None) => permit
                    .commit(&mut db, &receiver_root, &directory, encoded, Some((&delivery, status)))
                    .map(|_| ()),
                _ => db.execute(
                    "UPDATE deliveries SET status=?1,error=?2 WHERE hook=?3 AND event=?4",
                    params![status, error, hook, delivery],
                ).map(|_| ()),
            };
            if let Err(e) = finalized {
                eprintln!("Cannot finalize Hook receipt: {e}");
            }
            sse::notify_hook_activity(&hook);
        });
    if let Err(e) = spawned {
        database(&root)
            .map_err(internal)?
            .execute(
                "DELETE FROM deliveries WHERE hook=?1 AND event=?2",
                params![id, event_id],
            )
            .map_err(internal)?;
        sse::notify_hook_activity(&id);
        return Err(internal(e));
    }
    Ok((202, result))
}

const EXTERNAL_LIMIT: usize = 64 * 1024;

fn read_http_event(reader: impl Read) -> Result<HookEvent, HttpFailure> {
    let mut raw = Vec::new();
    reader
        .take((EXTERNAL_LIMIT + 1) as u64)
        .read_to_end(&mut raw)
        .map_err(|_| (400, "Cannot read Hook event".into()))?;
    if raw.len() > EXTERNAL_LIMIT {
        return Err((400, "Request too large".into()));
    }
    HookEvent::decode(json_document(&raw))
}

// Both HTTP and managed stdout carry external data. Neither may claim a Pi
// event, a reserved receipt ID, or a source session, even on a mixed Hook.
fn receive_external(
    db: Connection,
    service: &Arc<Service>,
    id: &str,
    active: ActiveHook,
    snapshot: &str,
    directory: &Path,
    event: HookEvent,
    finish_after_event: bool,
) -> Result<(u16, Value), HttpFailure> {
    if !active.definition.accepts_external() {
        return Err((403, "Internal event source".into()));
    }
    if event.kind.starts_with("pi:") || event.id.starts_with("pi:") {
        return Err((403, "Reserved internal Hook event".into()));
    }
    // Re-entry counts turn subscriptions, not external signals. A mixed
    // Hook must be able to inspect the result of the turn it just requested.
    receive(
        db,
        service,
        id.into(),
        active,
        Some(snapshot),
        finish_after_event,
        directory,
        event,
        internal::Origin::default(),
    )
}

pub(super) fn handle(mut request: tiny_http::Request, path: &str, service: &Arc<Service>) {
    let result =
        (|| -> Result<(u16, Value), HttpFailure> {
            if request.method() != &tiny_http::Method::Post
                || !request.headers().iter().any(|h| {
                    h.field.equiv("Content-Type")
                        && h.value
                            .as_str()
                            .split(';')
                            .next()
                            .unwrap_or("")
                            .trim()
                            .eq_ignore_ascii_case("application/json")
                })
            {
                return Err((415, "JSON POST required".into()));
            }
            if !request
                .remote_addr()
                .is_some_and(|addr| addr.ip().is_loopback())
                || request.headers().iter().any(|h| h.field.equiv("Origin"))
            {
                return Err((403, "Local scripts only".into()));
            }
            let (id, op) = path.split_once('/').ok_or((404, "Unknown hook".into()))?;
            if Uuid::parse_str(id).is_err() {
                return Err((404, "Unknown hook".into()));
            }
            if op == "check" {
                let root = service_data_root(service).map_err(internal)?;
                if !root.join("ambient-hooks.sqlite").is_file() {
                    return Err((404, "Unknown hook".into()));
                }
                let report = check::inspect(service, &root, id).map_err(internal)?;
                return Ok((200, report));
            }
            if op != "events" {
                return Err((404, "Unknown hook".into()));
            }
            let mut auth = request
                .headers()
                .iter()
                .filter(|h| h.field.equiv("Authorization"));
            let token = auth
                .next()
                .and_then(|h| h.value.as_str().strip_prefix("Bearer "))
                .ok_or((403, "Invalid hook token".into()))?;
            if auth.next().is_some() {
                return Err((403, "Invalid hook token".into()));
            }
            let root = service_data_root(service).map_err(internal)?;
            if !root.join("ambient-hooks.sqlite").is_file() {
                return Err((403, "Invalid hook token".into()));
            }
            let db = database(&root).map_err(internal)?;
            let (project, active): (String,Option<String>) = db.query_row(
            "SELECT h.project,f.active_definition FROM hooks h JOIN file_hooks f ON f.id=h.id
             WHERE h.id=?1 AND h.token=?2", params![id,token],
            |row| Ok((row.get(0)?,row.get(1)?)),
        ).optional().map_err(internal)?.ok_or((403,"Invalid hook token".into()))?;
            let Some(encoded) = active else {
                // The last authenticated sender can still poll its exact receipt
                // after the Hook has permanently closed to new events.
                if completion::finished(&db, id).map_err(internal)? {
                    let event = read_http_event(request.as_reader())?;
                    if !event.id.starts_with("pi:") {
                        if let Some(receipt) =
                            previous_receipt(&db, id, &event.id, &event.encoded())?
                        {
                            return Ok((200, receipt));
                        }
                    }
                    return Err((409, "Hook is finished".into()));
                }
                return Err((409, "Hook definition is inactive".into()));
            };
            let active: ActiveHook = serde_json::from_str(&encoded).map_err(internal)?;
            if !active.definition.accepts_external() {
                return Err((403, "Internal event source".into()));
            }
            let event = read_http_event(request.as_reader())?;
            let directory = hook_directory(&root, &project, id).map_err(internal)?;
            receive_external(db, service, id, active, &encoded, &directory, event, false)
        })();
    let (status, body) = result.unwrap_or_else(|(code, error)| (code, json!({"error":error})));
    respond_closed(
        request,
        status,
        &[
            ("Content-Type", "application/json"),
            ("Cache-Control", "no-store"),
        ],
        body.to_string().as_bytes(),
    );
}

/// hook.json is the only definition source. Never rewrite a stored Hook on startup.
pub(super) fn restore(root: &Path, port: u16) -> Result<(), String> {
    let _edit = listeners::edit_guard()?;
    initialize_database(root)?;
    publish_port(root, port)?;
    changes::rescan(root);
    Ok(())
}

pub(super) use files::watch;
pub(super) use listeners::shutdown;
