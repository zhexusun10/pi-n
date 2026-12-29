//! Read-only discovery of the user's global Pi resources, with Pi^n-local selection.
use serde_json::Value;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{mpsc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};

static REQUEST_LOCK: Mutex<()> = Mutex::new(());

fn speed_directory() -> Option<PathBuf> {
    crate::native::environment_path("PI_CODING_AGENT_DIR").or_else(|| {
        if cfg!(any(test, feature = "fixture")) {
            return None; // Never seed test Runs in the user's real profile.
        }
        crate::native::home_dir().map(|home| home.join(".pi-n/pi-agent"))
    })
}

/// Sample Fast once, at the first durable Run event, not at Pi process startup.
/// A Direct may be restarted and a Compile may launch its first node much later.
pub(crate) fn initialize_run_speed(run: &str) {
    let Some(directory) = speed_directory() else {
        return;
    };
    if let Err(error) = seed_fast_default(&directory, run) {
        // A failed optional preference must not reject an already committed Run.
        eprintln!("[Pi^n] Cannot initialize Fast for {run}: {error}");
    }
}

fn read_optional_json(path: PathBuf) -> std::io::Result<Value> {
    match fs::read(path) {
        Ok(bytes) => Ok(serde_json::from_slice(
            bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes),
        )?),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Value::Null),
        Err(error) => Err(error),
    }
}

// Only preference files may fall back on a parse error. Fast session files
// are Run evidence and must still report malformed input.
fn extension_settings(directory: &Path) -> std::io::Result<Value> {
    match read_optional_json(directory.join("extensions.json")) {
        Err(error) if error.kind() == std::io::ErrorKind::InvalidData => Ok(Value::Null),
        result => result,
    }
}

fn bundled() -> &'static Value {
    static DECLARATION: OnceLock<Value> = OnceLock::new();
    DECLARATION.get_or_init(|| {
        serde_json::from_str(include_str!("../../engine/contracts/bundled-extensions.json"))
            .expect("invalid bundled extension declaration")
    })
}

pub(crate) fn fast_id() -> &'static str {
    bundled()["extensions"]["fast"]["id"].as_str().unwrap()
}

// File content, not size/mtime: installers and atomic settings writers may
// preserve both. Only the compiled declaration supplies package path segments.
pub(crate) fn runtime_inputs(root: &Path) -> std::io::Result<Vec<Vec<u8>>> {
    let mut inputs = vec![
        fs::read(root.join("engine/contracts/bundled-extensions.json"))?,
        fs::read(root.join("engine/pi-lock.json"))?,
        fs::read(root.join("package.json"))?,
    ];
    for item in bundled()["extensions"].as_object().unwrap().values() {
        if item["id"].as_str().unwrap().starts_with("npm:") {
            let package = root.join("node_modules").join(item["name"].as_str().unwrap());
            inputs.push(fs::read(package.join("package.json"))?);
        }
    }
    Ok(inputs)
}

// Do not create agent directories or seed settings while checking a spare.
// Scope alone is live; changing it must not evict an in-memory Fast draft.
#[cfg(any(test, not(feature = "fixture")))]
fn startup_settings(directory: &Path) -> std::io::Result<Value> {
    let mut settings = extension_settings(directory)?;
    if let Some(object) = settings.as_object_mut() {
        object.remove("fastScope");
    }
    Ok(settings)
}

#[cfg(not(feature = "fixture"))]
#[derive(PartialEq)]
pub(crate) struct StartupInputs {
    root: PathBuf,
    runtime: Vec<Vec<u8>>,
    directory: Option<PathBuf>,
    settings: Option<Value>,
}

#[cfg(not(feature = "fixture"))]
pub(crate) fn startup_inputs() -> std::io::Result<StartupInputs> {
    let root = crate::native::installation_root();
    let directory = speed_directory();
    Ok(StartupInputs {
        runtime: runtime_inputs(&root)?,
        settings: directory.as_deref().map(startup_settings).transpose()?,
        root,
        directory,
    })
}

fn fast_default(directory: &Path) -> std::io::Result<Option<&'static str>> {
    let settings = extension_settings(directory)?;
    let enabled = settings["overrides"][fast_id()].as_bool().unwrap_or_else(||
        bundled()["extensions"]["fast"]["defaultEnabled"] == true
    );
    if !enabled {
        return Ok(None);
    }
    Ok(Some(if settings["fastScope"] == "global" {
        "fast"
    } else {
        "off"
    }))
}

