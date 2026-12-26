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

impl Mode {
    fn route(self) -> &'static str {
        match self {
            Self::Direct => "serial",
            Self::Compile => "graph",
        }
    }
}

fn optional_mode<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Option<Mode>, D::Error> {
    match Option::<String>::deserialize(input)?
        .as_deref()
        .map(str::trim)
    {
        None | Some("") => Ok(None),
        Some(mode) => Mode::deserialize(serde::de::value::StrDeserializer::new(mode)).map(Some),
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Definition {
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    project_path: Option<String>,
    wake_event: wake::Events,
    #[serde(default)]
    match_fields: Map<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    condition: Option<wake::Condition>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dynamic_prompt: Option<String>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    inputs: inputs::Inputs,
    #[serde(skip_serializing_if = "Option::is_none")]
    trigger_script: Option<String>,
    #[serde(
        default,
        deserialize_with = "optional_mode",
        skip_serializing_if = "Option::is_none"
    )]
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
    #[serde(default)]
    source: Source,
    // Private normalized plan in the active snapshot, not a hook.json field.
    #[serde(skip_serializing_if = "Option::is_none")]
    compact: Option<compact::Plan>,
}

// Struct variants make serde reject stray fields even for sources without options.
#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
enum Source {
    External {},
    Internal {},
    Managed {
        program: String,
        script: String,
        #[serde(default)]
        args: Vec<String>,
    },
}

impl Default for Source {
    fn default() -> Self {
        Self::External {}
    }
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
        let builtin = matches!(self.source, Source::Internal {});
        self.wake_event.validate(builtin)?;
        if builtin {
            internal::validate_filters(&self.match_fields)?;
        }
        if self
            .target_run_id
            .as_deref()
            .is_some_and(|id| id.trim().is_empty())
        {
            return Err("targetRunId must be a non-empty conversation ID".into());
        }
        if self.script_path().is_some_and(|path| path.contains('\0')) {
            return Err("Invalid triggerScript path".into());
        }
        if let Some(condition) = &self.condition {
            condition.validate()?;
        }
        match &self.dynamic_prompt {
            Some(text) if text.trim().is_empty() => {
                return Err("The prompt must not be blank; omit it for a script-only Hook".into())
            }
            Some(text) => {
                inputs::validate(&self.inputs)?;
                prompt::prepare(text, self, None)?;
            }
            None if !self.inputs.is_empty() => {
                return Err("Hook inputs require dynamicPrompt".into())
            }
            None if self.handler().is_some() => {}
            None if self.script_path().is_none() => {
                return Err("A Hook needs dynamicPrompt or triggerScript".into())
            }
            None if self.target_run_id.is_some()
                || self.mode.is_some()
                || self.model_changes().next().is_some() =>
            {
                return Err("A script-only Hook has no target, mode or model".into());
            }
            None => {}
        }
        if let Source::Managed {
            program,
            script,
            args,
        } = &self.source
        {
            if program.contains('\0')
                || script.contains('\0')
                || args.iter().any(|s| s.contains('\0'))
            {
                return Err("Invalid managed listener program, script or argument".into());
            }
            if program.trim().is_empty() || script.trim().is_empty() {
                return Err("A managed listener needs an interpreter and a script path".into());
            }
        }
        if serde_json::to_vec(self).map_err(|e| e.to_string())?.len() > 32 * 1024 {
            return Err("Hook definition exceeds 32 KiB".into());
        }
        Ok(())
    }

    fn script_path(&self) -> Option<&str> {
        self.trigger_script
            .as_deref()
            .filter(|s| !s.trim().is_empty())
    }

    fn handler(&self) -> Option<&compact::Program> {
        self.compact.as_ref()?.handler.as_ref()
    }

    fn accepts_external(&self) -> bool {
        self.compact.as_ref().map_or_else(
            || !matches!(self.source, Source::Internal {}),
            compact::Plan::external,
        )
    }

    fn matches_event(&self, event: &HookEvent) -> bool {
        if let Some(plan) = &self.compact {
            return plan.accepts(event);
        }
        self.wake_event.accepts(&event.kind)
            && self
                .match_fields
                .iter()
                .all(|(key, value)| event.payload.get(key) == Some(value))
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
            let key = if self.handler().is_some() {
                "data"
            } else {
                "condition"
            };
            inputs[key] = value.clone();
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
const STATUS_FILE: &str = "hook-status.json";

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
    Connection::open_with_flags(path, flags).map_err(|e| e.to_string())
}