/// Mirror engine/fast.ts without launching Pi or invoking a slash command.
fn fast_mode(directory: &Path, body: &Value) -> std::io::Result<Option<String>> {
    let Some(default) = fast_default(directory)? else {
        return Ok(None);
    };
    let run = body["runId"].as_str();
    #[cfg(not(feature = "fixture"))]
    if let Some(run) = run.filter(|id| body["sessionId"].as_str().is_none_or(|session| session == *id)) {
        if let Some(mode) = crate::engine::session_ui::admitted_fast_mode(run) {
            return Ok(Some(mode));
        }
    }
    let Some(run) = run else {
        return Ok(Some(default.into()));
    };
    let id = |value: &str| uuid::Uuid::parse_str(value).map_err(std::io::Error::other);
    let run = id(run)?;
    let sessions = directory.join("fast-sessions");
    let shared = read_optional_json(sessions.join(format!("{run}.json")))?;
    if let Some(session) = body["sessionId"].as_str() {
        let path = sessions
            .join(run.to_string())
            .join(format!("{}.json", id(session)?));
        let local = read_optional_json(path)?;
        // A graph-wide command supersedes all previous node choices.
        if local["revision"] == shared["revision"].as_str().unwrap_or_default() {
            return Ok(local["mode"].as_str().map(str::to_owned));
        }
    }
    Ok(Some(shared["mode"].as_str().unwrap_or("off").into()))
}

fn seed_fast_default(directory: &Path, run: &str) -> std::io::Result<()> {
    use std::io::ErrorKind;
    if uuid::Uuid::parse_str(run).is_err() || fast_default(directory)? != Some("fast") {
        return Ok(());
    }
    let sessions = directory.join("fast-sessions");
    fs::create_dir_all(&sessions)?;
    let mut file = tempfile::NamedTempFile::new_in(&sessions)?;
    let selection = serde_json::json!({"mode":"fast", "revision":uuid::Uuid::new_v4().to_string()});
    serde_json::to_writer(&mut file, &selection)?;
    match file.persist_noclobber(sessions.join(format!("{run}.json"))) {
        Ok(_) => Ok(()),
        Err(error) if error.error.kind() == ErrorKind::AlreadyExists => Ok(()),
        Err(error) => Err(error.error),
    }
}

#[derive(PartialEq)]
struct CatalogFingerprint {
    runtime: Vec<Vec<u8>>,
    settings: Value,
    watched: Vec<(PathBuf, Option<(u64, i64, u32)>)>,
}

struct CachedCatalog {
    fingerprint: CatalogFingerprint,
    fetched_at: Instant,
    value: Value,
}

static CATALOG_CACHE: OnceLock<Mutex<Option<CachedCatalog>>> = OnceLock::new();
const CATALOG_CACHE_TTL: Duration = Duration::from_secs(15);

fn catalog_fingerprint(root: &Path, agent_dir: &Path) -> std::io::Result<CatalogFingerprint> {
    let mut watched = vec![
        agent_dir.join("extensions.json"),
        agent_dir.join("settings.json"),
        agent_dir.join("extensions"),
        agent_dir.join("skills"),
        std::env::var_os("PI_BETTER_WEB_SEARCH_SETTINGS")
            .map(PathBuf::from)
            .unwrap_or_else(|| agent_dir.join("better-web-search-settings.json")),
        std::env::var_os("PI_BETTER_WEB_SEARCH_AUTH")
            .map(PathBuf::from)
            .unwrap_or_else(|| agent_dir.join("better-web-search-auth.json")),
    ];
    let global_dir = std::env::var_os("PI_N_GLOBAL_PI_AGENT_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .map(|home| PathBuf::from(home).join(".pi").join("agent"))
        });
    if let Some(global) = global_dir {
        watched.push(global.join("better-web-search-auth.json"));
        watched.push(global.join("extensions.json"));
        watched.push(global.join("settings.json"));
        watched.push(global.join("extensions"));
        watched.push(global.join("skills"));
    }
    let watched = watched
        .into_iter()
        .map(|path| {
            let sig = fs::metadata(&path).ok().map(|meta| {
                let mtime = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| (d.as_secs() as i64, d.subsec_nanos()))
                    .unwrap_or((0, 0));
                (meta.len(), mtime.0, mtime.1)
            });
            (path, sig)
        })
        .collect();
    Ok(CatalogFingerprint {
        runtime: runtime_inputs(root)?,
        settings: extension_settings(agent_dir)?,
        watched,
    })
}

fn discovery_command(root: &Path, agent_dir: &Path) -> Result<Command, String> {
    let mut command = Command::new(crate::native::trusted_node()?);
    command
        .arg(crate::native::host_path(
            &root.join("engine/extensions-host.ts"),
        ))
        .current_dir(root)
        .env("PI_CODING_AGENT_DIR", agent_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::native::bind_trusted_git(&mut command)?;
    crate::native::bind_baseline_context(&mut command);
    Ok(command)
}

/// Return the response and whether startup-loaded runtime resources changed.
pub fn request(body: Value) -> crate::api_contract::ApiResult<(Value, bool)> {
    if body["version"] != 1
        || !matches!(
            body["operation"].as_str(),
            Some(
                "catalog"
                    | "mcp_catalog"
                    | "fast_status"
                    | "set_enabled"
                    | "web_search_settings"
                    | "configure_web_search"
            )
        )
    {
        return Err("Invalid Pi extension operation".into());
    }
    let operation = body["operation"].as_str();
    if operation == Some("mcp_catalog") {
        let repository = body["repository"].as_str().ok_or("Missing project path")?;
        crate::workspace::validate_binding(Path::new(repository))?;
    }
    let is_catalog = operation == Some("catalog");
    let encoded = serde_json::to_vec(&body).map_err(|e| e.to_string())?;
    if encoded.len() > 128 * 1024 {
        return Err("Pi extension request too large".into());
    }
    if operation == Some("fast_status") {
        #[cfg(not(feature = "fixture"))]
        let selected = body["workbenchSessionId"].as_str().map(|id| {
            crate::engine::home::fast_mode(id, body["sessionBinding"].as_str().unwrap_or_default())
        }).transpose()?.flatten();
        let mode = speed_directory()
            .map(|dir| fast_mode(&dir, &body))
            .transpose()
            .map_err(|e| e.to_string())?
            .flatten();
        #[cfg(not(feature = "fixture"))]
        let mode = mode.map(|default| selected.unwrap_or(default));
        return Ok((serde_json::json!({ "mode": mode }), false));
    }
    // Serialize read-modify-write selections across HTTP workers.
    let _guard = REQUEST_LOCK
        .lock()
        .map_err(|_| "Pi extension lock unavailable")?;
    let agent_dir = crate::native::agent_dir()?;
    let root = crate::native::installation_root();
    let fingerprint = if is_catalog {
        catalog_fingerprint(&root, &agent_dir).ok()
    } else {
        None
    };
    if let Some(fp) = &fingerprint {
        if let Ok(cache) = CATALOG_CACHE.get_or_init(|| Mutex::new(None)).lock() {
            if let Some(entry) = cache.as_ref() {
                if entry.fetched_at.elapsed() < CATALOG_CACHE_TTL && &entry.fingerprint == fp {
                    return Ok((entry.value.clone(), false));
                }
            }
        }
    }
    let writing = matches!(operation, Some("set_enabled" | "configure_web_search"));
    if writing {
        if let Ok(mut cache) = CATALOG_CACHE.get_or_init(|| Mutex::new(None)).lock() {
            *cache = None;
        }
    }
    // Fast reads its scope live. Check the prior enablement under REQUEST_LOCK:
    // adding/removing Fast still changes the commands loaded at startup, but a
    // scope-only write must not retire a home session holding a draft override.
    let scope_only = operation == Some("set_enabled")
        && body["id"] == fast_id()
        && body["fastScope"].is_string()
        && fast_default(&agent_dir).is_ok_and(|mode| body["enabled"] == mode.is_some());
    let mut command = discovery_command(&root, &agent_dir)?;
    crate::process_control::configure_command(&mut command);
    let mut child = crate::process_control::spawn_child(&mut command)
        .map_err(|error| format!("Cannot start Pi extension discovery: {error}"))?;
    let tree = crate::process_control::track(&child).inspect_err(|_error| {
        let _ = child.kill();
        let _ = child.wait();
    })?;
    let mut stdin = child.stdin.take().ok_or("Pi extension input unavailable")?;
    // Write stdin on a helper thread concurrently with `wait_with_output()` so
    // a 128 KiB request cannot deadlock if the child fills stdout/stderr first.
    let (write_tx, write_rx) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let res = stdin.write_all(&encoded);
        drop(stdin);
        let _ = write_tx.send(res);
    });
    let (tx, rx) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
    });
    let output = match rx.recv_timeout(Duration::from_secs(40)) {
        Ok(output) => output.map_err(|e| e.to_string())?,
        Err(_) => {
            tree.terminate();
            return Err("Pi extension discovery timed out".into());
        }
    };
    tree.mark_reaped_if_empty();
    if let Ok(Err(error)) = write_rx.recv_timeout(Duration::from_secs(1)) {
        if !output.status.success() {
            return Err(error.to_string().into());
        }
    }
    let response: Value = serde_json::from_slice(&output.stdout).map_err(|_| {
        format!(
            "Pi extension discovery failed: {}",
            String::from_utf8_lossy(&output.stderr)
        )
    })?;
    if let Some(error) = response["error"].as_str() {
        return Err(error.into());
    }
    if !output.status.success() {
        return Err("Pi extension discovery failed".into());
    }
    let result = response["result"].clone();
    if let Some(fp) = fingerprint.filter(|before| {
        catalog_fingerprint(&root, &agent_dir).as_ref().is_ok_and(|after| after == before)
    }) {
        if let Ok(mut cache) = CATALOG_CACHE.get_or_init(|| Mutex::new(None)).lock() {
            *cache = Some(CachedCatalog {
                fingerprint: fp,
                fetched_at: Instant::now(),
                value: result.clone(),
            });
        }
    }
    Ok((result, writing && !scope_only))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn extension_identity_separates_installation_settings_and_live_fast_scope() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let declaration = root.join("engine/contracts/bundled-extensions.json");
        fs::create_dir_all(declaration.parent().unwrap()).unwrap();
        fs::write(&declaration, serde_json::to_vec(bundled()).unwrap()).unwrap();
        fs::write(root.join("engine/pi-lock.json"), "{}").unwrap();
        fs::write(root.join("package.json"), "{}").unwrap();
        for item in bundled()["extensions"].as_object().unwrap().values() {
            let package = root.join("node_modules").join(item["name"].as_str().unwrap());
            fs::create_dir_all(&package).unwrap();
            fs::write(package.join("package.json"), r#"{"version":"1"}"#).unwrap();
        }
        let settings = root.join("extensions.json");
        let catalog = || catalog_fingerprint(root, root).unwrap();
        let startup = || startup_settings(root).unwrap();
        let replace = |path: &Path, bytes: &[u8]| {
            let before = fs::metadata(path).unwrap();
            assert_eq!(bytes.len() as u64, before.len());
            fs::write(path, bytes).unwrap();
            fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(before.modified().unwrap())
                .unwrap();
        };
        fs::write(&settings, r#"{"overrides":{"pi-n:fast":true },"fastScope":"global"}"#).unwrap();
        let initial = catalog();
        let active = startup();
        replace(&settings, br#"{"overrides":{"pi-n:fast":false},"fastScope":"global"}"#);
        assert!(catalog() != initial);
        assert_ne!(startup(), active);
        assert_eq!(catalog().runtime, initial.runtime);
        fs::write(&settings, r#"{"overrides":{"pi-n:fast":true},"fastScope":"session"}"#).unwrap();
        assert_eq!(startup(), active);
        assert!(catalog() != initial);

        let before = catalog();
        let changed = fs::read_to_string(&declaration)
            .unwrap()
            .replace("continuity", "CONTINUITY");
        replace(&declaration, changed.as_bytes());
        assert!(catalog() != before);
        let before = catalog();
        replace(&root.join("node_modules/pi-trim/package.json"), br#"{"version":"2"}"#);
        assert!(catalog() != before);
        fs::remove_file(declaration).unwrap();
        assert!(catalog_fingerprint(root, root).is_err());
    }

    #[test]
    fn fast_default_only_seeds_new_global_runs_and_never_replaces_commands() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let run = uuid::Uuid::new_v4().to_string();
        let path = dir.join("fast-sessions").join(format!("{run}.json"));
        let configure = |enabled: bool, scope: &str| {
            let settings =
                serde_json::json!({"overrides":{"pi-n:fast":enabled}, "fastScope":scope});
            fs::write(dir.join("extensions.json"), format!("\u{feff}{settings}")).unwrap();
        };
        for (enabled, scope) in [(false, "global"), (true, "session")] {
            configure(enabled, scope);
            seed_fast_default(dir, &run).unwrap();
            assert!(!path.exists());
        }
        configure(true, "global");
        seed_fast_default(dir, &run).unwrap();
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["mode"], "fast");
        assert!(saved["revision"].as_str().is_some_and(|id| !id.is_empty()));
        let command = r#"{"mode":"off","revision":"user"}"#;
        fs::write(&path, command).unwrap();
        seed_fast_default(dir, &run).unwrap();
        assert_eq!(fs::read_to_string(path).unwrap(), command);
    }

    #[test]
    fn fast_status_uses_the_draft_default_or_the_current_run_and_node_revision() {
        use serde_json::json;
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let run = uuid::Uuid::new_v4();
        let session = uuid::Uuid::new_v4();
        let main = json!({"runId":run});
        let node = json!({"runId":run, "sessionId":session});
        let read = |body: &Value| fast_mode(dir, body).unwrap();
        assert_eq!(read(&main), None);
        let settings = dir.join("extensions.json");
        fs::write(
            &settings,
            r#"{"overrides":{"pi-n:fast":true},"fastScope":"global"}"#,
        )
        .unwrap();
        assert_eq!(read(&json!({})).as_deref(), Some("fast"));
        assert_eq!(read(&main).as_deref(), Some("off"));
        let sessions = dir.join("fast-sessions");
        assert!(!sessions.exists());
        let nodes = sessions.join(run.to_string());
        fs::create_dir_all(&nodes).unwrap();
        let local = nodes.join(format!("{session}.json"));
        fs::write(&local, r#"{"mode":"ultra","revision":""}"#).unwrap();
        assert_eq!(read(&node).as_deref(), Some("ultra"));
        fs::write(
            sessions.join(format!("{run}.json")),
            r#"{"mode":"fast","revision":"a"}"#,
        )
        .unwrap();
        assert_eq!(read(&node).as_deref(), Some("fast"));
        fs::write(&local, r#"{"mode":"off","revision":"a"}"#).unwrap();
        assert_eq!(read(&node).as_deref(), Some("off"));
        assert_eq!(read(&main).as_deref(), Some("fast"));
        assert!(fast_mode(dir, &json!({"runId":"../invalid"})).is_err());
        fs::write(settings, r#"{"overrides":{}}"#).unwrap();
        assert_eq!(read(&main), None);
    }

    fn run_discovery(root: &Path, own: &Path, global: &Path, body: Value) -> std::process::Output {
        let mut child = discovery_command(root, own)
            .unwrap()
            .env("PI_N_GLOBAL_PI_AGENT_DIR", global)
            .env("PI_N_ISOLATED_PI_MODELS", "1")
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(&serde_json::to_vec(&body).unwrap())
            .unwrap();
        child.wait_with_output().unwrap()
    }

    #[test]
    fn discovery_works_from_unicode_roots_with_spaces_and_url_characters() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("扩展 loader # %");
        fs::create_dir_all(root.join("engine")).unwrap();
        fs::write(
            root.join("engine/extensions-host.ts"),
            "import {readFileSync} from 'node:fs'; process.stdout.write(readFileSync(0, 'utf8'));",
        )
        .unwrap();
        let body = serde_json::json!({"version": 1, "operation": "catalog"});
        let output = run_discovery(&root, &root, &root, body.clone());
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&output.stdout).unwrap(),
            body
        );
    }

    #[test]
    fn real_discovery_lists_required_trim_and_rejects_disabling_it() {
        let temp = tempfile::tempdir().unwrap();
        let own = temp.path().join("own");
        let global = temp.path().join("global");
        fs::create_dir_all(&own).unwrap();
        fs::create_dir_all(&global).unwrap();
        fs::write(
            own.join("extensions.json"),
            r#"{"overrides":{"npm:pi-trim":false}}"#,
        )
        .unwrap();
        let root = crate::native::installation_root();
        let output = run_discovery(
            &root,
            &own,
            &global,
            serde_json::json!({"version": 1, "operation": "catalog"}),
        );
        let response: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert!(output.status.success());
        assert!(response["result"]["extensions"].as_array().unwrap().iter().any(|item|
            item["id"] == "npm:pi-trim" && item["enabled"] == true
        ));
        assert_eq!(
            fs::read_to_string(own.join("extensions.json")).unwrap(),
            r#"{"overrides":{"npm:pi-trim":false}}"#
        );
        fs::write(own.join("extensions.json"), r#"{"overrides":{}}"#).unwrap();
        let output = run_discovery(
            &root,
            &own,
            &global,
            serde_json::json!({"version":1,"operation":"catalog"}),
        );
        assert!(
            output.status.success(),
            "stdout: {}\nstderr: {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let response: Value = serde_json::from_slice(&output.stdout).unwrap();
        let trim = response["result"]["extensions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|extension| extension["id"] == "npm:pi-trim")
            .unwrap();
        assert_eq!(trim["enabled"], true);
        let output = run_discovery(
            &root,
            &own,
            &global,
            serde_json::json!({
                "version": 1, "operation": "set_enabled", "id": "npm:pi-trim", "enabled": false
            }),
        );
        let response: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert!(!output.status.success());
        assert!(response["error"]
            .as_str()
            .unwrap()
            .contains("pi-trim is required"));
    }
}