// Only startup and draft creation may create/migrate the database. In particular,
// receipt lookups and Run callbacks never execute DDL or create an empty store.
fn database(root: &Path) -> Result<Connection, String> {
    open_database(root, OpenFlags::SQLITE_OPEN_READ_WRITE)
}

fn initialize_database(root: &Path) -> Result<Connection, String> {
    let mut db = open_database(
        root,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
    )?;
    // Concurrent draft creation and receiver startup can both attempt the upgrade.
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let version: i64 = tx
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    if version == 0 {
        tx.execute_batch("
    CREATE TABLE IF NOT EXISTS hooks (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, repository TEXT NOT NULL,
      token TEXT NOT NULL, editor TEXT NOT NULL, definition TEXT
    );
    CREATE TABLE IF NOT EXISTS file_hooks (id TEXT PRIMARY KEY, active_definition TEXT);
    CREATE INDEX IF NOT EXISTS internal_subscriptions ON file_hooks(id)
      WHERE json_extract(active_definition,'$.definition.source.type')='internal';
    CREATE TABLE IF NOT EXISTS deliveries (hook TEXT NOT NULL, event TEXT NOT NULL, body TEXT NOT NULL, run_id TEXT NOT NULL, status TEXT NOT NULL, error TEXT, PRIMARY KEY(hook,event));
    CREATE INDEX IF NOT EXISTS deliveries_by_run ON deliveries(run_id);
    CREATE TABLE IF NOT EXISTS internal_turns(run TEXT PRIMARY KEY, seq INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS internal_causes(run TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY(run,path));
    CREATE TABLE IF NOT EXISTS internal_pending(hook TEXT NOT NULL,event TEXT NOT NULL,definition TEXT NOT NULL,body TEXT NOT NULL,path TEXT NOT NULL,PRIMARY KEY(hook,event));
    CREATE TABLE IF NOT EXISTS hook_runs (
      project TEXT NOT NULL, run_id TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY(project,run_id)
    );
    ").map_err(|e| e.to_string())?;
    }
    if version < 2 {
        tx.execute_batch(
            "
            CREATE TABLE hook_state (id TEXT PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0,
                name TEXT, status TEXT, error TEXT);
            ALTER TABLE deliveries ADD COLUMN received_at INTEGER;
            CREATE INDEX deliveries_recent ON deliveries(hook, received_at);
            PRAGMA user_version=2;
        ",
        )
        .map_err(|e| e.to_string())?;
    }
    if version < 3 {
        // Old receipts use seconds and may predate received_at. A claim alone
        // (e.g. a failed trigger script) isn't evidence of a wake.
        tx.execute_batch(
            "ALTER TABLE hook_runs ADD COLUMN last_wake_at INTEGER;
             UPDATE hook_runs SET last_wake_at=(
                 SELECT MAX(COALESCE(received_at,0))*1000 FROM deliveries
                 WHERE run_id=hook_runs.run_id AND status='submitted'
             );
             PRAGMA user_version=3;",
        )
        .map_err(|e| e.to_string())?;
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

fn write_definition(root: &Path, dir: &Path, definition: &mut Definition) -> Result<(), String> {
    // Older manifests stored mode even when the target already determined it.
    if definition.target_run_id.is_some() {
        definition.mode = None;
    }
    prepare_directory(root, dir)?;
    let file = dir.join("hook.json");
    crate::path_safety::real_child_path(root, &file, true)?;
    let mut bytes = serde_json::to_vec_pretty(definition).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    crate::path_safety::write_file_no_follow(&file, &bytes)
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
    if !state
        .config
        .as_ref()
        .is_some_and(|c| same_repository_binding(repository, &c.repository))
    {
        return Err("Target conversation belongs to a different project".into());
    }
    match state.plan_type.as_deref() {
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
    // A draft's current conversation is immutable. Never look at the sidebar at
    // delivery time, and never treat an old SQLite editor secret as a Run ID.
    let selected = body
        .get("sourceRunId")
        .and_then(Value::as_str)
        .and_then(|run| {
            let state = history(run.into(), service).ok()?;
            (state.run_id == run
                && state
                    .config
                    .as_ref()
                    .is_some_and(|c| same_repository_binding(&repository, &c.repository)))
            .then_some(state)
        });
    let editor = selected
        .as_ref()
        .map(|s| format!("current:{}", s.run_id))
        .unwrap_or_default();
    let mut db = initialize_database(&root)?;
    let tx = db.transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO hooks(id,project,repository,token,editor) VALUES (?1,?2,?3,?4,?5)",
        params![
            id,
            project,
            repository,
            Uuid::new_v4().simple().to_string(),
            editor
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.execute("INSERT INTO file_hooks(id) VALUES (?1)", [&id])
        .map_err(|e| e.to_string())?;
    prepare_directory(&root, &directory)?;
    tx.commit().map_err(|e| e.to_string())?;
    let mut destination = json!({
        "definitionPath": crate::native::host_path(&directory.join("hook.json")),
        "statusPath": crate::native::host_path(&directory.join(STATUS_FILE)),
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
            let mut config = state
                .effective_config()
                .ok_or("Target project unavailable")?;
            definition.apply_models(&mut config, mode, catalog)?;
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
    let include_availability = body["includeAvailability"] == true;
    if !root.join("ambient-hooks.sqlite").exists() {
        return Ok(if include_availability {
            json!({"runs":[], "hasHooks":false})
        } else {
            json!([])
        });
    }
    let db = open_database(&root, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let project = crate::path_identity::path_key(Path::new(&repository));
    // A project can have live Hooks but no remaining sidebar conversations.
    // Older callers only expect the flat Run array.
    let response = |runs: Vec<Value>| -> Result<Value, String> {
        if !include_availability {
            return Ok(Value::Array(runs));
        }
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
             WHERE project=?1 AND (NOT ?2 OR last_wake_at IS NOT NULL)",
        )
        .map_err(|e| e.to_string())?;
    let rows = query
        .query_map(params![project, include_availability], |r| {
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
            if let Some(at) = wake.filter(|_| include_availability) {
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
    fn ambient_hook_sidebar_recovers_only_delivered_wakes_on_upgrade() {
        let root = tempfile::tempdir().unwrap();
        let db = initialize_database(root.path()).unwrap();
        db.execute_batch(
            "ALTER TABLE hook_runs DROP COLUMN last_wake_at;
             PRAGMA user_version=2;
             INSERT INTO hook_runs VALUES ('repo','target','CI'), ('repo','failed','CI'), ('repo','old','CI');
             INSERT INTO deliveries(hook,event,body,run_id,status,received_at) VALUES
                ('a','legacy','{}','old','submitted',NULL),
                ('a','first','{}','target','submitted',10),
                ('b','second','{}','target','submitted',15),
                ('a','late','{}','target','failed',20),
                ('a','other','{}','failed','failed',30);",
        )
        .unwrap();
        let db = initialize_database(root.path()).unwrap();
        let timestamp = |run: &str| {
            db.query_row(
                "SELECT last_wake_at FROM hook_runs WHERE run_id=?1",
                [run],
                |r| r.get::<_, Option<i64>>(0),
            )
            .unwrap()
        };
        assert_eq!(timestamp("old"), Some(0));
        assert_eq!(timestamp("target"), Some(15_000));
        assert_eq!(timestamp("failed"), None);
    }

    #[test]
    fn ambient_external_wire_keeps_old_receipt_bytes_and_rejects_ambiguous_envelopes() {
        let raw = r#"  {"type":"job","payload":{"z":1,"a":["工作",true]},"id":"retry"}"#;
        let old: Value = serde_json::from_str(raw).unwrap();
        let mut bytes = format!("\u{feff}{raw}").into_bytes();
        bytes.resize(EXTERNAL_LIMIT, b' ');
        let event = read_http_event(bytes.as_slice()).unwrap();
        assert_eq!(event.encoded(), old.to_string());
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
        for (hook, manifest) in [
            ("compact", json!({"on":"build","handler":"missing.js"})),
            (
                "legacy",
                json!({"name":"legacy","wakeEvent":"build","triggerScript":"missing.js"}),
            ),
        ] {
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
            let definition = serde_json::from_value(json!({
                "name":"Test", "wakeEvent":"build", "matchFields":{}, "triggerScript":"missing.js"
            }))
            .unwrap();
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
        // Existing rows predate sanitization. Do not return their raw errors on replay.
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
        let definition: Definition = serde_json::from_value(json!({
            "name":"CI", "wakeEvent":"build", "matchFields":{"success":false}, "mode":"direct",
            "dynamicPrompt":"Analyze {{payload.build.branch}}"
        }))
        .unwrap();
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
            task.finish(None, |_| unreachable!()).unwrap(),
            "Analyze {{payload.secret}}"
        );
    }

    #[test]
    fn project_hook_script_only_requires_a_script_and_no_conversation_settings() {
        let base = json!({"name":"Log", "wakeEvent":"ready", "matchFields":{}, "triggerScript":"scripts/log.cjs"});
        let valid = |manifest| {
            serde_json::from_value::<Definition>(manifest)
                .unwrap()
                .validate()
                .is_ok()
        };
        assert!(valid(base.clone()));
        for (field, value) in [
            ("triggerScript", json!(" ")),
            ("dynamicPrompt", json!(" ")),
            ("mode", json!("direct")),
            ("model", json!("test/model")),
            ("targetRunId", json!("some-run")),
        ] {
            let mut manifest = base.clone();
            manifest[field] = value;
            assert!(!valid(manifest), "{field}");
        }
        let mut null = base;
        null["dynamicPrompt"] = Value::Null;
        assert!(valid(null));
    }

    #[test]
    fn project_hook_accepts_blank_options_and_delivers_literal_prompt() {
        let mut manifest = json!({
            "name":"CI", "wakeEvent":"build", "matchFields":{}, "dynamicPrompt":"Explain the failure"
        });
        let event = HookEvent {
            id: "one".into(),
            kind: "build".into(),
            payload: Map::new(),
        };
        for value in [None, Some(Value::Null), Some(json!("")), Some(json!("  "))] {
            if let Some(value) = value {
                manifest["mode"] = value.clone();
                manifest["triggerScript"] = value;
            }
            let definition: Definition = serde_json::from_value(manifest.clone()).unwrap();
            definition.validate().unwrap();
            assert!(definition.mode.is_none());
            let dir = Path::new("ci");
            let task = definition
                .prepare_wake("ci", dir, &event, None)
                .unwrap()
                .unwrap();
            assert_eq!(
                task.finish(None, |_| unreachable!()).unwrap(),
                "Explain the failure"
            );
        }
        let mut obsolete = manifest.clone();
        obsolete["actions"] = json!("unused");
        assert!(serde_json::from_value::<Definition>(obsolete).is_err());
        manifest["mode"] = json!("unknown");
        assert!(serde_json::from_value::<Definition>(manifest).is_err());
    }
    #[cfg(all(unix, feature = "fixture"))]
    #[test]
    fn project_hook_launches_direct_and_revises_the_same_compile_run() {
        let tmp = tempfile::tempdir().unwrap();
        let repository = crate::fixture::repository(tmp.path()).unwrap();
        let root = tmp.path().join("data");
        let script = tmp.path().join("pi.sh");
        fs::write(&script, r#"set -e
if test -n "$PI_N_GRAPH_PATH"; then
  cat >/dev/null
  printf '%s' '{"nodes":[{"id":"work","task":"Report"}],"edges":[]}' > "$PI_N_GRAPH_PATH"
else
  node -e 'const task = require("fs").readFileSync(0, "utf8"); require("child_process").execFileSync(process.execPath, [task]);'
fi
printf '%s\n' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Done"}]}}'
"#).unwrap();
        let runtime = Runtime::open(&root).unwrap();
        let config: Config = serde_json::from_value(json!({
            "repository": repository, "model":"mock/model", "piCommand":"/bin/sh",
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
            let mut manifest = json!({
                "name":"Build","wakeEvent":"build","matchFields":{},
                "dynamicPrompt":"{{hook.dir}}/scripts/check.cjs"
            });
            if route == "graph" {
                manifest["mode"] = json!("compile");
                manifest["plannerModel"] = json!("mock/planner");
                manifest["plannerThinkingLevel"] = json!("high");
            }
            manifest["model"] = json!("mock/worker");
            manifest["thinkingLevel"] = json!("low");
            let mut definition: Definition = serde_json::from_value(manifest).unwrap();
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
            let prompt = task.finish(None, |_| unreachable!()).unwrap();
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
            let request = json!({"repository":repo,"includeAvailability":true});
            let sidebar = runs(&request, &service).unwrap();
            let card = sidebar["runs"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["runId"] == id)
                .unwrap();
            assert!(card["lastWakeAt"].as_u64().unwrap() >= before);
            let state = history(id.clone(), &service).unwrap();
            assert_eq!(state.plan_type.as_deref(), Some(route));
            assert_eq!(state.run_id, id);
            let initial = state.effective_config().unwrap();
            assert_eq!(initial.model, "mock/model");
            assert_eq!(initial.node_agent_settings().model, "mock/worker");
            assert_eq!(
                initial.node_agent_settings().thinking_level.as_deref(),
                Some("low")
            );
            if route == "graph" {
                assert_eq!(initial.role_models["planner"].model, "mock/planner");
                assert_eq!(
                    initial.role_models["planner"].thinking_level.as_deref(),
                    Some("high")
                );
                assert!(!state.approved);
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
                assert_ne!(state.planning_id, revision.planning_id);
                assert_eq!(revision.run_id, id);
                let updated = revision.effective_config().unwrap();
                assert_eq!(updated.role_models["planner"].model, "mock/planner");
                assert_eq!(
                    updated.role_models["planner"].thinking_level.as_deref(),
                    Some("medium")
                );
                assert_eq!(updated.node_agent_settings(), initial.node_agent_settings());
            } else {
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
                let seen = {
                    let mut runtime = direct.runtime.lock().unwrap();
                    runtime.pause(true).unwrap();
                    runtime.state.events.last().unwrap().sequence
                };
                submit_direct_wake(&direct, &id, seen, "Next wake".into(), || {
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

fn submit_direct_wake(
    target: &Arc<Service>,
    run: &str,
    seen: i64,
    prompt: String,
    note_wake: impl FnOnce(),
) -> Result<(), String> {
    // The normal intervention endpoint resolves a live task to steer under the Run lock.
    let receipt = dispatch_control(
        ControlRequest {
            node: Some("task".into()),
            instruction: Some(prompt),
            request_id: Some(Uuid::new_v4().to_string()),
            ..ControlRequest::new(ControlAction::Intervene, Some(run.into()))
        },
        target,
    )?;
    note_wake();
    let queued = receipt
        .events
        .last()
        .is_some_and(|event| matches!(event.kind, EventKind::NodeMessaged { queued: true, .. }));
    if receipt.paused && !queued {
        let resume = ControlRequest {
            recovery_sequence: Some(seen),
            ..ControlRequest::new(ControlAction::ResumeAfterIntervention, Some(run.into()))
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
        let (mode, config, planning_id, seen) = {
            let mut rt = target.runtime.lock().map_err(|e| e.to_string())?;
            if rt.state.run_id != run {
                return Err("Target conversation changed".into());
            }
            let mode = target_mode(repo, &rt.state)?;
            // Choose between a new revision and input to this exact turn once.
            // A busy slot without an admitted attempt cannot accept a Hook yet.
            let planning_id = if matches!(mode, Mode::Compile)
                && target.planning.load(Ordering::SeqCst)
            {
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
            let seen = rt.state.event_cursor();
            (mode, config, planning_id, seen)
        };
        match (mode, planning_id) {
            (Mode::Direct, _) => return submit_direct_wake(&target, run, seen, prompt, note_wake),
            (Mode::Compile, Some(planning_id)) => {
                let request_id = Uuid::new_v4().to_string();
                let receipt = dispatch_control(
                    ControlRequest {
                        planning_id: Some(planning_id.clone()),
                        request_id: Some(request_id.clone()),
                        instruction: Some(prompt),
                        ..ControlRequest::new(ControlAction::SteerPlanner, Some(run.into()))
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
            (Mode::Compile, None) => {}
        }
        (mode, config)
    };
    let turn = TurnRequest::try_from(crate::api_contract::PlannerRequest {
        goal: prompt,
        config,
        mode: Some(mode.route().into()),
        images: None,
        revision_run_id: definition.target_run_id.clone(),
        continue_planning_id: None,
        edit_sequence: None,
        extension_draft_id: None,
        literal_slash: None,
    })?;
    turn.submit(
        &target,
        PlannerCallbacks {
            started: &mut |run_id, _| {
                if new_run {
                    if let Err(error) = composer::rename(
                        &json!({"runId": run_id, "title": definition.name, "detail": "metadata"}),
                        &target,
                    ) {
                        eprintln!("Cannot title Hook conversation: {error}");
                    }
                }
                note_wake();
            },
            route: &mut |_| {},
            preview: None,
            line: &mut |_| {},
        },
    )
    .map(|_| ())
    .map_err(|(error, _)| error.into())
}

type HttpFailure = (u16, String);
fn internal(error: impl std::fmt::Display) -> HttpFailure {
    (500, error.to_string())
}

// Failures reach the HTTP sender, which need not be the author of the Hook.
// Keep only public descriptions, both on write and when reading older receipts
// that may contain raw handler output, input names, model settings or paths.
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
        s if s.starts_with("condition") => "condition failed or did not return a boolean verdict",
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
    let deferred = definition.condition.is_some() || definition.handler().is_some();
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
    // read above. A script-only receipt uses '' for the legacy NOT NULL run_id.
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
                } else if let Some(condition) = &definition.condition {
                    let Some(decision) = condition.evaluate(&context)? else {
                        return Ok("ignored");
                    };
                    definition
                        .prepare_wake(&hook, &directory, &event, Some(&decision))?
                        .map(|task| definition.wake_target(task))
                } else {
                    wake
                };
                let result = definition.script_path().map(|script| context.run(script));
                match wake {
                    Some((run, task)) => task
                        .finish(
                            result.as_ref(),
                            inputs::resolver(&definition.inputs, &context),
                        )
                        .and_then(|prompt| {
                            if prompt.trim().is_empty() {
                                return Err("Expanded Hook prompt is empty".into());
                            }
                            let prompt = output::message(&directory, prompt)?;
                            let catalog = definition.model_catalog()?;
                            if deferred {
                                // A handler can change the target. Verify ownership before
                                // recording a Run or exposing its Hook directories.
                                if definition.handler().is_some() {
                                    validate_binding(
                                        &definition,
                                        &repository,
                                        &service,
                                        catalog.as_ref(),
                                    )?;
                                }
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
                    None => match result {
                        Some(report) => match report["error"].as_str() {
                            Some(error) => Err(error.to_owned()),
                            None => Ok("completed"),
                        },
                        None => Err("Script-only Hook has no script".into()),
                    },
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
    if active.definition.compact.is_some()
        && (event.kind.starts_with("pi:") || event.id.starts_with("pi:"))
    {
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

/// Materialize definitions created by the original SQLite-only receiver once.
/// On subsequent starts hook.json is the authority, including local edits.
pub(super) fn restore(root: &Path, port: u16) -> Result<(), String> {
    publish_port(root, port)?;
    let _edit = listeners::edit_guard()?;
    let db = initialize_database(root)?;
    let mut query = db
        .prepare("SELECT id,project,definition FROM hooks WHERE definition IS NOT NULL")
        .map_err(|e| e.to_string())?;
    let rows = query
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    drop(query);
    for (id, project, encoded) in rows {
        let migrated = || -> Result<(), String> {
            let dir = hook_directory(root, &project, &id)?;
            if crate::path_safety::real_child_path(root, &dir.join("hook.json"), true)?.is_none() {
                let mut definition: Definition =
                    serde_json::from_str(&encoded).map_err(|e| e.to_string())?;
                definition.validate()?;
                write_definition(root, &dir, &mut definition)?;
            }
            db.execute("UPDATE hooks SET definition=NULL WHERE id=?1", [&id])
                .map_err(|e| e.to_string())?;
            Ok(())
        };
        if let Err(error) = migrated() {
            eprintln!("Cannot restore Hook {id}: {error}");
        }
    }
    db.execute(
        "INSERT OR IGNORE INTO file_hooks(id) SELECT id FROM hooks",
        [],
    )
    .map_err(|e| e.to_string())?;
    changes::rescan(root);
    Ok(())
}

pub(super) use files::watch;
pub(super) use listeners::shutdown;
